import { portableResult,type ResultMeta } from '../../core/results'
import { decode,filename } from '../../core/resultBuffer'
import { persistResults,fileData } from './results'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { check } from '../../core/errors'
import { bodyText, dependencyOrder, frameGeometry, geometry, landmark, linkBody, materialKind, revisionNo, sourceRef, titleText, uid,
  type GraphHead, type CardRevision } from '../../core/graph'
import { contextDependencies } from '../../core/frameLinks'
import { citation, memoryKind } from '../../core/library'
import type { ExportOptions } from '../../core/archives'
import type { View } from '../../core/contracts'
import { validate } from '../ipc/validate'
import { dependencies } from './memoryLineage'
import { fingerprint, memoryRow } from './library'
import { recordSources, requireAccess } from './policy'
import type { SQLiteStore } from './index'
import type { Plan } from './import'
import { fileAccess,readChunks } from './importFiles'
import { displayFilename } from './sourceMedia'
import { portableBudget,portableFile,restoreFiles,validateFile } from './portableFiles'

const payload = z.string().max(2_000_000).refine(s => s.isWellFormed() && !s.includes('\0'))
const card = z.strictObject({
  id:uid,revision:z.int().positive(),kind:materialKind,previous:z.int().positive().optional(),
  title:titleText,body:payload,createdAt:revisionNo,updatedAt:revisionNo,sources:z.array(sourceRef).max(10000),
  anchor:z.strictObject({source:sourceRef,page:z.int().min(1).max(200),start:revisionNo,end:revisionNo}).optional(),
  asset:z.enum(['embedded','referenced','missing','excluded'])
})
const record = z.strictObject({
  key:uid,title:bodyText(256),createdAt:revisionNo,updatedAt:revisionNo,selected:uid.nullable(),
  folder:z.strictObject({id:uid,name:bodyText(100)}).optional(),
  archived:z.boolean().optional(),starred:z.boolean().optional(),pinned:revisionNo.optional(),
  messages:z.array(z.strictObject({ id:uid,parent:uid.nullable(),role:z.enum(['user','assistant']),
    text:z.string().refine(s=>s.isWellFormed()&&!s.includes('\0')),
    history:z.strictObject({provider:bodyText(120),speaker:bodyText(120),kind:z.enum(['text','transcripts','attachment']),
      files:z.array(portableFile)}).optional(),
    results:portableResult.optional(),at:revisionNo,edited:revisionNo,model:z.string().max(512),origin:z.enum(['import','local']) })).max(50000),
  view:z.custom<View>(v => typeof v === 'object' && !!v),
  materials:z.array(card).max(20000),
  cards:z.record(uid,z.strictObject({ revision:z.int().positive(),box:frameGeometry,archived:z.literal(true).optional(),
    members:z.array(uid).max(10000).optional(),collapsed:z.boolean().optional() })),
  links:z.array(linkBody.extend({ createdAt:revisionNo })).max(50000), labels:z.record(uid,landmark),
  hiddenMessages:z.array(uid).max(50000).optional(),
  memory:z.array(z.strictObject({ id:uid,revision:z.int().positive(),text:bodyText(8000),kind:memoryKind,
    sources:z.array(citation).max(64),effectiveAt:revisionNo })).max(10000)
})
const schema = z.strictObject({ format:z.literal('Chatlas'),version:z.union([z.literal(1),z.literal(2)]),namespace:uid,
  manifest:z.strictObject({ project:titleText, excluded:revisionNo,plaintext:z.literal(true) }),chats:z.array(record).min(1).max(10000) })
export type PortableChat = z.infer<typeof record>
export type Portable = z.infer<typeof schema>

const remap = <T>(data:Record<string,T>,id:(s:string)=>string) =>
  Object.fromEntries(Object.entries(data).map(([k,v]) => [id(k),v]))
function mapView(view:View,id:(s:string)=>string):View {
  return { ...view,collapsed:view.collapsed.map(id),positions:remap(view.positions,id),
    ...(view.pinned && { pinned:view.pinned.map(id) }),...(view.sizes && { sizes:remap(view.sizes,id) }),
    ...(view.draft && { draft:{ ...view.draft,parentId:view.draft.parentId && id(view.draft.parentId) } }) }
}
const key = (value:string) => {
  const h = fingerprint(['Chatlas archive v1',value])
  return [h.slice(0,8),h.slice(8,12),'4'+h.slice(13,16),'8'+h.slice(17,20),h.slice(20,32)].join('-')
}
// Do not include provider connections, attempts, routes, absolute file
// locations or saved secret fields. Preserve offsets when masking text.
function visible(s:string) {
  return s.replace(/(?:\b(?:sk-|sess-)[\w-]{8,}|\bBearer\s+[^\s]+|[A-Z]:[\\/][^\n\r\t]+|\/(?:home|Users|private|var\/folders)\/[^\n\r\t]+)/gi,
    match => '█'.repeat(match.length))
}

export function projectExport(store:SQLiteStore,options:ExportOptions) {
  const { projectId,chats } = options
  const project = store.library.projects().find(p => p.id === projectId)
  check(project && new Set(chats).size === chats.length,'project')
  const db = store.library.db
  const manifest = { project:visible(project.name),excluded:0,plaintext:true as const }
  const records:PortableChat[] = []
  const org=store.organizer()
  let budget=portableBudget
  function reserve(n:number) {
    budget-=n
    check(budget>=0,'portableSize')
  }
  for (const chat of chats) {
    requireAccess(db,{ projectId },chat)
    const { conversation,view,messages } = store.read(chat)
    const derived=new Set(db.prepare('SELECT DISTINCT id FROM dependent_sources WHERE conversationId=?').all(chat).map(r=>r.id))
    // Reading a dependency through a project grant cannot publish that
    // dependency through a portable archive after the grant is revoked.
    const portable=(id:string)=>!derived.has(id)||dependencies(db,[id]).every(d=>
      d.project===projectId&&!d.personal&&!d.connection&&!d.hidden&&!d.state)
    const allowed = new Set<string>()
    const selected:PortableChat['messages'] = []
    for (const m of messages) {
      if (m.restricted || !portable(m.id) || m.status !== 'completed' || (m.parentId && !allowed.has(m.parentId))) { manifest.excluded++; continue }
      allowed.add(m.id)
      reserve(Buffer.byteLength(m.text))
      if(options.materials)for(const f of m.results?.files??[])reserve(Math.ceil(f.size/3)*4)
      const history=m.imported?{
        provider:visible(m.sourceProvider||'Chatlas archive'),speaker:visible(m.sourceSpeaker||m.role),
        kind:m.contentKind==='text'||m.contentKind==='transcripts'||m.contentKind==='attachment'?m.contentKind:'text' as const,
        files:(m.attachments??[]).map(f=>{
          const include=options.materials&&f.state==='available'
          if(!options.materials&&f.state==='available')manifest.excluded++
          let data:string|undefined
          if(include) {
            reserve(Math.ceil(f.size/3)*4)
            const access=fileAccess(db,{id:f.id,messageId:m.id,conversationId:chat})
            data=Buffer.concat([...readChunks(db,access)]).toString('base64')
          }
          return {id:key(f.id),name:displayFilename(visible(f.name)),kind:f.kind,size:f.size,
            state:f.state==='available'&&!include?'skipped' as const:f.state,data}
        })
      }:undefined
      const results=m.results && {
        ...m.results,activity:m.results.activity.map(visible),attribution:m.results.attribution?.map(visible),
        sources:m.results.sources.filter(s=>!s.temporary && !s.expires && visible(s.url)===s.url)
          .map(s=>({...s,title:visible(s.title),origin:s.origin && visible(s.origin)})),
        files:options.materials?m.results.files.map(f=>({name:visible(f.name),mime:f.mime,origin:visible(f.origin),
          data:fileData(db,m.id,f).toString('base64'),size:f.size})):[]
      }
      if(m.results && !options.materials)manifest.excluded+=m.results.files.length
      selected.push({ ...(results && {results}),history,id:key(m.id),parent:m.parentId ? key(m.parentId) : null,role:m.role,text:visible(m.text),
        at:m.unknownTime ? 0 : m.createdAt,edited:m.updatedAt,model:visible(m.generation?.model ?? ''),origin:m.imported ? 'import':'local' })
    }
    const cleanView:View = { ...view,collapsed:view.collapsed.filter(id => allowed.has(id)),
      positions:Object.fromEntries(Object.entries(view.positions).filter(([id]) => allowed.has(id))) }
    if (view.sizes) cleanView.sizes = Object.fromEntries(Object.entries(view.sizes).filter(([id]) => allowed.has(id)))
    if (view.pinned) cleanView.pinned = view.pinned.filter(id => allowed.has(id))
    if (view.draft?.parentId && !allowed.has(view.draft.parentId)) delete cleanView.draft
    const row:PortableChat = { key:key(chat),title:visible(conversation.title.slice(0,256)),createdAt:conversation.createdAt,
      updatedAt:conversation.updatedAt,selected:conversation.selectedId && allowed.has(conversation.selectedId) ?
        key(conversation.selectedId):null,messages:selected,view:mapView(cleanView,key),
      materials:[],cards:{},links:[],labels:{},memory:[] }
    const filing=org.chats[chat]
    const folder=filing?.folder?org.folders[filing.folder]:undefined
    if(filing?.folder&&folder&&(!folder.projectId||folder.projectId===projectId))
      row.folder={id:key(filing.folder),name:visible(folder.name.trim().slice(0,100).toWellFormed()||'Imported folder')}
    if(filing?.favorite)row.starred=true
    if(filing?.pinned)row.pinned=filing.pinnedAt||conversation.updatedAt
    if(filing?.state==='archive'||(filing?.state===undefined&&conversation.importedArchive))row.archived=true
    const graph = store.graphState(chat)
    const hidden = graph.hiddenMessages?.filter(id => allowed.has(id)).map(key)
    if (hidden?.length) row.hiddenMessages = hidden
    const materials = graph.materials.filter(c => options.materials && !c.unavailable && !c.origin && !c.shared && portable(c.id) &&
      !c.debate && !['agent','reviewer','tool','debate'].includes(c.kind))
    manifest.excluded += graph.materials.length-materials.length
    for (const c of materials) allowed.add(c.id)
    if (options.materials) {
      const versions = db.prepare('SELECT data FROM card_revisions WHERE conversationId=? ORDER BY cardId,revision').iterate(chat)
      for (const value of versions) {
        const c:CardRevision = JSON.parse(String(value.data))
        if (!allowed.has(c.id) || c.unavailable || c.origin) continue
        reserve(Buffer.byteLength(c.body))
        const refs = c.sources.filter(ref => allowed.has(ref.id)).map(ref => ({ ...ref,id:key(ref.id) }))
        const anchor = c.anchor && allowed.has(c.anchor.source.id) ?
          { ...c.anchor,source:{ ...c.anchor.source,id:key(c.anchor.source.id) } } : undefined
        row.materials.push({ id:key(c.id),revision:c.revision,kind:c.kind,previous:c.previous,title:visible(c.title),body:visible(c.body),
          createdAt:c.createdAt,updatedAt:c.updatedAt,sources:refs,anchor,
          asset:c.anchor && !anchor ? 'missing' : c.kind === 'link' ? 'referenced' : 'embedded' })
      }
      for (const c of materials) {
        const view = graph.cards[c.id]!
        row.cards[key(c.id)] = { ...view,members:view.members?.filter(id => allowed.has(id)).map(key) }
      }
      for (const { id:_,source,target,...link } of graph.links) if (allowed.has(source) && allowed.has(target))
        row.links.push({ ...link,source:key(source),target:key(target) })
    }
    row.labels = remap(Object.fromEntries(Object.entries(graph.labels).filter(([id]) => allowed.has(id))),key)
    if (options.memory) for (const entry of db.prepare(`SELECT * FROM memory WHERE conversationId=? AND projectId=? AND
      status='accepted' AND scope='project' AND id NOT IN (SELECT id FROM restricted_items) ORDER BY id`).iterate(chat,projectId)) {
      const m = memoryRow(entry)
      if (!portable(m.id) || m.sources.some(s => s.conversationId !== chat || !allowed.has(s.id))) { manifest.excluded++; continue }
      row.memory.push({ id:key(m.id),revision:m.revision,text:visible(m.text),kind:m.kind,effectiveAt:m.effectiveAt,
        sources:m.sources.map(s => ({ ...s,conversationId:row.key,id:key(s.id) })) })
    }
    records.push(row)
  }
  const version=records.some(r=>r.folder||r.archived||r.starred||r.pinned||r.messages.some(m=>m.history))?2:1
  const result = validatePortable({format:'Chatlas',version,namespace:key(projectId),manifest,chats:records})
  const json = JSON.stringify(result)
  check(Buffer.byteLength(json) <= portableBudget,'portableSize')
  return { json,result,digest:fingerprint(json) }
}

export function validatePortable(value:unknown):Portable {
  const parsed = schema.safeParse(value)
  check(parsed.success,'importFailed')
  const ids = new Set<string>()
  function unique(id:string) { check(!ids.has(id),'importFailed'); ids.add(id) }
  for (const row of parsed.data.chats) {
    unique(row.key)
    if(parsed.data.version===1)check([row.folder,row.starred,row.pinned,row.archived].every(v=>v===undefined),'importFailed')
    const messages = new Map<string,string>()
    for (const m of row.messages) {
      unique(m.id)
      if(m.history) {
        check(parsed.data.version===2&&m.origin==='import','importFailed')
        check(m.history.kind==='attachment'?m.text===''&&m.history.files.length>0:!!m.text.trim(),'importFailed')
        for(const file of m.history.files){unique(file.id);validateFile(file)}
      } else check(bodyText().safeParse(m.text).success,'importFailed')
      if(m.results){
        check(m.role==='assistant' && m.results.files.reduce((n,f)=>n+f.size,0)<=24*1024*1024,'importFailed')
        for(const file of m.results.files)check(file.size===decode(file.data,file.mime).length &&
          filename(file.name,file.mime)===file.name,'importFailed')
      }
      check(m.parent ? messages.has(m.parent) && (m.history || messages.get(m.parent)!==m.role) : m.history || m.role==='user','importFailed')
      messages.set(m.id,m.role)
    }
    check(!row.selected || messages.has(row.selected),'importFailed')
    if (row.hiddenMessages) check(new Set(row.hiddenMessages).size === row.hiddenMessages.length &&
      row.hiddenMessages.every(id => messages.has(id)),'importFailed')
    validate('saveView',{ conversationId:row.key, view:row.view })
    mapView(row.view,id => { check(messages.has(id),'importFailed'); return id })
    const cards = new Map(row.materials.map(c => [c.id+'/'+c.revision,c]))
    check(cards.size === row.materials.length,'importFailed')
    const kinds = new Map<string,string>()
    const frames = new Map<string,string[]>()
    for (const [id,c] of Object.entries(row.cards)) {
      unique(id)
      const value = cards.get(id+'/'+c.revision)
      check(value,'importFailed')
      kinds.set(id,value.kind)
      if (value.kind==='frame') frames.set(id,c.members ?? [])
      else check(!c.members && geometry.safeParse(c.box).success,'importFailed')
    }
    const local = (id:string) => messages.has(id) || kinds.has(id)
    const ref = (r:{id:string;revision:number}) => r.revision ? cards.has(r.id+'/'+r.revision) : messages.has(r.id)
    const deps:[string,string][] = row.messages.flatMap(m => m.parent ? [[m.parent,m.id] as [string,string]] : [])
    const members:[string,string][] = []
    for (const c of row.materials) {
      check(kinds.get(c.id)===c.kind && !['reviewer','agent','tool','debate'].includes(c.kind) && c.sources.every(ref),'importFailed')
      if (c.previous) check(c.previous<c.revision && cards.has(c.id+'/'+c.previous),'importFailed')
      if (c.anchor) {
        const a = c.anchor, doc = cards.get(a.source.id+'/'+a.source.revision)
        const page = doc?.body.split('\f')[a.page-1]
        check(c.kind === 'excerpt' && doc?.kind==='document' && page && a.start<a.end && a.end<=page.length &&
          page.slice(a.start,a.end)===c.body && c.sources.some(s => s.id===doc.id && s.revision===doc.revision),'importFailed')
      }
      if (row.cards[c.id]!.revision === c.revision) for (const r of c.sources) if (!r.fixed) deps.push([r.id,c.id])
    }
    const routed=row.links.some(l=>l.kind==='context' && (frames.has(l.source) || frames.has(l.target)))
    const owned=new Set<string>()
    for (const [id,children] of frames) {
      check(new Set(children).size===children.length,'importFailed')
      for (const child of children) {
        // Legacy groups could overlap, but the archives had no frame ports.
        // A routed archive needs a unique owner to keep its ports unambiguous.
        check(kinds.has(child) && (!routed || !owned.has(child)),'importFailed')
        owned.add(child)
        members.push([id,child])
      }
    }
    const pairs = new Set<string>()
    for (const l of row.links) {
      const pair = [l.kind,l.source,l.target].join('/')
      check(!pairs.has(pair) && local(l.source) && local(l.target) && l.source!==l.target && l.kind!=='reviewer','importFailed')
      if (l.fixed!==undefined) check(l.kind==='context' && !frames.has(l.source) && ref({ id:l.source,revision:l.fixed }),'importFailed')
      pairs.add(pair)
    }
    dependencyOrder(deps.concat(contextDependencies(row.links,frames))); dependencyOrder(members)
    check(Object.keys(row.labels).every(local),'importFailed')
    for (const m of row.memory) {
      unique(m.id)
      check(m.sources.every(s => s.conversationId===row.key && ref(s) && ['message','material'].includes(s.kind)),'importFailed')
    }
  }
  return parsed.data
}

export function asExternal(row:PortableChat) {
  return { conversation_id:row.key,title:row.title,create_time:row.createdAt/1000,update_time:row.updatedAt/1000,current_node:row.selected,
    project_id:row.folder?.id,project_name:row.folder?.name,is_archived:row.archived,is_starred:row.starred,pinned_time:(row.pinned??0)/1000,
    mapping:Object.fromEntries(row.messages.map(m => [m.id,{ parent:m.parent,message:{ author:{ role:m.role },
      create_time:m.at/1000,update_time:m.edited/1000,
      content:{parts:m.history?.kind==='transcripts'?[{content_type:'audio_transcription',text:m.text}]:[m.text]},
      metadata:{model_slug:m.model||'Imported',sourceSpeaker:m.history?.speaker} } }])) }
}

export function restorePortable(store:SQLiteStore,db:DatabaseSync,plan:Plan,row:PortableChat) {
  // Never overwrite a locally edited layout, card, selection or memory.
  if (plan.existing || plan.blocked) return
  const ids = new Map(plan.map)
  for (const id of Object.keys(row.cards)) ids.set(id,randomUUID())
  const map = (value:string) => { const id = ids.get(value); check(id,'importFailed'); return id }
  for(const m of row.messages){
    if(m.history&&ids.has(m.id)) {
      db.prepare('UPDATE import_history SET provider=?,speaker=?,kind=? WHERE messageId=?')
        .run(m.history.provider,m.history.speaker,m.history.kind,map(m.id))
      restoreFiles(db,map(m.id),m.history.files)
    }
    if(!m.results || !ids.has(m.id))continue
    const files:ResultMeta['files']=[]
    const bytes=m.results.files.map(({data,...meta})=>{
      const id=randomUUID()
      files.push({...meta,id})
      return {id,data:decode(data,meta.mime)}
    })
    persistResults(db,map(m.id),{...m.results,files},bytes)
  }
  const ref = <T extends { id:string }>(value:T) => ({ ...value,id:map(value.id) })
  const data:GraphHead = { labels:remap(row.labels,map),
    ...(row.hiddenMessages?.length && { hiddenMessages:row.hiddenMessages.map(map) }),
    cards:Object.fromEntries(Object.entries(row.cards).map(([id,v]) => [map(id),{ ...v,members:v.members?.map(map) }])),
    links:row.links.map(l => ({ ...l,id:randomUUID(),source:map(l.source),target:map(l.target) })) }
  const versions = row.materials.map(({ asset:_,anchor,...c }):CardRevision => ({
    ...c,id:map(c.id),author:'Imported',sources:c.sources.map(ref),
    ...(anchor && { anchor:{ ...anchor,source:ref(anchor.source) } })
  }))
  if (versions.length || data.links.length || Object.keys(data.labels).length || data.hiddenMessages?.length)
    store.graph.restoreNew(plan.id,data,versions)
  store.saveView(plan.id,mapView(row.view,map))
  db.prepare('UPDATE conversations SET selectedId=? WHERE id=?').run(row.selected ? map(row.selected):null,plan.id)
  for (const item of row.memory) {
    const id = randomUUID()
    const sources = item.sources.map(s => ({ ...ref(s),conversationId:plan.id }))
    db.prepare(`INSERT INTO memory VALUES (?,?,?,?,'Imported','project',?,?,?,?,'proposal',NULL)`)
      .run(id,item.revision,plan.projectId,plan.id,item.kind,item.text,JSON.stringify(sources),item.effectiveAt)
    recordSources(db,plan.id,id,sources)
  }
}
