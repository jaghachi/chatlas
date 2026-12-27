import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync,readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname,join,resolve } from 'node:path'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { Reviews } from '../src/main/reviews'
import type { Ask,Review } from '../src/core/reviews'
import { Connections } from '../src/core/connections'
import { Turns } from '../src/core/turns'
import type { Change, TurnRequest } from '../src/core/contracts'
import { CodexRuntime } from '../src/main/runtime/codex'
import { runtimeRequest } from '../src/core/runtime'
import { validate } from '../src/main/ipc/validate'
import { request, route, temporary } from './helpers'
import { isolatedHome } from './home'

const server=resolve('tests/fixtures/codex.cjs')
function rig(t:TestContext,approve:boolean|'pending'=false,review?:Ask) {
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
    locate:()=>process.execPath,review,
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

test('Codex stores only the selected folder per conversation and removes it with the chat',t=>{
  const {id,store,filename,reopen}=temporary(t)
  const second=store.create()
  const path=dirname(filename)
  store.setCodexProject(id,path)
  assert.equal(store.codexProject(second),undefined)
  store.setCodexProject(second,join(path,'other'))
  store.setCodexProject(id,join(path,'changed'))
  const next=reopen()
  assert.equal(next.codexProject(id),join(path,'changed'))
  assert.equal(next.codexProject(second),join(path,'other'))
  assert.ok(!JSON.stringify(next.read(id)).includes(path))
  next.library.remove(id,next.library.previewRemoval(id).stamp,true)
  assert.equal(next.library.db.prepare('SELECT 1 FROM codex_projects WHERE conversationId=?').get(id),undefined)
  assert.throws(()=>next.setCodexProject(id,path),{issue:'restricted'})
  assert.equal(next.codexProject(second),join(path,'other'))
})

test('Codex rejects a redirected saved folder before launch and a different chat using the active session',async t=>{
  const {runtime,project,children,store,id,input,turns}=rig(t)
  const redirected=join(dirname(project),'redirected')
  symlinkSync(project,redirected,'junction')
  assert.equal((await runtime.connect(redirected,id)).state,'project')
  assert.equal(children.length,0)
  assert.equal((await runtime.connect(project,id)).state,'ready')
  const other=store.create()
  assert.equal(runtime.statusFor(other),undefined)
  const req=input('Use this folder')
  await assert.rejects(turns.preview({...req,conversationId:other}),{issue:'runtimeUnavailable'})
  assert.equal((await turns.preview(req)).runtime?.workspace,project)
})

test('Runtime-01 · missing, incompatible, signed out, hidden, removed, paging and scoped efforts',async t=>{
  const {runtime,project,mode,input,turns,log,direct}=rig(t)
  const missing=new CodexRuntime({locate:()=>undefined})
  assert.equal((await missing.connect(project)).state,'missing')
  missing.close()
  for(const [scenario,state] of [['incompatible','incompatible'],['signed-out','signin'],['api-key','signin'],
      ['external','ready'],['custom-base','blocked'],['api-only','blocked'],['empty','empty'],['loop','incompatible'],['normal','ready']] as const) {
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
  assert.equal((await turns.preview({...req,tuning:{effort:'xhigh'}})).route.context,16_384)
  assert.equal(status.catalog?.capabilities?.['atlas-v2']?.runtimeContext,undefined)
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

test('Codex desktop uses the configured visible model across pages and validates the ChatGPT endpoint and workspace',async t=>{
  const {runtime,project,mode,log,run,input}=rig(t)
  mode('custom-chatgpt')
  assert.equal((await runtime.connect(project)).state,'blocked')
  mode('configured-hidden')
  const missing=await runtime.connect(project)
  assert.equal(missing.primary,'test:1')
  assert.match(missing.detail!,/did not list your configured model/)
  assert.doesNotMatch(JSON.stringify(missing),/invisible-model/)
  mode('desktop')
  const status=await runtime.connect(project)
  assert.equal(status.state,'ready')
  assert.equal(status.version,'0.180.0')
  assert.equal(status.primary,'atlas-v2')
  assert.equal(status.catalog?.capabilities?.['atlas-v2']?.defaultEffort,'xhigh')
  assert.equal(status.catalog?.capabilities?.['atlas-v2']?.runtimeContext,872000)
  assert.equal(status.catalog?.capabilities?.['test:1']?.runtimeContext,872000)
  assert.doesNotMatch(JSON.stringify(status),/SECRET|example\.invalid/)
  assert.equal((await run(input('Use selected model'))).message.status,'completed')
  mode('workspace-switch')
  await runtime.connect(project)
  assert.equal((await run(input('Different workspace'))).message.status,'failed')
  assert.deepEqual(log().filter(r=>r.method==='turn/start').map(r=>r.params.model),['atlas-v2'])
})

test('Codex requests the largest window per thread, keeping fallback and manual budgets local',async t=>{
  const {runtime,project,mode,log,run,input}=rig(t)
  mode('desktop')
  await runtime.connect(project)
  const automatic=(text:string,parent:string|null=null)=>({...input(text,parent),tuning:{effort:'xhigh'}})
  const first=await run(automatic('First'))
  assert.equal(first.review.route.context,872_000)
  assert.equal(first.review.route.maxInput,828_400)
  const resumed=await run(automatic('Next',first.ref.answerId))
  assert.equal(resumed.review.runtime?.mode,'resume')
  const fork=await run(input('Branch',first.ref.answerId))
  assert.equal(fork.review.runtime?.mode,'fork')
  assert.equal(fork.review.route.context,32_000)
  assert.equal(fork.message.status,'completed')
  mode('normal')
  await runtime.connect(project)
  const fallback=await run(automatic('No metadata'))
  assert.equal(fallback.review.route.context,16_384)
  assert.equal(fallback.message.status,'completed')
  const threads=log().filter(m=>['thread/start','thread/resume','thread/fork'].includes(m.method))
  assert.deepEqual(threads.map(m=>m.params.config?.model_context_window),[872_000,872_000,872_000,undefined])
  assert.ok(!log().some(m=>m.method?.startsWith('config/') && m.method!=='config/read'))
})

test('Plan mode requires a supported preset, binds the preview, and stores only the final proposal',async t=>{
  const {runtime,project,mode,log,run,input,turns}=rig(t)
  const plan=(text:string,parent:string|null=null)=>{
    const r=input(text,parent)
    return runtimeRequest(r,runtime.status,r.model,r.tuning!,true)
  }
  mode('no-plan')
  await runtime.connect(project)
  await assert.rejects(turns.preview(plan('Unavailable')),{issue:'runtimeUnavailable'})
  mode('desktop')
  await runtime.connect(project)
  const req=plan('Inspect')
  validate('preview',req)
  assert.throws(()=>validate('preview',{...req,runtime:{...req.runtime,plan:'plan'}}))
  const review=await turns.preview(req)
  assert.equal(review.runtime?.plan,true)
  await assert.rejects(turns.start({...input('Inspect'),operationId:randomUUID(),confirmed:true,stamp:review.stamp}))
  assert.equal(log().some(m=>m.method==='turn/start'),false)
  const first=await run(req)
  assert.equal(first.message.text,'## Proposed plan\n\n1. Inspect\n2. Validate')
  const next=await run(plan('Refine',first.ref.answerId))
  assert.equal(next.review.runtime?.mode,'resume')
  assert.equal(next.message.status,'completed')
  const normal=await run(input('Proceed',next.ref.answerId))
  assert.equal(normal.review.runtime?.mode,'fresh')
  assert.equal(normal.review.runtime?.plan,undefined)
  assert.equal(normal.message.status,'completed')
  const turnsSent=log().filter(m=>m.method==='turn/start').map(m=>m.params)
  const expected={mode:'plan',settings:{model:'atlas-v2',reasoning_effort:'xhigh',developer_instructions:null}}
  assert.deepEqual(turnsSent.map(p=>p.collaborationMode),[expected,expected,undefined])
})

test('Codex tolerates only automatic registration of the selected folder after a fresh thread starts',async t=>{
  const {runtime,project,mode,log,run,input}=rig(t)
  for(const scenario of ['register-policy','register-extra','register-removed','register-other']){
    mode(scenario)
    assert.equal((await runtime.connect(project)).state,'ready')
    assert.equal((await run(input('Block changed configuration'))).message.status,'failed',scenario)
  }
  assert.equal(log().some(m=>m.method==='turn/start'),false)
  mode('register-folder')
  await runtime.connect(project)
  const first=await run(input('First visit'))
  assert.equal(first.message.status,'completed')
  const second=await run(input('Follow up',first.ref.answerId))
  assert.equal(second.review.runtime?.mode,'resume')
  assert.equal(second.message.status,'completed')
  assert.equal(log().filter(m=>m.method==='turn/start').length,2)
})

test('Codex can retry its own connection without replaying a turn or exposing errors',async t=>{
  const {runtime,project,mode,log,run,input,changes}=rig(t)
  for(const scenario of ['retry','retry-foreign','terminal-error']){
    mode(scenario)
    await runtime.connect(project)
    const {message}=await run(input('Send once'))
    assert.equal(message.status,scenario==='retry'?'completed':'failed',scenario)
    if(scenario==='retry')assert.equal(message.text,'Answer 1')
  }
  assert.equal(log().filter(m=>m.method==='turn/start').length,3)
  assert.match(JSON.stringify(changes),/retrying the connection/)
  assert.doesNotMatch(JSON.stringify(changes),/SECRET/)
})

test('Codex discovers native policies, tools and instructions without a task or config write',async t=>{
  const {runtime,mode,project,log,run,input}=rig(t)
  assert.equal((await runtime.connect(join(project,'missing'))).state,'project')
  for(const scenario of ['normal','write','external','both','instructions','optional','required','native']) {
    mode(scenario)
    const status=await runtime.connect(project)
    assert.equal(status.state,scenario==='required'?'blocked':'ready',scenario)
    assert.doesNotMatch(JSON.stringify(status),/SECRET/)
    if(scenario==='required'){assert.match(status.detail!,/Required MCP server node_repl/);continue}
    if(['write','both','native'].includes(scenario))assert.equal(status.native?.sandbox,'workspace-write')
    if(['external','both','optional'].includes(scenario))assert.equal(status.native?.servers[0]?.name,'node_repl')
    if(scenario==='optional')assert.equal(status.native?.servers[0]?.status,'failed')
    assert.equal(status.native?.features.apps,true)
    assert.equal(status.native?.capabilities.webSearch,true)
  }
  assert.ok(log().every(m=>!m.method || !/^thread|^turn|write|set/i.test(m.method)))
  assert.ok(log().filter(m=>m.launch).every(m=>m.args.join(' ')==='app-server --listen stdio://'))
  const {message,review}=await run(input('Native policy'))
  assert.equal(message.status,'completed')
  assert.match(review.runtime!.policy,/workspace-write · No approval prompts/)
  for(const {params} of log().filter(m=>['thread/start','turn/start'].includes(m.method))){
    assert.equal(params.approvalPolicy,undefined)
    assert.equal(params.sandbox,undefined)
  }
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
  validate('runtime',{action:'restore',conversationId:body.conversationId})
  assert.throws(()=>validate('runtime',{action:'choose',conversationId:body.conversationId,cwd:project}))
  assert.throws(()=>validate('runtime',{action:'restore',conversationId:project}))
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
for(const allow of [true,false])test('Native requests before turn/start, scoped command, edit, MCP and questions · '+allow,async t=>{
  const questions:Review[]=[]
  const {project,mode,input,runtime,log,run}=rig(t,false,async q=>{
    questions.push(q)
    return {allow,values:q.fields?[q.title.includes('connector')?'Pear':'Blue']:undefined}
  })
  mode('review-actions')
  await runtime.connect(project)
  const first=await run(input('Actions'))
  assert.equal(first.message.status,'completed')
  assert.equal(log().find(m=>m.method==='thread/start').params.historyMode,'paginated')
  assert.match(questions[0]!.detail,/node --version/)
  assert.match(questions[1]!.detail,/public\.txt[\s\S]*\+reviewed/)
  assert.match(questions[2]!.detail,/network/)
  assert.match(questions[3]!.origin,/MCP · sample/)
  assert.equal(questions[4]?.fields?.length,1)
  const responses=log().filter(m=>String(m.id).startsWith('native-')).map(m=>m.result)
  assert.deepEqual(responses.slice(0,2),Array(2).fill({decision:allow?'accept':'decline'}))
  assert.equal(readFileSync(join(project,'public.txt'),'utf8'),allow?'reviewed':'Synthetic project document')
  assert.equal(responses[2].scope,'turn')
  assert.equal(responses[3].action,allow?'accept':'decline')
  assert.deepEqual(responses[4].answers,allow?{k:{answers:['Blue']}}:{})
  mode('normal')
  const second=await run(input('Continue after edits',first.ref.answerId))
  assert.equal(second.review.runtime?.mode,'resume')
  assert.equal(second.message.status,'completed')
  mode('paged')
  const third=await run(input('Verify all pages',second.ref.answerId))
  assert.equal(third.message.status,'completed')
  assert.equal(log().filter(m=>m.method==='thread/turns/list').length,2)
  mode('tool-drift')
  const changed=await run(input('Never transmit',first.ref.answerId))
  assert.equal(changed.review.runtime?.mode,'fork')
  assert.notEqual(changed.message.status,'completed')
  assert.equal(log().filter(m=>m.method==='turn/start').length,3)
})

test('Review receipts expire on cancellation, cannot be guessed, replayed or reused on another request',async()=>{
  const reviews=new Reviews(()=>{},async()=>assert.fail('Unexpected link'))
  const c=new AbortController()
  const task=reviews.ask({origin:'Fixture',allow:'Send',title:'Question',detail:'Choose',
    fields:[{prompt:'Fruit',choices:['Pear'],type:'text',required:true}]},c.signal)
  const q=await reviews.act({op:'status'})
  const reply={op:'reply' as const,id:q!.id,allow:true,values:['Pear']}
  assert.throws(()=>validate('review',{...reply,permission:'session'}))
  await assert.rejects(reviews.act({...reply,id:randomUUID()}),{issue:'changed'})
  await assert.rejects(reviews.act({...reply,values:['other']}),{issue:'invalid'})
  await reviews.act(reply)
  assert.deepEqual(await task,{allow:true,values:['Pear']})
  const next=reviews.ask(q!,c.signal)
  await assert.rejects(reviews.act(reply),{issue:'changed'})
  c.abort()
  await assert.rejects(next)
  assert.equal(await reviews.act({op:'status'}),null)
})


test('Codex worker approvals require a linked parent and live turn. Only the parent writes the answer',async t=>{
  const reviews:Review[]=[]
  const {project,mode,input,runtime,run,changes,log}=rig(t,false,async q=>{reviews.push(q);return {allow:true}})
  mode('workers')
  await runtime.connect(project)
  const first=await run(input('Helper'))
  assert.equal(first.message.status,'completed')
  assert.equal(first.message.text,'Answer 1')
  assert.equal(reviews.length,1)
  assert.match(reviews[0]!.origin,/Subagent/)
  assert.match(reviews[0]!.detail,/node --version/)
  assert.equal(log().find(m=>m.id==='worker-stale').result.decision,'decline')
  assert.match(JSON.stringify(changes),/Subagent · Terminal command/)
  assert.doesNotMatch(JSON.stringify({changes,message:first.message}),/SECRET_CHILD_TEXT/)
  mode('unrelated-worker')
  const other=await run(input('Refuse other thread'))
  assert.notEqual(other.message.status,'completed')
  assert.equal(reviews.length,1)
})
