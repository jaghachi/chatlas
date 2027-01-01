import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { check } from '../../core/errors'
import { memoryEdit, projectEdit, unassigned, type Citation, type LibraryInfo, type Memory, type MemoryEdit, type MemoryMapInfo,
  type Project, type ProjectEdit, type ProjectRemovalTarget, type ReadScope, type Removal, type SearchInput, type TrashRemoval } from '../../core/library'
import type { Organizer } from '../../core/contracts'
import { prepareSearch } from './librarySchema'
import { moveGrant,moveTarget,relocateProjections } from './moveTransfers'
import { refreshMoveLinks,trackMove } from './moveLinks'
import { rebuildOnline } from './rebuild'
import { ftsEnabled, resolveSource, search } from './search'
import { ownership, recordSources, requireAccess, restricted, revokeLinks, revokeMemory } from './policy'
import { revokeProjections,revokeSources } from './memorySync'
import { bindings,memoryConfig,removeProjectMemory } from './memoryScope'
import { policyModel } from '../../core/memoryPolicy'
import { hiddenMessage,lineageAllowed,shareable } from './memoryLineage'

export type Transaction = <T>(run:()=>T) => T
type RemovalScope = 'chat'|'trash'
export const fingerprint = (s:unknown) => createHash('sha256').update(JSON.stringify(s)).digest('hex')
export function memoryRow(row:Record<string,unknown>):Memory {
  const { previous,sources,...fields } = row
  return { ...fields, sources:JSON.parse(String(sources)), ...(typeof previous === 'number' && { previous }) } as Memory
}
export class Library {
  private deletes = new Map<string,{ scope:RemovalScope; id:string; at:number; digest:string }>()
  constructor(readonly db:DatabaseSync, private readonly transaction:Transaction) {}

  scope(chat:string):ReadScope {
    const scope = ownership(this.db,chat)
    return { projectId:scope.projectId,personal:scope.personal }
  }
  version(chat:string) {
    const o = ownership(this.db,chat)
    return fingerprint([o.projectId,o.epoch,o.revision,o.state,o.classified])
  }
  projects():Project[] {
    return this.db.prepare('SELECT * FROM projects ORDER BY rowid').all().map(row => ({ id:String(row.id),name:String(row.name),
      revision:Number(row.revision),recall:!!row.recall,personal:!!row.personal }))
  }
  private visibleMemory(row:Record<string,unknown>,project:string){
    const value=memoryRow(row)
    if(value.status==='transferred')return {...value,text:'',sources:[]}
    const owned=this.db.prepare('SELECT 1 FROM conversations WHERE id=? AND projectId=?')
    return {...value,sources:value.sources.filter(s=>owned.get(s.conversationId,project))}
  }
  info(chat:string,editor=false):LibraryInfo {
    const { projectId:active } = ownership(this.db,chat)
    // Editing belongs to the originating location. Other readers see
    // authorized evidence or a source-redacted Personal map entry only.
    const memories:Memory[]=[]
    for(const row of this.db.prepare(`SELECT * FROM memory WHERE projectId=?
      AND status IN ('accepted','proposal','review','transferred') AND id NOT IN (SELECT id FROM restricted_items)
      AND (status!='transferred' OR id NOT IN (SELECT localId FROM memory_withdrawals))
      AND id NOT IN (SELECT id FROM forgotten)
      ORDER BY effectiveAt DESC,id`).iterate(active)){
      if(editor&&!lineageAllowed(this.db,active,[String(row.id)],false,true))continue
      memories.push(this.visibleMemory(row,active))
      if(memories.length===500)break
    }
    const unsupported = Number(this.db.prepare('SELECT count(*) AS n FROM import_archive WHERE conversationId=?').get(chat)!.n)
    const generation=this.db.prepare('SELECT generation FROM memory_move_repair').get()!.generation
    const version=fingerprint([active,ownership(this.db,chat).epoch,generation])
    return { projects:this.projects(),version,active,memories,engine:ftsEnabled(this.db) ? 'fts5':'literal',unsupported }
  }

  memoryMap(chat:string,editor=false):MemoryMapInfo {
    const { projectId } = ownership(this.db,chat)
    const project = this.projects().find(p => p.id===projectId)!
    const config=bindings(this.db,projectId,false,editor)
    const onlyChat = projectId===unassigned && (!config.settings.policy||!config.personal) ? chat : null
    project.personal=config.provider==='native' && config.personal && !onlyChat
    project.recall=config.provider==='native' && config.node.automatic
    const nodes=policyModel(memoryConfig(this.db)).nodes
    const active = `coalesce(json_extract(w.organizer,'$.chats."'||c.id||'".state'),
      CASE WHEN c.importedArchive THEN 'archive' ELSE '' END)=''`
    const chats = this.db.prepare(`SELECT c.id,c.title,
      CASE WHEN c.mainId NOT IN (SELECT id FROM restricted_items) THEN c.mainId END AS mainId,
      substr(s.body,1,180) AS mainText
      FROM conversations c CROSS JOIN workspace w LEFT JOIN search_items s
        ON s.id=c.mainId AND s.conversationId=c.id AND s.kind='message' AND c.classified=1
        AND s.id NOT IN (SELECT id FROM forgotten) AND s.id NOT IN (SELECT id FROM restricted_items)
      WHERE c.projectId=? AND (? IS NULL OR c.id=?) AND ${active}
      ORDER BY c.updatedAt DESC,c.id`).all(projectId,onlyChat,onlyChat).map(c => {
        const id=String(c.id)
        const mainId=c.mainId && c.mainText && !hiddenMessage(this.db,id,String(c.mainId)) &&
          lineageAllowed(this.db,projectId,[String(c.mainId)],false,editor) ? String(c.mainId) : null
        return {id,title:String(c.title),mainId,...(mainId && !onlyChat ? {mainText:String(c.mainText)} : {})}
      })
    const visible = new Set(chats.map(c => c.id))
    const limit = 1000
    const rows:Record<string,unknown>[]=[]
    if(config.provider==='native')for (const r of this.db.prepare(`SELECT m.* FROM memory m
      JOIN conversations c ON c.id=m.conversationId AND c.projectId=m.projectId CROSS JOIN workspace w
      WHERE ${active} AND (? IS NULL OR c.id=?)
        AND m.id NOT IN (SELECT id FROM restricted_items) AND m.id NOT IN (SELECT id FROM forgotten)
        AND ((m.projectId=? AND m.scope='project' AND m.status IN ('accepted','proposal','review'))
          OR (?=1 AND m.scope='personal' AND m.status='accepted'))
      ORDER BY (m.status='accepted') DESC,m.effectiveAt DESC,m.id`)
      .iterate(onlyChat,onlyChat,projectId,Number(project.personal))){
      const owner=String(r.projectId),node=nodes.get(owner)
      if(owner===projectId?lineageAllowed(this.db,projectId,[String(r.id)],false,editor):
        node && node.provider==='native' && node.mode!=='isolated' && shareable(this.db,String(r.id),owner))rows.push(r)
      if(rows.length>limit)break
    }
    const memories = rows.slice(0,limit).map(row => {
      const { projectId,conversationId,sources,...memory } = memoryRow(row)
      if (!visible.has(conversationId)) return { ...memory,sources:[] }
      return { ...memory,projectId,conversationId,sources:sources.filter(s => visible.has(s.conversationId)) }
    })
    return { project,chats,memories,truncated:rows.length>limit }
  }

  change(edit:ProjectEdit) {
    check(projectEdit.safeParse(edit).success)
    const db = this.db
    return this.transaction(() => {
      if (edit.op === 'create') {
        check(!db.prepare('SELECT 1 FROM projects WHERE name=?').get(edit.name.trim()),'duplicate')
        const id = randomUUID()
        db.prepare('INSERT INTO projects(id,name) VALUES (?,?)').run(id,edit.name.trim())
        return id
      }
      if (edit.op === 'main') {
        const { conversationId:chat,tip } = edit
        const { projectId } = ownership(db,chat)
        if (tip) check(!restricted(db,tip) && db.prepare("SELECT 1 FROM messages WHERE id=? AND conversationId=? AND status='completed' AND role='assistant'").get(tip,chat),'history')
        db.prepare('UPDATE conversations SET classified=?,mainId=? WHERE id=?').run(Number(!!tip),tip,chat)
        revokeProjections(db,chat,'path')
        this.bump(projectId)
        return projectId
      }
      if (edit.op === 'delete' || edit.op === 'deleteMany') {
        this.removeProjects(edit.op === 'delete' ? [edit] : edit.projects)
        return unassigned
      }
      const { projectId } = edit
      check(db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId),'project')
      if(edit.op==='rename'){
        check(projectId!==unassigned,'project')
        check(!db.prepare('SELECT 1 FROM projects WHERE name=? AND id!=?').get(edit.name.trim(),projectId),'duplicate')
        db.prepare('UPDATE projects SET name=?,revision=revision+1 WHERE id=?').run(edit.name.trim(),projectId)
        return projectId
      }
      if (edit.op === 'settings') {
        check(projectId !== unassigned,'project')
        db.prepare('UPDATE projects SET recall=?,personal=? WHERE id=?').run(+edit.recall,+edit.personal,projectId)
      } else {
        const ids=[...new Set(edit.chats)]
        const rows=db.prepare('SELECT id,projectId FROM conversations WHERE id IN (SELECT value FROM json_each(?))')
          .all(JSON.stringify(ids))
        check(rows.length===ids.length,'restricted')
        const chats=rows.filter(r=>r.projectId!==projectId).map(r=>String(r.id))
        if (!chats.length) return projectId
        this.moveChats(chats,projectId)
        return projectId
      }
      this.bump(projectId)
      return projectId
    })
  }
  private moveChats(chats:string[],projectId:string,deleting=false) {
    if (!chats.length) return
    const db = this.db
    const list = JSON.stringify(chats)
    check(!db.prepare(`SELECT 1 FROM attempts WHERE conversationId IN (SELECT value FROM json_each(?))
      AND status IN ('pending','streaming')`).get(list),'busy')
    db.exec('UPDATE memory_move_repair SET generation=generation+1')
    if(deleting){
      revokeSources(db,revokeLinks(db,chats,'moved').map(row=>row.id))
    }else{
      const target=moveTarget(db,projectId)
      db.prepare(`INSERT INTO memory_moves(chat,epoch,batch,previous,destination,at,target,targetGrant)
        SELECT id,epoch+1,?,projectId,?,?,?,? FROM conversations
        WHERE id IN (SELECT value FROM json_each(?))`).run(randomUUID(),projectId,Date.now(),target,target&&moveGrant(db,target),list)
      trackMove(db,chats)
      const data:Organizer=JSON.parse(String(db.prepare('SELECT organizer FROM workspace').get()!.organizer))
      let changed=false
      for(const chat of chats){
        const entry=data.chats[chat]
        if(entry?.folder && data.folders[entry.folder]?.projectId!==projectId){
          delete entry.folder
          changed=true
        }
      }
      if(changed)db.prepare('UPDATE workspace SET organizer=?').run(JSON.stringify(data))
      // Invalidate previews in readers as well as both owners, even for A → B → A.
      db.exec('UPDATE projects SET revision=revision+1')
    }
    if(deleting)revokeProjections(db,chats)
    db.prepare('UPDATE conversations SET projectId=?,epoch=epoch+1 WHERE id IN (SELECT value FROM json_each(?))')
      .run(projectId,list)
    db.prepare(`UPDATE memory SET projectId=?,
      status=CASE WHEN ? AND status IN ('accepted','proposal') THEN 'review' ELSE status END
      WHERE conversationId IN (SELECT value FROM json_each(?)) AND status IN ('accepted','proposal','review','transferred')`)
      .run(projectId,+deleting,list)
    if(!deleting){
      refreshMoveLinks(db)
      relocateProjections(db,chats,projectId)
    }
  }
  private removeProjects(targets:ProjectRemovalTarget[]) {
    const db = this.db
    const projects = new Set(targets.map(t => t.projectId))
    check(!projects.has(unassigned),'project')
    const revisionOf = db.prepare('SELECT revision FROM projects WHERE id=?')
    const chatsIn = db.prepare('SELECT id FROM conversations WHERE projectId=?')
    const moved = new Map<string,string>()
    // Validate every reviewed project before moving anything or bumping revisions.
    for (const { projectId, revision, chatCount } of targets) {
      const project = revisionOf.get(projectId)
      check(project,'project')
      const chats = chatsIn.all(projectId)
      check(project.revision === revision && chats.length === chatCount,'changed')
      for (const chat of chats) moved.set(String(chat.id),projectId)
    }
    this.moveChats([...moved.keys()],unassigned,true)
    const data:Organizer = JSON.parse(String(db.prepare('SELECT organizer FROM workspace').get()!.organizer))
    // A previous move can leave an inactive folder link. Don't accidentally
    // apply that folder's instructions to a different chat in Unassigned.
    for (const [id,entry] of Object.entries(data.chats)) {
      const scope = entry.folder && data.folders[entry.folder]?.projectId
      if (scope && (moved.has(id) ? scope !== moved.get(id) : projects.has(scope))) delete entry.folder
    }
    for (const folder of Object.values(data.folders)) {
      if (folder.projectId && projects.has(folder.projectId)) folder.projectId = unassigned
    }
    db.prepare('UPDATE workspace SET organizer=?').run(JSON.stringify(data))
    removeProjectMemory(db,projects)
    const ids = JSON.stringify([...projects])
    db.prepare('DELETE FROM import_groups WHERE projectId IN (SELECT value FROM json_each(?))').run(ids)
    db.prepare('DELETE FROM disclosures WHERE projectId IN (SELECT value FROM json_each(?))').run(ids)
    db.prepare('DELETE FROM tool_policy WHERE projectId IN (SELECT value FROM json_each(?))').run(ids)
    db.prepare("DELETE FROM tool_registry WHERE json_extract(data,'$.projectId') IN (SELECT value FROM json_each(?))").run(ids)
    db.prepare('UPDATE hub_clients SET enabled=0,projectId=NULL,revision=revision+1 WHERE projectId IN (SELECT value FROM json_each(?))').run(ids)
    db.prepare('DELETE FROM projects WHERE id IN (SELECT value FROM json_each(?))').run(ids)
    // A reader elsewhere may have lost a shared source.
    db.exec('UPDATE projects SET revision=revision+1')
  }
  bump(id:string) {
    this.db.prepare('UPDATE projects SET revision=revision+1 WHERE id=?').run(id)
  }
  rebuild() { return this.transaction(() => prepareSearch(this.db,true)) }
  rebuildOnline() { return rebuildOnline(this.db,this.transaction) }
  search(input:SearchInput,scope:ReadScope = { projectId:input.projectId,personal:true },editor=false) {
    return search(this.db,scope,input,false,editor)
  }
  source(scope:ReadScope,source:Citation) { return resolveSource(this.db,scope,source) }

  memory(edit:MemoryEdit):Memory|null {
    check(memoryEdit.safeParse(edit).success)
    const db = this.db
    return this.transaction(() => {
      const { conversationId:chat } = edit
      const { projectId } = ownership(db,chat)
      requireAccess(db,{ projectId },chat)
      const id = edit.op === 'remember' ? randomUUID() : edit.id
      const revision = edit.op === 'remember' ? 1 : edit.revision+1
      const retained:Citation[]=[]
      if (edit.op !== 'remember') {
        const old = db.prepare(`SELECT * FROM memory WHERE id=? AND revision=? AND conversationId=? AND projectId=?
          AND status IN ('accepted','review','proposal')`).get(id,edit.revision,chat,projectId)
        check(old && (!restricted(db,id)||edit.op==='forget' &&
          db.prepare("SELECT 1 FROM restricted_items WHERE id=? AND reason='movePending'").get(id)),'changed')
        db.prepare('UPDATE memory SET status=? WHERE id=? AND revision=?')
          .run(edit.op === 'forget' ? 'forgotten':'superseded',id,edit.revision)
        const sources:Citation[] = JSON.parse(String(old.sources))
        const suppressed=[id]
        for(const source of sources){
          if(db.prepare('SELECT 1 FROM conversations WHERE id=? AND projectId=?').get(source.conversationId,projectId))
            suppressed.push(source.id)
          else retained.push(source)
        }
        revokeMemory(db,suppressed)
        revokeSources(db,suppressed)
        if (edit.op === 'forget') {
          for (const key of suppressed) db.prepare('INSERT OR IGNORE INTO forgotten VALUES (?)').run(key)
          db.prepare("UPDATE memory SET status='forgotten',text='',sources='[]' WHERE id=?").run(id)
          db.prepare('UPDATE projects SET revision=revision+1').run()
          return null
        }
        db.prepare('DELETE FROM memory_move_items WHERE id=?').run(id)
        db.prepare('DELETE FROM dependent_sources WHERE id=?').run(id)
        db.prepare('DELETE FROM forgotten WHERE id=?').run(id)
      }
      const sources=[...retained]
      for (const source of edit.sources) {
        if(retained.some(s=>s.id===source.id && s.revision===source.revision && s.conversationId===source.conversationId &&
          s.kind===source.kind && s.start===source.start && s.end===source.end))continue
        sources.push(source)
        check(source.id !== id && (source.conversationId === chat || projectId !== unassigned),'restricted')
        resolveSource(db,{ projectId,personal:true },source)
      }
      check(sources.length<=64 && (!retained.length || edit.scope==='project'),'restricted')
      const status = edit.accepted && !['proposal','unresolved'].includes(edit.kind) ? 'accepted' : 'proposal'
      const now = Date.now()
      db.prepare('INSERT INTO memory VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(id,revision,projectId,chat,'Owner',edit.scope,
        edit.kind,edit.text,JSON.stringify(sources),now,status,revision === 1 ? null:revision-1)
      recordSources(db,chat,id,sources)
      if (edit.scope === 'personal' || edit.op === 'correct') db.prepare('UPDATE projects SET revision=revision+1').run()
      else this.bump(projectId)
      return this.visibleMemory(db.prepare('SELECT * FROM memory WHERE id=? AND revision=?').get(id,revision)!,projectId)
    })
  }

  // Resolve the entire project Trash from persisted filing, independent of the
  // sidebar's search, pagination and selection. Bind consent to this exact set.
  private impact(scope:RemovalScope,id:string) {
    const db = this.db
    const data:Organizer = JSON.parse(String(db.prepare('SELECT organizer FROM workspace').get()!.organizer))
    if (scope==='trash') check(db.prepare('SELECT 1 FROM projects WHERE id=?').get(id),'project')
    const candidates = scope==='chat' ? [id] : Object.keys(data.chats).filter(key => data.chats[key]?.state==='trash')
    const rows = db.prepare(`SELECT id,title,epoch,projectId,updatedAt,source,
      (SELECT count(*) FROM messages WHERE conversationId=c.id) AS messages,
      (SELECT count(*) FROM card_revisions WHERE conversationId=c.id) AS revisions
      FROM conversations c WHERE id IN (SELECT value FROM json_each(?)) AND (?='chat' OR projectId=?) ORDER BY id`)
      .all(JSON.stringify(candidates),scope,id)
    if (scope==='chat') check(rows.length,'history')
    const ids = rows.map(row => String(row.id))
    const list = JSON.stringify(ids)
    const dependent = db.prepare(`WITH targets AS (SELECT value FROM json_each(?))
      SELECT DISTINCT id FROM dependent_sources
      WHERE sourceChat IN targets AND conversationId NOT IN targets ORDER BY id`).all(list)
    const digest = fingerprint([rows,dependent,scope==='chat' ? data.chats[id]?.state ?? '' : 'trash'])
    const counts = { messages:rows.reduce((sum,row) => sum+Number(row.messages),0),
      revisions:rows.reduce((sum,row) => sum+Number(row.revisions),0),dependent:dependent.length }
    return { data,rows,ids,list,digest,counts }
  }
  private preview(scope:RemovalScope,id:string) {
    const { rows,ids,digest,counts,data } = this.impact(scope,id)
    const stamp = randomUUID()
    if (this.deletes.size >= 16) this.deletes.delete(this.deletes.keys().next().value!)
    this.deletes.set(stamp,{ scope,id,at:Date.now(),digest })
    return { rows,ids,stamp,counts,data }
  }
  previewRemoval(id:string):Removal {
    const { rows,stamp,counts,data } = this.preview('chat',id)
    const row = rows[0]!
    return { id,title:String(row.title),projectId:String(row.projectId),inTrash:data.chats[id]?.state==='trash',stamp,...counts }
  }
  previewTrash(projectId:string):TrashRemoval {
    const { ids,stamp,counts } = this.preview('trash',projectId)
    return { projectId,ids,stamp,...counts }
  }
  remove(id:string,stamp:string,confirmed:true) {
    this.erase('chat',id,stamp,confirmed)
  }
  emptyTrash(projectId:string,stamp:string,confirmed:true) {
    return this.erase('trash',projectId,stamp,confirmed)
  }
  private erase(scope:RemovalScope,id:string,stamp:string,confirmed:true) {
    const pending = this.deletes.get(stamp)
    this.deletes.delete(stamp)
    check(pending?.scope===scope && pending.id===id && confirmed===true && Date.now()-pending.at < 300000,'consent')
    const db = this.db
    return this.transaction(() => {
      const { data,rows,ids,list,digest } = this.impact(scope,id)
      check(pending.digest===digest,'changed')
      if (!ids.length) return ids
      check(!db.prepare(`SELECT 1 FROM attempts WHERE conversationId IN (SELECT value FROM json_each(?))
        AND status IN ('pending','streaming')`).get(list),'busy')
      const mark = db.prepare('INSERT OR REPLACE INTO erased_sources VALUES (?,?)')
      for (const { source } of rows) if (source) mark.run(fingerprint(source),Date.now())
      const removed = new Set(ids)
      revokeProjections(db,ids,'delete')
      const affected = revokeLinks(db,ids,'deleted')
      revokeSources(db,affected.map(row=>row.id))
      for (const row of affected) {
        if (removed.has(row.chat)) continue
        db.prepare('DELETE FROM debate_runs WHERE cardId=?').run(row.id)
        db.prepare('DELETE FROM effective_inputs WHERE attemptId IN (SELECT attemptId FROM attempts WHERE answerId=?)').run(row.id)
        db.prepare("UPDATE memory SET status='forgotten',text='',sources='[]' WHERE id=?").run(row.id)
        // Keep the immutable identifiers for provenance. Do not leave
        // source text behind in historical card versions or originals.
        db.prepare(`UPDATE card_revisions SET data=json_object('id',cardId,'revision',revision,'kind',json_extract(data,'$.kind'),
          'createdAt',createdAt,'updatedAt',createdAt,'unavailable',json('true'),'title','Source removed',
          'body','','author','Owner','sources',json('[]')) WHERE cardId=?`).run(row.id)
      }
      for (const key of ids) delete data.chats[key]
      db.prepare(`UPDATE workspace SET organizer=?,
        currentId=CASE WHEN currentId IN (SELECT value FROM json_each(?)) THEN NULL ELSE currentId END`)
        .run(JSON.stringify(data),list)
      db.prepare('UPDATE conversations SET selectedId=NULL WHERE id IN (SELECT value FROM json_each(?))').run(list)
      for (const table of ['views','restricted_items','search_items','import_receipts','imported_nodes','attempts','messages']) {
        db.prepare('DELETE FROM '+table+' WHERE conversationId IN (SELECT value FROM json_each(?))').run(list)
      }
      db.prepare(`WITH targets AS (SELECT value FROM json_each(?))
        DELETE FROM dependent_sources WHERE conversationId IN targets OR sourceChat IN targets`).run(list)
      db.prepare('DELETE FROM conversations WHERE id IN (SELECT value FROM json_each(?))').run(list)
      db.prepare('UPDATE projects SET revision=revision+1').run()
      return ids
    })
  }
}
