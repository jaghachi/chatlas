import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync,readFileSync, writeFileSync } from 'node:fs'
import { dirname,join,resolve } from 'node:path'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { Connections } from '../src/core/connections'
import { Turns } from '../src/core/turns'
import type { Change, TurnRequest } from '../src/core/contracts'
import { CodexRuntime } from '../src/main/runtime/codex'
import { runtimeRequest } from '../src/core/runtime'
import { validate } from '../src/main/ipc/validate'
import { request, route, temporary } from './helpers'
import { isolatedHome } from './home'

const server=resolve('tests/fixtures/codex.cjs')
function rig(t:TestContext,approve:boolean|'pending'=false) {
  // Release Windows working-directory handles before temporary() removes its directory.
  t.after(async()=>{
    turns.shutdown()
    runtime.close()
    await t.waitFor(()=>assert.ok(children.every(child=>child.exitCode!==null||child.signalCode!==null)))
  })
  const {store,id,filename}=temporary(t)
  const dir=realpathSync.native(dirname(filename)), project=join(dir,'project with spaces & punctuation')
  mkdirSync(project)
  writeFileSync(join(project,'public.txt'),'Synthetic project document')
  const mode=(name:string)=>writeFileSync(join(project,'scenario.txt'),name)
  const log=()=>existsSync(join(project,'protocol.ndjson'))?readFileSync(join(project,'protocol.ndjson'),'utf8')
    .trim().split('\n').filter(Boolean).map(s=>JSON.parse(s)):[]
  const children:ChildProcessWithoutNullStreams[]=[]
  const reviews:string[]=[]
  const runtime=new CodexRuntime({
    locate:()=>process.execPath,
    launch:(file,args,options)=>{
      const child=spawn(file,[server,...args],{...options,env:{...isolatedHome(dir),...options.env,HOME:dir,USERPROFILE:dir}})
      children.push(child)
      return child
    },
    approve:async q=>{reviews.push(q.path);return approve==='pending'?new Promise<boolean>(()=>{}):approve},
    rpcMs:1500,turnMs:3500
  })
  let direct=0
  const connections=new Connections(store,{
    async models(){return [route.model]},async inspect(){return route},
    async *stream(){direct++;yield {kind:'end',status:'completed'}}
  })
  const changes:Change[]=[]
  const turns=new Turns(store,connections,c=>changes.push(c),undefined,runtime)
  function input(text:string,target:string|null=null,model='atlas-v2'):TurnRequest {
    return runtimeRequest(request(id,target,text),runtime.status,model,{context:32000,effort:model==='atlas-v2'?'xhigh':'low'})
  }
  async function start(body:TurnRequest) {
    const review=await turns.preview(body)
    const ref=await turns.start({...body,operationId:randomUUID(),confirmed:true,stamp:review.stamp})
    return {ref,review}
  }
  async function run(body:TurnRequest) {
    const {ref,review}=await start(body)
    await t.waitFor(()=>assert.equal(turns.busy,false),{timeout:6000,interval:12})
    const message=store.read(id).messages.find(m=>m.id===ref.answerId)!
    return {ref,review,message}
  }
  return {runtime,mode,project,turns,changes,children,store,id,log,run,input,start,reviews,direct:()=>direct}
}

test('Runtime-01 · missing, incompatible, signed out, hidden, removed, paging and scoped efforts',async t=>{
  const {runtime,project,mode,input,turns,log,direct}=rig(t)
  const missing=new CodexRuntime({locate:()=>undefined})
  assert.equal((await missing.connect(project)).state,'missing')
  missing.close()
  for(const [scenario,state] of [['incompatible','incompatible'],['signed-out','signin'],['api-key','signin'],
      ['external','blocked'],['custom-base','blocked'],['api-only','blocked'],['empty','empty'],['loop','incompatible'],['normal','ready']] as const) {
    mode(scenario)
    assert.equal((await runtime.connect(project)).state,state,scenario)
  }
  const status=runtime.status
  assert.deepEqual(status.catalog?.models,['test:1','atlas-v2'])
  assert.deepEqual(status.catalog?.capabilities?.['atlas-v2']?.efforts,['medium','xhigh'])
  assert.equal(status.catalog?.capabilities?.['test:1']?.defaultEffort,'low')
  assert.doesNotMatch(JSON.stringify(status),/auto-review|invisible-model|example\.invalid|TOKEN|sk-/)
  const last=log().slice(log().findLastIndex(m=>m.launch))
  assert.deepEqual(last[0].unsafeEnv,[])
  assert.equal(last[0].args[0],'app-server')
  assert.deepEqual(last.slice(1,3).map(m=>m.method),['initialize','initialized'])
  assert.deepEqual(last.filter(m=>m.method==='model/list').map(m=>[m.params.includeHidden,m.params.cursor]),[[false,undefined],[false,'second']])
  const req=input('Hello')
  await assert.rejects(turns.preview({...req,tuning:{effort:'xhigh'}}),{issue:'unknownBudget'})
  await assert.rejects(turns.preview({...req,tuning:{effort:'low',context:32000}}),{issue:'tuning'})
  await assert.rejects(turns.preview({...req,model:'codex-auto-review'}))
  const preview=await turns.preview(req)
  await assert.rejects(turns.start({...req,operationId:randomUUID(),stamp:preview.stamp}),{issue:'consent'})
  mode('removed')
  await runtime.connect(project)
  await assert.rejects(turns.preview(req))
  mode('other')
  const other=await runtime.connect(project)
  assert.notEqual(other.catalog!.profile.id,status.catalog!.profile.id)
  await assert.rejects(turns.preview(req))
  const second=join(project,'another')
  mkdirSync(second)
  assert.notEqual((await runtime.connect(second)).catalog!.profile.id,status.catalog!.profile.id)
  assert.equal(direct(),0)
  assert.equal(log().some(row=>row.method==='turn/start'),false)
})

test('Runtime-02 · execute, resume, fork through an earlier turn, exclude a cut source and verify effective inputs',async t=>{
  const {runtime,project,run,input,log,store,id,direct}=rig(t)
  await runtime.connect(project)
  const a=await run(input('First marker'))
  assert.equal(a.message.status,'completed')
  assert.equal(a.message.text,'Answer 1')
  const b=await run(input('Later sibling',a.ref.answerId))
  assert.equal(b.review.runtime?.mode,'resume')
  assert.equal(b.review.runtime?.retained,2)
  const note=store.graph.edit({conversationId:id,expected:0,edit:{op:'create',kind:'note',title:'Notes',body:'Secret skylight marker',
    box:{x:100,y:55,width:340,height:225}}}).materials[0]!
  const branch=await run({...input('Separate branch',a.ref.answerId),materials:[{id:note.id,revision:note.revision}]})
  assert.equal(branch.review.runtime?.mode,'fork')
  assert.equal(branch.message.parentId,store.read(id).messages[4]!.id)
  const cut=await run(input('After cut',branch.ref.answerId))
  assert.equal(cut.review.runtime?.mode,'fresh')
  const rpc=log()
  assert.equal(rpc.find(m=>m.method==='thread/fork').params.lastTurnId,'turn-1')
  const calls=rpc.filter(m=>m.method==='turn/start').map(m=>m.params)
  assert.equal(calls.length,4)
  assert.ok(calls.every(p=>p.effort==='xhigh'&&p.model==='atlas-v2'&&p.cwd===project))
  assert.equal(calls[1].input[0].text,'Later sibling')
  assert.doesNotMatch(calls[2].input[0].text,/First marker|Later sibling/)
  assert.equal(calls[2].input[0].text.split('Secret skylight marker').length,2)
  assert.match(calls[3].input[0].text,/First marker/)
  assert.doesNotMatch(calls[3].input[0].text,/Secret skylight marker|Later sibling/)
  assert.equal(store.graph.sent(id,branch.ref.answerId)?.route.runtime?.turnId,'turn-3')
  assert.equal(direct(),0)
})

test('Runtime-01 · malformed notifications, exit, stale account and policy mismatch never replay',async t=>{
  const {runtime,project,run,input,log,mode,direct,changes}=rig(t)
  for(const scenario of ['malformed','wrong-turn','bad-delta','missing-id','bad-terminal','bad-error','reroute','no-text','crash',
    'interrupted','failed','unsafe','unknown-policy','other-policy','wrong-model','outside','foreign-history','signout','other','removed']) {
    mode('normal')
    assert.equal((await runtime.connect(project)).state,'ready')
    const count=()=>log().filter(m=>m.method==='turn/start').length
    const before=count()
    mode(scenario)
    const result=await run(input('No replay'))
    assert.notEqual(result.message.status,'completed',scenario)
    assert.doesNotMatch(result.message.text,/SECRET|leak/)
    const blocked=['unsafe','unknown-policy','other-policy','wrong-model','outside','foreign-history','other','removed'].includes(scenario)
    assert.equal(count()-before,blocked?0:1,scenario)
    if(scenario==='crash')assert.equal(result.message.text,'Answer ')
  }
  for (const scenario of ['normal','early','final-only']) {
    mode(scenario)
    await runtime.connect(project)
    assert.equal((await run(input('Recover'))).message.text,'Answer 1')
  }
  assert.doesNotMatch(JSON.stringify(changes),/SECRET|example\.invalid/)
  assert.equal(direct(),0)
})

for(const approve of [true,false]) test('Runtime-01 · scoped read '+(approve?'approval':'denial')+' and fail-closed requests',async t=>{
  const {project,runtime,mode,run,input,reviews,changes,log}=rig(t,approve)
  mode('approvals')
  await runtime.connect(project)
  const result=await run(input('Ask'))
  assert.equal(result.message.status,'completed')
  assert.deepEqual(reviews,[join(project,'public.txt')])
  const replies=log().filter(m=>String(m.id).startsWith('review-'))
  assert.equal(replies.length,7)
  assert.deepEqual(replies.slice(0,2).map(m=>m.result.decision),['decline','decline'])
  for(const reply of replies.slice(2,5))assert.deepEqual(reply.result.permissions,{})
  assert.ok(replies[5].error || replies[5].result.success===false)
  assert.equal(replies[6].result.scope,'turn')
  assert.equal(!!replies[6].result.permissions.fileSystem,approve)
  assert.ok(changes.some(c=>c.activity))
  assert.doesNotMatch(JSON.stringify(changes),/SECRET|example\.invalid/)
})

test('Runtime-01 · interruption, timeout, pending approval, shutdown and invalidated retained history',async t=>{
  const {project,runtime,mode,input,start,run,log,turns,children,reviews}=rig(t,'pending')
  await runtime.connect(project)
  const a=await run(input('A'))
  mode('drift')
  const b=await run(input('B',a.ref.answerId))
  assert.notEqual(b.message.status,'completed')
  assert.equal(log().filter(m=>m.method==='turn/start').length,1)
  mode('hang')
  await runtime.connect(project)
  const c=await start(input('Cancel me'))
  await t.waitFor(()=>assert.equal(log().filter(m=>m.method==='turn/start').length,2))
  turns.cancel(c.ref)
  await t.waitFor(()=>assert.ok(log().some(m=>m.method==='turn/interrupt')))
  await t.waitFor(()=>assert.ok(children.at(-1)!.exitCode!==null || children.at(-1)!.signalCode!==null))
  await runtime.connect(project)
  const timed=await run(input('Timeout'))
  assert.notEqual(timed.message.status,'completed')
  mode('approval-hang')
  await runtime.connect(project)
  await start(input('Closing'))
  await t.waitFor(()=>assert.equal(reviews.length,1))
  turns.shutdown()
  await delay(30)
  assert.equal(turns.busy,false)
  await t.waitFor(()=>assert.ok(children.every(c=>c.exitCode!==null||c.signalCode!==null)))
})

test('Runtime-01 · reject injected options, budget escaped inputs and bind the operation only once',async t=>{
  const {project,runtime,input,turns,log,direct,mode}=rig(t)
  mode('stall')
  assert.equal((await runtime.connect(project)).state,'offline')
  mode('normal')
  await runtime.connect(project)
  const body=input('Only once')
  validate('preview',body)
  assert.throws(()=>validate('runtime',{action:'choose',cwd:project}))
  assert.throws(()=>validate('preview',{...body,runtime:{...body.runtime,exe:process.execPath}}))
  assert.throws(()=>validate('preview',{...body,arguments:['--unsafe']}))
  assert.throws(()=>validate('preview',{...body,runtime:{...body.runtime,kind:'other'}}))
  const quoted={id:'prompt-'+randomUUID(),text:'"'.repeat(14000)}
  await assert.rejects(turns.preview({...body,draftSources:[quoted]}),{issue:'budget'})
  const review=await turns.preview(body)
  const operation={...body,operationId:randomUUID(),confirmed:true as const,stamp:review.stamp}
  const ref=await turns.start(operation)
  assert.deepEqual(await turns.start(operation),ref)
  await t.waitFor(()=>assert.equal(turns.busy,false))
  assert.deepEqual(await turns.start(operation),ref)
  assert.equal(log().filter(m=>m.method==='turn/start').length,1)
  assert.equal(direct(),0)
})

test('Runtime-02 · refuse partial, augmented and sibling histories before sending and re-review after grant changes',async t=>{
  const {project,runtime,log,input,run,store,id,mode,direct}=rig(t)
  for(const leak of ['fork-leak','partial-history','memory-history']) {
    mode('normal')
    await runtime.connect(project)
    const root=await run(input('Root'))
    await run(input('Never inherit this sibling',root.ref.answerId))
    const count=()=>log().filter(m=>m.method==='turn/start').length
    const before=count()
    mode(leak)
    const fork=await run(input('Must not dispatch',root.ref.answerId))
    assert.equal(fork.review.runtime!.mode,'fork')
    assert.notEqual(fork.message.status,'completed',leak)
    assert.equal(count(),before,leak)
  }
  mode('normal')
  await runtime.connect(project)
  const a=await run(input('Root after verification'))
  store.saveView(id,{...store.view(id),autoSummary:false})
  const changed=await run(input('With new settings',a.ref.answerId))
  assert.equal(changed.review.runtime?.mode,'fresh')
  assert.equal(changed.review.runtime?.retained,0)
  assert.equal(changed.review.runtime?.supplied.split('Root after verification').length,2)
  assert.equal(changed.message.status,'completed')
  const disconnected=runtime.status.catalog!.scope
  runtime.close()
  await runtime.connect(project)
  assert.equal(disconnected,runtime.status.catalog!.scope)
  assert.equal((await run(input('After disconnect',changed.ref.answerId))).review.runtime?.mode,'fresh')
  assert.equal(direct(),0)
})
