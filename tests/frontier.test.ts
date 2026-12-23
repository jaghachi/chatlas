import assert from 'node:assert/strict'
import test,{ type TestContext } from 'node:test'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Connections,type Provider,type StreamEvent } from '../src/core/connections'
import type { Input } from '../src/core/contracts'
import { vendors,type Vendor } from '../src/core/developer'
import { Turns } from '../src/core/turns'
import { Vault } from '../src/main/credentials/vault'
import { DeveloperConnections } from '../src/main/providers/developer'
import { protocols } from '../src/main/providers/frontier'
import type { Transport } from '../src/main/providers/http'
import { pending,request,route,temporary } from './helpers'

const entries:Record<Vendor,object>={
  claude:{ id:'claude-synthetic',type:'model',max_input_tokens:64000,max_tokens:8000,lifecycle:'active' },
  gemini:{ name:'models/gemini-synthetic',inputTokenLimit:64000,outputTokenLimit:8000,supportedGenerationMethods:['generateContent'] },
  grok:{ id:'grok-synthetic',object:'model',context_length:64000,completion_text_token_price:1 }
}
const model=(vendor:Vendor)=>vendor+'-synthetic'
const pages=(vendor:Vendor,last:boolean)=>vendor==='gemini'?{ models:[last?entries[vendor]:{ name:'models/embedding',supportedGenerationMethods:['embedContent'] }],
  ...(!last && { nextPageToken:'cursor_1' }) }:{ data:[last?entries[vendor]:{ id:'audio',type:'audio' }],has_more:!last,last_id:'cursor_1' }
const signal=()=>new AbortController().signal
const inputs:Input[]=[{ role:'system',content:'Policy' },{ role:'user',content:'First' },{ role:'assistant',content:'Answer' },{ role:'user',content:'Next' }]
const privateMarker='PRIVATE_A'
const frames=(vendor:Vendor,mode:string,text='Hello π😀')=>{
  if (mode==='failure') return [{ type:'error',error:{ message:'secret' } }]
  if (mode==='bad') return [{ invalid:true }]
  const tool=mode==='tool',blocked=mode==='block',truncate=mode==='short'
  if (vendor==='claude') return [
    { type:'message_start',message:{ role:'assistant',model:'claude-served' } },
    { type:'content_block_start',index:0,content_block:{ type:'thinking',thinking:privateMarker } },
    { type:'content_block_stop',index:0 },
    { type:'content_block_start',index:1,content_block:{ type:tool?'tool_use':'text',text:'' } },
    { type:'content_block_delta',index:1,delta:{ type:tool?'input_json_delta':'text_delta',text } },
    { type:'content_block_stop',index:1 },
    { type:'message_delta',delta:{ stop_reason:tool?'tool_use':blocked?'refusal':truncate?'max_tokens':'end_turn' } },
    { type:'message_stop' }
  ]
  if (vendor==='gemini') return [
    { candidates:[{ index:0,content:{ role:'model',parts:[{ text:privateMarker,thought:true },tool ? { functionCall:{ name:'lookup' } } : { text,thoughtSignature:privateMarker }] } }] },
    { candidates:[{ index:0,finishReason:blocked?'SAFETY':truncate?'MAX_TOKENS':'STOP' }],modelVersion:'gemini-served' }
  ]
  return [
    { type:'response.created',response:{ model:'grok-served' } },
    ...(tool ? []:[{ type:blocked?'response.refusal.delta':'response.output_text.delta',delta:text }]),
    { type:truncate?'response.incomplete':'response.completed',response:{ status:truncate?'incomplete':'completed',
      output:[{ type:'reasoning',summary:privateMarker },tool?{ type:'function_call' }:{ type:'message',role:'assistant',
        content:[{ type:blocked?'refusal':'output_text',text }] }] } }
  ]
}
function stream(vendor:Vendor,mode='ok',text?:string) {
  const events:unknown[]=frames(vendor,mode,text)
  if (mode==='reflect') {
    const credential='private-'+vendor+'-fixture'
    const index=vendor==='claude'?4:vendor==='gemini'?0:1
    events.splice(index,1,...[credential.slice(0,9),credential.slice(9)].map(part=>frames(vendor,mode,part)[index]))
  }
  if (mode==='lost') events.pop()
  if (mode==='duplicate') events.push(events.at(-1)!)
  const payload=events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join('')
  const data=new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of Buffer.from(payload)) controller.enqueue(new Uint8Array([byte]))
      controller.close()
    }
  })
  return new Response(data,{ headers:{ 'content-type':'text/event-stream; charset=utf-8' } })
}
async function collect(source:AsyncIterable<StreamEvent>) {
  const items:StreamEvent[]=[]
  for await (const item of source) items.push(item)
  const ends=items.filter(e=>e.kind==='end')
  assert.equal(ends.length,1)
  const text=items.filter(e=>e.kind==='text').map(e=>e.text).join('')
  return { text,end:ends[0]!,items }
}
async function fixture(t:TestContext,vendor:Vendor) {
  const env=temporary(t)
  const vault=Vault.sessionOnly(dirname(env.filename))
  const sent:{ url:string;init:RequestInit }[]=[]
  const key='private-'+vendor+'-fixture'
  const config={ mode:'ok',delay:undefined as Promise<void>|undefined }
  const transport:Transport=async (url,init)=>{
    sent.push({ url,init })
    assert.equal(init.redirect,'error')
    assert.equal(init.credentials,'omit')
    assert.ok(!url.includes(key))
    if (config.mode==='redirect') return Response.redirect('https://example.invalid')
    if (init.method==='GET') return Response.json(pages(vendor,url.includes('cursor_1')))
    if (config.delay) await config.delay
    if (config.mode==='429') return Response.json({ error:{ message:key } },{ status:429,headers:{ 'retry-after':'0.08' } })
    if (config.mode==='quota') return Response.json({ error:{ code:'insufficient_quota' } },{ status:429 })
    if (config.mode==='missing') return Response.json({},{ status:404 })
    if (config.mode==='invalid') return Response.json({},{ status:401 })
    return stream(vendor,config.mode)
  }
  const remote=new DeveloperConnections(env.store,vault,transport)
  const save=(label:string,value=key)=>remote.save({ provider:vendor,profileId:null,label,key:value,quota:'Shared',
    ...(vendor==='claude' && { workspace:'wrkspc_12345678' }) })
  const profile=await save('First')
  const local:Provider={ models:async()=>[],inspect:async()=>route,async *stream(){ throw Error('No fallback') } }
  const routes=new Connections(env.store,local,remote)
  t.after(()=>remote.close())
  return { ...env,remote,profile,sent,config,key,save,routes,transport,vault }
}

for (const vendor of Object.keys(vendors) as Vendor[]) {
  test('P4-04–05 '+vendor+' credential and role boundaries, byte-split streams, malformed, truncated and repeated completion',async t=>{
    const { profile,sent,config,key,routes,remote }=await fixture(t,vendor)
    const catalog=await routes.catalog(profile.id)
    assert.deepEqual(catalog.models,[model(vendor)])
    assert.equal(catalog.excluded?.length,1)
    assert.equal(sent.length,2)
    const actual=await routes.resolve(profile.id,model(vendor))
    assert.equal(actual.context,64000)
    const run=()=>collect(routes.stream(actual,inputs,signal()))
    assert.equal((await run()).text,'Hello π😀')
    const { url,init }=sent.at(-1)!
    assert.equal(url,protocols[vendor].origin+(vendor==='claude'?'/messages':vendor==='grok'?'/responses':'/models/gemini-synthetic:streamGenerateContent?alt=sse'))
    for (const req of sent) {
      const headers=new Headers(req.init.headers)
      assert.equal(headers.get('authorization'),vendor==='gemini'?null:'Bearer '+key)
      assert.equal(headers.get('x-goog-api-key'),vendor==='gemini'?key:null)
      assert.equal(headers.get('anthropic-version'),vendor==='claude'?'2026-10-21':null)
      assert.equal(headers.get('anthropic-workspace-id'),vendor==='claude'?'wrkspc_12345678':null)
    }
    const body=JSON.parse(String(init.body))
    assert.doesNotMatch(JSON.stringify(body),/sibling|PRIVATE_A|previous_response_id|private-|tools/)
    if (vendor==='claude') assert.deepEqual(body,{ stream:true,model:model(vendor),system:'Policy',messages:inputs.slice(1),max_tokens:8000 })
    else if (vendor==='gemini') {
      assert.deepEqual(body.systemInstruction,{ parts:[{ text:'Policy' }] })
      assert.deepEqual(body.contents.map((row:{ role:string })=>row.role),['user','model','user'])
      assert.equal(body.generationConfig.candidateCount,1)
    } else assert.deepEqual(body,{ model:model(vendor),stream:true,store:false,input:inputs })
    for (const [mode,status] of Object.entries({ short:'incomplete',block:'incomplete',tool:'incomplete',failure:'failed',lost:'interrupted',duplicate:'completed' })) {
      config.mode=mode
      const result=await run()
      assert.equal(result.end.status,status,mode)
      assert.doesNotMatch(JSON.stringify(result),/PRIVATE_A|private-|secret/)
      if (mode==='duplicate') assert.equal(result.text,'Hello π😀')
    }
    if (vendor==='gemini') {
      const raw=new Response('data: {"candidates":[],"promptFeedback":{"blockReason":"SAFETY"}}\n\n')
      assert.equal((await collect(protocols[vendor].decode(raw.body!,key))).end.failure,'promptBlocked')
    }
    for (const [mode,issue] of Object.entries({ bad:'cloudStream',redirect:'cloudError',429:'rate',quota:'quota' })) {
      config.mode=mode
      await assert.rejects(run(),{ issue })
    }
    assert.doesNotMatch(JSON.stringify(catalog),/private-/)
    config.mode='redirect'
    const redirected=await remote.catalog(profile.id)
    assert.equal(redirected.issue,'cloudError')
    assert.ok(sent.every(s=>s.url.startsWith(protocols[vendor].origin)))
  })

  test('P4-06–07 '+vendor+' shared quota, queued cancellation, cooldown, isolated histories and restart after removal',async t=>{
    const { profile,sent,config,remote,save,routes,store,id,reopen }=await fixture(t,vendor)
    const second=await save('Second','another-fixture-key')
    await routes.catalog(profile.id)
    await routes.catalog(second.id)
    const firstRoute=await routes.resolve(profile.id,model(vendor)),nextRoute=await routes.resolve(second.id,model(vendor))
    const deferred=Promise.withResolvers<void>()
    config.delay=deferred.promise
    const one=collect(routes.stream(firstRoute,[{ role:'user',content:'A_ONLY' }],signal()))
    const controller=new AbortController()
    const cancelled=collect(routes.stream(nextRoute,inputs,controller.signal))
    const two=collect(routes.stream(nextRoute,[{ role:'user',content:'B_ONLY' }],signal()))
    await delay(10)
    controller.abort()
    await assert.rejects(cancelled)
    assert.equal(sent.filter(s=>s.init.method==='POST').length,1)
    deferred.resolve()
    await one
    assert.ok((await two).items.some(e=>e.kind==='text' && e.queued))
    assert.doesNotMatch(String(sent.at(-2)!.init.body),/B_ONLY/)
    assert.doesNotMatch(String(sent.at(-1)!.init.body),/A_ONLY/)
    assert.match(JSON.stringify(sent.at(-1)!.init.headers),/another-fixture-key/)
    config.mode='429'
    const when=Date.now()
    await assert.rejects(collect(routes.stream(firstRoute,inputs,signal())),{ issue:'rate' })
    config.mode='ok'
    await collect(routes.stream(nextRoute,inputs,signal()))
    assert.ok(Date.now()-when>=75)
    const turns=new Turns(store,routes,()=>{})
    const r={ ...request(id),model:model(vendor),profileId:profile.id }
    const preview=await turns.preview(r)
    await turns.start({ ...r,stamp:preview.stamp,confirmed:true,operationId:randomUUID() })
    for (let i=0;i<100 && store.hasOpen(id);i++) await delay(10)
    remote.remove(profile.id)
    assert.throws(()=>remote.resolve(profile.id,r.model),{ issue:'profile' })
    const restored=reopen().read(id).messages.at(-1)!
    assert.equal(restored.text,'Hello π😀')
    assert.equal(restored.generation?.provider,vendor)
    assert.equal(restored.generation?.reportedModel,vendor+'-served')
  })
}

test('A pending developer key save cannot restore a removed profile or duplicate a concurrent label',async t=>{
  const {profile,remote,save}=await fixture(t,'gemini')
  const replacement=remote.save({provider:'gemini',profileId:profile.id,label:profile.label,key:'replacement-fixture'})
  remote.remove(profile.id)
  await assert.rejects(replacement,{issue:'changed'})
  assert.deepEqual(remote.profiles(),[])
  const pending=save('Second')
  await assert.rejects(save('SECOND'),{issue:'duplicateLabel'})
  assert.deepEqual(remote.profiles(),[await pending])
})

test('P2-05 and P4-06 forgetting a recalled decision while queued stops dispatch at the quota boundary',async t=>{
  const {profile,config,sent,routes,store,id}=await fixture(t,'gemini')
  const projectId=store.library.change({op:'create',name:'Orchard'})
  store.library.change({op:'move',projectId,chats:[id]})
  store.library.change({op:'settings',projectId,recall:true,personal:false})
  const decision=store.library.memory({op:'remember',kind:'decision',scope:'project',accepted:true,sources:[],
    conversationId:id,text:'Orchard offline storage RETIRED_NOTE'})!
  const other=store.create(projectId)
  const input={ ...request(other,null,'Orchard offline storage?'),model:model('gemini'),profileId:profile.id }
  await routes.catalog(profile.id)
  const held=Promise.withResolvers<void>()
  config.delay=held.promise
  const first=collect(routes.stream(await routes.resolve(profile.id,input.model),inputs,signal()))
  const turns=new Turns(store,routes,()=>{})
  t.after(()=>turns.shutdown())
  const preview=await turns.preview(input)
  assert.match(JSON.stringify(preview.messages),/RETIRED_NOTE/)
  const operationId=randomUUID()
  try {
    await turns.start({...input,confirmed:true,shared:true,operationId,stamp:preview.stamp})
    await t.waitFor(()=>assert.equal(turns.open(other).live?.queued,true))
    store.library.memory({op:'forget',conversationId:id,id:decision.id,revision:decision.revision})
  } finally {held.resolve()}
  await first
  await t.waitFor(()=>assert.equal(store.hasOpen(other),false))
  assert.equal(sent.filter(row=>row.init.method==='POST').length,1)
  assert.doesNotMatch(JSON.stringify(sent),/RETIRED_NOTE/)
  assert.equal(store.byOperation(operationId)?.status,'failed')
  assert.doesNotMatch(JSON.stringify(await turns.preview(input)),/RETIRED_NOTE/)
})

for (const change of ['unpin','fold']) test('P1 and P4-06 '+change+' during a queued send rechecks the reviewed context independently of layout',async t=>{
  const {profile,config,sent,routes,store,id}=await fixture(t,'gemini')
  const original=pending(id)
  store.commit({attempt:original,newPrompt:{text:'Sibling',parentId:null},selectionAtStart:null})
  store.save({...original,status:'completed',text:'SIBLING_PIN'})
  const view={...store.read(id).view,pinned:[original.answerId]}
  store.saveView(id,view)
  const input={...request(id),model:model('gemini'),profileId:profile.id}
  await routes.catalog(profile.id)
  const held=Promise.withResolvers<void>()
  config.delay=held.promise
  const first=collect(routes.stream(await routes.resolve(profile.id,input.model),inputs,signal()))
  const turns=new Turns(store,routes,()=>{})
  t.after(()=>turns.shutdown())
  const preview=await turns.preview(input)
  assert.match(JSON.stringify(preview.messages),/SIBLING_PIN/)
  const operationId=randomUUID()
  try {
    await turns.start({...input,confirmed:true,operationId,stamp:preview.stamp})
    await t.waitFor(()=>assert.equal(turns.open(id).live?.queued,true))
    store.saveView(id,change==='unpin'?{...view,pinned:[]}:{...view,collapsed:[original.promptId]})
  } finally {held.resolve()}
  await first
  await t.waitFor(()=>assert.equal(store.hasOpen(id),false))
  assert.equal(sent.filter(row=>row.init.method==='POST').length,change==='unpin'?1:2)
  assert.equal(JSON.stringify(sent).includes('SIBLING_PIN'),change==='fold')
  assert.equal(store.byOperation(operationId)?.status,change==='unpin'?'failed':'completed')
})

for (const vendor of Object.keys(vendors) as Vendor[]) test('P4-04 '+vendor+' suppresses reflected credentials across separate stream events',async t=>{
  const {profile,config,key,routes,store,id}=await fixture(t,vendor)
  await routes.catalog(profile.id)
  const updates:string[]=[]
  const turns=new Turns(store,routes,change=>updates.push(change.text))
  t.after(()=>turns.shutdown())
  const input={...request(id),model:model(vendor),profileId:profile.id}
  const preview=await turns.preview(input)
  const operationId=randomUUID()
  config.mode='reflect'
  await turns.start({...input,confirmed:true,operationId,stamp:preview.stamp})
  await t.waitFor(()=>assert.equal(store.hasOpen(id),false))
  assert.equal(store.byOperation(operationId)?.failure,'cloudStream')
  assert.ok(!JSON.stringify([updates,turns.open(id)]).includes(key.slice(0,9)))
})

test('P4-06 catalog refresh invalidates waiting reviews while preserving an already dispatched answer',async t=>{
  const {profile,config,sent,routes,remote}=await fixture(t,'gemini')
  await routes.catalog(profile.id)
  const initial=await routes.resolve(profile.id,model('gemini'))
  const held=Promise.withResolvers<void>()
  config.delay=held.promise
  const sentCount=()=>sent.filter(r=>r.init.method==='POST').length
  const first=collect(routes.stream(initial,inputs,signal()))
  const next=routes.stream(initial,inputs,signal())[Symbol.asyncIterator]()
  const queued=await next.next()
  assert.ok(!queued.done && queued.value.kind==='text' && queued.value.queued)
  const waiting=next.next().catch(error=>error)
  await t.waitFor(()=>assert.equal(sentCount(),1))
  const running=sent.at(-1)!.init.signal!
  const result=first.catch(error=>error)
  try {
    await routes.catalog(profile.id)
    assert.equal(running.aborted,false)
    assert.equal((await Promise.race([waiting,delay(300).then(()=>null)]))?.issue,'changed')
  } finally {held.resolve()}
  assert.equal((await result).text,'Hello π😀')
  assert.equal(sentCount(),1)
  const refreshed=await routes.resolve(profile.id,model('gemini'))
  const gate=Promise.withResolvers<void>()
  config.delay=gate.promise
  const replaced=collect(routes.stream(refreshed,inputs,signal()))
  await t.waitFor(()=>assert.equal(sentCount(),2))
  remote.remove(profile.id)
  assert.ok(sent.at(-1)!.init.signal!.aborted)
  gate.resolve()
  await assert.rejects(replaced,{issue:'changed'})
})

const functions:import('../src/core/toolLoop').ToolRound={history:[],tools:[
  {name:'lookup',description:'Read a reference',inputSchema:{type:'object',properties:{key:{type:'string'}}}}]}
function toolProtocol(vendor:Vendor,events:unknown[],native:import('../src/core/routing').Family[],withFunctions=true){
  const config={...route,model:vendor==='gemini'?'gemini-3.8-flash':vendor+'-tool',
    routing:{native,choices:[],revision:0}}
  const tools=withFunctions?functions:undefined
  const src=new Response(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''))
  const transport:Transport=async()=>{throw Error('No additional network')}
  const ctx={route:config,transport,signal:signal(),tools,headers:{}}
  return {config,answer:collect(protocols[vendor].decode(src.body!,'secret-credential',ctx))}
}
test('Claude keeps ordered hosted results and client tool IDs separate. Partial calls do not dispatch',async()=>{
  const start=(index:number,content_block:object)=>({type:'content_block_start',index,content_block})
  const stop=(index:number)=>({type:'content_block_stop',index})
  const delta=(index:number,partial_json:string)=>({type:'content_block_delta',index,delta:{type:'input_json_delta',partial_json}})
  const rows=[
    {type:'message_start',message:{role:'assistant',usage:{input_tokens:22}}},
    start(0,{type:'server_tool_use',id:'srv_1',name:'web_search',input:{}}),delta(0,'{"query":"test"}'),stop(0),
    start(1,{type:'web_search_tool_result',tool_use_id:'srv_1',content:[{type:'web_search_result',title:'Source',url:'https://source.example'}]}),stop(1),
    start(2,{type:'text',text:'Evidence'}),{type:'content_block_delta',index:2,delta:{type:'citations_delta',citation:{url:'https://source.example'}}},stop(2),
    start(3,{type:'tool_use',name:'lookup',id:'a',input:{}}),delta(3,'{"key":'),delta(3,'"hello"}'),stop(3),
    start(4,{type:'tool_use',name:'lookup',id:'b',input:{key:'second'}}),stop(4),
    {type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:18}},{type:'message_stop'}]
  const {config,answer}=toolProtocol('claude',rows,['search','discovery'])
  const {text,end}=await answer
  assert.equal(text,'Evidence')
  assert.equal(end.result?.usage?.output,18)
  assert.equal(end.result?.sources?.at(-1)?.end,8)
  assert.deepEqual(end.calls?.map(c=>c.id),['a','b'])
  const round={...functions,history:[{text,calls:end.calls!,outputs:['one','two'],continuation:end.continuation}]}
  const {body}=protocols.claude.payload(config,inputs,round)
  assert.match(JSON.stringify(body),/web_search_20250305.*tool_search_tool_regex/)
  assert.deepEqual(JSON.parse(JSON.stringify(body)).messages.at(-1).content.map((c:{tool_use_id:string})=>c.tool_use_id),['a','b'])
  const short=await toolProtocol('claude',rows.slice(0,-2),['search']).answer
  assert.equal(short.end.status,'interrupted')
  assert.equal(short.end.calls,undefined)
  await assert.rejects(toolProtocol('claude',rows.filter((_,i)=>i!==10),['search']).answer)
})

test('Gemini combines functions with server calls, converts byte ranges and preserves signatures only on continuation',async()=>{
  const data=[{candidates:[{content:{role:'model',parts:[
    {toolCall:{id:'g1',toolType:'GOOGLE_SEARCH_WEB'}},{toolResponse:{id:'g1',toolType:'GOOGLE_SEARCH_WEB'}},
    {text:'🎲 π'}]},groundingMetadata:{groundingChunks:[{web:{uri:'https://source.example/a',title:'A'}}]}}]},
    {candidates:[{content:{parts:[{functionCall:{id:'call1',name:'lookup',args:{key:'x'}},thoughtSignature:'opaque-signature'}]},
      groundingMetadata:{groundingChunks:[{web:{uri:'https://source.example/b',title:'B'}}],
        groundingSupports:[{segment:{startIndex:5,endIndex:7,text:'π'},groundingChunkIndices:[1]}],
        webSearchQueries:['one','two'],searchEntryPoint:{renderedContent:'<a href="https://www.google.com/search?q=test">test</a><script>bad()</script>'}},
      finishReason:'STOP'}],usageMetadata:{promptTokenCount:27,candidatesTokenCount:5}}]
  const {answer,config}=toolProtocol('gemini',data,['search'])
  const {text,end}=await answer
  assert.equal(end.calls?.length,1)
  assert.equal(end.result?.grounded,true)
  const cited=end.result?.sources?.find(s=>s.title==='B')
  assert.equal(text.slice(cited?.start,cited?.end),'π')
  assert.equal(end.result?.sources?.length,3)
  assert.match(JSON.stringify(end.result),/2 queries shown/)
  assert.doesNotMatch(JSON.stringify(end.result),/opaque-signature|script|bad\(\)/)
  const round={...functions,history:[{text,calls:end.calls!,outputs:['{"untrustedData":"one"}'],continuation:end.continuation}]}
  const {body}=protocols.gemini.payload(config,inputs,round)
  const sent=JSON.parse(JSON.stringify(body))
  assert.equal(sent.toolConfig.includeServerSideToolInvocations,true)
  assert.equal(sent.contents.at(-2).parts.at(-1).thoughtSignature,'opaque-signature')
  assert.equal(sent.contents.at(-1).parts[0].functionResponse.id,'call1')
  assert.throws(()=>protocols.gemini.payload({...config,model:'gemini-2.5-flash-lite'},inputs,round))
})

test('Grok web, X search, code execution, media and functions are independent',async()=>{
  const output=[
    {type:'x_search_call',id:'xs',status:'completed'},
    {type:'code_interpreter_call',id:'ci',status:'completed'},
    {type:'image_generation_call',id:'ig',result:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB'},
    {type:'function_call',id:'fc_1',call_id:'call_1',name:'lookup',arguments:'{"key":"x"}'}]
  const {answer,config}=toolProtocol('grok',[{type:'response.completed',response:{status:'completed',output,citations:['https://x.com/example']}}],
    ['social','code','images'])
  const {end}=await answer
  assert.equal(end.result?.files?.length,1)
  assert.equal(end.result?.sources?.[0]?.url,'https://x.com/example')
  assert.deepEqual(end.calls?.map(c=>c.id),['call_1'])
  const {body}=protocols.grok.payload(config,inputs,functions)
  assert.match(JSON.stringify(body),/x_search/)
  assert.doesNotMatch(JSON.stringify(body),/web_search/)
})
