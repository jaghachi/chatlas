// Line-delimited protocol double. Only launched by isolated tests.
const {createInterface}=require('node:readline')
const fs=require('node:fs')
const cwd=process.cwd()
const mode=()=>fs.existsSync('scenario.txt')?fs.readFileSync('scenario.txt','utf8').trim():'normal'
if(process.argv[2]==='debug' && process.argv[3]==='models'){
  const models=mode()==='desktop'?['test:1','atlas-v2'].map((slug,i)=>({slug,visibility:'list',
    context_window:i?272000:500000,max_context_window:872000,effective_context_window_percent:95})):[]
  process.stdout.write(JSON.stringify({models}))
  return
}
const record=value=>fs.appendFileSync('protocol.ndjson',JSON.stringify(value)+'\n')
record({launch:true,pid:process.pid,cwd,args:process.argv.slice(2),unsafeEnv:Object.keys(process.env).filter(k=>/TOKEN|^(OPENAI|ANTHROPIC|NODE_OPTIONS)/i.test(k))})
const emit=msg=>process.stdout.write(JSON.stringify(msg)+'\n')
const send=(method,params)=>emit({method,params})
const threads=new Map()
const approvals=new Map()
let seq=0,turnNumber=0,initialized=false,interrupt
const text=(id,efforts,extra={})=>({id,model:id,displayName:'Test '+id,defaultReasoningEffort:efforts[0],
  supportedReasoningEfforts:efforts.map(reasoningEffort=>({reasoningEffort,description:'fixture'})),
  hidden:false,isDefault:false,inputModalities:['text'],...extra})
const auth=(account='person')=>({type:'chatgpt',email:account+'@example.invalid',planType:'plus'})
function catalog(cursor) {
  const m=mode()
  if(m==='empty') return {data:[],nextCursor:null}
  if(!cursor) return {data:[
    text('codex-auto-review',['low']),text('invisible-model',['high'],{hidden:true}),
    text('test:1',m==='fixed'?[]:['low','high'],{isDefault:true,model:'test:1',displayName:'Atlas Small',
      ...(m==='fixed' && {defaultReasoningEffort:'medium'})})],nextCursor:'second'}
  return {data:m==='removed'?[]:[text('atlas-v2',['medium','xhigh'],{id:'atlas-v2-picker',displayName:'Atlas Large'})],
    nextCursor:m==='loop'?'second':null}
}
function rpc({id,method,params:p,result,error}) {
  const m=mode()
  const ok=result=>emit({id,result})
  if(!method) {approvals.get(id)?.(result,error);approvals.delete(id);return}
  if(method==='initialize'){
    if(m==='stall')return
    if(m==='incompatible')return ok({userAgent:'old'})
    return ok({userAgent:m==='desktop'?'chatlas/0.180.0-alpha.5.1 (fixture)':'chatlas/0.146.0 (fixture)',platformFamily:'unix',platformOs:'linux',codexHome:cwd})
  }
  if(method==='initialized'){initialized=true;return}
  if(!initialized)throw Error('missing handshake')
  if(method==='account/read'){
    const account=auth(m==='other'?'second':'person')
    if(['desktop','configured-hidden','workspace-switch'].includes(m))
      account.workspaceName=m==='workspace-switch' && seq?'SECRET_OTHER':'SECRET_WORKSPACE'
    return ok({account:m==='signed-out'?null:m==='api-key'?{type:'apiKey'}:account,requiresOpenaiAuth:true})
  }
  if(method==='config/read'){
    const mcp=['external','both','optional','required','referenced','tool-journey'].includes(m)
    const write=['write','both','instructions','native','tool-journey'].includes(m)
    const server={enabled:true,required:m==='required',...(m==='referenced' && {env_vars:['CHATLAS_FIXTURE_TOKEN']})}
    const config={model_provider:write?null:'openai',approval_policy:m==='native'?'never':'untrusted',approvals_reviewer:write?null:'user',
      ...(m==='desktop' && {chatgpt_base_url:'https://chatgpt.com/backend-api/',model:'atlas-v2',model_reasoning_effort:'xhigh'}),
      ...(m==='configured-hidden' && {model:'invisible-model'}),
      ...(m==='custom-chatgpt' && {chatgpt_base_url:'https://chatgpt.com/backend-api/redirect'}),
      ...(m==='custom-base' && {openai_base_url:'https://example.invalid/v1'}),
      ...(m==='api-only' && {forced_login_method:'api'}),
      ...(m==='instructions' && {developer_instructions:'SECRET_DEVELOPER',model_instructions_file:'private-instructions'}),
      ...(write?{sandbox_mode:'workspace-write'}:{default_permissions:'fixture'}),
      web_search:write?'live':'cached',features:{hooks:true,shell_tool:true},
      mcp_servers:mcp?{node_repl:server}:{},permissions:{fixture:{filesystem:{':workspace_roots':{'.':'read'}},network:{enabled:false}}}}
    if(m.startsWith('register-')){
      config.windows={sandbox:'elevated'}
      config.projects=null
      if(m==='register-removed'?seq===0:seq>0){
        const key=m==='register-other'?cwd+'/other':cwd.toLowerCase()
        config.projects={[key]:{trust_level:'trusted',...(m==='register-extra' && {extra:true})}}
        if(m==='register-policy')config.approval_policy='never'
      }
    }
    if(m==='optional'||m==='required')send('mcpServer/startupStatus/updated',{threadId:null,name:'node_repl',status:'failed',error:'SECRET_TOKEN'})
    return ok({config,layers:[{name:{type:'user'},config}]})
  }
  if(method==='experimentalFeature/list')return ok({data:[{name:'apps',enabled:true}],nextCursor:null})
  if(method==='modelProvider/capabilities/read')return ok({webSearch:true,imageGeneration:true,namespaceTools:true})
  if(method==='collaborationMode/list')return ok({data:m==='no-plan'?[]:[{name:'Plan',mode:'plan',model:null,reasoning_effort:null},
    {name:'Default',mode:'default',model:null,reasoning_effort:null}]})
  if(method==='model/list')return ok(catalog(p.cursor))
  if(method==='thread/turns/list' && m==='paged'){
    const turns=threads.get(p.threadId).turns
    const index=Number(p.cursor||0)
    ok({data:turns.slice(index,index+1),nextCursor:index+1<turns.length?String(index+1):null})
    return
  }
  if(method==='thread/start'||method==='thread/resume'||method==='thread/fork'){
    const base=threads.get(p.threadId)
    const fork=method==='thread/fork'
    if(method!=='thread/start' && !base)return emit({id,error:{code:-32600,message:'Invalid'}})
    const thread=method==='thread/resume'?base:{id:'thread-'+(++seq),cwd,modelProvider:'openai',turns:[]}
    if(p.ephemeral)thread.ephemeral=true
    if(fork){
      thread.forkedFromId=p.threadId
      const end=base.turns.findIndex(t=>t.id===p.lastTurnId)
      thread.turns=base.turns.slice(0,m==='fork-leak'||end<0?undefined:end+1)
    }
    if(m==='foreign-history')thread.turns.push({id:'extra',status:'completed',items:[]})
    if(m==='partial-history' && thread.turns.length)thread.turns[0].itemsView='summary'
    if(m==='memory-history' && thread.turns.length)thread.turns[0].items[1].memoryCitation={entries:['SECRET']}
    if(m==='drift' && thread.turns.length)thread.turns[0].items[0].content[0].text='Never approved'
    threads.set(thread.id,thread)
    const write=['write','both','instructions','native','tool-journey'].includes(m)
    if(m==='tool-drift' && thread.turns[0])thread.turns[0].items[1].command='changed'
    ok({thread:m==='paged'?{...thread,turns:thread.turns.slice(-1)}:thread,model:m==='wrong-model'?'changed':p.model,modelProvider:'openai',cwd:m==='outside'?require('path').dirname(cwd):cwd,
        instructionSources:m==='instructions'?['AGENTS.md']:[],approvalPolicy:p.approvalPolicy??(m==='native'?'never':'untrusted'),approvalsReviewer:p.approvalsReviewer??'user',
        activePermissionProfile:m==='unknown-policy'||write||p.sandbox?null:{id:m==='other-policy'?':read-only':'fixture',extends:null},
        sandbox:{type:m==='unsafe'?'dangerFullAccess':p.sandbox==='read-only'?'readOnly':write||p.sandbox==='workspace-write'?'workspaceWrite':'readOnly',networkAccess:false}})
    return
  }
  if(method==='turn/start'){
    const thread=threads.get(p.threadId)
    const turn={id:'turn-'+(++turnNumber),items:[],itemsView:'full',status:'inProgress',error:null}
    const ids={threadId:thread.id,turnId:turn.id}
    const event=(name,body)=>send(name,{...ids,...body})
    const itemId='response-'+turnNumber
    const echo=thread.ephemeral?'Reviewed web evidence':'Answer '+turnNumber
    const delta=delta=>event('item/agentMessage/delta',{itemId,delta})
    const activity=[]
    const finish=(status='completed')=>{
      if(turn.status!=='inProgress')return
      turn.status=status
      turn.items=[{id:'user-'+turn.id,type:'userMessage',content:p.input},...activity,{id:itemId,type:'agentMessage',text:echo,phase:'final_answer'}]
      thread.turns.push(turn)
      if(status==='completed' && m!=='no-text')event('item/completed',{item:turn.items.at(-1)})
      send('turn/completed',{threadId:thread.id,turn:{...turn,items:[],...(m==='bad-terminal'?{status:undefined}:{})}})
    }
    interrupt=()=>finish('interrupted')
    if(p.collaborationMode?.mode==='plan'){
      ok({turn})
      send('turn/started',{threadId:thread.id,turn})
      const item={type:'plan',id:itemId,text:'## Proposed plan\n\n1. Inspect\n2. Validate'}
      event('item/started',{item:{...item,text:''}})
      event('item/plan/delta',{itemId,delta:'Provisional draft'})
      event('item/completed',{item})
      turn.status='completed'
      turn.items=[{id:'user-'+turn.id,type:'userMessage',content:p.input},item]
      thread.turns.push(turn)
      send('turn/completed',{threadId:thread.id,turn:{...turn,items:[]}})
      return
    }
    if(m==='early')send('turn/started',{threadId:thread.id,turn})
    if(m==='browser'){
      const steps=JSON.parse(fs.readFileSync('steps.json','utf8'))
      let n=0
      const dispatch=()=>{
        if(turn.status!=='inProgress')return
        if(!steps.length)return finish()
        const {wait,...args}=steps.shift()
        if(wait)return setTimeout(dispatch,wait)
        const id='browser-'+turnNumber+'-'+(++n)
        record({browserFixtureSent:id})
        const item={type:'dynamicToolCall',id,namespace:null,tool:'chatlas_browser',arguments:args,status:'inProgress'}
        approvals.set(id,result=>{
          if(!result?.success)return finish('failed')
          const completed={...item,status:'completed',success:true,contentItems:result.contentItems}
          event('item/completed',{item:completed})
          activity.push(completed)
          dispatch()
        })
        event('item/started',{item})
        emit({id,method:'item/tool/call',params:{...ids,callId:id,namespace:null,tool:item.tool,arguments:args}})
      }
      ok({turn})
      dispatch()
      return
    }
    if(m==='shared' && thread.ephemeral){
      ok({turn})
      const item={type:'webSearch',id:'native-one',status:'completed',action:{type:'openPage',url:'https://example.org/garden'}}
      activity.push(item)
      event('item/completed',{item})
      finish()
      return
    }
    if(m==='shared'){
      const id='shared-'+turnNumber
      const item={type:'dynamicToolCall',id:'tool-'+turnNumber,namespace:null,tool:'chatlas_search',
        arguments:{shelf:'orchard',text:'apple'},status:'inProgress'}
      approvals.set(id,result=>{
        if(!result.success || !result.contentItems?.[0]?.text?.includes('Reviewed'))return finish('failed')
        const completed={...item,status:'completed',success:true,contentItems:result.contentItems}
        event('item/completed',{item:completed})
        activity.push(completed)
        finish()
      })
      ok({turn})
      event('item/started',{item})
      emit({id,method:'item/tool/call',params:{...ids,callId:item.id,namespace:null,tool:item.tool,arguments:item.arguments}})
      return
    }
    if(m==='tool-journey' && turnNumber===1){
      const command=(name,body,next)=>{
        const item={id:name,type:'commandExecution',cwd,command:body}
        event('item/started',{item})
        approvals.set(name,result=>{
          const complete={...item,status:result.decision==='accept'?'completed':'declined'}
          activity.push(complete)
          event('item/completed',{item:complete})
          next()
        })
        emit({id:name,method:'item/commandExecution/requestApproval',params:{...ids,cwd,itemId:name,
          command:body,availableDecisions:['accept','decline']}})
      }
      ok({turn})
      command('first-check','node --version',()=>command('second-check','npm --version',()=>{
        for(const item of [
          {type:'webSearch',id:'search',status:'completed',action:{type:'openPage',url:'https://example.org/report',title:'Garden report'}},
          {type:'imageGeneration',id:'picture',status:'completed',
            result:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg=='}
        ]){
          activity.push(item)
          event('item/completed',{item})
        }
        event('thread/tokenUsage/updated',{tokenUsage:{last:{inputTokens:133,outputTokens:25},modelContextWindow:32000}})
        finish()
      }))
      return
    }
    if(m==='workers' || m==='unrelated-worker'){
      ok({turn})
      event('turn/started',{turn})
      const child={threadId:'worker-one',turnId:'child-1'}
      send('thread/started',{thread:{id:child.threadId,parentThreadId:m==='workers'?thread.id:'other-thread',cwd,modelProvider:'openai'}})
      send('turn/started',{threadId:child.threadId,turn:{...turn,id:child.turnId}})
      send('item/agentMessage/delta',{...child,itemId:'child-msg',delta:'SECRET_CHILD_TEXT'})
      send('item/completed',{...child,item:{id:'child-msg',type:'agentMessage',text:'SECRET_CHILD_TEXT',phase:'final_answer'}})
      send('item/started',{...child,item:{id:'cmd',type:'commandExecution',command:'node --version',cwd}})
      const id='worker-request'
      approvals.set(id,response=>{
        if(response.decision!=='accept')return finish('failed')
        send('turn/completed',{threadId:child.threadId,turn:{...turn,id:child.turnId,status:'completed'}})
        approvals.set('worker-stale',result=>{
          if(result.decision!=='decline')return finish('failed')
          finish()
        })
        emit({id:'worker-stale',method:'item/commandExecution/requestApproval',params:{...child,itemId:'stale',command:'other',cwd}})
      })
      emit({id,method:'item/commandExecution/requestApproval',params:{...child,itemId:'cmd',command:'node --version',cwd}})
      return
    }
    if(m==='review-actions'){
      const command={id:'cmd',type:'commandExecution',cwd,command:'node --version'}
      const file={id:'file',type:'fileChange',changes:[{path:'public.txt',kind:{type:'update',move_path:null},diff:'-old\n+reviewed'}]}
      const sequence=[
        ['item/commandExecution/requestApproval',{itemId:'cmd',cwd,command:command.command,availableDecisions:['accept','decline']},command],
        ['item/fileChange/requestApproval',{itemId:'file',grantRoot:null},file],
        ['item/permissions/requestApproval',{itemId:'permission',permissions:{network:{enabled:true}},cwd}],
        ['mcpServer/elicitation/request',{serverName:'sample',mode:'form',message:'Pick fruit',requestedSchema:
          {type:'object',properties:{fruit:{type:'string',enum:['Apple','Pear']}},required:['fruit']}}],
        ['item/tool/requestUserInput',{itemId:'question',questions:[{id:'k',header:'Choose',question:'Colour?',isOther:true,isSecret:false}]}]
      ]
      const ask=()=>{
        if(!sequence.length)return finish()
        const [method,extra,item]=sequence.shift()
        const id='native-'+sequence.length
        if(item)event('item/started',{item})
        approvals.set(id,result=>{
          if(item){
            const status=result.decision==='accept'?'completed':'declined'
            if(item.id==='cmd' && status==='declined')event('item/completed',{item:{...item,status,exitCode:null}})
            const completed={...item,status,...(item.id==='cmd' && {exitCode:status==='declined'?-1:0})}
            if(item.id==='file' && status==='completed')fs.writeFileSync('public.txt','reviewed')
            event('item/completed',{item:completed})
            activity.push(completed)
          }
          ask()
        })
        emit({id,method,params:{...ids,...extra}})
      }
      ask()
      ok({turn})
      return
    }
    ok({turn})
    if(m!=='early')send('turn/started',{threadId:thread.id,turn})
    if(m==='malformed')return process.stdout.write('{broken\n')
    if(m==='wrong-turn')return event('item/agentMessage/delta',{turnId:'never-approved',itemId,delta:'leak'})
    if(m==='missing-id')return send('turn/completed',{threadId:thread.id,turn:{status:'completed'}})
    if(m==='bad-delta')return event('item/agentMessage/delta',{itemId,delta:123})
    if(m==='reroute')event('model/rerouted',{fromModel:p.model,toModel:'wrong-model',reason:'other'})
    if(m==='signout')return send('account/updated',{authMode:null})
    if(['retry','retry-foreign','terminal-error'].includes(m))
      event('error',{willRetry:m!=='terminal-error',error:{message:'SECRET_SERVER_ERROR'},...(m==='retry-foreign' && {turnId:'other'})})
    if(m==='no-text')return finish()
    event('item/completed',{item:{id:'internal',type:'reasoning',summary:['SECRET'],content:['SECRET']}})
    event('item/reasoning/textDelta',{itemId:'internal',delta:'SECRET_HIDDEN_REASONING'})
    event('item/started',{item:{type:'agentMessage',id:itemId,text:''}})
    if(m==='final-only')return finish()
    if(m==='bad-error') {
      delta('Answer')
      send('turn/completed',{threadId:thread.id,turn:{id:turn.id,items:[],status:'completed',error:false}})
      return
    }
    delta('Answer ')
    if(m==='crash')return setTimeout(()=>process.exit(7),30)
    if(m==='hang')return
    if(m==='failed')return finish('failed')
    if(m==='interrupted')return finish('interrupted')
    const done=()=>{delta(String(turnNumber));finish()}
    if(m==='approvals'||m==='approval-hang'){
      event('item/started',{item:{id:'cmd',type:'commandExecution',cwd,command:'SECRET_TOOL_BODY'}})
      const requests=[
        ['item/commandExecution/requestApproval',{command:'never execute',cwd}],
        ['item/fileChange/requestApproval',{grantRoot:cwd}],
        ['item/permissions/requestApproval',{permissions:{network:{enabled:true}},cwd}],
        ['item/permissions/requestApproval',{permissions:{fileSystem:{read:[require('path').dirname(cwd)]}},cwd}],
        ['item/permissions/requestApproval',{permissions:{fileSystem:{read:[cwd],write:[cwd]}},cwd}],
        ['item/tool/call',{tool:'unknown'}],
        ['item/permissions/requestApproval',{permissions:{fileSystem:{read:[require('path').join(cwd,'public.txt')],write:null}},cwd}]
      ]
      function next(){
        if(!requests.length) {event('item/completed',{item:{id:'cmd',type:'commandExecution',status:'declined'}});return done()}
        const [method,extra]=requests.shift(),id='review-'+requests.length
        approvals.set(id,next)
        emit({id,method,params:{...ids,itemId:'cmd',...extra}})
      }
      return next()
    }
    return setTimeout(done,m==='slow'?450:10)
  }
  if(method==='turn/interrupt'){ok({});interrupt?.();return}
  emit({id,error:{code:-32601,message:'unsupported'}})
}
createInterface({input:process.stdin}).on('line',line=>{const msg=JSON.parse(line);record(msg);rpc(msg)})
