import type {DatabaseSync} from 'node:sqlite'
import {check} from '../../core/errors'
import {transferSearch,type SearchResult,type TransferSearch} from '../../core/transfers'
import {importAuthority} from '../storage/memoryScope'
import {cleanEvidence,hiddenEvidence,loadPayload,wasWithdrawn,type Meta} from '../storage/memorySync'
import type {MemorySettingsStore} from './settings'

// A sample is an accepted, still visible page at the original destination.
// The renderer can select a job, never substitute an endpoint or page slug.
export async function checkTransferSearch(db:DatabaseSync,settings:MemorySettingsStore,input:TransferSearch):Promise<SearchResult>{
  check(transferSearch.safeParse(input).success)
  const run=db.prepare(`SELECT project,connection FROM memory_sync_runs WHERE id=? AND state NOT IN ('building','preview')`).get(input.run)
  check(run,'changed')
  const project=String(run.project),connection=String(run.connection)
  const authority=importAuthority(db,project,connection)
  check(authority,'memoryScope')
  const destination=settings.connection(connection)
  const select=`SELECT j.id,j.localId,j.chat,j.hash,p.revision,p.remoteId,p.metadata,c.title,m.role,m.text excerpt
    FROM memory_sync_jobs j JOIN memory_projections p ON p.connection=j.connection AND p.localId=j.localId
      AND p.project=j.project AND p.chat=j.chat AND p.hash=j.hash AND p.state='active' AND p.kind='message'
    JOIN conversations c ON c.id=j.chat JOIN messages m ON m.id=j.localId AND m.conversationId=c.id
    WHERE j.run=? AND j.connection=? AND j.project=? AND j.kind='message' AND j.state IN ('committed','embedded','indexed')`
  const args=[input.run,connection,project] as const
  const samples=(job?:string,offset=0)=>db.prepare(select+(job?' AND j.id=?':' ORDER BY j.rowid LIMIT 11 OFFSET ?'))
    .all(...args,job??offset)
  const visible=(r:ReturnType<typeof samples>[number])=>{
    const meta:Meta=JSON.parse(String(r.metadata)),localId=String(r.localId)
    return !hiddenEvidence(db,connection,localId,meta.dependencies)&&!wasWithdrawn(db,connection,localId)&&
      loadPayload(db,{kind:'message',localId,chat:String(r.chat),project},meta)?.hash===r.hash
  }
  if(input.op==='samples'){
    const rows=samples(undefined,input.offset)
    return {source:destination.sourceId,endpoint:destination.endpoint,more:rows.length>10,
      messages:rows.slice(0,10).filter(visible).map(r=>({job:String(r.id),title:String(r.title),role:String(r.role),
        excerpt:cleanEvidence(String(r.excerpt)).slice(0,180)}))}
  }
  const sample=samples(input.job)[0]
  check(sample&&visible(sample)&&input.question.trim(),'changed')
  const guard=()=>{
    const live=samples(input.job)[0]
    check(live&&live.remoteId===sample.remoteId&&live.revision===sample.revision&&visible(live)&&
      importAuthority(db,project,connection)===authority,'changed')
  }
  const verified=await settings.use(connection,guard,(brain,signal)=>
    brain.diagnose(input.question.trim(),String(sample.remoteId),signal,String(sample.revision)))
  return {verified}
}
