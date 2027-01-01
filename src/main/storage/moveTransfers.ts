import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { unassigned } from '../../core/library'
import { trackExternal } from './moveLinks'
import { bindings } from './memoryScope'
import { activeChat,hiddenEvidence,loadPayload,unavailable,validSources,withdrawalCheck,
  type Job,type Meta,type Projection } from './memorySync'

export type MoveJob=Omit<Job,'kind'> & {kind:'moveDeliver'|'moveRemove'}
export type MoveTransfer=Omit<Projection,'connection'|'project'|'state'> & {
  id:string;epoch:number;previous:string;destination:string;source:string;target:string|null
  sourceGrant:string;targetGrant:string|null;delivery:string|null;removal:string|null
  deliveredId:string|null;deliveredRevision:string|null;deliveredHash:string|null;safe:number
}

export function moveGrant(db:DatabaseSync,id:string) {
  return String(db.prepare('SELECT grantHash FROM memory_move_grants WHERE connection=?').get(id)?.grantHash??'')
}
export function moveTarget(db:DatabaseSync,project:string,original=false){
  // Personal is never a substitute for a project's missing write grant.
  if(project===unassigned&&!original || !db.prepare('SELECT 1 FROM projects WHERE id=?').get(project))return null
  const config=bindings(db,project)
  return config.provider==='gbrain'?config.rule.connection:null
}

export function moveEligible(db:DatabaseSync,t:MoveTransfer) {
  const chat=activeChat(db,t.chat,t.destination)
  if(chat?.epoch!==t.epoch || unavailable(db,t.localId) || withdrawalCheck(db)(null,t.localId))return false
  const meta:Meta=JSON.parse(t.metadata)
  if((t.kind==='message'||t.kind==='summary') && (hiddenEvidence(db,t.source,t.localId,meta.dependencies) ||
    t.target&&hiddenEvidence(db,t.target,t.localId,meta.dependencies)))return false
  return !meta.personal && !meta.incoming && !meta.cancelled &&
    (!meta.citations || validSources(db,meta.citations,t.destination)) &&
    (meta.dependencies??[]).every(id=>!unavailable(db,id))
}

// Rebuild the old version and the destination version from the same canonical
// record. Historical branch tips and filters are part of the original approval.
export function localCopy(db:DatabaseSync,t:MoveTransfer) {
  if(t.kind==='manual'||!moveEligible(db,t))return
  const meta:Meta=JSON.parse(t.metadata)
  const key={chat:t.chat,project:t.destination,localId:t.localId,kind:t.kind}
  const old=loadPayload(db,key,meta,undefined,{owner:t.previous})
  if(!old || old.hash!==t.hash)return
  return loadPayload(db,key,meta,undefined,{owner:t.destination})
}

function cancelOld(db:DatabaseSync,list:string) {
  db.prepare(`UPDATE memory_sync_jobs SET state='skipped' WHERE chat IN (SELECT value FROM json_each(?))
    AND kind!='withdraw' AND state IN ('pending','waiting','preview','failed','conflict')
    AND (NOT coalesce(json_extract(metadata,'$.uncertain'),0) OR state='pending' AND issue='memoryReceiptMissing')`).run(list)
  db.prepare(`UPDATE memory_sync_jobs SET metadata=json_set(metadata,'$.cancelled',json('true'),'$.moved',json('true')),
    state=CASE WHEN state='writing' OR json_extract(metadata,'$.restored') THEN state ELSE 'verify' END
    WHERE chat IN (SELECT value FROM json_each(?)) AND kind!='withdraw'
    AND (state IN ('writing','verify') OR state IN ('pending','failed','conflict') AND json_extract(metadata,'$.uncertain'))`).run(list)
}

// Prepare once per batch. No target can be chosen from a later binding.
function statements(db:DatabaseSync){
  const grants=new Map<string,string>()
  const grant=(id:string)=>{
    if(!grants.has(id))grants.set(id,moveGrant(db,id))
    return grants.get(id)!
  }
  const add=db.prepare(`INSERT OR IGNORE INTO memory_move_transfers(id,chat,epoch,localId,kind,previous,destination,
      source,target,sourceGrant,targetGrant,remoteId,revision,hash,remoteHash,metadata,owned,transferred,delivery,removal,safe)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  const job=db.prepare(`INSERT INTO memory_sync_jobs(id,connection,project,chat,localId,kind,hash,metadata,state,createdAt)
    VALUES (?,?,?,?,?,?,?,?,?,?)`)
  return {add,job,grant,withdrawn:withdrawalCheck(db)}
}

export function reconcileLateCopy(db:DatabaseSync,p:Projection){
  const saved=db.prepare(`SELECT h.* FROM memory_moves h JOIN conversations c
    ON c.id=h.chat AND c.epoch=h.epoch AND c.projectId=h.destination WHERE c.id=?`).get(p.chat)
  if(!saved)return
  queueMove(db,p,String(saved.destination),Number(saved.epoch),saved.target?String(saved.target):null,
    statements(db),saved.targetGrant?String(saved.targetGrant):null)
}

function queueMove(db:DatabaseSync,p:Projection,destination:string,epoch:number,target:string|null,
  batch:ReturnType<typeof statements>,approved?:string|null) {
  const meta:Meta=JSON.parse(p.metadata)
  if(!p.owned || meta.personal || meta.incoming || meta.cancelled || p.kind==='manual'&&meta.operation!=='remember' ||
    batch.withdrawn(null,p.localId))return
  const id=randomUUID(),delivery=target?randomUUID():null
  const removed=p.state==='relocated'
  const removal=target===p.connection||removed?null:randomUUID()
  if(!delivery&&!removal)return
  const sourceGrant=meta.grant??batch.grant(p.connection)
  const targetGrant=approved!==undefined?approved:target?batch.grant(target):null
  const added=batch.add.run(id,p.chat,epoch,p.localId,p.kind,p.project,destination,p.connection,
      target,sourceGrant,targetGrant,p.remoteId,p.revision,p.hash,p.remoteHash,p.metadata,p.owned,p.transferred,delivery,removal,+removed)
  if(!added.changes){
    // The cited chat may cross the boundary repeatedly without changing
    // this chat's epoch. A same-server check performs no remote write.
    if(target===p.connection)db.prepare(`UPDATE memory_sync_jobs SET state='pending',issue=NULL,nextAt=0 WHERE id IN (
      SELECT delivery FROM memory_move_transfers WHERE chat=? AND epoch=? AND localId=? AND source=? AND target=source
        AND remoteId=? AND revision=? AND remoteHash=?)
      AND state IN ('pending','committed') AND NOT coalesce(json_extract(metadata,'$.restored'),0)`)
      .run(p.chat,epoch,p.localId,p.connection,p.remoteId,p.revision,p.remoteHash)
    return
  }
  const job=batch.job
  const data=JSON.stringify({move:id})
  const now=Date.now()
  // Commit the delivery key first. Remote-only facts never enter the removal
  // queue until the destination has confirmed the exact new fact.
  if(delivery)job.run(delivery,target,destination,p.chat,p.localId,'moveDeliver',p.hash,data,'pending',now)
  if(removal)job.run(removal,p.connection,p.project,p.chat,p.localId,'moveRemove',p.hash,data,
    p.kind==='manual'?'waiting':'pending',now)
}

// Called once, inside the ownership transaction. An unowned match can be
// hidden, but it never authorizes a new upload or a remote deletion.
export function relocateProjections(db:DatabaseSync,chats:string[],destination:string){
  const list=JSON.stringify(chats)
  cancelOld(db,list)
  const rows=db.prepare(`WITH targets AS (SELECT value FROM json_each(?))
    SELECT p.*,c.epoch,c.projectId currentProject FROM memory_projections p JOIN conversations c ON c.id=p.chat
    WHERE p.state IN ('active','moving','relocated') AND (p.chat IN targets OR EXISTS
      (SELECT 1 FROM json_each(p.metadata,'$.citations') WHERE json_extract(value,'$.conversationId') IN targets)
      OR p.localId IN (SELECT id FROM memory_move_blocks))
    ORDER BY p.state='active' DESC,p.state='moving' DESC,p.rowid DESC`)
    .all(list) as unknown as (Projection & {epoch:number;currentProject:string})[]
  if(!rows.length)return
  const target=moveTarget(db,destination)
  const selected=new Set<string>(),moved=new Set(chats),batch=statements(db)
  const hide=db.prepare(`UPDATE memory_projections SET state='moving' WHERE connection=? AND localId=? AND state='active'`)
  const relabel=db.prepare("UPDATE memory_projections SET project=? WHERE connection=? AND localId=? AND state='active'")
  for(const p of rows){
    const own=moved.has(p.chat)
    const refs:Meta=JSON.parse(p.metadata)
    // Personal is a separate audience. Keep its source and recheck the
    // chat and its citations under their new owner on each read.
    if(refs.personal && (p.kind==='memory'||p.kind==='manual')){
      if(own)relabel.run(p.currentProject,p.connection,p.localId)
      continue
    }
    if(!own && p.project!==p.currentProject)continue
    if(!own && p.state==='active'){
      if(!unavailable(db,p.localId) && validSources(db,refs.citations??[],p.project))continue
    }
    hide.run(p.connection,p.localId)
    // Several servers can still hold a verified fact after two quick
    // moves. Give each live copy its own cleanup, reusing one delivery.
    // A relocated row is only useful if no server still holds the item.
    // A still-present target is verified by the first delivery itself.
    if(!p.owned || selected.has(p.localId) && (p.state==='relocated'||p.connection===target||!own))continue
    selected.add(p.localId)
    // When only a citation moved the owner stays put. Hold the record and
    // verify it there again if its original dependencies become eligible.
    queueMove(db,p,p.currentProject,p.epoch,own?target:p.connection,batch)
  }
  trackExternal(db,rows)
}
