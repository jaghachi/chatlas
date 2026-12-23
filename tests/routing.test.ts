import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { chooseService,emptyPreferences,resolveTools,runSettings,type Service } from '../src/core/routing'
import { Fault } from '../src/core/errors'
import { Connections } from '../src/core/connections'
import { Turns } from '../src/core/turns'
import { validate } from '../src/main/ipc/validate'
import { ToolRouter } from '../src/main/tools/router'
import { ToolGateway } from '../src/main/tools/gateway'
import { SettingsStore } from '../src/main/storage/settings'
import { replyPath } from '../src/renderer/src/organization'
import { pending,request,route,temporary } from './helpers'
import type { RuntimeStatus } from '../src/core/runtime'

const service:Service={id:'c'.repeat(64),family:'search',execution:'model',name:'external',account:'account',
  usage:'API billing',destination:'https://example.invalid'}
const external={kind:'service' as const,id:service.id,permission:'ask' as const}
const off={kind:'disabled' as const},native={kind:'native' as const}
test('Tool priority is per family. Codex follows the same node, global override, provider global and native hierarchy',()=>{
  const prefs=emptyPreferences()
  prefs.services=[service]
  prefs.providers.codex={search:off,images:native}
  prefs.global={search:external}
  const resolve=(node?:typeof native|typeof off)=>resolveTools(prefs,'codex',{native:['search','images'],functions:true},
    node && {choices:{search:node}}).choices[0]!
  assert.equal(resolve().source,'global')
  assert.equal(resolve().state,'service')
  assert.equal(resolve(native).source,'node')
  assert.equal(resolve(native).state,'native')
  assert.equal(resolve(off).state,'disabled')
  assert.equal(chooseService('images',prefs,'codex').source,'provider')
  assert.equal(chooseService('search',prefs,'ollama').source,'global')
  assert.equal(chooseService('search',prefs,'chatgpt').source,'global')
  delete prefs.global.search
  assert.equal(resolve().source,'provider')
  assert.equal(resolve().state,'disabled')
  delete prefs.providers.codex.search
  assert.equal(resolve().source,'native')
  assert.equal(resolve().state,'native')
  prefs.providers.codex.search={...external,permission:'disabled'}
  assert.equal(resolve().state,'disabled')
  prefs.providers.codex.search=external
  prefs.services=[]
  assert.equal(resolve().state,'unavailable')
  assert.equal(resolve().native,true)
})

test('Settings IPC accepts only opaque service IDs, registered scopes and one-turn policy fields',()=>{
  const input={...request(randomUUID()),nodeSettings:{choices:{search:external}}}
  validate('preview',input)
  for(const bad of [{run:{sandbox:'danger-full-access'}},{choices:{search:{...external,url:'https://invalid'}}},
    {choices:{__fake:native}},{choices:{search:{...external,id:'secret'}}},{permission:'accepted'}])
    assert.throws(()=>validate('preview',{...input,nodeSettings:bad}))
  assert.throws(()=>validate('toolSettings',{op:'tools',provider:'unknown',choices:{},revision:0,chat:input.conversationId}))
})
test('Default pairs, canonical parents and prompt lifetimes isolate Codex overrides across moves, edits and retries',t=>{
  const env=temporary(t)
  const {id,store}=env
  const storage=new SettingsStore(store)
  const a=store.library.change({op:'create',name:'A'})
  const b=store.library.change({op:'create',name:'B'})
  const move=(projectId:string)=>store.library.change({op:'move',projectId,chats:[id]})
  move(a)
  const add=(parentId:string|null)=>{
    const attempt=pending(id)
    store.commit({attempt,selectionAtStart:null,newPrompt:{text:'sample',parentId}})
    store.save({...attempt,text:'answer',status:'completed'})
    return attempt
  }
  const first=add(null),next=add(first.answerId),separate=add(null)
  const owner='a'.repeat(64),model=route.model
  const runtime:RuntimeStatus={state:'ready',catalog:{profile:route.profile,scope:owner,models:[model],issue:null}}
  const common={op:'codex' as const,chat:id,owner,project:a,model}
  storage.change({...common,scope:'project',value:{sandbox:'workspace-write',search:'live'},revision:0},runtime,[])
  storage.change({...common,scope:'conversation',value:{search:'cached'},revision:1},runtime,[])
  storage.change({...common,scope:'branch',branch:first.answerId,value:{approval:'untrusted'},revision:2},runtime,[])
  const messages=store.read(id).messages
  const levels=(target:string|null,action:'answer'|'edit'|'continue'='continue',folder=owner)=>
    runSettings(storage.read(id).runs,folder,model,storage.project(id),id,replyPath(messages,request(id,target,'',action)))
  const inherited={sandbox:'workspace-write',search:'cached'}
  assert.deepEqual(levels(separate.answerId).effective,inherited)
  assert.deepEqual(runSettings(storage.read(id).runs,owner,'another-model',a,id,[first.answerId]).effective,
    {...inherited,approval:'untrusted'},'model changes retain the project and branch policy')
  assert.deepEqual(levels(next.promptId,'answer').effective,{...inherited,approval:'untrusted'})
  assert.deepEqual(levels(next.promptId,'edit').effective,{...inherited,approval:'untrusted'})
  assert.deepEqual(levels(first.promptId,'edit').effective,inherited)
  store.saveView(id,{...store.view(id),positions:{[first.answerId]:{x:12,y:34}},pinned:[first.answerId]})
  assert.deepEqual(levels(separate.answerId).effective,inherited)
  assert.deepEqual(levels(first.answerId,'continue','b'.repeat(64)).effective,{})
  assert.equal(runSettings(storage.read(id).runs,owner,model,a,id,[first.answerId],{search:'disabled'}).effective.search,'disabled')
  assert.equal(levels(first.answerId).effective.search,'cached')
  move(b)
  assert.deepEqual(levels(first.answerId).effective,{})
  move(a)
  assert.equal(levels(first.answerId).effective.search,'cached')
  const reloaded=new SettingsStore(env.reopen())
  assert.equal(reloaded.read(id).runs.length,3)
  assert.throws(()=>reloaded.change({...common,scope:'project',value:{},revision:2},runtime,[]),{issue:'changed'})
  reloaded.change({...common,scope:'conversation',value:{},revision:3},runtime,[])
  assert.equal(reloaded.read(id).runs.length,2)
})

test('Changing rules invalidates issued previews and a sent node keeps the verified decision',async t=>{
  const {id,store}=temporary(t)
  const gateway=new ToolGateway(store)
  const connections=new Connections(store,{async inspect(){return route},async models(){return [route.model]},
    async *stream(){yield {kind:'text',text:'Answer'};yield {kind:'end',status:'completed'}}})
  const router=new ToolRouter(store,connections,gateway,()=>({state:'idle'}))
  const turns=new Turns(store,connections,()=>{},gateway,undefined,router)
  t.after(()=>{turns.shutdown();gateway.close()})
  const body={...request(id),nodeSettings:{choices:{search:native}}}
  const receipt=await turns.preview(body)
  const op={...body,operationId:randomUUID(),stamp:receipt.stamp}
  router.act({op:'tools',chat:id,revision:0,provider:'ollama',choices:{search:off}})
  await assert.rejects(turns.start(op),{issue:'changed'})
  const renewed=await turns.preview(body)
  const answer=await turns.start({...op,stamp:renewed.stamp})
  await t.waitFor(()=>assert.equal(turns.busy,false))
  const sent=store.graph.sent(id,answer.answerId)!
  assert.equal(sent.route.routing?.choices[0]?.source,'node')
  assert.equal((await turns.preview(request(id))).route.routing?.choices[0]?.source,'provider')
})
test('Unavailable selected service asks before native fallback and never rewrites the selection',async t=>{
  const {store,id}=temporary(t)
  const gateway=new ToolGateway(store)
  let calls=0,questions=0,allow=false
  const connections=new Connections(store,{functions:true,async inspect(){return {...route,capabilities:{defaultContext:16384,
    tools:true,hosted:['search']}}},async models(){return [route.model]},async *stream(r){
    calls++
    assert.deepEqual(r.routing?.native,['search'])
    assert.equal(r.routing?.choices[0]?.fallback,true)
    yield {kind:'text',text:'Native answer'}
    yield {kind:'end',status:'completed'}
  }})
  let online=true
  const router=new ToolRouter(store,connections,gateway,()=>({state:'idle'}),async q=>{
    questions++
    assert.match(q.title,/Use native web search/)
    return {allow}
  },()=>online?[{service,tool:{name:'shared',description:'demo',inputSchema:{}},stamp:'one',invoke:async()=>assert.fail('unavailable')}]:[])
  router.act({op:'tools',chat:id,provider:null,revision:0,choices:{search:external}})
  online=false
  const turns=new Turns(store,connections,()=>{},gateway,undefined,router)
  const send=async()=>{
    const body=request(id),preview=await turns.preview(body)
    const ref=await turns.start({...body,stamp:preview.stamp,operationId:randomUUID()})
    await t.waitFor(()=>assert.equal(turns.busy,false))
    return store.read(id).messages.find(m=>m.id===ref.answerId)!
  }
  assert.equal((await send()).generation?.failure,'toolDenied')
  assert.equal(calls,0)
  allow=true
  assert.equal((await send()).text,'Native answer')
  assert.equal(calls,1)
  assert.equal(questions,2)
  assert.deepEqual(router.settings.read(id).global.search,external)
  turns.shutdown()
  gateway.close()
})


test('A failed service read needs separate consent, uses only the query and ends on refusal, revocation or uncertain delivery',async t=>{
  const {store,id}=temporary(t)
  const gateway=new ToolGateway(store)
  const events:string[]=[]
  let allow=true,issue:'toolUnavailable'|'toolDenied'|'toolUncertain'|'toolAccess'='toolUnavailable'
  const connections=new Connections(store,{functions:true,async inspect(){return {...route,capabilities:{defaultContext:16384,
    tools:true,hosted:['search']}}},async models(){return [route.model]},async *stream(r,input,_signal,round){
    if(r.routing?.required){
      events.push('native')
      assert.equal(r.routing.required,'search')
      assert.equal(round,undefined)
      assert.deepEqual(input,[{role:'user',content:'Web search\napple'}])
      yield {kind:'text',text:'Some web evidence',result:{sources:[{url:'https://example.org/',title:'Fruit'}]}}
      yield {kind:'end',status:'completed'}
      return
    }
    assert.deepEqual(r.routing?.native,[])
    if(!round!.history.length){
      events.push('writer')
      assert.deepEqual(round?.tools.map(t=>t.name),['shared'])
      yield {kind:'end',status:'completed',calls:[{id:'one',name:'shared',arguments:'{"query":"apple"}'}]}
      return
    }
    events.push('reply')
    assert.equal(round?.tools.length,0)
    assert.match(round!.history[0]!.outputs[0]!,/Some web evidence/)
    yield {kind:'text',text:'Writer answer'}
    yield {kind:'end',status:'completed'}
  }})
  const router=new ToolRouter(store,connections,gateway,()=>({state:'idle'}),async q=>{
    events.push('fallback')
    assert.match(q.title,/Use native web search/)
    assert.match(q.detail,/apple/)
    assert.doesNotMatch(q.detail,/PRIVATE/)
    return {allow}
  },()=>[{service,tool:{name:'shared',description:'demo',inputSchema:{}},stamp:'one',invoke:async()=>{
    events.push('service')
    throw new Fault(issue)
  }}])
  const choice={...external,permission:'automatic' as const}
  router.act({op:'tools',chat:id,provider:null,revision:0,choices:{search:choice}})
  const turns=new Turns(store,connections,()=>{},gateway,undefined,router)
  t.after(()=>{turns.shutdown();gateway.close()})
  const send=async()=>{
    events.length=0
    const body=request(id,null,'PRIVATE context'),preview=await turns.preview(body)
    const ref=await turns.start({...body,stamp:preview.stamp,operationId:randomUUID()})
    await t.waitFor(()=>assert.equal(turns.busy,false))
    return store.read(id).messages.find(m=>m.id===ref.answerId)!
  }
  const result=await send()
  assert.equal(result.text,'Writer answer')
  assert.equal(result.results?.sources[0]?.title,'Fruit')
  assert.deepEqual(events,['writer','service','fallback','native','reply'])
  assert.equal(store.graph.sent(id,result.id)!.route.routing?.choices[0]?.fallback,undefined)
  allow=false
  assert.equal((await send()).generation?.failure,'toolDenied')
  assert.deepEqual(events,['writer','service','fallback'])
  allow=true
  for(issue of ['toolDenied','toolAccess','toolUncertain'] as const){
    assert.equal((await send()).generation?.failure,issue)
    assert.deepEqual(events,['writer','service'])
  }
  assert.deepEqual(router.settings.read(id).global.search,choice)
})
