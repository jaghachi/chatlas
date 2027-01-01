import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { check,Fault } from '../../core/errors'
import type { NeighborBatch,Neighbor } from '../../core/memoryExplore'
import type { BrainSession } from './gbrainTransport'
import type { InventorySource } from './inventory'
import type { MemorySettingsStore } from './settings'

// v1 is an ephemeral, single-source manifest. Only keys and revisions
// travel to GBrain. The server ranks against that manifest, never against
// the whole brain followed by client-side filtering.
const page=z.strictObject({slug:z.string().min(1).max(512),revision:z.string().min(1).max(512)})
const neighbor=page.extend({score:z.number().min(-1).max(1)})
const row=page.extend({embedded:z.boolean(),neighbors:z.array(neighbor).max(6)})
const reply=z.strictObject({
  protocol_version:z.literal(1),source_id:z.string(),session:z.uuid(),phase:z.enum(['stage','rank']),
  offset:z.int().nonnegative(),total:z.int().positive(),index:z.string().min(1).max(256).nullable(),
  rows:z.array(row).max(128)
})
interface Run {session:string;grant:string;next:number;index?:string;pages:InventorySource['pages']}

// Rank one message per chat before taking a second from any of them. This
// affects only when results arrive. All pages participate in every ranking.
export function interleave(pages:InventorySource['pages']){
  const counts=new Map<string,number>(),rounds:InventorySource['pages'][]=[]
  for(const page of pages){
    const n=counts.get(page.chat)??0
    const round=rounds[n]??=[]
    round.push(page)
    counts.set(page.chat,n+1)
  }
  return rounds.flat()
}
type Lease=Awaited<ReturnType<MemorySettingsStore['openMapReader']>> & {
  opened:number;idle?:NodeJS.Timeout;prepared?:boolean
}
export class MapReader {
  private leases=new Map<InventorySource,Lease>()
  private active=new Map<InventorySource,Promise<void>>()
  private release(source:InventorySource){
    const lease=this.leases.get(source)
    if(!lease)return
    clearTimeout(lease.idle)
    this.leases.delete(source)
    lease.close()
  }
  close(){for(const source of this.leases.keys())this.release(source)}
  protected async access<T>(settings:MemorySettingsStore,source:InventorySource,restart:boolean,guard:()=>void,
    run:(lease:Lease)=>Promise<{value:T;keep:boolean}>){
    // A refresh may arrive before a request from the previous view settles.
    // Serialize restarts and re-check visibility before replacing the lease.
    if(restart&&this.active.has(source)){
      await this.active.get(source)
      guard()
    }
    check(!this.active.has(source),'busy')
    const work=Promise.withResolvers<void>()
    this.active.set(source,work.promise)
    let keep=false
    try{
      let lease=this.leases.get(source)
      if(lease)clearTimeout(lease.idle)
      if(!lease||restart&&!lease.prepared||lease.signal.aborted||Date.now()-lease.opened>240000){
        this.release(source)
        lease={...await settings.openMapReader(source.connection,guard),opened:Date.now()}
        this.leases.set(source,lease)
      }
      guard()
      check(lease.transport.connection.id===source.connection,'changed')
      const result=await run(lease)
      guard()
      if(result.keep){
        keep=true
        lease.idle=setTimeout(()=>this.release(source),15000).unref()
      }
      return result.value
    }catch(error){
      throw error instanceof Fault?error:new Fault('memoryUnavailable')
    }finally{
      this.active.delete(source)
      work.resolve()
      if(!keep)this.release(source)
    }
  }
}
export class NeighborReader extends MapReader {
  private runs=new WeakMap<InventorySource,Run>()
  async prepare(settings:MemorySettingsStore,source:InventorySource,guard:()=>void){
    return this.access(settings,source,true,guard,async lease=>{
      // A first visit needs discovery. Continue with that same authorized
      // connection instead of consuming a second OAuth token per source.
      const value=lease.info
      lease.prepared=value.capabilities.neighbors==='enabled'
      return {value,keep:lease.prepared}
    })
  }
  async next(settings:MemorySettingsStore,source:InventorySource,offset:number,guard:()=>void){
    return this.access(settings,source,!offset,guard,async lease=>{
      lease.prepared=false
      const value=await this.read(lease.transport,source,offset,lease.signal)
      return {value,keep:value.next!=null}
    })
  }
  async read(brain:BrainSession,source:InventorySource,offset:number,signal:AbortSignal):Promise<NeighborBatch>{
    check(brain.has('chatlas_neighbors','source_id','session','phase','offset','total','pages'),'memoryCapability')
    const total=source.pages.length
    check(total&&offset<2*total,'invalid')
    if(offset===0)this.runs.set(source,{session:randomUUID(),grant:brain.grant,next:0,pages:total<=64?source.pages:interleave(source.pages)})
    const run=this.runs.get(source)
    check(run&&run.grant===brain.grant&&offset===run.next,'changed')
    const phase=offset<total?'stage':'rank',start=offset%total
    const pages=run.pages.slice(start,start+(phase==='stage'?128:64)).map(({slug,revision})=>({slug,revision}))
    const {data}=await brain.call('chatlas_neighbors',{source_id:brain.connection.sourceId,session:run.session,phase,
      offset:start,total,pages},signal)
    const value=reply.safeParse(data).data
    check(value&&value.phase===phase&&value.source_id===brain.connection.sourceId&&value.session===run.session&&
      value.offset===start&&value.total===total&&value.rows.length===pages.length,'memoryScope')
    check(run===this.runs.get(source)&&run.next===offset,'changed')
    if(value.index){
      check(!run.index||run.index===value.index,'memoryConflict')
      run.index=value.index
    }
    const edges:Neighbor[]=[]
    let covered=0
    for(const [i,entry] of value.rows.entries()){
      check(entry.slug===pages[i]!.slug&&entry.revision===pages[i]!.revision,'memoryConflict')
      const from=run.pages[start+i]!
      if(entry.embedded){
        check(value.index,'memoryCapability')
        covered++
      }
      check(!entry.neighbors.length||entry.embedded&&phase==='rank','memoryCapability')
      const seen=new Set<string>([entry.slug])
      let previous=1
      for(const candidate of entry.neighbors){
        const to=source.bySlug.get(candidate.slug)
        check(to&&to.revision===candidate.revision&&!seen.has(to.slug)&&candidate.score<=previous,'memoryConflict')
        seen.add(to.slug)
        previous=candidate.score
        if(candidate.score>0)edges.push({from:from.id,fromChat:from.chat,to:to.id,toChat:to.chat,score:candidate.score})
      }
    }
    run.next+=pages.length
    const next=run.next<2*total?run.next:undefined
    return {phase,offset,next,index:run.index??'',covered,checked:pages.length,edges}
  }
}
