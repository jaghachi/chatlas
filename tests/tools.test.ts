import { Fault } from '../src/core/errors'
import { Connections,type Provider,type StreamEvent } from '../src/core/connections'
import { Turns } from '../src/core/turns'
import type { ToolRound } from '../src/core/toolLoop'
import { Responses } from '../src/main/providers/responses'
import { Ollama } from '../src/main/providers/ollama'
import { request as prompt,route } from './helpers'
import assert from 'node:assert/strict'
import test,{ type TestContext } from 'node:test'
import { generateKeyPairSync,randomUUID } from 'node:crypto'
import { existsSync,readFileSync,writeFileSync } from 'node:fs'
import { dirname,join,resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { cite,type Citation } from '../src/core/library'
import { publicId } from '../src/bridge/local'
import { ToolRouter } from '../src/main/tools/router'
import { CodexRuntime } from '../src/main/runtime/codex'
import { runtimeRequest } from '../src/core/runtime'
import { spawn } from 'node:child_process'
import { ToolGateway } from '../src/main/tools/gateway'
import { PairedBridge } from '../src/main/tools/bridge'
import { pending,temporary } from './helpers'

export async function toolFixture(t:TestContext) {
  const env=temporary(t)
  const { store,id,filename }=env
  const dir=dirname(filename)
  const projectId=store.library.change({ op:'create',name:'Orchard' })
  const other=store.library.change({ op:'create',name:'Harbor' })
  store.library.change({ op:'move',projectId,chats:[id] })
  function add(chat:string,body:string) {
    const a=pending(chat)
    store.commit({ attempt:a,selectionAtStart:null,newPrompt:{ text:'Question',parentId:null } })
    store.save({ ...a,status:'completed',text:body })
    return a
  }
  const a=add(id,'FIELD approved')
  const sibling=add(id,'FIELD private sibling')
  add(store.create(other),'FIELD other project')
  const gateway=new ToolGateway(store,undefined,8000)
  const bridge=new PairedBridge(gateway,dir)
  t.after(()=>{ bridge.close(); gateway.close() })
  await gateway.admin({ op:'policy',projectId,enabled:true })
  await gateway.admin({ op:'policy',projectId:other,enabled:true })
  const expires=Date.now()+3600000
  async function pair(name:string,project=projectId) {
    const key=generateKeyPairSync('ed25519').privateKey
    const publicKey=publicId(key)
    await gateway.admin({ op:'pair',name,publicKey,projectId:project,expires:expires+10000,confirmed:true })
    return { key,publicKey,caller:gateway.paired(publicKey) }
  }
  const c=await pair('One')
  async function grant(binding:string,subject=c.caller.subject,sources:Citation[]=[],project=projectId) {
    const b=gateway.bindings().find(row=>row.name===binding)!
    await gateway.admin({ op:'grant',projectId:project,subject,expires,binding,revision:b.revision,
      permission:b.effect==='write' ? 'request':'read',sources })
    return gateway.rows('grant').find(g=>g.enabled && g.binding===binding && g.subject===subject)!
  }
  const log=join(dir,'effects.log')
  const flag=join(dir,'change')
  const calls=()=>existsSync(log)?readFileSync(log,'utf8').trim().split('\n'):[]
  const connect=async (shared:boolean|'browser'=false)=>{
    await gateway.admin({ op:'connect',name:'Orchard tools',target:{ command:process.execPath,
      args:[resolve('tests/fixtures/stdio.mjs')],cwd:dir,env:[] },confirmed:true })
    const connector=gateway.rows('connector')[0]!
    const tools=await gateway.inspect(connector.id)
    assert.deepEqual(tools.map(x=>x.name),['lookup','record'])
    for (const tool of tools) await gateway.admin({ op:'publish',id:connector.id,name:tool.name,
      ...(shared==='browser'?{family:'browser' as const}:shared && tool.name==='lookup'?{family:'search' as const}:{}),
      original:tool.name,effect:tool.name==='record'?'write':'read',resource:'Orchard shelf',constraints:{ shelf:'orchard' },
      limit:4096,digest:tool.digest,confirmed:true })
    return connector
  }
  async function approve(allow:boolean) {
    for (let i=0;i<100;i++) {
      const row=gateway.state({ projectId }).approvals[0]
      if (row) {
        await gateway.admin({ op:'approve',id:row.id,stamp:row.stamp,allow })
        return row
      }
      await delay(10)
    }
    assert.fail('missing approval')
  }
  const source=cite(id,a.answerId,'message','FIELD approved')
  return { ...env,projectId,other,a,sibling,gateway,bridge,expires,pair,c,grant,flag,calls,connect,approve,source }
}

const request=(name:string,text='fixture')=>({ name,args:{ shelf:'orchard',text },operation:randomUUID() })

test('Linux Python stdio runs in the approved directory with only its mapped credential and project grant',
  {skip:process.platform!=='linux'||!existsSync('/usr/bin/python3')?'Requires Linux and /usr/bin/python3':false},async t=>{
    const {gateway,filename,other,c,pair,grant}=await toolFixture(t)
    const cwd=dirname(filename)
    await gateway.admin({op:'connect',name:'Python orchard',target:{command:'/usr/bin/python3',
      args:[resolve('tests/fixtures/stdio.py')],cwd,env:['SHELF']},confirmed:true})
    const connector=gateway.rows('connector')[0]!
    const ref=connector.envRefs[0]!
    const previous=process.env[ref]
    t.after(()=>{
      if(previous===undefined)delete process.env[ref]
      else process.env[ref]=previous
    })
    process.env[ref]='orchard'
    const [tool]=await gateway.inspect(connector.id)
    assert.equal(tool?.name,'lookup')
    await gateway.admin({op:'publish',id:connector.id,name:'lookup',original:'lookup',effect:'read',
      resource:'Orchard shelf',constraints:{shelf:'orchard'},limit:4096,digest:tool.digest,confirmed:true})
    await grant('lookup')
    const outsider=await pair('Other project',other)
    await assert.rejects(gateway.invoke(outsider.caller,request('lookup')))
    const result=await gateway.invoke(c.caller,request('lookup','été'))
    assert.equal(result.text,'Reviewed été')
    const pid=Number(readFileSync(join(cwd,'python.pid'),'ascii'))
    assert.ok(Number.isSafeInteger(pid)&&pid>0)
    await t.waitFor(()=>assert.throws(()=>process.kill(pid,0),{code:'ESRCH'}))
    delete process.env[ref]
    await assert.rejects(gateway.invoke(c.caller,request('lookup')))
  })

test('P3-01 isolated discovery, forged calls, reviewed resources, revoked grants and changed schema',async t=>{
  const { gateway,other,c,pair,source,grant,connect,calls,flag }=await toolFixture(t)
  const stranger=await pair('Two',other)
  const q={ name:'chatlas_search_memory',args:{ query:'FIELD' },operation:randomUUID() }
  await grant(q.name,c.caller.subject,[source])
  assert.deepEqual((await gateway.list(c.caller)).map(x=>x.name),[q.name])
  assert.deepEqual(await gateway.list(stranger.caller),[])
  await assert.rejects(gateway.invoke(stranger.caller,q))
  await assert.rejects(gateway.invoke(c.caller,{ ...q,args:{ ...q.args,projectId:other },operation:randomUUID() }))
  assert.deepEqual(JSON.parse((await gateway.invoke(c.caller,q)).text!),[{ id:source.id,revision:0,excerpt:'FIELD approved' }])
  await connect()
  await grant('lookup')
  await assert.rejects(gateway.invoke(c.caller,{ ...request('lookup'),args:{ shelf:'other',text:'fixture' } }))
  await assert.rejects(gateway.invoke(c.caller,request('record')))
  writeFileSync(flag,'changed')
  assert.deepEqual((await gateway.list(c.caller)).map(x=>x.name),[q.name])
  await assert.rejects(gateway.invoke(c.caller,request('lookup')))
  assert.equal(calls().length,0)
  gateway.db.prepare("UPDATE tool_registry SET data=json_set(data,'$.expires',0) WHERE kind='client' AND id=?").run(c.caller.subject)
  assert.deepEqual(await gateway.list(c.caller),[])
  await assert.rejects(gateway.invoke(c.caller,q))
})

test('P3-02 real SDK to source bridge, scoped search, immutable branch, revocation and reconnect',async t=>{
  const { gateway,bridge,c,source,grant,projectId,id,a,sibling,store,expires,connect,approve,calls }=await toolFixture(t)
  await grant('chatlas_read_branch')
  await grant('chatlas_read_source',c.caller.subject,[source])
  await gateway.admin({ op:'share',subject:c.caller.subject,projectId,conversationId:id,
    path:[a.promptId,a.answerId],expires,confirmed:true })
  const snapshot=gateway.rows('share')[0]!.id
  store.select(id,sibling.answerId)
  await connect()
  await grant('lookup')
  await grant('record')
  await bridge.sync()
  const client=new Client({ name:'controlled',version:'1' },{ logger:{} })
  const transport=new StdioClientTransport({ command:process.execPath,args:['--import','tsx',resolve('src/bridge/index.ts')],
    env:{ CHATLAS_OWNER_FILE:bridge.filename,CHATLAS_CLIENT_KEY:c.key.export({ type:'pkcs8',format:'der' }).toString('base64url') } })
  t.after(()=>client.close())
  await client.connect(transport)
  assert.deepEqual((await client.listTools()).tools.map(t=>t.name),['chatlas_read_source','chatlas_read_branch','lookup','record'])
  const branch=()=>client.callTool({ name:'chatlas_read_branch',arguments:{ snapshot } })
  const result=JSON.stringify(await branch())
  assert.match(result,/FIELD approved/)
  assert.doesNotMatch(result,/sibling|other project/)
  const read=await client.callTool({ name:'lookup',arguments:{ shelf:'orchard',text:'pears' } })
  assert.match(JSON.stringify(read),/pears/)
  const write=client.callTool({ name:'record',arguments:{ shelf:'orchard',text:'note',chatlas_operation_id:randomUUID() } })
  await approve(true)
  assert.match(JSON.stringify(await write),/note/)
  assert.deepEqual(calls().map(x=>x.split(' ')[0]),['lookup','record'])
  bridge.close()
  assert.equal((await branch()).isError,true)
  await bridge.sync()
  assert.match(JSON.stringify(await branch()),/approved/)
  await gateway.admin({ op:'revoke',kind:'share',id:snapshot })
  assert.equal((await branch()).isError,true)
  await gateway.admin({ op:'revoke',kind:'client',id:c.caller.subject })
  await assert.rejects(client.listTools())
})

test('P3-04 one-use approval, conflicting reuse, restart, disabled debate tools and unknown effect',async t=>{
  const { gateway,c,grant,connect,calls,approve,reopen,projectId }=await toolFixture(t)
  await connect()
  const writeGrant=await grant('record')
  await grant('record','model')
  for (let i=0;i<4;i++) await assert.rejects(gateway.invoke({ ...c.caller,mode:'debate',subject:'model' },request('record')))
  const denied=gateway.invoke(c.caller,request('record'))
  await approve(false)
  assert.equal((await denied).status,'denied')
  assert.equal(calls().length,0)
  const op=request('record','new')
  const first=gateway.invoke(c.caller,op)
  const row=await approve(true)
  await assert.rejects(gateway.admin({ op:'approve',id:row.id,stamp:row.stamp,allow:true }))
  const result=await first
  assert.equal(result.status,'success')
  assert.deepEqual(await gateway.invoke(c.caller,op),result)
  assert.equal(calls().length,1)
  await assert.rejects(gateway.invoke(c.caller,{ ...op,args:{ ...op.args,text:'conflict' } }),{ issue:'conflict' })
  const stale=gateway.invoke(c.caller,request('record'))
  await gateway.admin({ op:'revoke',kind:'grant',id:writeGrant.id })
  assert.equal((await stale).status,'denied')
  await assert.rejects(gateway.invoke(c.caller,op))
  await grant('record')
  const crash=request('record','disconnect')
  const interrupted=gateway.invoke(c.caller,crash)
  await approve(true)
  const unknown=await interrupted
  assert.equal(unknown.status,'unknown')
  gateway.db.prepare("UPDATE invocations SET status='running',end=NULL WHERE id=?").run(unknown.id)
  gateway.close()
  const restarted=new ToolGateway(reopen())
  t.after(()=>restarted.close())
  assert.equal((await restarted.invoke(c.caller,crash)).status,'unknown')
  assert.equal(calls().length,2)
  assert.doesNotMatch(JSON.stringify(restarted.state({ projectId }).audit),/fixtureMarker|disconnect|new|instructions/)
})

test('P3-05 fixed tool result is scoped, redacted and never executed by edits or undo',async t=>{
  const { gateway,store,id,projectId,grant,connect,calls }=await toolFixture(t)
  await connect()
  const read=await grant('lookup','owner')
  const outcome=await gateway.invoke(gateway.owner(id),request('lookup'))
  assert.equal(outcome.status,'success')
  assert.doesNotMatch(outcome.text!,/fixtureMarker/)
  const graph=gateway.card({ id:outcome.id,conversationId:id,expected:0,box:{ x:0,y:0,width:320,height:240 } })
  const card=graph.materials[0]!
  assert.match(card.body,/redacted/)
  assert.ok(graph.activity.some(e=>e.affected.includes(outcome.id)))
  const undo=store.graph.edit({ conversationId:id,expected:graph.revision,edit:{ op:'undo' } })
  store.graph.edit({ conversationId:id,expected:undo.revision,edit:{ op:'redo' } })
  await gateway.admin({ op:'revoke',kind:'grant',id:read.id })
  assert.equal(store.graphState(id).materials[0]?.body,'')
  assert.throws(()=>store.materials(id,[{ id:card.id,revision:1 }]))
  assert.equal(gateway.state({ projectId,conversationId:id }).audit[0]?.text,undefined)
  assert.equal(calls().length,1)
})

test('P3-03 Responses accumulates by identity, preserves encrypted continuation and never dispatches unfinished calls',async ()=>{
  const frames:unknown[]=[]
  const item={ id:'fc_1',call_id:'call_1',type:'function_call',namespace:'chatlas' as string|undefined,name:'lookup',arguments:'{"text":"apple"}' }
  let args=item.arguments
  let done=true
  let duplicate=false
  const responses=new Responses(async (_url,init)=>{
    frames.push(JSON.parse(String(init.body)))
    const events=[
      { type:'response.output_item.added',output_index:1,item:{ ...item,arguments:'' } },
      ...[args.slice(0,7),args.slice(7)].map(delta=>({ type:'response.function_call_arguments.delta',output_index:1,item_id:item.id,delta })),
      { type:'response.output_item.done',output_index:1,item },
      ...(done ? [{ type:'response.completed',response:{ status:'completed',output:[
        { type:'reasoning',encrypted_content:'opaque',summary:[{ text:'private' }] },item,...(duplicate ? [item]:[]) ] } }] : [])
    ]
    return new Response(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''),{ headers:{ 'Content-Type':'text/event-stream' } })
  })
  const round:ToolRound={ tools:[{ name:'lookup',description:'fixture',inputSchema:{ type:'object' } }],history:[] }
  const run=async (plan=true)=>{
    let last:StreamEvent|undefined
    for await (const e of responses.stream('fixture-credential','fixture-model',[],new AbortController().signal,plan,undefined,round)) last=e
    assert.ok(last?.kind==='end')
    return last
  }
  const result=await run()
  assert.deepEqual(result.calls,[{ id:item.call_id,name:item.name,arguments:item.arguments }])
  round.history.push({ text:'',calls:result.calls!,outputs:['quoted-result'],continuation:result.continuation })
  await run()
  assert.match(JSON.stringify(frames[1]),/opaque.+call_1.+function_call_output.+call_1.+quoted-result/)
  assert.doesNotMatch(JSON.stringify(frames[1]),/private|tool_search|temperature|max_output_tokens/)
  const request=frames[1] as {tools:unknown[];input:Record<string,unknown>[]}
  const expected=[{ type:'function',name:'lookup',description:'fixture',parameters:{type:'object'},strict:false }]
  assert.deepEqual(request.tools,[{type:'namespace',name:'chatlas',description:'Approved Chatlas tools.',tools:expected}])
  assert.deepEqual(request.input.slice(-2).map(t=>[t.type,t.name,t.namespace]),[
    ['function_call','lookup','chatlas'],['function_call_output','lookup','chatlas']])
  await assert.rejects(run(false),{ issue:'cloudStream' })
  item.namespace='unexpected'
  await assert.rejects(run(),{ issue:'cloudStream' })
  item.namespace=undefined
  await assert.rejects(run(),{ issue:'cloudStream' })
  assert.deepEqual((await run(false)).calls,result.calls)
  const direct=frames.at(-1) as typeof request
  assert.deepEqual(direct.tools,expected)
  assert.doesNotMatch(JSON.stringify(direct.input),/namespace/)
  item.namespace='chatlas'
  done=false
  assert.equal((await run()).calls,undefined)
  done=true
  duplicate=true
  await assert.rejects(run(),{ issue:'cloudStream' })
  duplicate=false
  args='Mismatched argument'
  await assert.rejects(run(),{ issue:'cloudStream' })
})

test('P3-03 native Ollama one answer, eight calls, disclosure denial and text-only fallback',async t=>{
  const { gateway,store,id,grant,c,source,approve }=await toolFixture(t)
  const name='chatlas_read_source'
  await grant(name,'model',[source])
  const payloads:unknown[]=[]
  let mode='normal'
  const native=new Ollama(async (_path,body)=>{
    payloads.push(body)
    const call={ function:{ name,arguments:{ id:source.id,revision:0 } } }
    const callNow=mode==='endless' || (mode==='normal' && payloads.length===1)
    const text=mode==='text' ? JSON.stringify(call):'Final answer'
    const data=JSON.stringify({ message:{ role:'assistant',content:callNow?'':text,thinking:'secret',
      ...(callNow && { tool_calls:mode==='endless'?[call,call]:[call] }) },done:true,done_reason:'stop' })+'\n'
    return (async function*(){ yield Buffer.from(data) })()
  })
  const provider:Provider={ functions:true,models:async()=>[route.model],inspect:async()=>({ ...route,context:64000,
    capabilities:{ tools:mode!=='text',endpoint:'ollama',maxContext:64000,defaultContext:64000 } }),stream:native.stream.bind(native) }
  const turns=new Turns(store,new Connections(store,provider),()=>{},gateway)
  for (const input of ['normal','endless','text']) {
    mode=input
    const r=prompt(id,null,'Use a source')
    const preview=await turns.preview(r)
    assert.equal(!!preview.tools,mode!=='text')
    const count=store.read(id).messages.length
    const ref=await turns.start({ ...r,stamp:preview.stamp,operationId:randomUUID() })
    for (let i=0;i<100 && store.hasOpen(id);i++) await delay(20)
    const messages=store.read(id).messages
    assert.equal(messages.length,count+2)
    const answer=messages.at(-1)!
    assert.equal(answer.id,ref.answerId)
    assert.equal(answer.status,mode==='endless'?'incomplete':'completed')
    if (mode==='normal') {
      assert.equal(answer.text,'Final answer')
      assert.equal(payloads.length,2)
      assert.match(JSON.stringify(payloads[1]),/tool_calls.+tool_name.+untrustedData.+FIELD approved/)
      assert.doesNotMatch(JSON.stringify(payloads[1]),/secret|private sibling/)
    }
    if (mode==='text') assert.doesNotMatch(JSON.stringify(payloads.at(-1)),/tools|tool_calls/)
    assert.equal(gateway.state({ projectId:c.caller.projectId,attempt:ref.attemptId }).audit.length,mode==='text'?0:mode==='normal'?1:8)
  }
  const caller={ ...c.caller,mode:'model' as const,subject:'model',chat:id,remote:true,destination:'Cloud fixture' }
  const disclose=gateway.invoke(caller,{ name,operation:randomUUID(),args:{ id:source.id,revision:0 } })
  const pending=await approve(false)
  assert.match(pending.output!,/FIELD approved/)
  assert.equal((await disclose).text,undefined)
})

test('P3-01 and P3-04 cancellation, changed schema before dispatch and absent approver leave zero writes',async t=>{
  const { store,gateway,connect,grant,c,approve,calls,flag }=await toolFixture(t)
  await connect()
  await grant('record')
  const controller=new AbortController()
  const waiting=gateway.invoke(c.caller,request('record'),controller.signal)
  controller.abort()
  assert.equal((await waiting).status,'denied')
  const stale=gateway.invoke(c.caller,request('record'))
  writeFileSync(flag,'changed')
  await approve(true)
  assert.equal((await stale).status,'failed')
  assert.equal(gateway.bindings().find(b=>b.name==='record')?.enabled,false)
  gateway.close()
  const noApprover=new ToolGateway(store,undefined,20)
  try {
    const connector=noApprover.rows('connector')[0]!
    const tool=(await noApprover.inspect(connector.id)).find(t=>t.name==='record')!
    await noApprover.admin({ op:'publish',id:connector.id,name:tool.name,original:tool.name,digest:tool.digest,
      effect:'write',resource:'Orchard shelf',constraints:{ shelf:'orchard' },limit:4096,confirmed:true })
    await noApprover.admin({ op:'grant',projectId:c.caller.projectId,subject:c.caller.subject,binding:'record',
      revision:noApprover.bindings().find(b=>b.name==='record')!.revision,permission:'request',expires:Date.now()+30000,sources:[] })
    assert.equal((await noApprover.invoke(c.caller,request('record'))).status,'denied')
    assert.equal(calls().length,0)
  } finally { noApprover.close() }
})

test('P3-02 forgotten source invalidates branch and cited reads including cached deliveries',async t=>{
  const { store,gateway,c,grant,id,a,projectId,source,expires }=await toolFixture(t)
  const edit=store.library.memory({ op:'remember',conversationId:id,text:'Test memory',scope:'project',kind:'fact',
    sources:[source],accepted:true })!
  await grant('chatlas_read_source',c.caller.subject,[source])
  await grant('chatlas_read_branch')
  await gateway.admin({ op:'share',subject:c.caller.subject,projectId,conversationId:id,path:[a.promptId,a.answerId],expires,confirmed:true })
  const calls=[
    { name:'chatlas_read_source',args:{ id:source.id,revision:0 },operation:randomUUID() },
    { name:'chatlas_read_branch',args:{ snapshot:gateway.rows('share')[0]!.id },operation:randomUUID() }
  ]
  for (const call of calls) assert.match((await gateway.invoke(c.caller,call)).text!,/FIELD approved/)
  store.library.memory({ op:'forget',conversationId:id,id:edit.id,revision:edit.revision })
  gateway.revalidate()
  for (const call of calls) await assert.rejects(gateway.invoke(c.caller,call))
  assert.equal(gateway.db.prepare('SELECT count(*) n FROM tool_results').get()!.n,0)
})

test('P6-03 scoped HTTPS enrollment, device binding, private MCP, disclosure limits and live revocation',async t=>{
  const { privateChecks }=await import('./privateFixture')
  await privateChecks(t,await toolFixture(t))
})
test('One selected stdio search serves Direct and Codex once per call, with independent disclosure, revocation and no duplicate',async t=>{
  let child:ReturnType<typeof spawn>|undefined
  const runtime=new CodexRuntime({locate:()=>process.execPath,
    launch:(file,args,opts)=>{
      const spawned=spawn(file,[resolve('tests/fixtures/codex.cjs'),...args],opts)
      if(args[0]==='app-server')child=spawned
      return spawned
    }})
  t.after(async()=>{
    runtime.close()
    if(child)await t.waitFor(()=>assert.ok(child!.exitCode!==null || child!.signalCode!==null))
  })
  const {store,id,filename,connect,gateway,grant,calls,approve}=await toolFixture(t)
  await connect(true)
  const grantRow=await grant('lookup','model')
  const cwd=dirname(filename)
  writeFileSync(join(cwd,'scenario.txt'),'shared')
  const log=()=>readFileSync(join(cwd,'protocol.ndjson'),'utf8').trim().split('\n').map(line=>JSON.parse(line))
  const status=await runtime.connect(cwd)
  const sent:string[]=[],questions:string[]=[]
  let allow=true
  const connections=new Connections(store,{functions:true,async inspect(){return {...route,capabilities:{tools:true,
    defaultContext:32000,hosted:['search']}}},async models(){return [route.model]},
    async *stream(request,_input,_signal,round){
      sent.push('request')
      assert.deepEqual(request.routing?.native,[])
      assert.deepEqual(round?.tools.map(t=>t.name),['chatlas_search'])
      if(!round!.history.length){
        yield {kind:'end',status:'completed',calls:[{id:'call1',name:'chatlas_search',arguments:'{"shelf":"orchard","text":"apple"}'}]}
        return
      }
      assert.match(round!.history[0]!.outputs[0]!,/Reviewed · apple/)
      yield {kind:'text',text:'Local model answer'}
      yield {kind:'end',status:'completed'}
    }})
  const router=new ToolRouter(store,connections,gateway,()=>runtime.status,async q=>{questions.push(q.detail);return {allow}})
  const turns=new Turns(store,connections,()=>{},gateway,runtime,router)
  t.after(()=>{turns.shutdown();runtime.close()})
  const key=router.services(id).find(s=>s.family==='search')!.id
  const choice={kind:'service' as const,id:key,permission:'session' as const}
  router.act({op:'tools',chat:id,provider:null,revision:0,choices:{search:choice}})
  const send=async(body:ReturnType<typeof prompt>)=>{
    const preview=await turns.preview(body)
    const answer=await turns.start({...body,stamp:preview.stamp,confirmed:true,operationId:randomUUID()})
    await t.waitFor(()=>assert.equal(turns.busy,false),{timeout:8000})
    return store.read(id).messages.find(m=>m.id===answer.answerId)!
  }
  const body=prompt(id,null,'PRIVATE history')
  assert.equal((await send(body)).text,'Local model answer')
  assert.equal(calls().length,1)
  assert.equal(questions.length,1)
  assert.doesNotMatch(questions[0]!,/PRIVATE/)
  assert.equal((await send(body)).text,'Local model answer')
  assert.equal(questions.length,1)
  assert.equal(calls().length,2)
  const task=send(runtimeRequest(body,status,'atlas-v2',{context:32000}))
  const disclosure=await approve(true)
  assert.match(disclosure.reason,/cloud model/)
  assert.equal((await task).text,'Answer 1')
  assert.equal(questions.length,2)
  const thread=log().find(m=>m.method==='thread/start')
  assert.equal(thread.params.config.web_search,'disabled')
  assert.deepEqual(thread.params.dynamicTools.map((t:{name:string})=>t.name),['chatlas_search'])
  assert.equal(calls().length,3)
  router.disconnect()
  allow=false
  assert.equal((await send(body)).generation?.failure,'toolDenied')
  assert.equal(sent.length,5,'no follow-up model request after denial')
  assert.equal(calls().length,3)
  await gateway.admin({op:'revoke',kind:'grant',id:grantRow.id})
  assert.equal((await send(body)).generation?.failure,'toolAccess')
  assert.equal(sent.length,5)
  assert.equal(calls().length,3)
})

test('External browser · a reviewed connector keeps its branch session, tears down on revocation and never archives site text',async t=>{
  const {store,id,filename,connect,gateway,grant,calls,approve,c}=await toolFixture(t)
  await connect('browser')
  const read=await grant('lookup','model')
  const write=await grant('record','model')
  await assert.rejects(grant('lookup',c.caller.subject))
  assert.deepEqual(await gateway.list(c.caller),[])
  const pids=()=>readFileSync(join(dirname(filename),'sessions.log'),'utf8').trim().split('\n')
  const connections=new Connections(store,{functions:true,async inspect(){return {...route,capabilities:{tools:true,
    defaultContext:32000}}},async models(){return [route.model]},async *stream(_route,_input,_signal,round){
    assert.deepEqual(round!.tools.map(t=>t.name).sort(),['chatlas_browser_lookup','chatlas_browser_record'])
    if(!round!.history.length){
      yield {kind:'end',status:'completed',calls:['lookup','record'].map(name=>({
        id:name,name:'chatlas_browser_'+name,arguments:'{"shelf":"orchard","text":"browser"}'}))}
      return
    }
    assert.match(round!.history[0]!.outputs[0]!,/Reviewed · browser/)
    yield {kind:'text',text:'External session complete'}
    yield {kind:'end',status:'completed'}
  }})
  const router=new ToolRouter(store,connections,gateway,()=>({state:'idle'}),async()=>({allow:true}))
  const turns=new Turns(store,connections,()=>{},gateway,undefined,router)
  t.after(()=>turns.shutdown())
  const services=router.services(id).filter(s=>s.family==='browser')
  assert.equal(services.length,1)
  assert.match(services[0]!.usage,/cannot guarantee tab isolation or take over/)
  const choice={kind:'service' as const,id:services[0]!.id,permission:'ask' as const}
  router.act({op:'tools',chat:id,provider:null,revision:0,choices:{browser:choice}})
  const send=async(parent:string|null)=>{
    const body=prompt(id,parent,'Inspect')
    const preview=await turns.preview(body)
    const answer=await turns.start({...body,stamp:preview.stamp,confirmed:true,operationId:randomUUID()})
    await approve(true)
    await t.waitFor(()=>assert.equal(turns.busy,false),{timeout:8000})
    assert.equal(store.read(id).messages.find(m=>m.id===answer.answerId)?.text,'External session complete')
    return answer.answerId
  }
  const first=await send(null)
  await send(first)
  await send(first)
  assert.equal(calls().length,6)
  assert.equal(new Set(pids().slice(0,4)).size,1)
  assert.equal(pids()[4],pids()[5])
  assert.notEqual(pids()[0],pids()[4])
  assert.equal(store.library.db.prepare('SELECT COUNT(*) AS n FROM tool_results').get()!.n,0)
  await gateway.admin({op:'revoke',kind:'grant',id:read.id})
  await gateway.admin({op:'revoke',kind:'grant',id:write.id})
  await t.waitFor(()=>assert.ok(pids().every(pid=>{try{process.kill(+pid,0);return false}catch{return true}})))
})


test('Codex fallback performs one approved read on the same plan without repeating earlier input or changing defaults',async t=>{
  const children:ReturnType<typeof spawn>[]=[]
  const runtime=new CodexRuntime({locate:()=>process.execPath,launch:(file,args,opts)=>{
    const child=spawn(file,[resolve('tests/fixtures/codex.cjs'),...args],opts)
    children.push(child)
    return child
  }})
  t.after(async()=>{
    runtime.close()
    await t.waitFor(()=>assert.ok(children.every(c=>c.exitCode!==null || c.signalCode!==null)))
  })
  const {store,id,filename}=temporary(t)
  const cwd=dirname(filename)
  writeFileSync(join(cwd,'scenario.txt'),'shared')
  const status=await runtime.connect(cwd)
  const gateway=new ToolGateway(store)
  const connections=new Connections(store,{async inspect(){return route},async models(){return [route.model]},
    async *stream(){assert.fail('Codex may never fall back to a Direct connection')}})
  const key='e'.repeat(64)
  const questions:string[]=[]
  let calls=0
  const router=new ToolRouter(store,connections,gateway,()=>runtime.status,async q=>{
    questions.push(q.detail)
    return {allow:true}
  },()=>[{service:{id:key,family:'search',name:'Sample external search',account:'Sample',destination:'test',usage:'test',
    execution:'online'},tool:{name:'chatlas_search',description:'test',inputSchema:{}},stamp:'stable',
    invoke:async()=>{calls++;throw new Fault('toolUnavailable')}}])
  const turns=new Turns(store,connections,()=>{},gateway,runtime,router)
  t.after(()=>{turns.shutdown();gateway.close()})
  const choice={kind:'service' as const,id:key,permission:'automatic' as const}
  router.act({op:'tools',chat:id,provider:null,revision:0,choices:{search:choice}})
  const body=runtimeRequest(prompt(id,null,'PRIVATE history'),status,'atlas-v2',{context:32000})
  const preview=await turns.preview(body)
  const ref=await turns.start({...body,stamp:preview.stamp,confirmed:true,operationId:randomUUID()})
  await t.waitFor(()=>assert.equal(turns.busy,false),{timeout:8000})
  const msg=store.read(id).messages.find(m=>m.id===ref.answerId)!
  assert.equal(msg.generation?.failure,null)
  assert.equal(msg.text,'Answer 1')
  assert.equal(msg.results?.sources[0]?.url,'https://example.org/garden')
  assert.ok(msg.results?.activity.some(a=>a.includes('Native once')))
  assert.equal(calls,1)
  assert.equal(questions.length,1)
  assert.match(questions[0]!,/apple/)
  assert.doesNotMatch(questions[0]!,/PRIVATE|orchard/)
  const rows=readFileSync(join(cwd,'protocol.ndjson'),'utf8').trim().split('\n').map(line=>JSON.parse(line))
  const started=rows.filter(m=>m.method==='thread/start')
  assert.equal(started.length,2)
  assert.equal(started[0].params.config.web_search,'disabled')
  const extra=started[1].params
  assert.equal(extra.model,started[0].params.model)
  assert.equal(extra.ephemeral,true)
  assert.equal(extra.sandbox,'read-only')
  assert.deepEqual(extra.environments,[])
  assert.equal(extra.dynamicTools,undefined)
  assert.equal(extra.config['features.shell_tool'],false)
  assert.notEqual(extra.config.web_search,'disabled')
  assert.deepEqual(rows.filter(m=>m.method==='turn/start').map(m=>m.params.input[0].text),['PRIVATE history','apple'])
  assert.deepEqual(router.settings.read(id).global.search,choice)
})

test('Move · a round trip cannot resurrect an earlier tool grant or cached read',async t=>{
  const {store,gateway,c,grant,id,projectId,source}=await toolFixture(t)
  const destination=store.library.change({op:'create',name:'New location'})
  await grant('chatlas_read_source',c.caller.subject,[source])
  const call={name:'chatlas_read_source',args:{id:source.id,revision:0},operation:randomUUID()}
  assert.match((await gateway.invoke(c.caller,call)).text!,/FIELD approved/)
  store.library.change({op:'move',projectId:destination,chats:[id]})
  store.library.change({op:'move',projectId,chats:[id]})
  gateway.revalidate()
  await assert.rejects(gateway.invoke(c.caller,call))
  assert.equal(gateway.db.prepare('SELECT 1 FROM tool_results').get(),undefined)
})
