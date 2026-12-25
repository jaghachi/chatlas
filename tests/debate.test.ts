import test,{ type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { versionOf,type Group } from '../src/core/agents'
import { Connections,type Provider,type RemoteConnections,type StreamEvent } from '../src/core/connections'
import type { Input,Route } from '../src/core/contracts'
import type { DebateInput,Debate } from '../src/core/debate'
import { disposition,privateInput,rollup } from '../src/core/rounds'
import { DebateCoordinator } from '../src/main/debate'
import { Participants } from '../src/main/participants'
import { SettingsStore } from '../src/main/storage/settings'
import { ToolGateway } from '../src/main/tools/gateway'
import type { SQLiteStore } from '../src/main/storage'
import { pending,route,temporary } from './helpers'
import { peerReply,task } from './debateFixture'
import { simulatedMemory } from './memoryFixture'
import { MemoryService } from '../src/main/memory/service'
import { Vault } from '../src/main/credentials/vault'

const box={ x:140,y:90,width:340,height:220 }
const defaultTarget={ model:'test:1',profileId:'ollama' }

function fixture(t:TestContext,count=4,parallel=false) {
  let current:ReturnType<typeof owner>
  t.after(()=>current?.stop())
  const env=temporary(t)
  const { id,store }=env
  const projectId=store.library.change({ op:'create',name:'Orchard' })
  store.library.change({ op:'move',projectId,chats:[id] })
  function exchange(text:string,answer:string,parentId:string|null) {
    const attempt=pending(id)
    store.commit({ attempt,selectionAtStart:null,newPrompt:{ text,parentId } })
    store.save({ ...attempt,status:'completed',text:answer })
    return attempt
  }
  const first=exchange('U1 base','A1 base',null)
  const second=exchange('U2 question','LATER_ANSWER',first.answerId)
  const other=pending(id)
  other.promptId=first.promptId
  other.inputIds=[first.promptId]
  store.commit({ attempt:other,selectionAtStart:null,newPrompt:null })
  store.save({ ...other,status:'completed',text:'NEVER_SIBLING' })
  const actor=versionOf(store.definitions.change({ op:'save',data:{ kind:'agent',name:'Quine',expertise:'PRIVATE_STYLE',
    memory:'project',tools:[] } }))
  const profiles=Array.from({ length:count },(_,i)=>({
    ...route.profile,id:randomUUID(),label:'Controlled '+i,provider:'fixture',destination:'https://fixture.invalid',available:true
  }))
  const group:Group={ kind:'group',name:'Study',slots:Array.from({ length:count },(_,i)=>({ id:randomUUID(),
    alias:i===0||i===1?'Quine':'Peer '+(i+1),agent:i<2?actor:undefined,...(parallel && { profileId:profiles[i]!.id }) })) }
  const ref=versionOf(store.definitions.change({ op:'save',data:group }))
  const input:DebateInput={ ref,conversationId:id,origin:second.promptId,branch:true,question:'U2 question',sources:[],memory:[],...defaultTarget }
  const calls:{ marker:string;input:readonly Input[] }[]=[],order:string[]=[]
  const config={ wait:'',fail:'',fenced:'',invalid:'',lost:false,huge:'',gate:undefined as Promise<void>|undefined,
    onCall:undefined as ((marker:string)=>void)|undefined,context:32000 }
  function resolve(model:string):Route {
    if (config.lost) throw new Error('Model unavailable')
    return { ...route,model,context:config.context,capabilities:{ defaultContext:config.context,streaming:true } }
  }
  const finished=Array.from({length:5},()=>Array.from({length:count},()=>Promise.withResolvers<void>()))
  async function *stream(currentRoute:Route,input:readonly Input[],signal:AbortSignal):AsyncGenerator<StreamEvent> {
    assert.equal(currentRoute.routing,undefined,'a peer cannot inherit Direct chat services')
    const { marker,peer,round }=task(input)!
    calls.push({ marker,input })
    config.onCall?.(marker)
    // Release D, C, B, A in that order, regardless of scheduler or disk speed.
    const index=peer.charCodeAt(0)-65
    const gates=finished[round-1]!
    if (parallel && index<count-1) await gates[index+1]!.promise
    if (config.wait===marker) {
      yield { kind:'text',text:'UNCERTAIN_PARTIAL' }
      if (config.gate) await config.gate
      else await new Promise<void>(done=>signal.addEventListener('abort',()=>done(),{ once:true }))
    }
    const text=peerReply(input)!
    yield { kind:'text',text:config.fenced===marker?'```json\n'+text+'\n```':config.invalid===marker?'{"positions":[]}':
      config.huge===marker?'long '.repeat(5000):text }
    order.push(marker)
    if (parallel) gates[index]!.resolve()
    yield { kind:'end',status:config.fail===marker?'incomplete':'completed',reportedModel:'test-served' }
  }
  const local:Provider={ models:async()=>['test:1'],inspect:async m=>resolve(m),stream }
  const remote:RemoteConnections={ profiles:()=>profiles,catalog:async()=>{ throw new Error('No discovery') },
    resolve:(id,m)=>({ ...resolve(m),profile:profiles.find(p=>p.id===id)! }),stream }
  function owner(db:SQLiteStore) {
    const gateway=new ToolGateway(db)
    const routes=new Connections(db,local,remote)
    const coordinator=new DebateCoordinator(new Participants(db,routes,gateway),undefined,parallel?4:1)
    async function launch(payload=input) {
      const plan=await coordinator.preview(payload)
      const r=await coordinator.launch({ stamp:plan.stamp,expected:db.graph.head(id).revision,box,confirmed:true })
      return { id:r.id,conversationId:id }
    }
    return { coordinator,launch,gateway,stop:()=>{ coordinator.close();gateway.close() } }
  }
  current=owner(store)
  function restart(abrupt=false) {
    if (!abrupt) current.stop()
    else current.gateway.close()
    const db=env.reopen()
    current=owner(db)
    return { ...current,db }
  }
  return { ...env,...current,restart,config,calls,order,input,first,second,other,actor,projectId,group }
}

function inspect(run:Debate,n:number) {
  assert.equal(run.state,'sealed',JSON.stringify(run.problem))
  assert.equal(run.attempts.filter(a=>a.accepted).length,5*n)
  assert.equal(run.deliveries.length,4*n*(n-1))
  assert.equal(new Set(run.deliveries.map(d=>[d.round,d.recipient,d.source].join('/'))).size,run.deliveries.length)
  assert.equal(run.rounds.filter(r=>r.closed).length,5)
  assert.equal(run.positions.length,n*run.items.length)
  assert.equal(run.actions.length,1)
  assert.equal(run.actions[0]!.authors.length,n)
  for (const d of run.deliveries) {
    const a=run.attempts.find(a=>a.id===d.source)!
    assert.equal(a.round,d.round-1)
    assert.ok(a.accepted)
    assert.notEqual(d.recipient,a.participantId)
  }
  const first=run.setup.members[0]!
  for (let round=1;round<=5;round++) {
    const messages=privateInput(run,first,round)
    const block=messages.at(-1)!.content
    const markers=[...block.matchAll(/WORK_(\w\d)_END/g)].map(r=>r[1])
    assert.deepEqual(markers,round===1?[]:run.setup.members.slice(1).map(p=>p.letter+(round-1)))
    const total=JSON.stringify(messages).match(/WORK_\w\d_END/g) ?? []
    assert.equal(total.length,(round-1)*n)
    assert.equal(new Set(total).size,total.length)
  }
}

for (const n of [2,4]) test('P5-01–02 '+n+' isolated participants close five rounds and return to the starting branch',async t=>{
  const { id,launch,config,store,coordinator:engine,calls,input }=fixture(t,n)
  const before=store.read(id)
  const plan=await engine.preview(input)
  engine.decline(plan.stamp)
  await assert.rejects(engine.launch({ stamp:plan.stamp,expected:0,confirmed:true,box }))
  assert.equal(calls.length,0)
  const ref=await launch()
  await engine.settled(ref.id)
  const run=engine.view(ref)
  inspect(run,n)
  assert.equal(calls.length,n*5)
  for (const call of calls) {
    const text=JSON.stringify(call.input)
    assert.equal(text.split('U2 question').length,2)
    assert.match(text,/U1 base.*A1 base/)
    assert.doesNotMatch(text,/LATER_ANSWER|NEVER_SIBLING/)
    assert.equal(text.includes('PRIVATE_STYLE'),['A','B'].includes(call.marker[0]!))
    const member=run.setup.members.find(m=>m.letter===call.marker[0])!
    assert.deepEqual(call.input,privateInput(run,member,Number(call.marker[1])))
  }
  assert.deepEqual(store.read(id),before)
  assert.equal(store.library.db.prepare('SELECT count(*) n FROM invocations').get()!.n,0)
  assert.equal(config.fail,'')
  assert.throws(()=>engine.db.advance(ref,5))
  assert.equal(engine.db.finish(ref,run.attempts[0]!),false)
  assert.throws(()=>engine.view({ ...ref,conversationId:randomUUID() }))
})

test('P5-02 changing completion order cannot change private inputs or peer sets',{timeout:20000},async t=>{
  const one=fixture(t),two=fixture(t,4,true)
  const [a,b]=await Promise.all([one.launch(),two.launch()])
  await Promise.all([one.coordinator.settled(a.id),two.coordinator.settled(b.id)])
  inspect(one.coordinator.view(a),4)
  inspect(two.coordinator.view(b),4)
  assert.deepEqual(one.order,[1,2,3,4,5].flatMap(n=>[... 'ABCD'].map(id=>id+n)))
  assert.deepEqual(two.order,[1,2,3,4,5].flatMap(n=>[... 'DCBA'].map(id=>id+n)))
  for (const call of one.calls) assert.deepEqual(two.calls.find(c=>c.marker===call.marker)?.input,call.input)
})

test('P5-03 abrupt restart during C3, one fresh uncertain attempt and unchanged successful peers',async t=>{
  const env=fixture(t)
  const gate=Promise.withResolvers<void>()
  env.config.wait='C3'
  env.config.gate=gate.promise
  const ref=await env.launch()
  await t.waitFor(()=>assert.equal(env.calls.length,11))
  const before=env.coordinator.view(ref)
  const c=before.attempts.at(-1)!
  assert.equal(c.status,'streaming')
  assert.equal(before.attempts.filter(a=>a.accepted).length,10)
  const next=env.restart(true)
  const run=next.coordinator.view(ref)
  assert.equal(run.state,'interrupted')
  assert.equal(run.attempts.at(-1)!.status,'interrupted')
  assert.equal(run.attempts.at(-1)!.uncertain,true)
  assert.throws(()=>next.coordinator.control({ ...ref,op:'resume' }))
  assert.equal(env.calls.length,11)
  env.config.wait=''
  const retry={ ...ref,op:'retry' as const,attemptId:c.id,confirmed:true as const }
  next.coordinator.control(retry)
  assert.throws(()=>next.coordinator.control(retry))
  await next.coordinator.settled(ref.id)
  const after=next.coordinator.view(ref)
  inspect(after,4)
  assert.equal(after.attempts.length,21)
  assert.deepEqual(after.attempts.slice(0,10),before.attempts.slice(0,10))
  assert.deepEqual(after.deliveries.slice(0,before.deliveries.length),before.deliveries)
  assert.equal(env.calls.filter(c=>c.marker==='C3').length,2)
  assert.deepEqual(env.calls[10],env.calls[11])
  assert.doesNotMatch(JSON.stringify(env.calls),/UNCERTAIN_PARTIAL/)
  // Simulate a dead process. There is no reference to the new archive in the old job.
  assert.equal(next.db.library.db.prepare('PRAGMA integrity_check').get()!.integrity_check,'ok')
})

test('P5-04 explicit positions, no invented assent and narrow dissent excerpt',async t=>{
  const { coordinator:engine,launch }=fixture(t)
  const ref=await launch()
  await engine.settled(ref.id)
  const run=engine.view(ref)
  const [a,b,c]=rollup(run)
  assert.equal(a!.status,'Unanimous · 4 of 4')
  assert.match(b!.status,/Open · 3 agree · 1 object/)
  assert.match(c!.status,/1 conditional · 1 unresolved/)
  assert.equal(disposition(run.setup.members,a!.opinions.slice(1)),'Incomplete')
  const { text }=engine.excerpt({ ...ref,selection:{ kind:'dissent',participantId:run.setup.members[3]!.participantId,item:'A2' } })
  assert.match(text,/DISSENT_ONLY/)
  assert.doesNotMatch(text,/WORK_|retention|archive local/)
  const full=engine.excerpt({ ...ref,selection:{ kind:'outcome' } })
  assert.match(full.text,/DISSENT_ONLY/)
  assert.match(full.text,/Unanimous/)
  assert.doesNotMatch(full.text,/WORK_A1|WORK_D2/)
})

test('P5-03 settled pause, blocked resends, a fresh fork and cancellation reject late events',async t=>{
  const { coordinator:engine,config,launch,store,group,input,calls }=fixture(t)
  const gate=Promise.withResolvers<void>()
  config.wait='A1'
  config.gate=gate.promise
  const ref=await launch()
  await t.waitFor(()=>assert.equal(calls.length,1))
  engine.control({ ...ref,op:'pause' })
  gate.resolve()
  await engine.settled(ref.id)
  assert.equal(engine.view(ref).state,'paused')
  assert.equal(engine.view(ref).attempts[0]!.accepted,true)
  assert.equal(calls.length,1)
  config.lost=true
  engine.control({ ...ref,op:'resume' })
  await engine.settled(ref.id)
  assert.equal(calls.length,1)
  assert.equal(engine.view(ref).state,'blocked')
  config.lost=false
  const changed=store.definitions.change({ op:'save',prior:input.ref,data:{ ...group,slots:group.slots.slice(0,2) } })
  const late=Promise.withResolvers<void>()
  config.gate=late.promise
  const next=await launch({ ...input,ref:versionOf(changed),question:'Second question',predecessor:ref.id,intervention:'Two peers' })
  await t.waitFor(()=>assert.equal(calls.length,2))
  engine.control({ ...next,op:'cancel' })
  late.resolve()
  await engine.settled(next.id)
  const fork=engine.view(next)
  assert.equal(fork.state,'cancelled')
  assert.equal(fork.predecessor,ref.id)
  assert.ok(!fork.attempts.some(a=>a.accepted))
  assert.ok(fork.setup.members.every(m=>!engine.view(ref).setup.members.some(other=>m.participantId===other.participantId)))
  assert.doesNotMatch(JSON.stringify(calls[1]),/WORK_A1|UNCERTAIN_PARTIAL|U2 question/)
  assert.equal(engine.view(ref).setup.members.length,4)
  assert.throws(()=>engine.control({ ...next,op:'resume' }))
})

test('P5-03 validates before dispatch and before closure, enforces revocation and never replays a failed final save',async t=>{
  const { coordinator:engine,store,config,launch,input,calls }=fixture(t,2)
  const db=store.library.db
  db.exec(`CREATE TRIGGER simulate_full BEFORE UPDATE OF status ON debate_attempts WHEN NEW.status='completed'
    BEGIN SELECT RAISE(ABORT,'full'); END`)
  const ref=await launch()
  await engine.settled(ref.id)
  assert.equal(engine.view(ref).saving,true)
  assert.equal(calls.length,1)
  assert.ok(engine.view(ref).attempts[0]!.text.includes('WORK_A1'))
  db.exec('DROP TRIGGER simulate_full')
  config.onCall=marker=>{
    if (marker==='B1') store.definitions.change({ op:'archive',source:input.ref,archived:true })
  }
  engine.control({ ...ref,op:'save' })
  await engine.settled(ref.id)
  const blocked=engine.view(ref)
  assert.equal(blocked.state,'revoked')
  assert.equal(blocked.attempts.filter(a=>a.accepted).length,1)
  assert.equal(blocked.deliveries.length,0)
  assert.equal(calls.length,2)
  assert.throws(()=>engine.control({ ...ref,op:'resume' }))
  await assert.rejects(launch())
})

test('P5-03–04 invalid and incomplete answers require explicit retries, fenced JSON is corrected without editing text',async t=>{
  const { coordinator:engine,config,launch,calls }=fixture(t,2)
  config.fenced='A2'
  config.fail='A3'
  config.invalid='B5'
  const ref=await launch()
  await engine.settled(ref.id)
  let run=engine.view(ref)
  const invalid=run.attempts.at(-1)!
  assert.equal(invalid.status,'invalid')
  assert.ok(invalid.correction)
  engine.control({ ...ref,op:'correct',confirmed:true,attemptId:invalid.id })
  assert.equal(engine.view(ref).attempts.at(-1)!.text,invalid.text)
  assert.ok(engine.view(ref).audit.some(e=>e.action.includes('parsing correction')))
  engine.control({ ...ref,op:'resume' })
  await engine.settled(ref.id)
  const short=engine.view(ref).attempts.at(-1)!
  assert.equal(short.status,'incomplete')
  config.fail=''
  engine.control({ ...ref,op:'retry',attemptId:short.id,confirmed:true })
  await engine.settled(ref.id)
  run=engine.view(ref)
  assert.equal(run.round,5)
  assert.equal(run.state,'blocked')
  assert.equal(run.positions.length,0)
  assert.ok(rollup(run).every(r=>r.status==='Incomplete'))
  const missing=run.attempts.at(-1)!
  assert.match(missing.validation!,/position/)
  assert.throws(()=>engine.control({ ...ref,op:'correct',attemptId:missing.id,confirmed:true }))
  config.invalid=''
  engine.control({ ...ref,op:'retry',attemptId:missing.id,confirmed:true })
  await engine.settled(ref.id)
  inspect(engine.view(ref),2)
  assert.equal(calls.length,12)
})

test('P5-03 entire round preflight stops before any peer loses context',async t=>{
  const { coordinator:engine,config,launch,calls }=fixture(t,2)
  config.context=6000
  config.huge='B1'
  const ref=await launch()
  await engine.settled(ref.id)
  const run=engine.view(ref)
  assert.equal(run.state,'blocked')
  assert.equal(run.problem?.issue,'debateBudget')
  assert.ok(run.problem!.limit!.required>run.problem!.limit!.available)
  assert.equal(calls.length,2)
  assert.equal(run.round,2)
})

test('P5-05 edited summary is the only shared material, with zero new retrieval and five rounds after reopening',async t=>{
  const { id,coordinator:engine,store,first,other,restart,launch,input,calls }=fixture(t)
  const a=store.graph.insert(id,0,{ kind:'summary',body:'DRAFT_MARKER',title:'Reviewed',
    sources:[{ id:first.answerId,revision:0 },{ id:other.answerId,revision:0 }] },box)
  const card=a.materials[0]!
  store.graph.edit({ conversationId:id,expected:a.revision,edit:{ op:'revise',id:card.id,title:card.title,body:'APPROVED_EDIT_V2' } })
  const ref=await launch({ ...input,question:'Discuss the reviewed material',branch:false,sources:[{ id:card.id,revision:2 }] })
  await engine.settled(ref.id)
  inspect(engine.view(ref),4)
  assert.equal(calls.length,20)
  for (const call of calls) {
    assert.equal(JSON.stringify(call.input).split('APPROVED_EDIT_V2').length,2)
    assert.doesNotMatch(JSON.stringify(call.input),/U2 question|A1 base|U1 base|DRAFT_MARKER|NEVER_SIBLING/)
  }
  const { coordinator:next,db }=restart()
  inspect(next.view(ref),4)
  assert.equal(db.library.db.prepare('SELECT count(*) n FROM memory').get()!.n,0)
  assert.equal(db.library.db.prepare("SELECT count(*) n FROM search_items WHERE body LIKE '%WORK_A1%'").get()!.n,0)
  const { id:author }=next.view(ref).attempts[0]!
  const excerpt=next.saveExcerpt({ ...ref,selection:{ kind:'contribution',attemptId:author },confirmed:true,box,expected:db.graph.head(id).revision })
  const selected=excerpt.materials.find(c=>c.kind==='excerpt')!
  assert.match(selected.body,/WORK_A1/)
  assert.doesNotMatch(selected.body,/WORK_B|NEVER_SIBLING/)
  assert.equal(db.library.db.prepare("SELECT count(*) n FROM search_items WHERE body LIKE '%WORK_A1%'").get()!.n,0)
  assert.equal(calls.length,20)
})

test('P5 approved common memory is explicit, a reviewed item is optional, and forgetting hides linked excerpts',async t=>{
  const { store,id,input,launch,coordinator:engine,calls }=fixture(t,2)
  const approved=store.library.memory({ op:'remember',conversationId:id,scope:'project',kind:'decision',
    text:'FROZEN_PROJECT_DECISION',sources:[],accepted:true })!
  const source={ id:approved.id,conversationId:id,kind:'memory' as const,revision:1,start:0,end:approved.text.length }
  const request={ ...input,memory:[source] }
  const preview=await engine.preview(request)
  assert.equal(preview.context.at(-1)?.text,approved.text)
  const ref=await launch(request)
  await engine.settled(ref.id)
  const run=engine.view(ref)
  inspect(run,2)
  assert.ok(calls.every(c=>JSON.stringify(c.input).split('FROZEN_PROJECT_DECISION').length===2))
  const graph=engine.saveExcerpt({ ...ref,selection:{ kind:'item',item:'A1' },expected:1,box,confirmed:true })
  const card=graph.materials.find(c=>c.kind==='excerpt')!
  assert.equal(store.library.info(id).memories.length,1)
  const mem=store.library.memory({ op:'remember',conversationId:id,scope:'project',kind:'decision',accepted:true,text:card.body,
    sources:[{ id:card.id,conversationId:id,kind:'material',revision:1,start:0,end:card.body.length }] })!
  assert.equal(mem.status,'accepted')
  assert.ok(store.estimateRecall({ conversationId:id,query:'archive local',room:10000,represented:[] }).included.some(m=>m.source.id===mem.id))
  store.library.memory({ op:'forget',conversationId:id,id:approved.id,revision:1 })
  assert.throws(()=>engine.view(ref))
  assert.deepEqual(engine.db.list(id),[])
  assert.throws(()=>store.materials(id,[{ id:card.id,revision:1 }]))
  assert.doesNotMatch(JSON.stringify(store.graphState(id)),/FROZEN_PROJECT_DECISION|Keep the live archive local/)
  await assert.rejects(engine.launch({ stamp:preview.stamp,confirmed:true,box,expected:2 }))
  assert.equal(calls.length,10)
})

test('P5 disabled participant memory excludes the record for everyone, never granting it on launch',async t=>{
  const { store,id,input,launch,coordinator:engine,calls }=fixture(t,2)
  const memory=store.library.memory({ op:'remember',conversationId:id,scope:'project',kind:'decision',accepted:true,sources:[],text:'NEVER_READ' })!
  const request={ ...input,defaults:{ memory:'off' as const },memory:[{ id:memory.id,conversationId:id,kind:'memory' as const,
    revision:memory.revision,start:0,end:memory.text.length }] }
  const plan=await engine.preview(request)
  assert.equal(plan.excluded.length,1)
  const ref=await launch(request)
  await engine.settled(ref.id)
  inspect(engine.view(ref),2)
  assert.doesNotMatch(JSON.stringify(calls),/NEVER_READ/)
})

test('Canvas-04 · a debate can review ordered prompt quotes without saving drafts on cancel',async t=>{
  const {coordinator:engine,first,store,id,calls,input,launch}=fixture(t,2)
  const a={id:'prompt-'+randomUUID(),text:'DEBATE_PROMPT_A'}
  const b={id:'prompt-'+randomUUID(),text:'DEBATE_PROMPT_B'}
  const payload={...input,question:'Compare these choices',origin:null,branch:false,sources:[b,{id:first.answerId,revision:0},a]}
  const preview=await engine.preview(payload)
  assert.deepEqual(preview.context.map(c=>c.source.id),[b.id,first.answerId,a.id])
  engine.decline(preview.stamp)
  assert.equal(calls.length,0)
  assert.equal(store.library.db.prepare('SELECT count(*) n FROM debate_runs').get()!.n,0)
  await assert.rejects(engine.preview({...payload,sources:[a,a]}),{issue:'duplicate'})
  const ref=await launch({...payload,sources:[b,a]})
  await engine.settled(ref.id)
  const run=engine.view(ref)
  assert.equal(run.state,'sealed')
  for (const call of calls) {
    const body=JSON.stringify(call.input)
    assert.match(body,/DEBATE_PROMPT_B.*DEBATE_PROMPT_A/)
    assert.equal(body.split('DEBATE_PROMPT_A').length,2)
    assert.doesNotMatch(body,/A1 base|U1 base|NEVER_SIBLING/)
  }
  assert.deepEqual(store.graphState(id).materials.find(m=>m.id===run.cardId)!.sources,[])
})


test('Private peer rounds keep their five-round limit without picking up desktop globals',async t=>{
  const {store,id,launch,coordinator,calls}=fixture(t,2)
  const settings=new SettingsStore(store)
  const service={id:'9'.repeat(64),family:'browser' as const,name:'Shared browser',execution:'desktop' as const,
    destination:'desktop',account:'guest',usage:'local'}
  settings.change({op:'tools',chat:id,provider:null,revision:0,choices:{browser:{kind:'service',id:service.id,
    permission:'automatic'}}},{state:'idle'},[service])
  const ref=await launch()
  await coordinator.settled(ref.id)
  inspect(coordinator.view(ref),2)
  assert.equal(calls.length,10)
  assert.doesNotMatch(JSON.stringify(calls),/Shared browser|chatlas_browser/)
  assert.equal(store.library.db.prepare('SELECT count(*) n FROM invocations').get()!.n,0)
})

test('Debates accept only reviewed external evidence, recheck it before dispatch and stop when withdrawn',async t=>{
  const {store,id,projectId,coordinator,input,launch,calls,config}=fixture(t,2)
  const service=new MemoryService(store,Vault.sessionOnly(''),false)
  t.after(()=>service.close())
  const server=await simulatedMemory(t)
  await server.enable(service,projectId)
  server.facts.set('one',{fact:'The approved crate is cherry wood.'})
  const item=(await service.browse({conversationId:id,op:'list'})).items[0]!
  const external=[{id:item.source.id,revision:item.source.revision}]
  const proof=await coordinator.preview({...input,external})
  assert.equal(proof.memoryGrants,undefined)
  assert.ok(proof.context.some(i=>i.external && i.text.includes('cherry wood')))
  server.who.grant_revision++
  await assert.rejects(coordinator.launch({stamp:proof.stamp,expected:0,confirmed:true,box}),{issue:'memoryScope'})
  assert.equal(calls.length,0)
  await service.browse({conversationId:id,op:'list'})
  config.onCall=()=>server.facts.delete('one')
  const run=await launch({...input,external})
  await coordinator.settled(run.id)
  assert.equal(calls.length,1)
  assert.match(JSON.stringify(calls[0]!.input),/cherry wood/)
  assert.equal(coordinator.db.state(run.id),'blocked')
  assert.equal(server.calls.filter(c=>c.name==='recall' && c.args.question).length,0)
})
