import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { setImmediate as yieldToDesktop } from 'node:timers/promises'
import type { Organizer } from '../../core/contracts'
import { check } from '../../core/errors'
import { unassigned } from '../../core/library'
import type { ConversationPoint,MemoryInventory,MemoryMessage,MemorySelection,MessageMatch,SourceSummary } from '../../core/memoryExplore'
import { policyModel,sourceName } from '../../core/memoryPolicy'
import { completedBranches,completedPath,lineageAllowed } from '../storage/memoryLineage'
import { memoryConfig } from '../storage/memoryScope'
import { buildPayload,cleanEvidence,loadPayload,workspaceId,type Meta } from '../storage/memorySync'
import type { MemorySettingsStore } from './settings'

export interface VisiblePage {
  id:string;chat:string;connection:string;project:string;slug:string;revision:string
  embedded?:boolean;indexed?:boolean;queued?:boolean
  parent?:string;ordinal:number;role:'assistant'|'user';at?:number
}
export interface InventorySource extends SourceSummary {
  pages:VisiblePage[]
  bySlug:Map<string,VisiblePage>
}
export interface InventorySnapshot {
  version:string
  view:MemoryInventory
  sources:Map<string,InventorySource>
  messages:Map<string,VisiblePage>
  conversations:Map<string,VisiblePage[]>
}
const cacheKey=({project,folder}:MemorySelection)=>project+'/'+(folder??'')
export const clip=(s:string,n:number)=>s.slice(0,n).toWellFormed()
const eligible=(o:Organizer,chat:string,archived:boolean)=>!(o.chats[chat]?.state??(archived?'archive':''))

function selectSources(db:DatabaseSync,settings:MemorySettingsStore,{project,folder}:MemorySelection){
  const config=memoryConfig(db),model=policyModel(config)
  const sources=new Map<string,InventorySource>()
  const selected=model.nodes.get(project)
  check(project==='all'||selected,'project')
  // All projects is a union of individual, authorized views. It is never
  // passed to recall, and a shared source cannot turn into another grant.
  for(const node of selected?[selected]:model.nodes.values()){
    if(node.provider!=='gbrain')continue
    for(const decision of model.read(node.project.id)){
      const id=decision.connection
      if(!id||decision.approvedOnly)continue
      const shared=decision.to!==node.project.id
      if(sources.has(id)&&shared||folder&&shared)continue
      const record=settings.connection(id)
      const owner=model.nodes.get(decision.to)?.project
      if(!owner||record.owner!==(owner.id===unassigned?'personal':owner.id))continue
      sources.set(id,{connection:id,name:sourceName(owner)+' · '+record.sourceId,project:owner.id,
        shared,state:settings.availability(id),...settings.checked(id),messages:0,embedded:0,indexed:0,queued:0,pages:[],bySlug:new Map()})
    }
  }
  return {sources,selected,model}
}

function currentFolder(org:Organizer,chat:string,project:string){
  const id=org.chats[chat]?.folder
  return id&&org.folders[id]&&(org.folders[id].projectId??unassigned)===project?id:undefined
}
function inFolder(org:Organizer,chat:string,project:string,filter?:string){
  if(!filter)return true
  let id=currentFolder(org,chat,project)
  if(filter==='unfiled')return !id
  const visited=new Set<string>()
  while(id&&!visited.has(id)){
    const entry:Organizer['folders'][string]|undefined=org.folders[id]
    if(!entry||(entry.projectId??unassigned)!==project)break
    if(id===filter)return true
    visited.add(id)
    id=entry.parent
  }
  return false
}

// Cache identifiers only. No second full-text archive, vectors or decrypted
// provider credentials. Every lookup is invalidated by local or other writers.
export class MemoryInventoryStore {
  private cache=new Map<string,InventorySnapshot>()
  private pending=new Map<string,Promise<InventorySnapshot>>()
  private closed=false
  constructor(private db:DatabaseSync,private settings:MemorySettingsStore){}
  close(){this.closed=true;this.cache.clear()}
  private version(){
    check(!this.closed,'changed')
    const row=this.db.prepare('SELECT total_changes() n,data_version v FROM pragma_data_version').get()!
    return row.n+'/'+String(row.v)
  }
  guard(snapshot:InventorySnapshot){
    check(this.version()===snapshot.version,'changed')
  }
  async read(scope:MemorySelection,stamp?:string){
    const key=cacheKey(scope)
    const saved=this.cache.get(key)
    if(saved&&this.version()===saved.version){
      check(!stamp||saved.view.stamp===stamp,'changed')
      this.cache.delete(key)
      this.cache.set(key,saved)
      return saved
    }
    check(!stamp,'changed')
    let task=this.pending.get(key)
    if(!task){
      // A quick switch from the current project to All can reuse completed
      // eligibility checks. Avoid scanning the largest source twice at once.
      const before=scope.project==='all'?[...this.pending.values()]:
        [this.pending.get('all/'),scope.folder&&this.pending.get(scope.project+'/')].filter(Boolean)
      task=(before.length?Promise.allSettled(before).then(()=>this.scan(scope)):this.scan(scope))
        .finally(()=>this.pending.delete(key))
      this.pending.set(key,task)
    }
    const result=await task
    this.guard(result)
    // Bound the budget by the amount of data, so opening a few small
    // folders in succession cannot evict a still-visible project.
    let size=0
    for(const [k,entry] of this.cache){
      if(entry.version!==result.version||k===key)this.cache.delete(k)
      else size+=entry.messages.size+entry.view.nativeFacts.length
    }
    size+=result.messages.size+result.view.nativeFacts.length
    while(this.cache.size&&(this.cache.size>=32||size>160000)){
      const [k,entry]=this.cache.entries().next().value!
      size-=entry.messages.size+entry.view.nativeFacts.length
      this.cache.delete(k)
    }
    this.cache.set(key,result)
    return result
  }
  private async scan(scope:MemorySelection):Promise<InventorySnapshot>{
    const db=this.db,version=this.version()
    const org:Organizer=JSON.parse(String(db.prepare('SELECT organizer FROM workspace').get()!.organizer))
    let project=scope.project
    if(scope.folder&&scope.folder!=='unfiled'){
      const folder=org.folders[scope.folder]
      check(folder&&(project==='all'||(folder.projectId??unassigned)===project),'project')
      // A folder under All projects still belongs to exactly one project.
      // Do not forward a search to any other project's server.
      project=folder.projectId??unassigned
    }
    const {sources,selected,model}=selectSources(db,this.settings,{...scope,project})
    const messages=new Map<string,VisiblePage>(),conversations=new Map<string,VisiblePage[]>()
    const view:MemoryInventory={stamp:randomUUID(),sources:[],chats:[],nativeFacts:[],provider:selected?.provider??'mixed',pending:selected?.pending}
    const snapshot={version,view,sources,messages,conversations}
    // A Native project can be browsed read-only, including when it has
    // no current chat. Never inherit Personal text via a folder selection.
    const native=[...model.nodes.values()].filter(n=>n.provider==='native'&&(!selected||selected===n)).map(n=>n.project.id)
    if(native.length){
      const records=db.prepare(`SELECT m.id,m.projectId,m.kind,m.text,c.id chat,c.importedArchive FROM memory m
        JOIN conversations c ON c.id=m.conversationId AND c.projectId=m.projectId
        WHERE m.status='accepted' AND m.projectId IN (SELECT value FROM json_each(?))
          AND m.id NOT IN (SELECT id FROM restricted_items UNION SELECT id FROM forgotten)
        ORDER BY m.effectiveAt DESC`)
      for(const r of records.iterate(JSON.stringify(native))){
        const chat=String(r.chat),project=String(r.projectId),id=String(r.id)
        if(eligible(org,chat,!!r.importedArchive)&&inFolder(org,chat,project,scope.folder)&&lineageAllowed(db,project,[id]))
          view.nativeFacts.push({id,project,text:String(r.text),kind:String(r.kind)})
      }
    }
    if(!sources.size)return snapshot
    const workspace=workspaceId(db)
    const chats=new Map<string,ConversationPoint>()
    const keys=JSON.stringify([...sources.keys()])
    const withdrawn=new Set<string>(),hidden=new Set<string>(),removed=new Set<string>()
    for(const r of db.prepare('SELECT connection,localId,remoteId,object FROM memory_withdrawals WHERE connection IN (SELECT value FROM json_each(?))').iterate(keys)){
      const k=r.connection+'/'+String(r.localId)
      withdrawn.add(k)
      if(r.object==='evidence')hidden.add(k)
      if(r.object==='page')removed.add(r.connection+'/'+String(r.remoteId))
    }
    const reusable=[...this.cache.values()].filter(other=>other.version===version)
    const chatRows=db.prepare(`SELECT DISTINCT p.chat,p.connection,p.project,c.title,c.importedArchive,c.mainId,c.classified
      FROM memory_projections p JOIN conversations c ON c.id=p.chat AND c.projectId=p.project
      WHERE p.state='active' AND p.kind='message' AND p.connection IN (SELECT value FROM json_each(?))`).all(keys)
    const pages=db.prepare(`SELECT p.localId,p.remoteId,p.hash,p.revision,p.metadata,m.role,m.ordinal,m.parentId,m.text,m.createdAt,i.unknownTime,
        EXISTS (SELECT 1 FROM attempts a WHERE a.answerId=p.localId UNION ALL SELECT 1 FROM dependent_sources d WHERE d.id=p.localId) special
      FROM memory_projections p JOIN messages m ON m.id=p.localId AND m.conversationId=p.chat
      LEFT JOIN import_meta i ON i.messageId=m.id
      WHERE p.chat=? AND p.connection=? AND p.project=? AND p.kind='message' AND p.state='active'
        AND m.status='completed' AND m.role IN ('user','assistant') ORDER BY m.ordinal`)
    let started=performance.now()
    for(const row of chatRows){
      if(performance.now()-started>12){
        await yieldToDesktop()
        this.guard(snapshot)
        started=performance.now()
      }
      const chat=String(row.chat),project=String(row.project),connection=String(row.connection)
      const source=sources.get(connection)!
      if(source.project!==project||!eligible(org,chat,!!row.importedArchive)||!inFolder(org,chat,project,scope.folder))continue
      const prior=reusable.find(s=>s.conversations.get(chat)?.[0]?.connection===connection)
      const existing=prior?.conversations.get(chat)
      function include(page:VisiblePage){
        messages.set(page.id,page)
        source.pages.push(page)
        source.bySlug.set(page.slug,page)
        source.messages++
        if(page.embedded)source.embedded++
        if(page.indexed)source.indexed++
        if(page.queued)source.queued++
        if(!chats.has(chat)){
          // Always derive titles and folders for this reader, even when
          // message eligibility was already checked in an owner view.
          chats.set(chat,{id:chat,project,connection,count:0,at:page.at??0,
            title:source.shared?'Shared conversation · '+(chats.size+1):clip(cleanEvidence(String(row.title)),200)||'Untitled conversation',
            folder:source.shared?undefined:currentFolder(org,chat,project)})
          conversations.set(chat,[])
        }
        conversations.get(chat)!.push(page)
        const dot=chats.get(chat)!
        dot.count++
        dot.at=Math.max(dot.at,page.at??0)
      }
      if(existing){existing.forEach(include);continue}
      let branches:ReturnType<typeof completedBranches>|undefined
      const paths=new Map<string,Set<string>>()
      for(const r of pages.iterate(chat,connection,project)){
        const id=String(r.localId),slug=String(r.remoteId)
        if(!r.revision||messages.has(id)||withdrawn.has(connection+'/'+id)||removed.has(connection+'/'+slug))continue
        const meta:Meta=JSON.parse(String(r.metadata))
        if(meta.dependencies?.some(d=>hidden.has(connection+'/'+d)))continue
        const key={chat,localId:id,project,kind:'message' as const}
        const role=r.role==='assistant'?'assistant':'user',parent=r.parentId?String(r.parentId):null
        const at=r.unknownTime?undefined:Number(r.createdAt)
        // Validate a whole imported branch once. completedBranches excludes
        // hidden/restricted ancestors, unsafe inputs and non-transferable text.
        // Ordinary captures and replies with dependencies use the full path.
        let payload
        if((meta.branchTips||meta.importId)&&!r.special&&!meta.dependencies?.length&&!meta.citations?.length&&!meta.pages?.length){
          branches??=completedBranches(db,chat)
          const tips=branches.get(id)
          if(!tips)continue
          if(meta.branchTips){
            if(!meta.branchTips.some(t=>tips.includes(t)))continue
          }else{
            // A single-path import follows the current classified main or
            // the tip originally approved when there was no chosen main.
            const tip=row.classified&&row.mainId?String(row.mainId):meta.approvedTip
            if(!tip||!branches.get(tip)?.includes(tip))continue
            let path=paths.get(tip)
            if(!path){path=completedPath(db,chat,tip);paths.set(tip,path)}
            if(!path.has(id))continue
          }
          payload=buildPayload(workspace,key,{...meta,message:{role,parent,at,
            exchange:role==='assistant'&&parent?parent:id}},String(r.text),at,role)
        }else payload=loadPayload(db,key,meta)
        if(!payload||payload.hash!==r.hash||payload.mutation.op!=='page'||payload.mutation.slug!==slug)continue
        include({id,chat,connection,project,slug,revision:String(r.revision),parent:parent??undefined,
          ordinal:Number(r.ordinal),role,at,embedded:meta.index==='embedded',indexed:!!meta.indexed,queued:meta.index==='queued'})
      }
    }
    view.chats=[...chats.values()].sort((a,b)=>b.at-a.at||a.id.localeCompare(b.id))
    for(const source of sources.values()){
      if(scope.folder&&!source.messages){
        sources.delete(source.connection)
        continue
      }
      const {pages,bySlug,...summary}=source
      view.sources.push(summary)
    }
    this.guard(snapshot)
    return snapshot
  }
  async search(snapshot:InventorySnapshot,query:string){
    this.guard(snapshot)
    const matches=new Map<string,MessageMatch>()
    const term=query.trim().toLowerCase()
    for(const c of snapshot.view.chats)if(c.title.toLowerCase().includes(term))matches.set(c.id,{chat:c.id,title:true,messages:[]})
    const get=this.db.prepare('SELECT text FROM messages WHERE id=?')
    let started=performance.now()
    for(const page of snapshot.messages.values()){
      if(performance.now()-started>12){
        await yieldToDesktop()
        this.guard(snapshot)
        started=performance.now()
      }
      const text=String(get.get(page.id)!.text)
      if(!text.toLowerCase().includes(term)||!cleanEvidence(text).toLowerCase().includes(term))continue
      const entry=matches.get(page.chat)??{chat:page.chat,messages:[]}
      entry.messages.push(page.id)
      matches.set(page.chat,entry)
    }
    this.guard(snapshot)
    return [...matches.values()]
  }
  text(snapshot:InventorySnapshot,id:string){
    this.guard(snapshot)
    check(snapshot.messages.has(id),'memoryScope')
    return cleanEvidence(String(this.db.prepare('SELECT text FROM messages WHERE id=?').get(id)!.text))
  }
  detail(snapshot:InventorySnapshot,chat:string,focus?:string,offset=0,query?:string){
    this.guard(snapshot)
    const rows=snapshot.conversations.get(chat)
    check(rows,'memoryScope')
    if(focus){
      const index=rows.findIndex(r=>r.id===focus)
      check(index>=0,'memoryScope')
      offset=Math.floor(index/120)*120
    }
    const messages:MemoryMessage[]=rows.slice(offset,offset+120).map(page=>{
      const {id,role,ordinal,at,parent}=page
      const body=this.text(snapshot,id)
      const limit=id===focus?32000:640
      const index=query?body.toLowerCase().indexOf(query.trim().toLowerCase()):-1
      const start=index>=limit?Math.max(0,index-160):0
      const text=(start?'…':'')+clip(body.slice(start),limit)
      return {id,role,ordinal,at,text,clipped:body.length>limit,
        parent:parent&&snapshot.messages.get(parent)?.chat===chat?parent:undefined}
    })
    return {messages,offset,total:rows.length}
  }
}
