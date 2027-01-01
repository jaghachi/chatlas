import { createHash,randomUUID } from 'node:crypto'
import { createReadStream, lstatSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { check } from '../core/errors'
import { indexMessages } from '../core/conversations'
import type { Message } from '../core/contracts'
import { migrate } from '../main/storage/schema'
import { schemaVersion,verifyDatabase,versionOf } from '../main/storage/migrations'
import { Lease, archiveFile, canary, ownerRow, probeWorkspace, reservationFile } from '../main/workspace'
import { Library } from '../main/storage/library'
import { trackMove,trackExternal,refreshMoveLinks } from '../main/storage/moveLinks'
import { pauseMoveJobs } from '../main/storage/memorySchema'
import { inherited } from '../core/memory'
import { unassigned } from '../core/library'
import { prepareSearch } from '../main/storage/librarySchema'
import { ownership, revokeMemory } from '../main/storage/policy'
import { recall } from '../main/storage/recall'
import { asWeb, checksum, chunks, counts, manifest, maxSize, privateStage, saveStream, space, type Manifest } from './snapshot'

const reservation='chatlas-destination.json'
export function reserve(lease:Lease) {
  check(readdirSync(lease.root).every(file=>file===reservationFile),'storage')
  const id=randomUUID()
  writeFileSync(join(lease.root,reservation),JSON.stringify({ id,root:lease.root }),{ flag:'wx',mode:0o600,flush:true })
  return id
}

export function deletionLedger(db:DatabaseSync) {
  return { workspace:ownerRow(db).workspace,rows:db.prepare('SELECT kind,id,at FROM deletion_log').all(),
    erased:db.prepare('SELECT * FROM erased_sources').all(),forgotten:db.prepare('SELECT id FROM forgotten').all(),
    withdrawals:versionOf(db)>=15?db.prepare('SELECT * FROM memory_withdrawals').all():[],
    moves:versionOf(db)>=19?db.prepare(`SELECT h.*,c.projectId,c.epoch currentEpoch FROM memory_moves h
      JOIN conversations c ON c.id=h.chat ORDER BY h.epoch`).all():[] }
}

function reconcile(db:DatabaseSync,library:Library,ledger:ReturnType<typeof deletionLedger>) {
  check(ledger.workspace===ownerRow(db).workspace,'restricted')
  for (const row of ledger.rows) {
    const id=String(row.id)
    if (row.kind==='chat' && db.prepare('SELECT 1 FROM conversations WHERE id=?').get(id)) {
      library.remove(id,library.previewRemoval(id).stamp,true)
    } else if (row.kind==='memory') {
      revokeMemory(db,[id])
      db.prepare("UPDATE memory SET status='forgotten',text='',sources='[]' WHERE id=?").run(id)
    }
    db.prepare('INSERT OR IGNORE INTO deletion_log VALUES (?,?,?)').run(String(row.kind),id,Number(row.at))
  }
  for (const r of ledger.erased) db.prepare('INSERT OR IGNORE INTO erased_sources VALUES (?,?)').run(String(r.fingerprint),Number(r.at))
  for (const r of ledger.forgotten) db.prepare('INSERT OR IGNORE INTO forgotten VALUES (?)').run(String(r.id))
  for (const r of ledger.withdrawals) {
    db.prepare('INSERT OR IGNORE INTO memory_withdrawals VALUES (?,?,?,?,?)')
      .run(r.connection!,r.object!,r.remoteId!,r.localId!,r.at!)
    if(r.object!=='evidence')db.prepare("UPDATE memory_projections SET state='withdrawn' WHERE connection=? AND localId=? AND remoteId=?")
      .run(r.connection!,r.localId!,r.remoteId!)
  }
  const moved=new Set<string>()
  for(const row of ledger.moves){
    const chat=String(row.chat),destination=String(row.projectId)
    const original=db.prepare('SELECT epoch FROM conversations WHERE id=?').get(chat)
    if(!original)continue
    db.prepare('INSERT OR IGNORE INTO memory_moves(chat,epoch,batch,previous,destination,at,target,targetGrant) VALUES (?,?,?,?,?,?,?,?)')
      .run(chat,row.epoch!,row.batch!,row.previous!,row.destination!,row.at!,row.target??null,row.targetGrant??null)
    if(Number(original.epoch)>=Number(row.currentEpoch))continue
    if(!db.prepare('SELECT 1 FROM projects WHERE id=?').get(destination)){
      // A project created after the checkpoint has no verified settings in
      // this copy. Keep its identity without inheriting broad sharing rules.
      db.prepare('INSERT INTO projects(id,name,recall) VALUES (?,?,0)').run(destination,'Recovered '+destination)
      db.prepare('INSERT INTO memory_bindings VALUES (?,?,1,0)').run(destination,JSON.stringify({...inherited,mode:'isolated'}))
    }
    moved.add(chat)
    db.prepare('UPDATE conversations SET projectId=?,epoch=? WHERE id=?').run(destination,row.currentEpoch!,chat)
    db.prepare(`UPDATE memory SET projectId=?,status=CASE WHEN ? AND status IN ('accepted','proposal') THEN 'review'
      ELSE status END WHERE conversationId=?`).run(destination,+(destination===unassigned&&row.epoch!==row.currentEpoch),chat)
  }
  if(moved.size){
    trackMove(db,[...moved])
    const ids=JSON.stringify([...moved])
    const inactive=db.prepare(`WITH targets AS (SELECT value FROM json_each(?))
      UPDATE memory_projections SET state='moving' WHERE state='active' AND
        (chat IN targets OR EXISTS(SELECT 1 FROM json_each(metadata,'$.citations') WHERE json_extract(value,'$.conversationId') IN targets))
        RETURNING connection,kind,remoteId`).all(ids)
    trackExternal(db,inactive.map(p=>({connection:String(p.connection),kind:String(p.kind),remoteId:String(p.remoteId)})))
    db.exec('UPDATE projects SET revision=revision+1')
  }
}

function rebuild(file:string,meta:Manifest,ledger?:ReturnType<typeof deletionLedger>) {
  using db=new DatabaseSync(file)
  db.exec('PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL')
  // Check the authenticated source version and manifest before upgrading
  // the detached copy. The live workspace and original ciphertext stay intact.
  verifyDatabase(db,meta.schema)
  probeWorkspace(db,meta,'quarantine')
  const expected=counts(db,meta.schema)
  check(Object.keys(expected).length===Object.keys(meta.counts).length &&
    Object.keys(expected).every(table=>expected[table]===meta.counts[table]),'storage')
  check(!db.prepare(`SELECT 1 FROM profiles WHERE credentialRef IS NOT NULL OR available<>0
      UNION ALL SELECT 1 FROM hub_clients UNION ALL SELECT 1 FROM registrations
      UNION ALL SELECT 1 FROM tool_registry UNION ALL SELECT 1 FROM tool_results
      UNION ALL SELECT 1 FROM invocations WHERE status IN ('pending','running')
      UNION ALL SELECT 1 FROM attempts WHERE status IN ('pending','streaming')
      UNION ALL SELECT 1 FROM debate_runs WHERE state='running'
      UNION ALL SELECT 1 FROM debate_attempts WHERE status='streaming'`).get(),'storage')
  if(meta.schema<schemaVersion){
    db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE')
    try {
      migrate(db)
      verifyDatabase(db)
      db.exec('DELETE FROM runtime_runs; COMMIT; PRAGMA foreign_keys=ON')
    } catch(error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  db.exec('BEGIN IMMEDIATE')
  check(!db.prepare(`SELECT 1 FROM memory_connections WHERE credentialRef IS NOT NULL
    UNION ALL SELECT 1 FROM memory_provisioner`).get(),'storage')
  const library=new Library(db,run=>run())
  if (ledger) reconcile(db,library,ledger)
  refreshMoveLinks(db)
  db.exec(pauseMoveJobs)
  // A backup has no current authority to replay an external write. Historical
  // runs require resume. Ambiguous deliveries and pending withdrawals wait for
  // the owner to retry them, even after a credential is supplied.
  db.exec(`UPDATE memory_sync_jobs SET state='cancelled' WHERE state='pending' AND run IS NULL AND kind!='withdraw';
    UPDATE memory_sync_jobs SET state='failed',issue='memoryLocked',metadata=json_set(metadata,'$.uncertain',1),nextAt=0
      WHERE state IN ('verify','writing') OR (state='pending' AND kind='withdraw');`)
  check(!db.prepare(`SELECT 1 FROM display_answers UNION ALL SELECT 1 FROM browser_profiles
    UNION ALL SELECT 1 FROM runtime_runs UNION ALL SELECT 1 FROM codex_projects
    UNION ALL SELECT 1 FROM service_rules WHERE owner='ollama-web'
    OR owner LIKE 'resources/%'`).get(),'storage')
  const fts=prepareSearch(db,true)
  db.exec('COMMIT')
  canary(db,meta,'quarantine')
  const chat=db.prepare('SELECT id,projectId FROM conversations WHERE nextOrdinal>1 ORDER BY updatedAt DESC LIMIT 1').get()
  if (chat) {
    const messages=db.prepare(`SELECT m.*, h.messageId IS NOT NULL AS imported, h.kind AS contentKind FROM messages m
      LEFT JOIN import_history h ON h.messageId=m.id WHERE conversationId=? ORDER BY ordinal`).all(chat.id!)
    indexMessages(messages as unknown as Message[],String(chat.id))
  }
  const sample=db.prepare(`SELECT m.conversationId,m.projectId,m.text FROM memory m JOIN conversations c ON c.id=m.conversationId
    WHERE m.status='accepted' AND m.scope='project' AND c.projectId=m.projectId AND
      m.id NOT IN (SELECT id FROM restricted_items) LIMIT 1`).get()
  if (sample && ownership(db,String(sample.conversationId)).state!=='trash') {
    const scope={ projectId:String(sample.projectId) },id=String(sample.conversationId)
    const plan=recall(db,{ conversationId:id,query:String(sample.text).slice(0,120),room:4096,represented:[] },
      library.version(id),undefined,scope)
    check(plan.included.every(e=>ownership(db,e.source.conversationId).projectId===scope.projectId),'storage')
  }
  const interrupted=db.prepare(`SELECT id FROM debate_runs WHERE state IN ('interrupted','blocked','paused') LIMIT 1`).get()
  if (interrupted) db.prepare('SELECT count(*) FROM peer_deliveries WHERE run=?').get(interrupted.id!)
  return { fts,counts:counts(db),branch:!!chat,scopedMemory:!!sample,pausedDebate:!!interrupted }
}

export async function restore(lease:Lease,file:string,expected:string,identity:string,ledger?:ReturnType<typeof deletionLedger>) {
  const start=performance.now()
  const files=readdirSync(lease.root).filter(name=>name!==reservationFile)
  if (!files.length) reserve(lease)
  else check(files.includes(reservation) && files.every(name=>[reservation,'chatlas-recovery'].includes(name)),'storage')
  const { id,root }=z.strictObject({ id:z.uuid(),root:z.string() }).parse(JSON.parse(readFileSync(join(lease.root,reservation),'utf8')))
  check(root===lease.root && lstatSync(file).isFile() && statSync(file).size<=maxSize && await checksum(file)===expected,'storage')
  const { Decrypter }=await import('age-encryption')
  const age=new Decrypter()
  age.addIdentity(identity)
  // Authenticate the exact ciphertext consumed, including when the source
  // resides on an untrusted or changing backup destination.
  const hash=createHash('sha256')
  const stream=createReadStream(file)
  async function* ciphertext() {
    for await (const part of stream){hash.update(part);yield part}
  }
  const data=await age.decrypt(asWeb(ciphertext())).catch(error=>{ stream.destroy();throw error })
  const stage=privateStage(root)
  const path=join(stage,archiveFile)
  let header:Manifest|undefined
  async function* unwrap() {
    let buf=Buffer.alloc(0)
    for await (const chunk of chunks(data)) {
      if (header) { yield chunk; continue }
      const n=chunk.indexOf(10)
      buf=Buffer.concat([buf,n===-1?chunk:chunk.subarray(0,n)])
      check(buf.length<=65536,'storage')
      if (n===-1) continue
      header=manifest.parse(JSON.parse(buf.toString('utf8')))
      if (header.transfer) check(header.transfer.destination===id,'restricted')
      space(root,header.assets[0].bytes*2)
      yield chunk.subarray(n+1)
    }
  }
  try {
    const size=await saveStream(path,unwrap(),maxSize)
    check(hash.digest('hex')===expected && header && header.assets[0].bytes===size && header.assets[0].sha256===await checksum(path),'storage')
    const result=rebuild(path,header,ledger)
    lease.write({ workspace:header.workspace,generation:header.generation,version:1,
      phase:'quarantine',mode:'standalone',ticket:header.transfer?.proof,checkpoint:expected,at:Date.now() })
    renameSync(path,lease.file)
    return { ...result,workspace:header.workspace,checkpoint:header.at,bytes:size,elapsedMs:Math.round(performance.now()-start),
      reconciled:ledger?.rows.length ?? 0,quarantine:true }
  } finally { stream.destroy();rmSync(stage,{ recursive:true,force:true }) }
}
