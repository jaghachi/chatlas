import type { ExternalSource,RecallQuery } from '../../core/library'
import type { KnowledgeItem,MemoryBrowse } from '../../core/memory'
import type { Candidate } from '../../core/memoryEvidence'
import { check,publicIssue } from '../../core/errors'
import { grantSources } from '../storage/memoryScope'
import type { MemorySettingsStore } from './settings'
import type { RankedHits } from './gbrain'

type Row=Candidate<ExternalSource> & KnowledgeItem
type Group={rows:Row[];degraded:boolean;grant:string}
export async function bounded<T>(items:readonly T[],fn:(item:T)=>Promise<void>,signal?:AbortSignal){
  let index=0
  async function work(){
    while(index<items.length){
      check(!signal?.aborted,'changed')
      await fn(items[index++]!)
    }
  }
  await Promise.all(Array.from({length:Math.min(3,items.length)},work))
}

// Ranking stays with the provider. Only the requesting owner's credential
// can combine lookups, and only after the participating owners' grants pass.
export async function retrieveSources(settings:MemorySettingsStore,ids:string[],primary:string|null,
  input:RecallQuery|MemoryBrowse,guard:()=>void,signal?:AbortSignal) {
  check(ids.length,'memoryScope')
  const saved=ids.map(id=>settings.connection(id))
  const leader=saved.find(c=>c.id===primary)
  const multi=leader?grantSources(leader):[]
  const shared=saved.filter(c=>leader && c.endpoint===leader.endpoint && multi.includes(c.sourceId))
  const batch=new Map<string,RankedHits>()
  const failed=new Map<string,unknown>()
  const verified=new Map<string,string>()
  const groups=new Map<string,Group>()
  function failure(id:string,e:unknown){
    guard()
    const issue=publicIssue(e)
    if(signal?.aborted || !['memoryLocked','memoryUnavailable','memoryScope','memoryCapability','memoryConflict'].includes(issue))throw e
    failed.set(id,e)
  }
  if(leader && shared.length>1){
    await bounded(shared,async c=>{
      try{
        const grant=await settings.use(c.id,guard,async brain=>brain.session.grant,signal)
        verified.set(c.id,grant)
      }catch(e){failure(c.id,e)}
    },signal)
    const qualified=shared.filter(c=>verified.has(c.id))
    if(qualified.length>1 && verified.has(leader.id)){
      try{
        await settings.use(leader.id,guard,async(brain,stop)=>{
          check(brain.session.grant===verified.get(leader.id),'memoryScope')
          if(!brain.canGroup(input))return
          const result=await brain.grouped(input,qualified.map(c=>c.sourceId),stop)
          for(const c of qualified)batch.set(c.id,result.get(c.sourceId)!)
        },signal)
      }catch(e){
        // A denied or ambiguous group never falls back to an unscoped read.
        for(const c of qualified)failure(c.id,e)
      }
    }
  }
  await bounded(saved.filter(c=>!failed.has(c.id)),async c=>{
    try{
      const group=await settings.use(c.id,guard,async(brain,stop):Promise<Group>=>{
        const grant=brain.session.grant
        check(!verified.has(c.id)||verified.get(c.id)===grant,'memoryScope')
        const hits=batch.get(c.id)
        if(hits){
          const rows=await brain.resolveHits(hits,stop)
          if(c.id!==leader?.id)await brain.validate(rows.filter(row=>row.source.object==='fact'),stop)
          return {grant,rows,degraded:hits.degraded}
        }
        if('room' in input){
          const result=await brain.retrieve(input,stop)
          return {grant,rows:result.candidates,degraded:!!result.degraded}
        }
        const result=await brain.list(input,stop)
        return {grant,rows:result.items.map((item,i)=>({...item,covered:[],priority:3,at:0,score:-i})),degraded:!!result.degraded}
      },signal)
      groups.set(c.id,group)
    }catch(e){failure(c.id,e)}
  },signal)
  guard()
  if(!groups.size)throw failed.get(ids[0]!)
  const destinations:string[]=[],unavailable:string[]=[],grants:Record<string,string>={}
  const rows:Row[]=[]
  let degraded=false
  for(const c of saved){
    const group=groups.get(c.id),name=c.name+' · '+c.sourceId
    if(!group){unavailable.push(name);continue}
    destinations.push(name)
    grants[c.id]=group.grant
    degraded ||= group.degraded
    for(const row of group.rows){
      // Only break ties between independently ranked lists.
      if(c.id===primary && c.owner!=='personal' && !batch.has(c.id))row.score+=0.1
      rows.push(row)
    }
  }
  rows.sort((a,b)=>b.score-a.score)
  return {grants,rows,unavailable,destinations,degraded}
}
