import type { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { check } from '../../core/errors'
import { completedMessages,createFTS,discardShadow,indexChanges,indexLookups,indexTable,releaseIndex,triggerSQL,validateFTS } from './librarySchema'
import type { Transaction } from './library'

// The same connection owns the build and the live triggers. Only identifiers
// are journaled between batches. Capture canonical deletions even if the old
// derived index was already missing a row. Graph changes replace an entire set.
const watches = [
  ['new_message','INSERT','messages','NEW.id'],
  ['finish','UPDATE OF status,text','messages','NEW.id'],
  ['model','INSERT','imported_nodes','NEW.messageId'],
  ['new_memory','INSERT','memory','NEW.id'],
  ['forget','UPDATE','memory','NEW.id'],
  ['archive','INSERT','import_archive','NEW.id'],
  ['resolved','DELETE','import_archive','OLD.id'],
  ['restrict','INSERT','restricted_items','NEW.id'],
  ['release','DELETE','restricted_items','OLD.id'],
  ['released_card','DELETE','restricted_items','OLD.conversationId','cards'],
  ['cards','INSERT','graph_states','NEW.conversationId','cards'],
  ['remove','DELETE','conversations','OLD.id','removed']
] as const
const logs = ['items','cards','removed']
const watch = logs.map(name=>'CREATE TEMP TABLE changed_'+name+'(id TEXT PRIMARY KEY);').join('')+
  watches.map(([name,action,table,key,log='items'])=>`
    CREATE TEMP TRIGGER reindex_${name} AFTER ${action} ON main.${table} BEGIN
      INSERT INTO changed_${log} VALUES (${key}) ON CONFLICT DO NOTHING;
    END;`).join('')
const unwatch = watches.map(([name])=>'DROP TRIGGER IF EXISTS temp.reindex_'+name+';').join('')+
  logs.map(name=>'DROP TABLE IF EXISTS temp.changed_'+name+';').join('')

const sources = [
  ['messages','id','SELECT * FROM completed_messages WHERE'],
  ['memory','id',`SELECT id,conversationId,'memory',revision,text,effectiveAt,kind,'' FROM memory WHERE status='accepted' AND`],
  ['import_archive','id',`SELECT id,conversationId,'archive',0,text,at,role,'' FROM import_archive WHERE length(text)>0 AND`],
  ['graph_states','conversationId',`SELECT id,conversationId,'material',revision,body,at,author,model FROM active_materials WHERE`]
] as const

const insert = (query:string,predicate:string,id='id')=>`
  INSERT INTO replacement_items(id,conversationId,kind,revision,body,at,author,model)
    ${query} ${predicate} AND ${id} NOT IN (SELECT id FROM restricted_items)
    ON CONFLICT(id) DO NOTHING;`
const reconcile = `
  DELETE FROM replacement_items WHERE conversationId IN (SELECT id FROM changed_removed);
  DELETE FROM replacement_items WHERE kind='material' AND conversationId IN (SELECT id FROM changed_cards);
  DELETE FROM replacement_items WHERE id IN (SELECT id FROM changed_items);
`+sources.map(([,key,query])=>insert(query,key+' IN (SELECT id FROM changed_'+(key==='id'?'items':'cards')+')')).join('')

// Keep the published index and its triggers intact until the final commit.
// Derive the drop list exclusively from the constant schema in this checkout.
const dropChanges = [...(indexChanges+releaseIndex).matchAll(/CREATE TRIGGER (\w+)/g)].map(m=>'DROP TRIGGER IF EXISTS '+m[1]+';').join('')
const mirror = `
  CREATE TEMP TRIGGER shadow_add AFTER INSERT ON main.replacement_items BEGIN
    INSERT INTO replacement_fts(rowid,body) VALUES (NEW.seq,NEW.body);
  END;
  CREATE TEMP TRIGGER shadow_drop AFTER DELETE ON main.replacement_items BEGIN
    INSERT INTO replacement_fts(replacement_fts,rowid,body) VALUES('delete',OLD.seq,OLD.body);
  END;`
const unmirror = 'DROP TRIGGER IF EXISTS temp.shadow_add; DROP TRIGGER IF EXISTS temp.shadow_drop;'
const active = new WeakSet<DatabaseSync>()

export async function rebuildOnline(db:DatabaseSync,transaction:Transaction) {
  check(!active.has(db),'busy')
  active.add(db)
  let published=false
  try {
    const fts=!!db.prepare("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS ok").get()?.ok
    // Bulk-load in rowid order. Building lookups afterward avoids scattering
    // random UUID writes across both indexes on every short transaction.
    const prefix=db.prepare("SELECT 1 FROM sqlite_schema WHERE name='search_chat'").get()?'next_':''
    transaction(()=>db.exec(discardShadow+indexTable('replacement_items')+watch+(fts?createFTS:'')))
    const extend=fts ? db.prepare('INSERT INTO replacement_fts(rowid,body) SELECT seq,body FROM replacement_items WHERE seq>?') : null
    const maximum=db.prepare('SELECT max(seq) n FROM replacement_items')
    let indexed=0
    for(const [table,key,query] of sources) {
      const end=Number(db.prepare('SELECT max(rowid) AS n FROM '+table).get()!.n)
      const page=db.prepare(`SELECT max(rowid) n FROM (SELECT rowid FROM ${table}
        WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT 2400)`)
      const write=db.prepare(table==='messages' ?
        insert(completedMessages+' AND','m.rowid>? AND m.rowid<=?','m.id') :
        insert(query,`${key} IN (SELECT ${key} FROM ${table} WHERE rowid>? AND rowid<=?)`))
      let offset=0
      while(offset<end) {
        const last=Number(page.get(offset,end)!.n)
        if(!last) break
        transaction(()=>{
          write.run(offset,last)
          extend?.run(indexed)
          indexed=Number(maximum.get()!.n)
        })
        offset=last
        await setImmediate()
        check(db.isOpen,'restarted')
      }
    }
    for(const sql of indexLookups('replacement_items',prefix)) {
      transaction(()=>db.exec(sql))
      await setImmediate()
      check(db.isOpen,'restarted')
    }
    transaction(()=>{
      if(fts) db.exec(mirror)
      db.exec(reconcile+unwatch+unmirror+dropChanges+`
        DROP TABLE search_items;
        ALTER TABLE replacement_items RENAME TO search_items;
        ${indexChanges}${releaseIndex}`)
      if (fts) db.exec(validateFTS+`
        DROP TABLE IF EXISTS search_fts;
        ALTER TABLE replacement_fts RENAME TO search_fts;`+triggerSQL)
    })
    published=true
    return fts
  } finally {
    active.delete(db)
    if (!published && db.isOpen) {
      db.exec(unwatch+unmirror)
      transaction(()=>db.exec(discardShadow))
    }
  }
}
