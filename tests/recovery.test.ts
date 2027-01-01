import { downgradeMoves,earlyMoves } from './helpers'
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
import { persistResults,resultResource } from '../src/main/storage/results'
import { Archives } from '../src/main/storage/archives'
import { fileAccess,readChunks } from '../src/main/storage/importFiles'
import { contentTypes,initialImportMemory } from '../src/core/archives'
import { checksum,counts,history,snapshot } from '../src/hub/snapshot'
import { deletionLedger,reserve,restore } from '../src/hub/restore'
import { localLease,localOwner,sample,storagePlan,temporaryRoot } from './hubFixture'
import { pending } from './helpers'
import { MemoryService } from '../src/main/memory/service'
import { Vault } from '../src/main/credentials/vault'
import { inherited } from '../src/core/memory'
import { simulatedMemory } from './memoryFixture'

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

test('Restored memory grants stay locked, captures stay disabled and a later withdrawal prevents re-ingestion',async t=>{
  const {store,db,root,workspace,projectId,id}=await sample(t)
  const {plan,identity}=await storagePlan(t)
  const remote=await simulatedMemory(t)
  const service=new MemoryService(store,Vault.sessionOnly(''),false)
  t.after(()=>service.close())
  const key=await remote.connect(service,projectId)
  await service.admin({op:'bind',project:projectId,confirmed:true,
    binding:{...inherited,connection:key,provider:'gbrain',capture:true,captureSummaries:true,hubEditors:true}})
  const scope={project:projectId,chats:[id],paths:{},unambiguous:false,messages:true,
    assistants:false,summaries:false,memories:false}
  const run=await service.history.analyze(scope)
  const permit={op:'run',action:'start',id:run.id,confirmed:true} as const
  await service.admin(permit)
  const ref=String(db.prepare('SELECT credentialRef FROM memory_connections').get()!.credentialRef)
  const serviceRef=randomUUID()
  db.prepare('INSERT INTO memory_provisioner VALUES (1,?,?,?,?,?)')
    .run(randomUUID(),'https://service.invalid',remote.endpoint,serviceRef,1)
  const receipt=await snapshot(db,root,plan)
  await service.sync.tick()
  const record=service.history.records({project:projectId,offset:0}).records[0]!
  await service.admin({op:'withdraw',connection:key,id:record.id,confirmed:true})
  await service.sync.tick()
  assert.equal(remote.pages.size,0)
  const before=remote.state.requests
  const target=await localLease(t)
  await restore(target,join(plan.destination,receipt.file),receipt.digest,identity,deletionLedger(db))
  assert.equal(readFileSync(target.file).includes(remote.secret),false)
  assert.equal(readFileSync(target.file).includes(ref),false)
  assert.equal(readFileSync(target.file).includes(serviceRef),false)
  activate(target,'standalone',workspace,true,{isolated:'I isolated the missing owner '+workspace})
  const restored=target.open('standalone')
  const next=new MemoryService(restored,Vault.sessionOnly(''),false)
  t.after(()=>next.close())
  const settings=await next.admin({op:'status'})
  assert.equal(settings.connections[0]?.state,'locked')
  assert.equal(settings.provisioning,undefined)
  assert.equal(settings.runs[0]?.state,'paused')
  assert.equal(settings.bindings[projectId]?.capture,false)
  assert.equal(settings.bindings[projectId]?.captureSummaries,false)
  assert.equal(settings.bindings[projectId]?.hubEditors,false)
  await next.sync.tick()
  assert.equal(remote.state.requests,before)
  await next.admin({op:'unlock',id:key,secret:remote.secret,confirmed:true})
  const unlocked=remote.state.requests
  await next.admin({...permit,action:'resume'})
  await next.sync.tick()
  assert.equal((await next.history.analyze(scope)).summary.eligible,0)
  assert.equal(remote.state.requests,unlocked)
  assert.deepEqual(restored.read(id),store.read(id))
})

test('Snapshots restore imported history, folders, Recovery links, attachment bytes and owner summaries',async t=>{
  const {store,db,root,workspace,projectId}=await sample(t)
  const {plan,identity}=await storagePlan(t)
  const dir=temporaryRoot(t)
  const data=Buffer.from('This attachment belongs to the assistant opening.')
  writeFileSync(join(dir,'local.txt'),data)
  writeFileSync(join(dir,'history.json'),JSON.stringify({
    format:'Chatlas Conversations',version:1,provider:'Notebook',conversations:[
      {id:'test',mode:'tree',title:'Weather record',project:{id:'p',name:'Atmosphere'},selected:'second',messages:[
        {id:'first',parent:null,role:'assistant',text:'A forecast.',attachments:[{path:'local.txt'}]},
        {id:'second',parent:'first',role:'assistant',text:'Rain.'},
        {id:'lost',parent:'absent',role:'user',text:'Missing link.'}
      ]}]
  }))
  const api=new Archives(store)
  const preview=await api.preview([dir],{projectId,alias:'Trial',linkLegacy:false,restore:false,
    content:contentTypes,organization:'folders'})
  const imported=api.apply(preview.stamp,true,8,{...initialImportMemory,provision:true})
  assert.equal(imported.added,1)
  const chat=store.list().conversations.find(c=>c.title==='Weather record')!.id
  const summary={key:'d'.repeat(64),messageId:store.read(chat).messages[1]!.id,text:'Owner correction'}
  store.saveSummaries(chat,[summary])
  const client=randomUUID()
  db.prepare("INSERT INTO hub_clients(id,publicKey,role,expires) VALUES (?,?,'editor',?)").run(client,client,Date.now()+60_000)
  const marker='Private editor summary'
  store.forClient(client).saveSummaries(chat,[{...summary,text:marker}])
  const receipt=await snapshot(db,root,plan)
  const target=await localLease(t)
  const report=await restore(target,join(plan.destination,receipt.file),receipt.digest,identity)
  assert.equal(report.counts.import_blobs,1)
  assert.equal(report.counts.import_archive,1)
  assert.equal(report.counts.import_operations,1)
  assert.equal(report.counts.context_summaries,1)
  assert.equal(readFileSync(target.file).includes(marker),false)
  assert.equal(store.forClient(client).readSummaries(chat,[summary.key]).get(summary.key),marker)
  activate(target,'standalone',workspace,true,{isolated:'I isolated the missing owner '+workspace})
  const restored=target.open('standalone')
  const {conversation,messages}=restored.read(chat)
  assert.equal(db.prepare('SELECT state FROM import_operations WHERE id=?').get(imported.operation)?.state,'review')
  const copy=restored.library.db.prepare('SELECT state,memoryOptions FROM import_operations WHERE id=?').get(imported.operation)
  assert.equal(copy?.state,'closed')
  assert.equal(copy?.memoryOptions,null)
  assert.equal(restored.library.db.prepare('SELECT count(*) n FROM import_history WHERE textImportId=?').get(imported.operation)!.n,2)
  assert.equal(restored.readSummaries(chat,[summary.key]).get(summary.key),summary.text)
  assert.deepEqual(messages,store.read(chat).messages)
  assert.equal(conversation.selectedId,messages[1]!.id)
  assert.equal(restored.organizer().folders[restored.organizer().chats[chat]!.folder!]!.name,'Atmosphere')
  const recovered=new Archives(restored).recovery({projectId,offset:0,chat})
  assert.equal(recovered.items[0]!.parent,'absent')
  const reference={conversationId:chat,messageId:messages[0]!.id,id:messages[0]!.attachments![0]!.id}
  const access=fileAccess(restored.library.db,reference)
  assert.deepEqual(Buffer.concat([...readChunks(restored.library.db,access)]),data)
})

test('Recovery preserves version 12 media and citations, excludes browser state and upgrades older offline backups',async t=>{
  const {db,root,workspace,attempt,id}=await sample(t)
  const {plan,identity}=await storagePlan(t)
  const answer=attempt.answerId
  const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==','base64')
  const fileId=randomUUID()
  persistResults(db,answer,{activity:['Search completed'],sources:[{url:'https://example.org/report',title:'Report'}],
    files:[{id:fileId,name:'garden.png',mime:'image/png',size:image.length,origin:'Test model'}]},[{id:fileId,data:image}])
  const marker='DO_NOT_RESTORE_PRIVATE_123'
  db.prepare('INSERT INTO browser_profiles VALUES(?,?)').run(randomUUID(),marker)
  db.prepare('INSERT INTO service_rules VALUES(?,?)').run('ollama-web',JSON.stringify(marker))
  db.prepare('INSERT INTO display_answers VALUES(?,?,?)').run(answer,marker,Date.now()+30000)
  db.prepare('INSERT INTO runtime_runs VALUES(?,?,?,NULL)').run(attempt.attemptId,marker,'turn')
  db.prepare('INSERT INTO codex_projects VALUES(?,?)').run(id,marker)
  const receipt=await snapshot(db,root,plan)
  const file=join(plan.destination,receipt.file)
  const target=await localLease(t)
  const report=await restore(target,file,receipt.digest,identity)
  assert.equal(report.counts.answer_files,1)
  assert.equal(readFileSync(target.file).includes(marker),false)
  assert.equal(db.prepare('SELECT name FROM browser_profiles').get()?.name,marker)
  assert.equal(db.prepare('SELECT workspace FROM codex_projects').get()?.workspace,marker)
  activate(target,'standalone',workspace,true,{isolated:'I isolated the missing owner '+workspace})
  const store=target.open('standalone')
  const result=store.read(id).messages.find(m=>m.id===answer)?.results
  assert.equal(result?.sources[0]?.title,'Report')
  assert.deepEqual(result?.activity,['Search completed'])
  const bytes=resultResource(store.library.db,{op:'image',conversationId:id,answerId:answer,id:fileId}).bytes
  assert.deepEqual(bytes,image)
  assert.equal(store.library.db.prepare('SELECT count(*) AS n FROM attempts').get()!.n,1)
  const {Decrypter,Encrypter}=await import('age-encryption')
  const dec=new Decrypter()
  dec.addIdentity(identity)
  const clear=Buffer.from(await dec.decrypt(readFileSync(file)))
  const split=clear.indexOf(10)
  const header=JSON.parse(clear.subarray(0,split).toString())
  const source=join(temporaryRoot(t),archiveFile)
  writeFileSync(source,clear.subarray(split+1))
  for(const schema of [19,18,17,16,15,14,13,12,11,10]){
    let before
    {
      using legacy=new DatabaseSync(source)
      if(schema===19)earlyMoves(legacy)
      else if(schema===18)downgradeMoves(legacy)
      else legacy.exec(schema===17?'DROP TABLE codex_projects; PRAGMA user_version=17':schema===16?
        `DROP INDEX import_text; ALTER TABLE import_history DROP COLUMN textImportId;
        ALTER TABLE import_history DROP COLUMN transferBlock; DROP TABLE import_operations; PRAGMA user_version=16`:schema===15?
        'DROP TABLE memory_provisioner; DROP TABLE memory_layout; ALTER TABLE memory_connections DROP COLUMN readSources; PRAGMA user_version=15':schema===14?
        `DROP TABLE memory_sync_jobs; DROP TABLE memory_sync_runs; DROP TABLE memory_projections;
        DROP TABLE memory_bindings; DROP TABLE memory_connections; DROP TABLE memory_withdrawals;
        PRAGMA user_version=14`:schema===13?
        `DROP TRIGGER restrict_summary; DROP TRIGGER forget_summary; DROP TRIGGER revoke_summaries;
        DROP TABLE context_summaries; PRAGMA user_version=13`:schema===12?
        `DROP TRIGGER valid_parent; DROP TRIGGER active_answer; DROP TRIGGER remove_recovery_index;
        DROP TABLE import_files; DROP TABLE import_chunks; DROP TABLE import_blobs;
        DROP TABLE import_groups; DROP TABLE import_history; DROP TABLE import_mappings;
        DROP INDEX recovery_by_chat; ALTER TABLE import_archive DROP COLUMN sourceParent;
        ALTER TABLE import_archive DROP COLUMN batch; ALTER TABLE import_archive DROP COLUMN provider;
        PRAGMA user_version=12`:schema===11?
        'DROP TABLE answer_files; DROP TABLE answer_results; DROP TABLE browser_profiles; DROP TABLE display_answers; '+
        'DROP TABLE run_preferences; DROP TABLE service_rules; DROP TABLE tool_revision; PRAGMA user_version=11':
        'DROP TABLE runtime_runs; PRAGMA user_version=10')
      verifyDatabase(legacy,schema)
      assert.deepEqual(deletionLedger(legacy).withdrawals,[])
      before=counts(legacy,schema)
    }
    const raw=readFileSync(source)
    const assets=[{name:archiveFile,sha256:await checksum(source),bytes:raw.byteLength}]
    const age=new Encrypter()
    age.addRecipient(plan.recipient)
    const old=join(plan.destination,'v'+schema+'.age')
    writeFileSync(old,await age.encrypt(Buffer.concat([Buffer.from(JSON.stringify({...header,counts:before,assets,schema})+'\n'),raw])))
    const digest=await checksum(old)
    const destination=await localLease(t)
    const result=await restore(destination,old,digest,identity)
    assert.equal(result.counts.answer_files,schema>=12?before.answer_files:0)
    assert.equal(result.counts.context_summaries,schema>=14?before.context_summaries:0)
    assert.equal(result.counts.memory_connections,0)
    assert.equal(result.counts.messages,before.messages)
    destination.inspect(copy=>verifyDatabase(copy))
    assert.equal(await checksum(old),digest)
    activate(destination,'standalone',workspace,true,{isolated:'I isolated the missing owner '+workspace})
    const recovered=destination.open('standalone')
    assert.match(recovered.read(id).messages.at(-1)!.text,/LOCAL_BRANCH/)
    assert.equal(recovered.library.db.prepare('SELECT count(*) AS n FROM attempts').get()!.n,1)
  }
})

test('A restored checkpoint applies later moves before rebuilding the index and keeps external work paused',async t=>{
  const {db,store,id,projectId,root,workspace,memory}=await sample(t)
  const {plan,identity}=await storagePlan(t)
  const a=await simulatedMemory(t,'original'),b=await simulatedMemory(t,'destination')
  const service=new MemoryService(store,Vault.sessionOnly(''),false)
  t.after(()=>service.close())
  const other=store.library.change({op:'create',name:'Destination'})
  const from=await a.enable(service,projectId,true)
  const to=await b.enable(service,other)
  const fresh=store.create(projectId)
  const input=pending(fresh)
  store.commit({attempt:input,selectionAtStart:null,newPrompt:{parentId:null,text:'Authorized page'}})
  store.save({...input,status:'completed',text:'Finished'})
  await service.sync.tick()
  const before=await snapshot(db,root,plan)
  store.library.change({op:'move',chats:[id,fresh],projectId:other})
  const after=await snapshot(db,root,plan)
  await service.sync.tick()
  b.state.drop='put_page'
  await service.sync.tick()
  const sent=db.prepare("SELECT id FROM memory_sync_jobs WHERE kind='moveDeliver' AND state='verify'").get()!
  assert.ok(sent)
  const uncertain=await snapshot(db,root,plan)
  for(const checkpoint of [before,after,uncertain]){
    const calls=[a.state.requests,b.state.requests]
    const target=await localLease(t)
    const report=await restore(target,join(plan.destination,checkpoint.file),checkpoint.digest,identity,deletionLedger(db))
    assert.equal(report.counts.memory_moves,2)
    activate(target,'standalone',workspace,true,{isolated:'I isolated the missing owner '+workspace})
    const next=target.open('standalone'),restored=new MemoryService(next,Vault.sessionOnly(''),false)
    t.after(()=>restored.close())
    assert.equal(next.library.scope(id).projectId,other)
    assert.equal(next.library.info(id).memories.find(m=>m.id===memory.id)?.status,'accepted')
    assert.equal(next.library.search({projectId,query:'Orchard storage'}).matches.length,0)
    assert.equal(next.library.search({projectId:other,query:'Orchard storage'}).matches.length,1)
    assert.ok(!next.library.db.prepare("SELECT 1 FROM memory_projections WHERE state='active'").get())
    if(checkpoint===after)assert.equal(next.library.db.prepare("SELECT count(*) n FROM memory_sync_jobs WHERE kind LIKE 'move%' AND state='failed'").get()?.n,2)
    await restored.sync.tick()
    assert.deepEqual([a.state.requests,b.state.requests],calls)
    await restored.admin({op:'unlock',id:from,secret:a.secret,confirmed:true})
    await restored.admin({op:'unlock',id:to,secret:b.secret,confirmed:true})
    const unlocked=[a.state.requests,b.state.requests]
    await restored.sync.tick()
    assert.deepEqual([a.state.requests,b.state.requests],unlocked)
    if(checkpoint===uncertain){
      await restored.admin({op:'retry',id:String(sent.id)})
      await restored.sync.tick()
      assert.equal(b.calls.find(c=>c.name==='get_write_request')?.args.request_id,sent.id)
      assert.equal(b.calls.filter(c=>c.name==='put_page').length,1)
      assert.equal(next.library.db.prepare("SELECT connection FROM memory_projections WHERE state='active'").get()?.connection,to)
    }
  }
})

test('Move · an interrupted v18 upgrade preserves approval, evidence and the verified recovery copy',async t=>{
  const root=temporaryRoot(t)
  const path=join(root,archiveFile)
  const chat=randomUUID(),id=randomUUID(),source=randomUUID()
  {
    using db=new DatabaseSync(path)
    migrate(db,18)
    db.prepare("INSERT INTO conversations(id,title,createdAt,updatedAt) VALUES (?,'Pre-move archive',1,1)").run(chat)
    db.prepare(`INSERT INTO memory SELECT ?,1,projectId,id,'Owner','project','fact','Preserved','[]',1,'accepted',NULL
      FROM conversations WHERE id=?`).run(id,chat)
    db.prepare('INSERT INTO dependent_sources VALUES (?,?,?,?)').run(chat,id,chat,source)
    // Force a DDL failure after the first new tables and indexes are created.
    db.exec('CREATE TABLE memory_move_transfers(dummy TEXT)')
  }
  const failed=await localLease(t,root)
  assert.throws(()=>failed.open('standalone'))
  const dir=join(root,'migration-recovery')
  assert.equal(readdirSync(dir).length,1)
  for(const file of [path,join(dir,readdirSync(dir)[0]!)]){
    using db=new DatabaseSync(file,{readOnly:true})
    verifyDatabase(db,18)
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_moves'").get(),undefined)
    assert.equal(db.prepare('SELECT status FROM memory WHERE id=?').get(id)!.status,'accepted')
    assert.equal(db.prepare('SELECT sourceId FROM dependent_sources WHERE id=?').get(id)!.sourceId,source)
  }
})

test('Move repair · an active owner automatically resumes a v18 scan across batches with no provider',async t=>{
  const {root,lease,db,id,projectId}=await sample(t)
  downgradeMoves(db)
  db.prepare('UPDATE conversations SET epoch=epoch+1 WHERE id=?').run(id)
  const insert=db.prepare("INSERT INTO memory VALUES (?,1,?,?,'Owner','project','fact','Unconfirmed','[]',1,'review',NULL)")
  for(let i=0;i<131;i++)insert.run(randomUUID(),projectId,id)
  lease.close()
  const upgraded=await localOwner(t,root)
  const progress=()=>upgraded.db.prepare('SELECT done,skipped,restored FROM memory_move_repair').get()!
  await t.waitFor(()=>assert.equal(progress().done,1))
  assert.equal(progress().skipped,131)
  assert.equal(progress().restored,0)
  assert.equal(upgraded.db.prepare("SELECT count(*) n FROM memory WHERE status='review'").get()!.n,131)
  assert.equal(upgraded.db.prepare('SELECT 1 FROM memory_sync_jobs').get(),undefined)
  verifyDatabase(upgraded.db)
  assert.deepEqual(upgraded.db.prepare('PRAGMA foreign_key_check').all(),[])
  upgraded.lease.close()
  const again=await localOwner(t,root)
  assert.equal(again.db.prepare('SELECT skipped FROM memory_move_repair').get()?.skipped,131)
  assert.equal(readdirSync(join(root,'migration-recovery')).length,1)
})
