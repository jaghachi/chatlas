import assert from 'node:assert/strict'
import { generateKeyPairSync,randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { publicId } from '../../src/bridge/local'
import { versionOf } from '../../src/core/agents'
import { HubClient } from '../../src/hub/client'
import { Hub } from '../../src/hub/owner'
import { accept,prepare } from '../../src/hub/handoff'
import { enroll } from '../../src/main/approvals'
import { Ollama } from '../../src/main/providers/ollama'
import { snapshot } from '../../src/hub/snapshot'
import { peerReply } from '../debateFixture'
import { until } from '../foreground'
import { request } from '../helpers'
import { localLease,sample,storagePlan } from '../hubFixture'
import { stub } from '../stub'
import { disk,Samples } from './samples'

test('measured host, two editors, 20 attach/stream/cancel/detach cycles and four peers',{timeout:240000},async t=>{
  const soak=process.env.CHATLAS_BENCH_CASE==='soak'
  const cycles=soak?100:20
  const data=new Samples(soak?'soak':'clients')
  const service=await stub(t)
  service.context=32768
  service.respond=peerReply
  const { db,store,id,projectId,root,lease,attempt }=await sample(t)
  const group=versionOf(store.definitions.change({op:'save',data:{kind:'group',name:'Four',
    slots:['A','B','C','D'].map(alias=>({id:randomUUID(),alias}))}}))
  const key=()=>{
    const privateKey=generateKeyPairSync('ed25519').privateKey
    const subject=enroll(db,publicId(privateKey),'editor',Date.now()+3600000)
    return {privateKey,subject}
  }
  const a=key(),b=key()
  const {plan:planForBackup}=await storagePlan(t)
  lease.close()
  const source=await localLease(t,root)
  const {checkpoint}=await prepare(source,'hub',planForBackup)
  source.close()
  const activating=await localLease(t,root)
  const target=accept(activating,checkpoint.digest)
  activating.close()
  const filename=join(root,'chatvas.sqlite')
  const hub=new Hub(await localLease(t,root),new Ollama())
  await hub.start()
  const connect=(user:typeof a)=>new HubClient(root,target,user.privateKey)
  const endSampling=await data.delay('work')
  const idle=hub.health()
  assert.equal(idle.active+idle.debates+idle.waits+idle.tools.active+idle.tools.pending,0)
  const quiet=()=>{
    const health=hub.health()
    assert.equal(health.active+health.debates+health.waits,0)
    assert.deepEqual(health.tools,idle.tools)
    assert.ok(health.events<=2*96)
    assert.ok(health.eventBytes<=2*4*1024**2)
    data.add('bufferedEvents',health.events)
    data.add('bufferedBytes',health.eventBytes)
    data.add('active',health.active)
    data.add('subscriptions',health.waits+health.tools.subscriptions)
  }
  try {
    const file=hub.runtime.store.library.db
    data.add('initialBytes',disk(filename))
    for(let i=0;i<cycles;i++) {
      const left=connect(a),right=connect(b)
      try {
        const start=performance.now()
        const [first]=await Promise.all([left.attach(),right.attach()])
        data.since('attachPair',start)
        let cursor=first.cursor
        const chat=await data.during('open',()=>left.invoke('open',id))
        assert.equal(chat.conversation.projectId,projectId)
        if(!i) {
          await right.invoke('open',id)
          await right.invoke('select',{conversationId:id,messageId:attempt.promptId})
        }
        assert.equal((await right.invoke('open',id)).conversation.selectedId,attempt.promptId)
        await left.invoke('select',{conversationId:id,messageId:attempt.answerId})
        const input=request(id,attempt.answerId,'[slow] controlled '+i)
        const plan=await left.invoke('preview',input)
        const launch={...input,stamp:plan.stamp,operationId:randomUUID()}
        const dispatched=performance.now()
        const ref=await left.invoke('start',launch)
        assert.deepEqual(await left.invoke('start',launch),ref)
        for(;;) {
          const batch=await left.events(cursor)
          assert.ok(!batch.gap)
          cursor=batch.cursor
          if(batch.events.some(e=>e.kind==='change' && e.change.text.length>0)) break
          assert.ok(performance.now()-dispatched<5000)
        }
        data.since('toFirstStreamEvent',dispatched)
        await data.during('cancel',()=>left.invoke('cancel',ref))
        const last=await data.during('terminalEvent',()=>left.events(cursor))
        assert.ok(last.events.some(e=>e.kind==='change' && e.change.status==='cancelled'))
        assert.equal((await right.invoke('open',id)).conversation.selectedId,attempt.promptId)
        const abandoned=left.events(last.cursor).catch(()=>undefined)
        await until(()=>hub.health().waits===1)
        left.close()
        await abandoned
        await until(()=>hub.health().waits===0 && service.aborts===i+1)
      } finally {left.close();right.close()}
      quiet()
      data.node('cycle')
      if(soak && (i+1)%10===0) {
        assert.ok(global.gc)
        global.gc()
        data.node('collected')
      }
    }
    assert.equal(service.requests.length,cycles)
    const left=connect(a),right=connect(b)
    await left.attach()
    await right.attach()
    try {
      const startCount=service.requests.length
      data.add('preDebateBytes',disk(filename))
      const chat=await left.invoke('open',id)
      const plan=await left.invoke('reviewDebate',{conversationId:id,origin:attempt.answerId,question:'Discuss storage',
        profileId:'ollama',model:'test:1',ref:group,branch:true,sources:[],memory:[]})
      const launched=performance.now()
      const run=await left.invoke('launchDebate',{stamp:plan.stamp,confirmed:true,expected:chat.graph!.revision,
        box:{x:100,y:100,width:350,height:250}})
      const ref={id:run.id,conversationId:id}
      await hub.debates.settled(run.id)
      const done=await left.invoke('debate',ref)
      data.since('debate',launched)
      assert.equal(done.state,'sealed')
      assert.equal(service.requests.length-startCount,20)
      assert.equal(done.attempts.filter(a=>a.accepted).length,20)
      assert.equal(new Set(done.deliveries.map(d=>[d.round,d.recipient,d.source].join('/'))).size,48)
      assert.equal(done.deliveries.length,48)
      for(const round of done.rounds) {
        const slots=done.attempts.filter(a=>a.round===round.number)
        const last=Math.max(...slots.map(a=>a.ended!))
        assert.equal(slots.length,4)
        data.add('roundMs',round.closed!-round.opened)
        data.add('roundCloseMs',round.closed!-last)
        for(const slot of slots) {
          data.add('slotWaitFromOpenMs',slot.started-round.opened)
          data.add('slotMs',slot.ended!-slot.started)
        }
      }
      assert.equal((await right.invoke('open',id)).conversation.selectedId,attempt.promptId)
      assert.equal(file.prepare('SELECT count(*) n FROM invocations').get()!.n,0)
      data.add('postDebateBytes',disk(filename))
      const backup=await data.during('backup',()=>snapshot(file,root,planForBackup))
      data.add('backupBytes',backup.bytes)
      quiet()
      hub.revoke(a.subject)
      await assert.rejects(left.invoke('debate',ref),{issue:'restricted'})
      await assert.rejects(connect(a).attach(),{issue:'restricted'})
      hub.revoke(b.subject)
      assert.equal(hub.health().clients,0)
      await endSampling()
      await delay(200)
      const cpu=process.cpuUsage()
      const idleStart=performance.now()
      const endIdle=await data.delay('idle')
      await delay(1500)
      await endIdle()
      const usage=process.cpuUsage(cpu)
      data.add('idleCpuOneCorePct',(usage.user+usage.system)/(10*(performance.now()-idleStart)))
      data.node('idle')
      quiet()
    } finally {left.close();right.close()}
  } finally {hub.close()}
  data.add('finalBytes',disk(filename))
  data.finish()
})
