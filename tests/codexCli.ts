// Optional compatibility check against the installed CLI. Exercise its real
// wire format and history reconstruction without a user account or paid task.
import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdirSync,readFileSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { temporaryProfile } from './harness'
import { isolatedHome } from './home'
import { request } from './helpers'
import { object } from '../src/main/guards'
import { respond } from '../src/main/runtime/approval'
import { History,itemStamp,planSuffix } from '../src/main/runtime/history'
import { planMode } from '../src/main/runtime/policy'
import { launchServer,locateCodex,project } from '../src/main/runtime/launch'
import { Notifications,Stdio } from '../src/main/runtime/stdio'
import type { RuntimePlan } from '../src/core/runtime'

for(const planning of [false,true])test('Installed Codex CLI retains the selected search and verified '+
  (planning?'plan':'answer')+' through resume and fork',async t=>{
  const executable=locateCodex()
  if(!executable)return t.skip('A trusted local Codex installation is required')
  const root=project(temporaryProfile(t))
  mkdirSync(join(root,'test'))
  const cwd=project(join(root,'test'))
  const payloads:Record<string,unknown>[]=[]
  const expected=planning?'# Synthetic plan\n\n1. Check the folder.\n2. Review the steps.\n':'Synthetic answer'
  const output=planning?'<proposed_plan>\n'+expected+'</proposed_plan>':expected
  const server=createServer((req,res)=>{
    if(req.method!=='POST'||req.url!=='/v1/responses'){
      res.writeHead(404).end()
      return
    }
    let body=''
    req.setEncoding('utf8')
    req.on('data',part=>body+=part)
    req.on('end',()=>{
      const number=payloads.push(JSON.parse(body))
      const question=planning && number===2
      const call=number===1 || question
      const item=question?{type:'function_call',id:'fc_2',name:'request_user_input',call_id:'call_two',
        arguments:JSON.stringify({questions:[{id:'order',header:'Order',question:'Which step goes first?',
          options:[{label:'Inspect',description:'Read first'},{label:'Review',description:'Review first'}]}]})}:
        call?{type:'function_call',id:'fc_1',name:'chatlas_search',call_id:'call_one',
        arguments:JSON.stringify({query:'Synthetic query'})}:
        {type:'message',id:'msg_'+number,role:'assistant',content:[{type:'output_text',text:output,annotations:[]}],phase:'final_answer'}
      const id='resp_'+number
      res.writeHead(200,{'Content-Type':'text/event-stream'})
      for(const data of [
        {type:'response.created',response:{id,status:'in_progress'}},
        {type:'response.output_item.added',output_index:0,item:call?{...item,arguments:''}:{...item,content:[]}},
        ...(call?[]:[{type:'response.output_text.delta',item_id:item.id,output_index:0,content_index:0,delta:output}]),
        {type:'response.output_item.done',output_index:0,item},
        {type:'response.completed',response:{id,status:'completed',output:[item],usage:{input_tokens:12,output_tokens:1,total_tokens:13}}}
      ])res.write('event: '+data.type+'\ndata: '+JSON.stringify(data)+'\n\n')
      res.end()
    })
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const address=server.address()
  assert.ok(address && typeof address!=='string')
  const profile=join(root,'config.toml')
  const config=[
    'model_provider = "fixture"','model = "gpt-5.2"','approval_policy = "on-request"',
    'sandbox_mode = "workspace-write"','web_search = "live"',
    '[model_providers.fixture]','name = "fixture"','base_url = "http://127.0.0.1:'+address.port+'/v1"',
    'wire_api = "responses"','supports_websockets = false',
    '[projects.'+JSON.stringify(cwd)+']','trust_level = "trusted"'
  ].join('\n')
  writeFileSync(profile,config)
  const child=launchServer(executable,cwd,(file,args,opts)=>spawn(file,args,
    {...opts,env:{...opts.env,...isolatedHome(root),CODEX_HOME:root,PATH:opts.env?.PATH}}))
  const closed=once(child,'close')
  const events=new Notifications()
  const io=new Stdio(child,15_000,row=>events.push(row),()=>{})
  const signal=AbortSignal.any([io.signal,AbortSignal.timeout(45_000)])
  try{
    const init=await io.call('initialize',{clientInfo:{name:'chatlas',title:'Chatlas',version:'1.0.0'},
      capabilities:{experimentalApi:true,requestAttestation:false}})
    io.initialized()
    assert.ok(typeof init.userAgent==='string')
    const version=init.userAgent.match(/^[\w.-]+\/(\d+\.\d+\.\d+[\w.-]*)/)?.[1]
    assert.ok(version)
    t.diagnostic('Codex CLI '+version)
    assert.ok(typeof init.codexHome==='string')
    assert.equal(project(init.codexHome),root)
    const read=await io.call('config/read',{cwd,includeLayers:false})
    assert.ok(object(read.config) && read.config.model_provider==='fixture' && read.config.web_search==='live')
    if(planning){
      const modes=await io.call('collaborationMode/list',{}).catch(()=>null)
      if(!Array.isArray(modes?.data)||!modes.data.some(m=>object(m) && m.mode==='plan'))
        return t.skip('Installed Codex does not offer Plan mode')
    }
    const history=new History()
    let searches=0,questions=0
    const query='First question'
    const first:RuntimePlan={messages:[{id:'draft',role:'user',content:query}],request:request('chat'),grant:'unchanged'}
    const next:RuntimePlan={messages:[{id:'p1',role:'user',content:query},{id:'a1',role:'assistant',content:expected},
      {id:'draft',role:'user',content:'Follow up'}],request:request('chat','a1'),grant:first.grant}
    if(planning)for(const input of [first,next])
      input.request.runtime={kind:'codex',scope:'fixture',discovery:'fixture',plan:true}
    const definition={type:'function',name:'chatlas_search',description:'Search the web',
      inputSchema:{type:'object',properties:{query:{type:'string'}},required:['query']}}
    for(const [index,mode] of ['fresh','resume','fork'].entries()){
      const plan=index===0?first:next
      const preview=history.plan(plan,cwd,'fixture')
      assert.equal(preview.mode,mode)
      assert.equal(!!preview.plan,planning)
      const base={modelProvider:'fixture',cwd,model:'gpt-5.2',allowProviderModelFallback:false,config:{web_search:'disabled'}}
      const ready=mode==='fresh'?await io.call('thread/start',{...base,historyMode:'paginated',dynamicTools:[definition]}):
        await io.call('thread/'+mode,{...base,threadId:preview.threadId,...(mode==='fork' && {lastTurnId:preview.lastTurnId})})
      assert.equal(ready.modelProvider,'fixture')
      const {thread}=ready
      assert.ok(object(thread) && typeof thread.id==='string')
      // Exercise the same paginated path even if this CLI eagerly returned
      // the first page. The history must match the live tool result digest.
      const prior=await history.verify(plan,preview,{...thread,turns:[]},io)
      assert.equal(prior.length,index===0?0:1)
      const {turn}=await io.call('turn/start',{threadId:thread.id,cwd,model:ready.model,
        ...(preview.plan && {collaborationMode:planMode('gpt-5.2','medium')}),
        input:[{type:'text',text:preview.supplied,text_elements:[]}]})
      assert.ok(object(turn) && typeof turn.id==='string')
      const stamps=new Map<string,string>()
      const plans:string[]=[]
      let text=''
      for(;;){
        const {method,params,id}=await events.read(signal)
        if(id!==undefined){
          assert.equal(params.threadId,thread.id)
          assert.equal(params.turnId,turn.id)
          if(method==='item/tool/requestUserInput'){
            assert.ok(planning)
            await respond(io,{id,params,method},cwd,base.model,signal,{review:async q=>{
              questions++
              assert.deepEqual(q.fields?.[0]?.choices,['Inspect','Review'])
              return {allow:true,values:['Inspect']}
            }},()=>{},undefined)
            continue
          }
          assert.equal(method,'item/tool/call')
          assert.equal(params.tool,definition.name)
          assert.deepEqual(params.arguments,{query:'Synthetic query'})
          searches++
          io.reply(id,{success:true,contentItems:[{type:'inputText',text:'Synthetic query result'}]})
        }
        if(method==='item/completed'){
          const {item}=params
          assert.ok(object(item) && typeof item.id==='string')
          if(item.type==='userMessage'||item.type==='reasoning')continue
          assert.ok(item.type==='dynamicToolCall'||item.type==='agentMessage'||planning && item.type==='plan')
          const stamp=itemStamp(item)
          if(stamp)stamps.set(item.id,stamp)
          if(item.type==='agentMessage')text+=item.text
          if(item.type==='plan'){
            assert.ok(typeof item.text==='string')
            plans.push(item.text)
          }
        }
        if(method==='turn/completed'){
          assert.ok(object(params.turn) && params.turn.id===turn.id && params.turn.status==='completed')
          break
        }
      }
      assert.equal(plans.length,planning?1:0)
      text+=planSuffix(text,plans)
      assert.equal(text,expected)
      assert.equal(stamps.size,(index===0?1:0)+plans.length)
      history.remember(plan,preview,{threadId:thread.id,turnId:turn.id,conversationId:'chat',attemptId:'t'+index,
        promptId:'p'+(index+1),answerId:'a'+(index+1),branch:plan.request.targetId},prior,text,[...stamps.values()])
    }
    if(planning){
      const normal={...next,request:request('chat','a1')}
      assert.equal(history.plan(normal,cwd,'fixture').mode,'fresh')
    }
    assert.equal(payloads.length,planning?5:4)
    assert.equal(searches,1)
    assert.equal(questions,planning?1:0)
    for(const [i,payload] of payloads.entries()){
      assert.ok(Array.isArray(payload.tools))
      const names=payload.tools.map(entry=>entry.name ?? entry.type)
      assert.deepEqual(names.filter(name=>/chatlas_search|web_search/.test(name)),['chatlas_search'])
      assert.equal(JSON.stringify(payload.input).includes('Synthetic query result'),i>0)
      if(planning && i>1){
        assert.ok(Array.isArray(payload.input))
        const answer=payload.input.find(v=>v.type==='function_call_output' && v.call_id==='call_two')
        assert.deepEqual(JSON.parse(answer.output),{answers:{order:{answers:['Inspect']}}})
      }
    }
    assert.equal(readFileSync(profile,'utf8'),config)
  }finally{
    io.close()
    server.closeAllConnections()
    server.close()
    await closed
  }
})
