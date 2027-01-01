import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync,randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { Lease } from '../src/main/workspace'
import { accept,prepare } from '../src/hub/handoff'
import { enroll } from '../src/main/approvals'
import { publicId } from '../src/bridge/local'
import { HubClient } from '../src/hub/client'
import { storagePlan } from './hubFixture'
import { button,desktop,send,settled,temporaryProfile } from './harness'
import { foreground,until } from './foreground'
import { pointFixtureAtStub,stub } from './stub'
import { peerReply,task } from './debateFixture'
import { versionOf } from '../src/core/agents'
import { issues } from '../src/core/contracts'

test('P6-01/02 enrolled desktop detaches while npm hub streams and the same SQLite archive returns to standalone',async t=>{
  const service=await stub(t)
  const root=temporaryProfile(t)
  const { plan }=await storagePlan(t)
  const desktopOwner=await desktop(root)
  let chat:string
  try {
    const { page,app }=desktopOwner
    const profileId=await page.getByLabel('Connection',{exact:true}).inputValue()
    assert.match(profileId,/^ollama:/)
    await page.waitForFunction(()=>document.querySelector<HTMLSelectElement>('[aria-label="Model"]')?.value==='test:1')
    await send(page,'First from desktop')
    await settled(page,2)
    chat=String(desktopOwner.db.prepare('SELECT currentId FROM workspace').get()?.currentId)
    await assert.rejects(Lease.acquire(root),{ code:'EADDRINUSE' })
    await app.evaluate(({ dialog })=>{
      dialog.showMessageBox=async()=>({ response:1,checkboxChecked:false })
    })
    await button(page,'Settings').click()
    await button(page,'Hub').click()
    await button(page,'Manage hub access').click()
    await page.getByLabel(/Include the local default/).check()
    const protection=await page.evaluate(()=>window.chatlas.protection(undefined))
    assert.ok(protection.ok)
    await button(page,'Authorize this desktop').click()
    if(protection.value==='session'){
      await page.getByText(issues.vault,{exact:true}).first().waitFor()
      assert.equal(desktopOwner.db.prepare('SELECT 1 FROM hub_clients').get(),undefined)
      assert.equal(desktopOwner.db.prepare('SELECT settings FROM owner_state').get()?.settings,null)
      return t.skip('Enrolled desktop handoff requires protected credential storage')
    }
    await button(page,'Renew desktop access').waitFor()
    assert.deepEqual(JSON.parse(String(desktopOwner.db.prepare('SELECT settings FROM owner_state').get()?.settings)),
      { profileId,model:'test:1' })
  } finally { await desktopOwner.close() }
  const source=await Lease.acquire(root)
  const move=await prepare(source,'hub',plan)
  source.close()
  const transition=await Lease.acquire(root)
  accept(transition,move.checkpoint.digest)
  transition.close()
  const file=join(root,'test-plan.json')
  writeFileSync(file,JSON.stringify({ ...plan,intervalHours:1 }))
  const owner=await foreground(root,['--plan',file])
  const gate=Promise.withResolvers<void>()
  service.release=gate.promise
  try {
    await foreground(root,[],false)
    const client=await desktop(root)
    try {
      await client.page.locator('.hub-host').getByText(/Running on/).or(client.page.locator('.hub-host')).first().waitFor()
      await client.page.waitForFunction(()=>document.querySelector<HTMLSelectElement>('[aria-label="Model"]')?.value==='test:1')
      await settled(client.page,2)
      const state=await client.page.evaluate(()=>window.chatlas.execution(undefined))
      assert.ok(state.ok && state.value.mode==='hub')
      assert.equal(await button(client.page,'Browser panel').count(),0)
      assert.equal(await button(client.page,'Tool services').count(),0)
      const forbidden=await client.page.evaluate(async chat=>Promise.all([
        window.chatlas.browser({op:'status',chat,anchor:null}),
        window.chatlas.toolSettings({op:'read',chat}),
        window.chatlas.review({op:'status'}),
        window.chatlas.resultResource({op:'source',answerId:chat,conversationId:chat,index:0})
      ]),chat)
      for(const denied of forbidden)assert.deepEqual(denied,{ok:false,issue:'hubLocal'})
      await send(client.page,'Accepted by hub')
      await until(()=>service.requests.length===2)
      await until(()=>client.counts()===2)
    } finally { await client.close() }
    assert.ok(owner.running())
    gate.resolve()
    await until(()=>{
      owner.send('health')
      return owner.lines.slice(1).some(line=>JSON.parse(line).active===0)
    })
    owner.send('backup')
    await until(()=>owner.lines.some(line=>JSON.parse(line).verified))
    const again=await desktop(root)
    try {
      await settled(again.page,4)
      assert.equal(again.rows().at(-1)?.status,'completed')
      assert.ok(String(again.rows().at(-1)?.text).includes('Reply 2'))
      assert.equal(again.rows().at(-1)?.conversationId,chat)
      assert.equal(service.requests.length,2)
    } finally { await again.close() }
  } finally { gate.resolve();await owner.stop() }
  assert.equal(JSON.parse(owner.lines.at(-1)!).status,'stopped')
  const reverse=await Lease.acquire(root)
  const back=await prepare(reverse,'standalone',plan)
  reverse.close()
  const end=await Lease.acquire(root)
  accept(end,back.checkpoint.digest)
  end.close()
  const restored=await desktop(root)
  try {
    await settled(restored.page,4)
    assert.equal(restored.rows().at(-1)?.conversationId,chat)
    assert.equal(service.requests.length,2)
  } finally { await restored.close() }
})

test('P6-02 abrupt foreground host termination during C3 requires review and resumes with 48 unique peer deliveries',async t=>{
  const service=await stub(t)
  service.context=32768
  service.respond=peerReply
  service.suspended=messages=>task(messages)?.marker==='C3'
  const root=temporaryProfile(t)
  const { plan }=await storagePlan(t)
  const initial=await Lease.acquire(root)
  const store=initial.open('standalone')
  store.setAvailability('ollama',true)
  pointFixtureAtStub(store.library.db)
  const project=store.library.change({ op:'create',name:'Recover' })
  const chat=store.create(project)
  const note=store.graph.insert(chat,0,{ kind:'note',body:'Controlled field data',title:'Field',sources:[] },
    { x:0,y:0,width:330,height:180 }).materials[0]!
  const key=generateKeyPairSync('ed25519').privateKey
  enroll(store.library.db,publicId(key),'editor',Date.now()+300000)
  const group=versionOf(store.definitions.change({ op:'save',data:{ kind:'group',name:'Test',slots:['A','B','C','D']
    .map(alias=>({ id:randomUUID(),alias })) } }))
  initial.close()
  const moving=await Lease.acquire(root)
  const { checkpoint }=await prepare(moving,'hub',plan)
  moving.close()
  const activating=await Lease.acquire(root)
  const target=accept(activating,checkpoint.digest)
  activating.close()
  const first=await foreground(root)
  const left=new HubClient(root,target,key)
  let run:string
  try {
    first.send('approvals '+project)
    await until(()=>first.lines.length>1)
    assert.deepEqual(JSON.parse(first.lines[1]!),{ approvals:[] })
    await left.attach()
    const setup=await left.invoke('reviewDebate',{ conversationId:chat,model:'test:1',profileId:'ollama',
      origin:null,ref:group,question:'Recover field notes?',sources:[{ id:note.id,revision:1 }],memory:[],branch:false })
    const result=await left.invoke('launchDebate',{ stamp:setup.stamp,confirmed:true,expected:1,box:{ x:100,y:100,width:330,height:240 } })
    run=result.id
    await until(()=>!first.running() || service.requests.some(row=>task(row.messages)?.marker==='C3'))
    assert.ok(first.running())
    assert.equal(service.requests.length,11)
  } finally { await first.stop(true);left.close() }
  const ref={ id:run,conversationId:chat }
  const standalone=await Lease.acquire(root)
  assert.throws(()=>standalone.open('standalone'))
  standalone.close()
  service.suspended=undefined
  const second=await foreground(root)
  const client=new HubClient(root,target,key)
  try {
    await client.attach()
    const old=await client.invoke('debate',ref)
    assert.equal(old.state,'interrupted')
    assert.equal(old.attempts.filter(a=>a.accepted).length,10)
    assert.equal(service.requests.length,11)
    const lost=old.attempts.find(a=>a.status==='interrupted')!
    await client.invoke('controlDebate',{ ...ref,op:'retry',attemptId:lost.id,confirmed:true })
    await until(async()=> (await client.invoke('debate',ref)).state==='sealed',20000)
    const done=await client.invoke('debate',ref)
    assert.equal(done.attempts.filter(a=>a.accepted).length,20)
    assert.equal(done.attempts.length,21)
    assert.equal(new Set(done.deliveries.map(d=>d.round+'/'+d.source+'/'+d.recipient)).size,48)
    assert.equal(done.deliveries.length,48)
    for (const a of old.attempts.filter(v=>v.accepted)) assert.ok(done.attempts.some(b=>b.id===a.id && b.accepted && b.text===a.text))
    assert.equal(service.requests.length,21)
    assert.ok(service.shows>=21 && service.tags>=21,'each attempt still verifies the current model')
    assert.equal(service.reusedChatSockets,0,'user content must have a separate direct connection')
    t.diagnostic(service.metadataRequests+' metadata requests over '+service.metadataSockets+' loopback connections')
    assert.ok(service.metadataSockets*2<service.metadataRequests)
  } finally { client.close();await second.stop() }
})
