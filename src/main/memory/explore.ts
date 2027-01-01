import type { DatabaseSync } from 'node:sqlite'
import { check,publicIssue } from '../../core/errors'
import { unassigned } from '../../core/library'
import type { Knowledge,KnowledgeItem } from '../../core/memory'
import { memoryExplore,type ExploreResult,type MemoryExplore,type MessageMatch,type SourceRead } from '../../core/memoryExplore'
import { projectionOrigin } from '../storage/memorySync'
import type { GBrainMemory } from './gbrain'
import { MemoryInventoryStore,type InventorySnapshot,type InventorySource } from './inventory'
import { NeighborReader } from './neighbors'
import { StoredLinkReader } from './links'
import type { MemorySettingsStore } from './settings'

type Read=Extract<MemoryExplore,{op:'source'}>
export class MemoryExplorer {
  readonly inventory:MemoryInventoryStore
  private neighbors=new NeighborReader()
  private links=new StoredLinkReader()
  constructor(private db:DatabaseSync,private settings:MemorySettingsStore){
    this.inventory=new MemoryInventoryStore(db,settings)
  }
  invalidate(){this.neighbors.close();this.links.close()}
  close(){this.invalidate();this.inventory.close()}
  async explore(input:MemoryExplore):Promise<ExploreResult>{
    check(memoryExplore.safeParse(input).success)
    const snapshot=await this.inventory.read(input,'stamp' in input?input.stamp:undefined)
    const guard=()=>this.inventory.guard(snapshot)
    guard()
    switch(input.op){
      case 'inventory':{
        // An unlock or a connection check can change availability without
        // changing any archive rows. Only reuse the verified page inventory.
        const sources=snapshot.view.sources.map(({capabilities,version,...s})=>({
          ...s,state:this.settings.availability(s.connection),...this.settings.checked(s.connection)
        }))
        return {op:input.op,inventory:{...snapshot.view,sources}}
      }
      case 'search':return {op:input.op,matches:await this.inventory.search(snapshot,input.query)}
      case 'messages':return {op:input.op,...this.inventory.detail(snapshot,input.chat,input.focus,input.offset,input.query)}
      case 'links':{
        const page=snapshot.messages.get(input.message)
        check(page,'memoryScope')
        const source=snapshot.sources.get(page.connection)!
        const links=await this.settings.use(page.connection,guard,async(brain,signal)=>{
          check(brain.capabilities().graph!=='unavailable','memoryCapability')
          const item=await brain.pageItem(page.slug,signal)
          check(item.source.pageRevision===page.revision,'memoryConflict')
          const data=await brain.related(item.source,signal)
          const visible=new Set([page.slug])
          for(const {source:s} of data.items){
            if(s.connection===page.connection&&s.pageRevision&&source.bySlug.get(s.remoteId)?.revision===s.pageRevision)visible.add(s.remoteId)
          }
          return (data.links??[]).flatMap(link=>{
            if(!visible.has(link.from)||!visible.has(link.to)||link.from===link.to)return []
            const from=source.bySlug.get(link.from)!,to=source.bySlug.get(link.to)!
            return [{from:from.id,fromChat:from.chat,to:to.id,toChat:to.chat,kind:link.kind,fromOrdinal:from.ordinal,toOrdinal:to.ordinal}]
          })
        })
        guard()
        return {op:'links',links}
      }
      case 'mapLinks':{
        const source=snapshot.sources.get(input.connection)
        check(source?.pages.length,'memoryScope')
        const batch=await this.links.next(this.settings,source,input.offset,guard)
        guard()
        return {op:input.op,batch}
      }
      case 'neighbors':{
        const source=snapshot.sources.get(input.connection)
        check(source?.pages.length,'memoryScope')
        const batch=await this.neighbors.next(this.settings,source,input.offset,guard)
        guard()
        return {op:input.op,batch}
      }
      case 'source':{
        const source=snapshot.sources.get(input.connection)
        check(source,'memoryScope')
        if(input.mode==='map'){
          check(source.pages.length&&!input.query,'memoryScope')
          const result=await this.neighbors.prepare(this.settings,source,guard)
          guard()
          return {op:'source',result}
        }
        // A folder is a filing filter, never a new source. A remote facts
        // list and Ask cannot be reliably narrowed to a local folder.
        check(!input.folder||input.mode==='check'||input.mode==='everything'&&input.query,'memoryScope')
        const result=await this.settings.use(input.connection,guard,(brain,signal)=>
          this.readSource(snapshot,source,brain,input,signal))
        guard()
        return {op:'source',result}
      }
    }
  }
  private async readSource(snapshot:InventorySnapshot,source:InventorySource,brain:GBrainMemory,input:Read,signal:AbortSignal){
    const {mode,folder}=input,query=input.query?.trim()
    const caps=brain.capabilities()
    const result:SourceRead={version:brain.session.version,capabilities:caps,matches:[],items:[],askUnavailable:brain.askUnavailable()}
    if(mode==='check')return result
    const matches=new Map<string,MessageMatch>(),items=new Map<string,KnowledgeItem>()
    const absorb=(data:Knowledge,kind:'page'|'fact',strict=false)=>{
      this.inventory.guard(snapshot)
      if(data.degraded)result.degraded=true
      for(const item of data.items){
        const s=item.source
        if(s.object!==kind)continue
        check(s.connection===source.connection&&s.sourceId===brain.session.connection.sourceId,'memoryScope')
        if(kind==='fact'&&query&&!item.text.toLowerCase().includes(query.toLowerCase()))continue
        const page=kind==='page'?source.bySlug.get(s.remoteId):undefined
        if(page){
          if(s.pageRevision!==page.revision){
            check(!strict,'memoryConflict')
            result.degraded=true
            continue
          }
          const row=matches.get(page.chat)??{chat:page.chat,messages:[]}
          if(!row.messages.includes(page.id))row.messages.push(page.id)
          matches.set(row.chat,row)
          if(!strict)continue
        }else{
          if(folder)continue
          try{
            const local=projectionOrigin(this.db,s,input.project)
            if(local && input.project!=='all' && input.project!==local.project)delete s.provenance
            if(local&&((local.personal?unassigned:local.project)!==source.project||local.kind==='message')){
              check(!strict,'memoryConflict')
              continue
            }
          }catch(error){
            if(!strict&&publicIssue(error)==='memoryConflict')continue
            throw error
          }
        }
        items.set(s.id,item)
      }
    }
    // list() uses a conversationId only for the legacy chat API. This path
    // selects the destination above, without resolving or creating any chat.
    const base={conversationId:source.project,query}
    if(mode==='synthesize'){
      check(query&&!result.askUnavailable,'memoryCapability')
      const data=await brain.list({...base,op:'synthesize'},signal)
      absorb(data,'page',true)
      result.notice=data.notice
    }else{
      if(!folder&&(mode==='everything'||mode==='facts')){
        try{
          check(caps.facts!=='unavailable','memoryCapability')
          const data=await brain.list({...base,op:'list'},signal)
          absorb(data,'fact')
          result.factsLimited=data.items.length>=100||!!query&&!brain.session.has('recall','grep')
        }catch(error){result.factsIssue=publicIssue(error,'memoryUnavailable')}
      }
      if(mode!=='facts'&&query){
        const read=async(type:'keyword'|'hybrid')=>{
          check(brain.session.has(type==='hybrid'?'query':'search','query')&&caps.pages!=='unavailable','memoryCapability')
          absorb(await brain.list({...base,op:'search',mode:type},signal),'page')
        }
        const preferred=mode==='keyword'||mode==='everything'&&caps.hybrid==='unavailable'?'keyword':'hybrid'
        try{await read(preferred)}
        catch(error){
          const issue=publicIssue(error,'memoryUnavailable')
          if(mode==='everything'&&preferred==='hybrid'&&issue==='memoryCapability'&&caps.keyword!=='unavailable'){
            result.degraded=true
            try{await read('keyword')}catch(e){result.pagesIssue=publicIssue(e,'memoryUnavailable')}
          }else result.pagesIssue=issue
        }
      }
    }
    this.inventory.guard(snapshot)
    result.capabilities=brain.capabilities()
    result.items=[...items.values()]
    result.matches=[...matches.values()]
    return result
  }
}
