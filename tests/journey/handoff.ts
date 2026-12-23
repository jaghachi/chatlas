import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { readFileSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { publicId } from '../../src/bridge/local'
import { cite } from '../../src/core/library'
import { HubClient } from '../../src/hub/client'
import { accept,prepare } from '../../src/hub/handoff'
import { reserve,restore } from '../../src/hub/restore'
import type { BackupReceipt } from '../../src/hub/snapshot'
import { enroll } from '../../src/main/approvals'
import { GraphStore } from '../../src/main/storage/graph'
import { verifyDatabase } from '../../src/main/storage/migrations'
import { foreground,until } from '../foreground'
import { settleCanvas } from '../gestures'
import { localLease,storagePlan } from '../hubFixture'
import type { Branches,LocalService } from './branches'
import type { visual } from './visual'
import type { discussion } from './discussion'
import { call } from './source'
import { fixture } from './fixture'
import { isolate,pair,shim,type Notes } from './sharing'

export type CanvasResult=Awaited<ReturnType<typeof visual>>
export type Outcome=Awaited<ReturnType<typeof discussion>>

export async function projectFile(s:Branches,notes:Notes,label:string) {
  const {session:{page,app},sample:{root}}=s
  const file=join(root,label+'.json')
  await app.evaluate(({dialog},path)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:path})},file)
  // The exported view includes the camera. Finish the measured layout before
  // reviewing it. A change after review must still fail the single write.
  const options={projectId:s.orchard,chats:[s.id,notes.notes],materials:true,memory:true}
  let plan=await call(page,'planExport',options)
  let stable=0
  for(let i=0;i<16 && stable<2;i++){
    await settleCanvas(page)
    const next=await call(page,'planExport',options)
    stable=next.digest===plan.digest?stable+1:0
    plan=next
  }
  assert.equal(stable,2,'The saved canvas must settle before export review')
  assert.ok(await call(page,'writeExport',{stamp:plan.stamp,confirmed:true}))
  const data=readFileSync(file,'utf8')
  assert.equal(Buffer.byteLength(data),plan.bytes)
  assert.equal(JSON.parse(data).chats.length,2)
  for (const marker of [fixture.markers.credential,fixture.markers.otherProject,fixture.markers.revoked,
    'chatlas-owner.json','CHATLAS_CLIENT_KEY','credentialRef','DISSENT_ONLY']) assert.ok(!data.includes(marker))
  return data
}

export async function handoff(t:TestContext,s:Branches,notes:Notes,canvas:CanvasResult,outcome:Outcome,service:LocalService) {
  const {sample:{root},id,orchard:projectId,session:{page}}=s
  const before=service.requests.length
  const {run,effects}=outcome
  const {plan,identity}=await storagePlan(t)
  const ref={conversationId:id,id:run.id}
  const paired=await pair(s,'Hub reader',{})
  const profile=await call(page,'saveKey',{profileId:null,label:'Unused isolated test',key:fixture.markers.credential})
  assert.ok(!JSON.stringify(profile).includes(fixture.markers.credential))
  // The discussion observes the SQLite commit before the renderer receives it.
  const answer=s.session.rows().at(-1)!.id
  await page.locator('.tree-card.current[data-status="completed"][data-message-id="'+answer+'"]').waitFor()
  const exported=await projectFile(s,notes,'before-handoff')
  assert.ok(exported.includes(fixture.markers.projectDecision))
  assert.ok(exported.includes(fixture.graph.editedTextMarker))
  const original=await call(page,'open',id)
  assert.deepEqual(await call(page,'sent',{conversationId:id,answerId:canvas.original.answerId}),canvas.frozen)
  const workspace=(await call(page,'execution',undefined)).workspace
  const record=await call(page,'debate',ref)
  await s.session.close()
  const keys=[generateKeyPairSync('ed25519').privateKey,generateKeyPairSync('ed25519').privateKey] as const
  const registration=await localLease(t,root)
  const source=registration.open('standalone')
  const editors=source.atomic(db=>keys.map(key=>enroll(db,publicId(key),'editor',Date.now()+1800000)))
  registration.close()
  const move=async(mode:'hub'|'standalone')=>{
    const old=await localLease(t,root)
    const {checkpoint}=await prepare(old,mode,plan)
    old.close()
    const next=await localLease(t,root)
    const state=accept(next,checkpoint.digest)
    assert.equal(state.workspace,workspace)
    next.close()
    return state
  }
  const target=await move('hub')
  const filename=join(root,'test-plan.json')
  writeFileSync(filename,JSON.stringify(plan))
  const hub=await foreground(root,['--plan',filename])
  const left=new HubClient(root,target,keys[0]),right=new HubClient(root,target,keys[1])
  const command=async(line:string)=>{
    const i=hub.lines.length
    hub.send(line)
    await until(()=>hub.lines.length>i)
    const result=JSON.parse(hub.lines[i]!)
    assert.equal(result.error ?? result.backupError,undefined)
    return result
  }
  let snapshot:BackupReceipt
  try {
    await foreground(root,[],false)
    const client=await shim(paired.ownerFile,paired.key)
    try {
      assert.deepEqual((await client.listTools()).tools,[])
      const name='chatlas_search_memory'
      const {decision}=notes
      const source=cite(notes.notes,decision.id,'memory',decision.text,decision.revision)
      const grant={op:'grant',projectId,subject:paired.subject,binding:name,revision:1,permission:'read',
        expires:paired.expires,sources:[source]}
      assert.equal((await command('tool '+JSON.stringify(grant))).applied,'grant')
      assert.deepEqual((await client.listTools()).tools.map(t=>t.name),[name])
      const result=await client.callTool({name,arguments:{query:'Offline field notes'}})
      assert.ok(!result.isError && JSON.stringify(result).includes(fixture.markers.projectDecision))
      isolate(result)
      const revoke={op:'revoke',kind:'client',id:paired.subject}
      assert.equal((await command('tool '+JSON.stringify(revoke))).applied,'revoke')
      await assert.rejects(client.listTools())
    } finally {await client.close()}
    await Promise.all([left.attach(),right.attach()])
    for(const client of [left,right]) {
      assert.deepEqual((await client.invoke('open',id)).messages,original.messages)
      assert.equal((await client.invoke('profiles',undefined)).find(p=>p.id===profile.id)!.available,false)
      await assert.rejects(client.invoke('models',profile.id),{issue:'hubLocked'})
    }
    await left.invoke('select',{conversationId:id,messageId:s.u2})
    await right.invoke('select',{conversationId:id,messageId:s.a2})
    assert.equal((await left.invoke('open',id)).conversation.selectedId,s.u2)
    assert.equal((await right.invoke('open',id)).conversation.selectedId,s.a2)
    assert.deepEqual(await left.invoke('sent',{conversationId:id,answerId:canvas.original.answerId}),canvas.frozen)
    // JSON omits optional undefined fields retained by Electron structured clone.
    assert.deepEqual(await right.invoke('debate',ref),JSON.parse(JSON.stringify(record)))
    assert.equal((await command('revoke '+editors[1])).revoked,true)
    await assert.rejects(right.invoke('open',id))
    snapshot=(await command('backup')).verified
    assert.ok(snapshot.bytes>0)
    assert.ok(!JSON.stringify([hub.lines,hub.errors]).includes(fixture.markers.credential))
  } finally {left.close();right.close();await hub.stop()}
  const backup=join(plan.destination,snapshot.file)
  assert.ok(!readFileSync(backup).includes(fixture.markers.credential))
  const copy=await localLease(t)
  reserve(copy)
  const report=await restore(copy,backup,snapshot.digest,identity)
  assert.ok(report.quarantine && report.branch && report.fts && report.scopedMemory)
  assert.equal(report.workspace,workspace)
  assert.ok(!readFileSync(copy.file).includes(fixture.markers.credential))
  assert.throws(()=>copy.open('standalone'))
  copy.inspect(db=>{
    verifyDatabase(db)
    const tree=db.prepare('SELECT id,parentId,role,text FROM messages WHERE conversationId=? ORDER BY ordinal').all(id)
    assert.deepEqual(tree.map(r=>({...r})),original.messages.map(({id,parentId,role,text})=>({id,parentId,role,text})))
    const graph=new GraphStore(db,()=>{throw Error('Read-only verification')})
    assert.deepEqual(graph.sent(id,canvas.original.answerId),canvas.frozen)
    assert.deepEqual(graph.load(id).materials,original.graph!.materials)
    assert.equal(db.prepare('SELECT state FROM debate_runs WHERE id=?').get(run.id)!.state,'sealed')
    assert.equal(db.prepare('SELECT count(*) n FROM debate_slots WHERE accepted IS NOT NULL').get()!.n,20)
    assert.equal(db.prepare('SELECT count(*) n FROM peer_deliveries').get()!.n,48)
    assert.equal(db.prepare("SELECT count(*) n FROM invocations WHERE effect='write' AND status='success'").get()!.n,1)
    for(const table of ['tool_registry','tool_results','hub_clients','registrations','disclosures','hub_receipts']) {
      assert.equal(db.prepare('SELECT count(*) n FROM '+table).get()!.n,0)
    }
    assert.equal(db.prepare('SELECT count(*) n FROM profiles WHERE available OR credentialRef IS NOT NULL').get()!.n,0)
    assert.equal(db.prepare('SELECT status FROM memory WHERE id=?').get(notes.retired.id)!.status,'forgotten')
    assert.equal(db.prepare('SELECT 1 FROM search_items WHERE id=?').get(notes.retired.id),undefined)
  })
  copy.close()
  const back=await move('standalone')
  assert.equal(back.generation,target.generation+1)
  assert.equal(effects(),1)
  assert.equal(service.requests.length,before)
  t.diagnostic('E2E-06 · hub, fresh scoped read, two clients, offline restore, exact provenance · '+snapshot.bytes+
    ' encrypted bytes, '+report.bytes+' restored in '+report.elapsedMs+' ms')
  return {paired,profile,workspace,original,record}
}
