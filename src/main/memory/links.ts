import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { check,publicIssue } from '../../core/errors'
import type { Relationship } from '../../core/memory'
import type { LinkBatch,StoredLink } from '../../core/memoryExplore'
import { scrub } from '../tools/target'
import { GBrainMemory } from './gbrain'
import type { BrainSession } from './gbrainTransport'
import type { InventorySource,VisiblePage } from './inventory'
import { interleave,MapReader } from './neighbors'
import type { MemorySettingsStore } from './settings'

const counts=z.array(z.object({link_source:z.string().nullable(),count:z.int().nonnegative()}))
const position=z.int().nonnegative()
const response=z.strictObject({
  protocol_version:z.literal(1),session:z.uuid(),source_id:z.string(),phase:z.enum(['link_stage','links']),
  offset:position,total:position,link_offset:position,more:z.boolean(),
  rows:z.array(z.strictObject({a:position,b:position,kind:z.string().min(1).max(160)})).max(512)
})
interface Run {
  session:string;grant:string;next:number;pages:VisiblePage[];cursor:number;links:number
  bulk:boolean;seen:Set<string>;verified:Map<string,boolean>;queue:Relationship[]
}
const maximum=100_000

// A count is useful only as a negative check for a single-source grant.
// It never supplies edges, and no external counts or slugs enter the UI.
async function empty(brain:BrainSession,signal:AbortSignal){
  if(brain.who.read_sources.length!==1||!brain.has('list_link_sources'))return false
  try{
    const result=counts.safeParse((await brain.call('list_link_sources',{},signal)).data)
    return result.success&&result.data.every(row=>row.count===0)
  }catch(error){
    if(publicIssue(error)!=='memoryCapability')throw error
    return false
  }
}

export class StoredLinkReader extends MapReader {
  private runs=new WeakMap<InventorySource,Run>()
  async next(settings:MemorySettingsStore,source:InventorySource,offset:number,guard:()=>void){
    return this.access(settings,source,!offset,guard,async lease=>{
      const value=await this.read(lease.transport,source,offset,lease.signal)
      return {value,keep:value.next!=null}
    })
  }
  async read(brain:BrainSession,source:InventorySource,offset:number,signal:AbortSignal):Promise<LinkBatch>{
    const walk=brain.has('traverse_graph','slug','depth','direction')
    check((walk||brain.has('get_backlinks','slug'))&&brain.has('get_page','slug'),'memoryCapability')
    const total=source.pages.length
    check(total,'invalid')
    if(!offset){
      this.runs.delete(source)
      if(total<2||await empty(brain,signal))return {offset,checked:total,method:'empty',edges:[]}
      const bulk=walk&&total<=100_000&&brain.has('chatlas_neighbors','source_id','phase','session','offset','total','pages','link_offset')
      this.runs.set(source,{session:randomUUID(),grant:brain.grant,next:0,pages:bulk?source.pages:interleave(source.pages),
        cursor:0,links:0,bulk,seen:new Set(),verified:new Map(),queue:[]})
    }
    const run=this.runs.get(source)
    check(run&&run.grant===brain.grant&&offset===run.next,'changed')
    const edges:StoredLink[]=[]
    let more=false,limited=false
    const add=(from:VisiblePage,to:VisiblePage,type:string)=>{
      check(from.id!==to.id&&from.connection===to.connection,'memoryScope')
      const kind=scrub(type).slice(0,80).toWellFormed().trim()||'reference'
      const key=from.id+'/'+to.id+'/'+kind
      if(run.seen.has(key))return
      if(run.seen.size>=maximum){limited=true;return}
      run.seen.add(key)
      edges.push({from:from.id,to:to.id,fromChat:from.chat,toChat:to.chat,kind,fromOrdinal:from.ordinal,toOrdinal:to.ordinal})
    }
    if(run.bulk){
      const phase=run.cursor<total?'link_stage':'links'
      const pages=run.pages.slice(run.cursor,run.cursor+512).map(({slug,revision})=>({slug,revision}))
      const {data}=await brain.call('chatlas_neighbors',{source_id:brain.connection.sourceId,session:run.session,
        phase,offset:run.cursor,total,link_offset:run.links,pages},signal)
      const result=response.safeParse(data).data
      check(result&&result.source_id===brain.connection.sourceId&&result.session===run.session&&result.phase===phase&&
        result.offset===run.cursor&&result.total===total&&result.link_offset===run.links,'memoryScope')
      check(phase==='link_stage'?result.more&&!result.rows.length:!result.more||result.rows.length===512,'memoryCapability')
      for(const row of result.rows){
        const from=run.pages[row.a],to=run.pages[row.b]
        check(from&&to,'memoryScope')
        add(from,to,row.kind)
      }
      run.cursor+=pages.length
      run.links+=result.rows.length
      more=result.more
    }else{
      // Stock GBrain exposes one-hop walks. Limit the number of requests
      // between pause/scope checks, including on pages with high fan-out.
      const memory=new GBrainMemory(brain,(_,slug)=>source.bySlug.has(slug))
      let remaining=8
      const verify=async(page:VisiblePage)=>{
        if(!run.verified.has(page.slug)){
          remaining--
          let valid=false
          try{valid=await memory.matchesPage(page.slug,page.revision,signal)}
          catch(error){if(publicIssue(error)!=='memoryConflict')throw error}
          if(!valid)limited=true
          run.verified.set(page.slug,valid)
        }
        return run.verified.get(page.slug)
      }
      while(remaining>=2&&(run.queue.length||run.cursor<total)){
        if(!run.queue.length){
          const page=run.pages[run.cursor++]!
          remaining--
          try{
            const result=await memory.graphLinks(page.slug,walk?'traverse_graph':'get_backlinks',signal)
            run.queue=result.links
            limited||=result.limited
          }catch(error){
            if(publicIssue(error)!=='memoryConflict')throw error
            limited=true
          }
          continue
        }
        const edge=run.queue.pop()!
        const from=source.bySlug.get(edge.from),to=source.bySlug.get(edge.to)
        if(from&&to&&await verify(from)&&await verify(to))add(from,to,edge.kind)
      }
      more=run.cursor<total||!!run.queue.length
    }
    check(this.runs.get(source)===run&&run.next===offset,'changed')
    if(more&&(run.seen.size>=maximum||run.links>=maximum)){limited=true;more=false}
    if(!more)this.runs.delete(source)
    return {offset,checked:run.cursor,next:more?++run.next:undefined,method:run.bulk?'bulk':'native',limited,edges}
  }
}
