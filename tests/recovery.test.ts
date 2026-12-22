import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { Lease, archiveFile, reservationFile } from '../src/main/workspace'
import { migrate } from '../src/main/storage/schema'
import { verifyDatabase } from '../src/main/storage/migrations'
import { accept, activate, prepare, recover } from '../src/hub/handoff'
import { checksum, history, snapshot } from '../src/hub/snapshot'
import { deletionLedger,reserve,restore } from '../src/hub/restore'
import { localLease,localOwner,sample,storagePlan,temporaryRoot } from './hubFixture'
import { pending } from './helpers'

test('P6-01 canonical lifetime lock, migration rollback and refusal to initialize missing archives',async t=>{
  const { root,lease,workspace }=await sample(t)
  await assert.rejects(Lease.acquire(join(root,'.')),{ code:'EADDRINUSE' })
  const blank=await localLease(t)
  assert.throws(()=>blank.open('hub'))
  assert.deepEqual(readdirSync(blank.root),[reservationFile])
  lease.close()
  const second=await localLease(t,root)
  assert.throws(()=>second.open('hub'))
  second.write({ ...second.state()!,workspace:randomUUID() })
  assert.throws(()=>second.open('standalone'))
  assert.equal(second.inspect(db=>db.prepare('SELECT workspaceId FROM owner_state').get()!.workspaceId),workspace)
  const legacy=temporaryRoot(t)
  const path=join(legacy,archiveFile)
  {
    using db=new DatabaseSync(path)
    migrate(db,9)
    db.exec("INSERT INTO conversations(id,title,createdAt,updatedAt) VALUES ('a','before',1,1); CREATE TABLE owner_state(dummy TEXT)")
  }
  const failed=await localLease(t,legacy)
  assert.throws(()=>failed.open('standalone'))
  const dir=join(legacy,'migration-recovery')
  for (const file of [path,join(dir,readdirSync(dir)[0]!)]) {
    using db=new DatabaseSync(file,{ readOnly:true })
    verifyDatabase(db,9)
    assert.equal(db.prepare('SELECT title FROM conversations').get()!.title,'before')
  }
})

test('P6-01 each interrupted handoff stage blocks both runtimes until explicit recovery, then round-trips',async t=>{
  const { root,store,lease,workspace,agent,id,memory }=await sample(t)
  const { plan }=await storagePlan(t)
  const original=store.read(id)
  lease.close()
  for (const point of ['preparing','snapshot','pending','accepting','switched']) {
    const before=await localLease(t,root)
    function stop(p:string) { if (p===point) throw new Error('Interrupted') }
    if (['accepting','switched'].includes(point)) {
      const { checkpoint }=await prepare(before,'hub',plan)
      before.close()
      const owner=await localLease(t,root)
      assert.throws(()=>accept(owner,checkpoint.digest,stop),/Interrupted/)
      owner.close()
    } else {
      await assert.rejects(prepare(before,'hub',plan,undefined,stop),/Interrupted/)
      before.close()
    }
    const blocked=await localLease(t,root)
    for (const mode of ['hub','standalone'] as const) assert.throws(()=>blocked.open(mode))
    assert.throws(()=>recover(blocked,randomUUID()))
    recover(blocked,workspace)
    assert.deepEqual(blocked.open('standalone').read(id),original)
    blocked.close()
  }
  for (const mode of ['hub','standalone'] as const) {
    const old=await localLease(t,root)
    const { checkpoint }=await prepare(old,mode,plan)
    old.close()
    const moving=await localLease(t,root)
    assert.throws(()=>accept(moving,'wrong digest'))
    accept(moving,checkpoint.digest)
    moving.close()
    const next=await localOwner(t,root,mode)
    assert.deepEqual(next.store.read(id),original)
    assert.deepEqual(next.store.library.info(id).memories[0],memory)
    assert.deepEqual(next.store.definitions.read(agent),agent)
    assert.equal(next.workspace,workspace)
    next.lease.close()
  }
})

test('P6-04 encrypted online snapshot, sanitized pages, offline verification, interrupt and stale deletion reconciliation',async t=>{
  const { db,store,root,workspace,attempt,id,projectId }=await sample(t)
  const { plan,identity }=await storagePlan(t)
  const marker='NEVER_TRANSFER_CREDENTIAL_MARKER'
  db.prepare("INSERT INTO model_catalogs VALUES ('ollama','cached',0,?,'expired')").run(marker)
  db.prepare("INSERT INTO tool_registry VALUES ('client','id',?)").run(JSON.stringify({ key:marker }))
  db.prepare("INSERT INTO profiles VALUES ('example','Offline','openai','example','apiKey','test',NULL,?,1)").run(marker)
  db.exec(`INSERT INTO invocations(id,subject,projectId,operation,context,hash,grantId,stamp,name,revision,destination,resource,effect,decision,status,start)
    VALUES('write','owner','p','op','{}','digest','grant','stamp','tool',1,'fixture','fixture','write','Checking','running',1)`)
  const removed=store.create(projectId)
  const old=pending(removed)
  store.commit({ attempt:old,selectionAtStart:null,newPrompt:{ parentId:null,text:'erased content' } })
  store.save({ ...old,status:'completed',text:'erased reply' })
  const live=pending(id)
  store.commit({ attempt:live,selectionAtStart:null,newPrompt:{ parentId:attempt.answerId,text:'Pending' } })
  const original=store.read(id)
  const receipt=await snapshot(db,root,plan)
  const file=join(plan.destination,receipt.file)
  assert.equal(readFileSync(file).includes('LOCAL_BRANCH'),false)
  const target=await localLease(t)
  const wrong=(await storagePlan(t)).identity
  await assert.rejects(restore(target,file,receipt.digest,wrong))
  const corrupt=join(plan.destination,'corrupt.age')
  const bad=readFileSync(file)
  bad[bad.length-5]=bad[bad.length-5]!^1
  writeFileSync(corrupt,bad)
  await assert.rejects(restore(target,corrupt,receipt.digest,identity))
  await assert.rejects(restore(target,corrupt,await checksum(corrupt),identity))
  assert.equal(target.state(),undefined)
  await assert.rejects(snapshot(db,root,{ ...plan,destination:join(root,'missing-share') }))
  await assert.rejects(snapshot(db,root,{ ...plan,maxBytes:256 }))
  const controller=new AbortController()
  let transferred=0
  await assert.rejects(snapshot(db,root,plan,{ signal:controller.signal,transferred:n=>{ transferred=n;controller.abort() } }))
  assert.ok(transferred>0 && transferred<receipt.bytes)
  assert.equal(readdirSync(plan.destination).some(file=>file.endsWith('.partial')),false)
  const { Decrypter,Encrypter }=await import('age-encryption')
  const decrypt=new Decrypter()
  decrypt.addIdentity(identity)
  const clear=Buffer.from(await decrypt.decrypt(readFileSync(file)))
  assert.equal(clear.includes(marker),false)
  const split=clear.indexOf(10)
  const manifest=JSON.parse(clear.subarray(0,split).toString())
  assert.equal(manifest.workspace,workspace)
  const incompatible=join(plan.destination,'future.age')
  const age=new Encrypter()
  age.addRecipient(plan.recipient)
  writeFileSync(incompatible,await age.encrypt(Buffer.concat([Buffer.from(JSON.stringify({ ...manifest,schema:999 })),clear.subarray(split)])))
  await assert.rejects(restore(target,incompatible,await checksum(incompatible),identity))
  assert.equal(target.state(),undefined)
  assert.deepEqual(history(root),[receipt])
  assert.equal(await checksum(file),receipt.digest)
  store.library.remove(removed,store.library.previewRemoval(removed).stamp,true)
  const report=await restore(target,file,receipt.digest,identity,deletionLedger(db))
  assert.equal(report.reconciled,1)
  assert.equal(report.fts && report.scopedMemory && report.branch,true)
  t.diagnostic('Checkpoint UTC '+new Date(report.checkpoint).toISOString()+' · encrypted '+receipt.bytes+' bytes · restored '+report.bytes+
    ' bytes in '+report.elapsedMs+' ms')
  assert.equal(readFileSync(target.file).includes(marker),false)
  assert.throws(()=>target.open('standalone'))
  assert.throws(()=>activate(target,'hub',workspace,true,{ ticket:randomUUID() }))
  assert.throws(()=>activate(target,'hub',workspace,false,{ isolated:'I isolated the missing owner '+workspace }))
  target.inspect(copy=>{
    assert.equal(copy.prepare('SELECT status FROM invocations').get()?.status,'unknown')
    assert.equal(copy.prepare('SELECT status FROM attempts WHERE attemptId=?').get(live.attemptId)?.status,'interrupted')
    assert.equal(copy.prepare('SELECT id FROM conversations WHERE id=?').get(removed),undefined)
  })
  assert.deepEqual(store.read(id),original)
  assert.equal(db.prepare('SELECT status FROM invocations').get()!.status,'running')
  assert.equal(store.credentialRef('example'),marker)
})

test('P6-04 a move requires the latest frozen source and a reserved destination, return uses a fresh directory',async t=>{
  const { lease,workspace,root,id,store }=await sample(t)
  const original=store.read(id)
  const { plan,identity }=await storagePlan(t)
  lease.close()
  const source=await localLease(t,root)
  const dest=await localLease(t)
  const code=reserve(dest)
  const { checkpoint,ticket }=await prepare(source,'hub',plan,code)
  source.close()
  const old=await localLease(t,root)
  assert.throws(()=>recover(old,workspace))
  assert.throws(()=>old.open('standalone'))
  const file=join(plan.destination,checkpoint.file)
  const blank=await localLease(t)
  await assert.rejects(restore(blank,file,checkpoint.digest,identity))
  await restore(dest,file,checkpoint.digest,identity)
  assert.throws(()=>activate(dest,'hub',workspace,true,{ ticket:randomUUID() }))
  activate(dest,'hub',workspace,true,{ ticket:ticket! })
  const hub=dest.open('hub')
  assert.deepEqual(hub.read(id),original)
  const added=hub.create()
  dest.close()
  const latest=await localLease(t,dest.root)
  const back=await localLease(t)
  const round=await prepare(latest,'standalone',plan,reserve(back))
  latest.close()
  await restore(back,join(plan.destination,round.checkpoint.file),round.checkpoint.digest,identity)
  activate(back,'standalone',workspace,true,{ ticket:round.ticket! })
  assert.equal(back.open('standalone').read(added).conversation.id,added)
})

test('P7 backup validates a detached large copy while the owner serves reads and handles cancellation',async t=>{
  const { root,db }=await sample(t)
  const { plan }=await storagePlan(t)
  db.prepare("INSERT INTO model_catalogs VALUES ('ollama','cached',0,?,'expired')").run('a'.repeat(5*1024**2))
  const stage=join(root,'chatlas-recovery')
  let reads=0
  const timer=setInterval(()=>{
    assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get()!.n,2)
    reads++
  },10)
  try {
    const first=await snapshot(db,root,plan)
    assert.ok(reads>1)
    assert.ok(first.bytes<1024**2)
    const controller=new AbortController()
    const cancel=setTimeout(()=>controller.abort(),60)
    try {
      await assert.rejects(snapshot(db,root,plan,{signal:controller.signal}),{name:'AbortError'})
    } finally {clearTimeout(cancel)}
    assert.deepEqual(readdirSync(stage),[])
    assert.deepEqual(readdirSync(plan.destination),[first.file])
    assert.deepEqual(history(root),[first])
    assert.equal(db.prepare('SELECT count(*) AS n FROM model_catalogs').get()!.n,1)
  } finally {clearInterval(timer)}
})
