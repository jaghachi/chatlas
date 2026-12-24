import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { check } from '../../core/errors'
import { memoryEdit, projectEdit, unassigned, type Citation, type LibraryInfo, type Memory, type MemoryEdit, type MemoryMapInfo,
  type Project, type ProjectEdit, type ReadScope, type Removal, type SearchInput } from '../../core/library'
import type { Organizer } from '../../core/contracts'
import { prepareSearch } from './librarySchema'
import { rebuildOnline } from './rebuild'
import { ftsEnabled, resolveSource, search } from './search'
import { ownership, recordSources, requireAccess, restricted, revokeLinks, revokeMemory } from './policy'

export type Transaction = <T>(run:()=>T) => T
export const fingerprint = (s:unknown) => createHash('sha256').update(JSON.stringify(s)).digest('hex')
export function memoryRow(row:Record<string,unknown>):Memory {
  const { previous,sources,...fields } = row
  return { ...fields, sources:JSON.parse(String(sources)), ...(typeof previous === 'number' && { previous }) } as Memory
}
export class Library {
  private deletes = new Map<string,{ id:string; at:number; digest:string }>()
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
  info(chat:string):LibraryInfo {
    const { projectId:active } = ownership(this.db,chat)
    const memories = this.db.prepare(`SELECT * FROM memory WHERE (projectId=? OR scope='personal')
      AND status IN ('accepted','proposal','review') AND id NOT IN (SELECT id FROM restricted_items)
      ORDER BY effectiveAt DESC,id LIMIT 500`).all(active).map(memoryRow)
    const unsupported = Number(this.db.prepare('SELECT count(*) AS n FROM import_archive WHERE conversationId=?').get(chat)!.n)
    return { projects:this.projects(),active,memories,engine:ftsEnabled(this.db) ? 'fts5':'literal',unsupported }
  }

  memoryMap(chat:string):MemoryMapInfo {
    const { projectId } = ownership(this.db,chat)
    const project = this.projects().find(p => p.id===projectId)!
    const onlyChat = projectId===unassigned ? chat : null
    const active = `coalesce(json_extract(w.organizer,'$.chats."'||c.id||'".state'),
      CASE WHEN c.importedArchive THEN 'archive' ELSE '' END)=''`
    const chats = this.db.prepare(`SELECT c.id,c.title,
      CASE WHEN c.mainId NOT IN (SELECT id FROM restricted_items) THEN c.mainId END AS mainId,
      substr(s.body,1,180) AS mainText
      FROM conversations c CROSS JOIN workspace w LEFT JOIN search_items s
        ON s.id=c.mainId AND s.conversationId=c.id AND s.kind='message' AND c.classified=1
        AND s.id NOT IN (SELECT id FROM forgotten) AND s.id NOT IN (SELECT id FROM restricted_items)
      WHERE c.projectId=? AND (? IS NULL OR c.id=?) AND ${active}
      ORDER BY c.updatedAt DESC,c.id`).all(projectId,onlyChat,onlyChat).map(c => ({
        id:String(c.id),title:String(c.title),mainId:c.mainId ? String(c.mainId) : null,
        ...(c.mainText && !onlyChat ? {mainText:String(c.mainText)} : {})
      }))
    const visible = new Set(chats.map(c => c.id))
    const limit = 1000
    const rows = this.db.prepare(`SELECT m.* FROM memory m
      JOIN conversations c ON c.id=m.conversationId AND c.projectId=m.projectId CROSS JOIN workspace w
      WHERE ${active} AND (? IS NULL OR c.id=?)
        AND m.id NOT IN (SELECT id FROM restricted_items) AND m.id NOT IN (SELECT id FROM forgotten)
        AND ((m.projectId=? AND m.scope='project' AND m.status IN ('accepted','proposal','review'))
          OR (?=1 AND m.scope='personal' AND m.status='accepted'))
      ORDER BY (m.status='accepted') DESC,m.effectiveAt DESC,m.id LIMIT ?`)
      .all(onlyChat,onlyChat,projectId,Number(!onlyChat && project.personal),limit+1)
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
        this.bump(projectId)
        return projectId
      }
      const { projectId } = edit
      check(db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId),'project')
      if (edit.op === 'settings') {
        check(projectId !== unassigned,'project')
        db.prepare('UPDATE projects SET recall=?,personal=? WHERE id=?').run(+edit.recall,+edit.personal,projectId)
      } else {
        const chats = [...new Set(edit.chats)].filter(id => ownership(db,id).projectId !== projectId)
        if (!chats.length) return projectId
        revokeLinks(db,chats,'moved')
        for (const chat of chats) {
          check(!db.prepare("SELECT 1 FROM attempts WHERE conversationId=? AND status IN ('pending','streaming')").get(chat),'busy')
          this.bump(ownership(db,chat).projectId)
          db.prepare('UPDATE conversations SET projectId=?,epoch=epoch+1 WHERE id=?').run(projectId,chat)
          db.prepare("UPDATE memory SET status='review',projectId=? WHERE conversationId=? AND status IN ('accepted','proposal','review')")
            .run(projectId,chat)
        }
      }
      this.bump(projectId)
      return projectId
    })
  }
  bump(id:string) {
    this.db.prepare('UPDATE projects SET revision=revision+1 WHERE id=?').run(id)
  }
  rebuild() { return this.transaction(() => prepareSearch(this.db,true)) }
  rebuildOnline() { return rebuildOnline(this.db,this.transaction) }
  search(input:SearchInput,scope:ReadScope = { projectId:input.projectId,personal:true }) {
    return search(this.db,scope,input)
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
      if (edit.op !== 'remember') {
        const old = db.prepare(`SELECT * FROM memory WHERE id=? AND revision=? AND conversationId=? AND projectId=?
          AND status IN ('accepted','review','proposal')`).get(id,edit.revision,chat,projectId)
        check(old && !restricted(db,id),'changed')
        db.prepare('UPDATE memory SET status=? WHERE id=? AND revision=?')
          .run(edit.op === 'forget' ? 'forgotten':'superseded',id,edit.revision)
        const sources:Citation[] = JSON.parse(String(old.sources))
        const suppressed = [id,...sources.map(ref => ref.id)]
        revokeMemory(db,suppressed)
        if (edit.op === 'forget') {
          for (const key of suppressed) db.prepare('INSERT OR IGNORE INTO forgotten VALUES (?)').run(key)
          db.prepare("UPDATE memory SET status='forgotten',text='',sources='[]' WHERE id=?").run(id)
          db.prepare('UPDATE projects SET revision=revision+1').run()
          return null
        }
        db.prepare('DELETE FROM dependent_sources WHERE id=?').run(id)
        db.prepare('DELETE FROM forgotten WHERE id=?').run(id)
      }
      for (const source of edit.sources) {
        check(source.id !== id && (source.conversationId === chat || projectId !== unassigned),'restricted')
        resolveSource(db,{ projectId,personal:true },source)
      }
      const status = edit.accepted && !['proposal','unresolved'].includes(edit.kind) ? 'accepted' : 'proposal'
      const now = Date.now()
      db.prepare('INSERT INTO memory VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(id,revision,projectId,chat,'Owner',edit.scope,
        edit.kind,edit.text,JSON.stringify(edit.sources),now,status,revision === 1 ? null:revision-1)
      recordSources(db,chat,id,edit.sources)
      if (edit.scope === 'personal' || edit.op === 'correct') db.prepare('UPDATE projects SET revision=revision+1').run()
      else this.bump(projectId)
      return memoryRow(db.prepare('SELECT * FROM memory WHERE id=? AND revision=?').get(id,revision)!)
    })
  }

  private impact(id:string) {
    const row = this.db.prepare(`SELECT id,title,epoch,projectId,updatedAt,
      (SELECT count(*) FROM messages WHERE conversationId=c.id) AS messages,
      (SELECT count(*) FROM card_revisions WHERE conversationId=c.id) AS revisions,
      (SELECT count(DISTINCT d.id) FROM dependent_sources d WHERE d.sourceChat=c.id AND d.conversationId!=c.id) AS dependent
      FROM conversations c WHERE id=?`).get(id)
    check(row,'history')
    return row
  }
  previewRemoval(id:string):Removal {
    const row = this.impact(id)
    const stamp = randomUUID()
    if (this.deletes.size >= 16) this.deletes.delete(this.deletes.keys().next().value!)
    this.deletes.set(stamp,{ id,at:Date.now(),digest:fingerprint(row) })
    return { id,title:String(row.title),messages:Number(row.messages),revisions:Number(row.revisions),dependent:Number(row.dependent),stamp }
  }
  remove(id:string,stamp:string,confirmed:true) {
    const pending = this.deletes.get(stamp)
    this.deletes.delete(stamp)
    check(pending?.id === id && confirmed && Date.now()-pending.at < 300000,'consent')
    const db = this.db
    this.transaction(() => {
      check(pending.digest === fingerprint(this.impact(id)),'changed')
      check(!db.prepare("SELECT 1 FROM attempts WHERE conversationId=? AND status IN ('pending','streaming')").get(id),'busy')
      const source = db.prepare('SELECT source FROM conversations WHERE id=?').get(id)?.source
      if (source) db.prepare('INSERT OR REPLACE INTO erased_sources VALUES (?,?)').run(fingerprint(source),Date.now())
      const affected = revokeLinks(db,[id],'deleted')
      for (const row of affected) {
        if (row.chat === id) continue
        db.prepare('DELETE FROM debate_runs WHERE cardId=?').run(row.id)
        db.prepare('DELETE FROM effective_inputs WHERE attemptId IN (SELECT attemptId FROM attempts WHERE answerId=?)').run(row.id)
        db.prepare("UPDATE memory SET status='forgotten',text='',sources='[]' WHERE id=?").run(row.id)
        // Keep the immutable identifiers for provenance. Do not leave
        // source text behind in historical card versions or originals.
        db.prepare(`UPDATE card_revisions SET data=json_object('id',cardId,'revision',revision,'kind',json_extract(data,'$.kind'),
          'createdAt',createdAt,'updatedAt',createdAt,'unavailable',json('true'),'title','Source removed',
          'body','','author','Owner','sources',json('[]')) WHERE cardId=?`).run(row.id)
      }
      const data:Organizer = JSON.parse(String(db.prepare('SELECT organizer FROM workspace').get()!.organizer))
      delete data.chats[id]
      db.prepare('UPDATE workspace SET organizer=?,currentId=CASE WHEN currentId=? THEN NULL ELSE currentId END')
        .run(JSON.stringify(data),id)
      db.prepare('UPDATE conversations SET selectedId=NULL WHERE id=?').run(id)
      for (const table of ['views','search_items','import_receipts','imported_nodes','attempts','messages','restricted_items']) {
        db.prepare('DELETE FROM '+table+' WHERE conversationId=?').run(id)
      }
      db.prepare('DELETE FROM dependent_sources WHERE conversationId=? OR sourceChat=?').run(id,id)
      db.prepare('DELETE FROM conversations WHERE id=?').run(id)
      db.prepare('UPDATE projects SET revision=revision+1').run()
    })
  }
}
