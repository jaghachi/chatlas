import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Role } from '../../core/contracts'
import { unassigned } from '../../core/library'
import type { ImportOptions, ImportPreview, ImportReport } from '../../core/archives'
import { check } from '../../core/errors'
import { object } from '../guards'
import { fingerprint } from './library'

const clean = (value:unknown) => typeof value === 'string' ? value.replaceAll('\0','').toWellFormed() : ''
const time = (v:unknown) => typeof v === 'number' && v > 0 && v < 1e11 ? Math.round(v*1000) : 0
const keyFor = (s:string) => s.length <= 512 ? s : 'long-'+fingerprint(s)
type Candidate = { key:string; parent:string; role?:Role; text:string; model:string; at:number; updated:number;
  structural?:true; reason?:string; uncertain?:true; fingerprint:string }
export type Collection = { key:string; title:string; at:number; updated:number; project:string; archived:boolean;
  selected:string; nodes:Map<string,Candidate>; conflicts:Candidate[]; uncertain:boolean }
type Parent = { id:string; key:string; role:Role }
type Incoming = Candidate & { id:string; parentId:string|null; role:Role }
export type Plan = {
  chat:Omit<Collection,'nodes'|'conflicts'>; source:string; namespace:string; existing:boolean; id:string; ordinal:number; nodes:Incoming[];
  rejected:Candidate[]; map:Map<string,string>; selected:string|null; blocked:boolean; restore:boolean; projectId:string
}

// Retain only visible, ordinary text. Hidden/system/tool content and attachment
// payloads are discarded at the boundary, including from the review archive.
function candidate(key:string,raw:unknown,defaultModel:string):Candidate {
  const node = object(raw) ? raw : {}
  const parent = keyFor(clean(node.parent))
  const msg = object(node.message) ? node.message : null
  const meta = msg && object(msg.metadata) ? msg.metadata : {}
  const content = msg && object(msg.content) ? msg.content : {}
  const author = msg && object(msg.author) ? msg.author.role : null
  const role = author === 'user' || author === 'assistant' ? author : undefined
  const visible = role && msg && !meta.is_visually_hidden_from_conversation && !meta.is_hidden &&
    (!msg.recipient || msg.recipient === 'all') && (!msg.channel || msg.channel === 'final') &&
    !meta.reasoning_status && ['text','multimodal_text',undefined].includes(content.content_type as string)
  const parts = visible && Array.isArray(content.parts) ? content.parts : []
  const text = parts.map(clean).filter(Boolean).join('\n')
  const at = time(msg?.create_time)
  const model = role === 'assistant' && visible ? (clean(meta.model_slug) || defaultModel || 'ChatGPT').slice(0,512) : ''
  const structural = object(raw) && node.message == null && Object.hasOwn(node,'parent') && (node.parent === null || !!parent)
  const reason = !object(raw) || !Object.hasOwn(node,'parent') || (node.parent !== null && !parent) ? 'Unknown parent' :
    structural ? undefined : !visible ? 'Unsupported or hidden content' :
    !text.trim() ? 'Missing visible text' : text.length > 200000 ? 'Text exceeds the message limit' : undefined
  return { key,parent,role,text:text.slice(0,200000).toWellFormed(),at,model,updated:time(msg?.update_time),
    ...(structural && { structural:true }),reason,
    fingerprint:fingerprint([parent,role,text.normalize('NFC').replaceAll('\r\n','\n'),model,reason]) }
}

type Collections = { get(key:string):Collection|undefined; set(key:string,chat:Collection):void }
export function collect(rows:unknown[],chats:Collections,offset = 0) {
  let invalid = 0
  for (const [i,row] of rows.entries()) {
    if (!object(row) || !object(row.mapping)) { invalid++; continue }
    const title = clean(row.title).trim().slice(0,256).toWellFormed() || 'Imported conversation'
    const source = clean(row.conversation_id) || clean(row.id)
    const at = time(row.create_time)
    const key = keyFor(source || 'anonymous-'+fingerprint([title,at,Object.keys(row.mapping).sort(),i+offset]))
    let chat = chats.get(key)
    if (!chat) {
      chat = { key,title,at,updated:time(row.update_time),project:(clean(row.project_name) || clean(row.project_id) ||
        clean(row.gizmo_id)).slice(0,256),archived:row.is_archived === true,selected:keyFor(clean(row.current_node)),
        nodes:new Map(),conflicts:[],uncertain:!source }
    }
    if (time(row.update_time) > chat.updated) {
      chat.updated = time(row.update_time)
      chat.selected = keyFor(clean(row.current_node)) || chat.selected
    }
    for (const [raw,node] of Object.entries(row.mapping)) {
      const key = keyFor(raw || 'missing-'+fingerprint([node,chat.nodes.size]))
      const incoming = candidate(key,node,clean(row.default_model_slug))
      if (!raw) { incoming.uncertain = true; incoming.reason = 'Unverified message identity' }
      const old = chat.nodes.get(key)
      if (!old) chat.nodes.set(key,incoming)
      else if (old.fingerprint !== incoming.fingerprint) {
        chat.conflicts.push({ ...incoming,reason:'Conflicting shard' })
        old.reason = 'Conflicting shard'
      }
      check(chat.nodes.size <= 50000 && chat.conflicts.length <= 10000,'importFailed')
    }
    chats.set(key,chat)
  }
  return invalid
}

export function emptyPreview(stamp:string,batch:string):ImportPreview {
  return { stamp,batch,conversations:0,fresh:0,duplicate:0,changed:0,unsupported:0,uncertain:0,blocked:0,
    legacy:0,portable:false,sample:[] }
}
export function planChat(db:DatabaseSync,chat:Collection,options:ImportOptions,preview:ImportPreview,format = 'chatgpt'):Plan {
  const namespace = format === 'legacy' ? 'legacy' : format + '-' + fingerprint(options.alias.trim().normalize('NFKC'))
  const raw = db.prepare(`SELECT id FROM conversations c WHERE source=? AND NOT EXISTS (
    SELECT 1 FROM import_meta i JOIN messages m ON m.id=i.messageId WHERE m.conversationId=c.id AND i.namespace!='legacy')`).get(chat.key)
  if (raw && format === 'chatgpt') preview.legacy++
  const source = format === 'legacy' || (raw && options.linkLegacy && format === 'chatgpt') ? chat.key :
    'v2.' + fingerprint([namespace,chat.key])
  const prior = db.prepare('SELECT id,nextOrdinal,projectId FROM conversations WHERE source=?').get(source)
  const id = prior ? String(prior.id) : randomUUID()
  const deleted = db.prepare('SELECT 1 FROM erased_sources WHERE fingerprint=?').get(fingerprint(source))
  const blocked = !!((deleted && !options.restore) || (prior && prior.projectId !== options.projectId))
  const { nodes,conflicts,...header } = chat
  const result:Plan = { chat:header,source,namespace,existing:!!prior,id,ordinal:Number(prior?.nextOrdinal ?? 1),nodes:[],
    rejected:[],map:new Map(),selected:null,blocked,restore:options.restore,projectId:options.projectId }
  preview.conversations++
  if (blocked) { preview.blocked++; return result }
  if (chat.uncertain) preview.uncertain++
  const known = new Map<string,{ id:string; role:Role; fingerprint:string; parentId:string|null; text:string }>()
  if (prior) for (const row of db.prepare(`SELECT n.source,n.messageId,m.role,m.parentId,m.text,i.fingerprint FROM imported_nodes n
    JOIN messages m ON m.id=n.messageId LEFT JOIN import_meta i ON i.messageId=m.id WHERE n.conversationId=?`).all(id)) {
    known.set(String(row.source),{ id:String(row.messageId),role:row.role as Role,fingerprint:String(row.fingerprint ?? ''),
      text:String(row.text),parentId:row.parentId ? String(row.parentId) : null })
    result.map.set(String(row.source),String(row.messageId))
  }
  const archived = new Set(db.prepare('SELECT source,fingerprint FROM import_archive WHERE conversationId=?')
    .all(id).map(r => JSON.stringify([r.source,r.fingerprint])))
  function reject(node:Candidate,reason:string) {
    const key = JSON.stringify([node.key,node.fingerprint])
    if (archived.has(key)) { preview.duplicate++; return }
    archived.add(key)
    result.rejected.push({ ...node,reason })
    if (reason === 'Changed source' || reason === 'Conflicting shard') preview.changed++
    else preview.unsupported++
    if (node.uncertain || reason === 'Cycle or orphan' || reason === 'Unverified parent' || reason === 'Repeated role') preview.uncertain++
  }
  const children = new Map<string,Candidate[]>()
  const queue:{ node:Candidate; parent:Parent|null; failed:boolean }[] = []
  for (const node of nodes.values()) {
    const old = known.get(node.parent)
    if (!node.parent || (!nodes.has(node.parent) && old)) {
      queue.push({ node,parent:old ? { ...old,key:node.parent } : null,failed:false })
    } else {
      const list = children.get(node.parent) ?? []
      list.push(node)
      children.set(node.parent,list)
    }
  }
  let last:string|null = null
  const seen = new Set<string>()
  for (const entry of queue) {
    const { node } = entry
    if (seen.has(node.key)) continue
    seen.add(node.key)
    let { parent,failed } = entry
    const prior = known.get(node.key)
    let reason = failed ? 'Unverified parent' : node.reason
    if (!reason && !node.structural) {
      if (!node.role || (!parent && node.role !== 'user')) reason = 'Unverified parent'
      else if (parent?.role === node.role) reason = 'Repeated role'
      else if (prior && (prior.parentId !== (parent?.id ?? null) || prior.role !== node.role ||
        (prior.fingerprint ? prior.fingerprint !== node.fingerprint : prior.text !== node.text))) reason = 'Changed source'
      else {
        const messageId = prior?.id ?? randomUUID()
        if (prior) preview.duplicate++
        else {
          result.nodes.push({ ...node,role:node.role,parentId:parent?.id ?? null,id:messageId })
          result.map.set(node.key,messageId)
          preview.fresh++
        }
        last = messageId
        parent = { id:messageId,key:node.key,role:node.role }
      }
    }
    if (reason) { reject(node,reason); failed = true }
    if (chat.selected === node.key && !failed) result.selected = parent?.id ?? null
    for (const child of children.get(node.key) ?? []) queue.push({ node:child,parent,failed })
  }
  for (const node of nodes.values()) if (!seen.has(node.key)) reject(node,'Cycle or orphan')
  for (const conflict of conflicts) reject(conflict,'Conflicting shard')
  result.selected ??= last
  if (preview.sample.length < 3) {
    const visible = result.nodes.slice(0,8)
    preview.sample.push({ title:chat.title,items:[...visible.map(n => ({ role:n.role,
      parent:n.parentId ? visible.findIndex(p => p.id===n.parentId) + 1 || null : null,text:n.text.slice(0,140) })),
      ...result.rejected.slice(0,3).map(n => ({ role:n.role ?? 'Other',text:n.text.slice(0,120),parent:null,reason:n.reason }))] })
  }
  return result
}

export function applyPlan(db:DatabaseSync,plan:Plan,allowEmpty = false):ImportReport {
  const { id,chat,source,existing,nodes,rejected,selected,projectId } = plan
  const result = { added:0,updated:0,skipped:0,omitted:rejected.length }
  if (plan.blocked || (!nodes.length && !rejected.length && (!allowEmpty || existing))) { result.skipped++; return result }
  const current = db.prepare('SELECT id,nextOrdinal,projectId FROM conversations WHERE source=?').get(source)
  check(existing ? current?.id === id && current.nextOrdinal === plan.ordinal && current.projectId === projectId : !current,'staleImport')
  if (plan.restore) db.prepare('DELETE FROM erased_sources WHERE fingerprint=?').run(fingerprint(source))
  else check(!db.prepare('SELECT 1 FROM erased_sources WHERE fingerprint=?').get(fingerprint(source)),'staleImport')
  const now = Date.now(),at = chat.at || now
  if (!existing) db.prepare(`INSERT INTO conversations(id,title,createdAt,updatedAt,source,importedArchive,importedProject,classified,projectId)
    VALUES (?,?,?,?,?,?,?,0,?)`).run(id,chat.title,at,chat.updated || at,source,Number(chat.archived),chat.project || null,projectId)
  const insert = db.prepare("INSERT INTO messages VALUES (?,?,?,?,?,?,'completed',?,?)")
  const link = db.prepare('INSERT INTO imported_nodes VALUES (?,?,?,?)')
  const meta = db.prepare('INSERT INTO import_meta VALUES (?,?,?,?,?)')
  let order = plan.ordinal
  const external = plan.namespace.startsWith('chatgpt-') && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(chat.key)
    ? 'https://chatgpt.com/c/' + chat.key : null
  for (const node of nodes) {
    const instant = node.at || at
    insert.run(node.id,id,node.parentId,node.role,node.text,order++,instant,node.updated || instant)
    link.run(id,node.key,node.id,node.role === 'assistant' ? node.model || 'Imported' : null)
    meta.run(node.id,Number(!node.at),node.fingerprint,plan.namespace,external)
  }
  const put = db.prepare('INSERT OR IGNORE INTO import_archive VALUES (?,?,?,?,?,?,?,?)')
  for (const n of rejected) put.run(randomUUID(),id,n.key,n.fingerprint,n.reason!,n.role ?? 'unknown',n.text,n.at || at)
  db.prepare('UPDATE conversations SET nextOrdinal=?,selectedId=coalesce(selectedId,?),updatedAt=max(updatedAt,?) WHERE id=?')
    .run(order,selected,chat.updated || at,id)
  if (existing) result.updated++
  else result.added++
  return result
}

// Compatibility for already-authorized internal callers. The renderer uses
// the same normalization and commit functions through the preview service.
export function importBatch(db:DatabaseSync,rows:unknown[]) {
  const chats = new Map<string,Collection>()
  const invalid = collect(rows,chats)
  const report:ImportReport = { added:0,updated:0,skipped:invalid,omitted:0 }
  const options = { projectId:unassigned,alias:'legacy',restore:false,linkLegacy:false }
  for (const chat of chats.values()) {
    const result = applyPlan(db,planChat(db,chat,options,emptyPreview('',''),'legacy'))
    for (const key of Object.keys(report) as (keyof ImportReport)[]) report[key] += result[key]
  }
  return report
}
