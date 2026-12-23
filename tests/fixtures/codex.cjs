// Line-delimited protocol double. Only launched by isolated tests.
const {createInterface}=require('node:readline')
const fs=require('node:fs')
const cwd=process.cwd()
const mode=()=>fs.existsSync('scenario.txt')?fs.readFileSync('scenario.txt','utf8').trim():'normal'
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
const params={}
for(let i=2;i<process.argv.length;i++) if(process.argv[i]==='-c'){
  const [key,value]=process.argv[++i].split('=')
  if(key.startsWith('features.')) params[key.slice(9)]=value==='true'
}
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
    return ok({userAgent:'chatlas/0.146.0 (fixture)',platformFamily:'unix',platformOs:'linux',codexHome:cwd})
  }
  if(method==='initialized'){initialized=true;return}
  if(!initialized)throw Error('missing handshake')
  if(method==='account/read')return ok({account:m==='signed-out'?null:m==='api-key'?{type:'apiKey'}:auth(m==='other'?'second':'person'),requiresOpenaiAuth:true})
  if(method==='config/read')return ok({config:{model_provider:'openai',approval_policy:'untrusted',approvals_reviewer:'user',
    ...(m==='custom-base' && {openai_base_url:'https://example.invalid/v1'}),
    ...(m==='api-only' && {forced_login_method:'api'}),
    default_permissions:'chatlas',web_search:'disabled',project_doc_max_bytes:0,notify:[],features:params,
    mcp_servers:m==='external'?{bad:{enabled:true}}:{},permissions:{chatlas:{filesystem:{':workspace_roots':{'.':'read','.env':'deny','.git':'deny','.codex':'deny'}},network:{enabled:false}}}}})
  if(method==='model/list')return ok(catalog(p.cursor))
  if(method==='thread/start'||method==='thread/resume'||method==='thread/fork'){
    const base=threads.get(p.threadId)
    const fork=method==='thread/fork'
    if(method!=='thread/start' && !base)return emit({id,error:{code:-32600,message:'Invalid'}})
    const thread=method==='thread/resume'?base:{id:'thread-'+(++seq),cwd,modelProvider:'openai',turns:[]}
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
    ok({thread,model:m==='wrong-model'?'changed':p.model,modelProvider:'openai',cwd:m==='outside'?require('path').dirname(cwd):cwd,
        instructionSources:[],approvalPolicy:'untrusted',approvalsReviewer:'user',
        activePermissionProfile:m==='unknown-policy'?null:{id:m==='other-policy'?':read-only':'chatlas',extends:null},
        sandbox:{type:m==='unsafe'?'dangerFullAccess':'readOnly',networkAccess:false}})
    return
  }
  if(method==='turn/start'){
    const thread=threads.get(p.threadId)
    const turn={id:'turn-'+(++turnNumber),items:[],itemsView:'full',status:'inProgress',error:null}
    const ids={threadId:thread.id,turnId:turn.id}
    const event=(name,body)=>send(name,{...ids,...body})
    const itemId='response-'+turnNumber
    const echo='Answer '+turnNumber
    const delta=delta=>event('item/agentMessage/delta',{itemId,delta})
    const finish=(status='completed')=>{
      if(turn.status!=='inProgress')return
      turn.status=status
      turn.items=[{id:'user-'+turn.id,type:'userMessage',content:p.input},{id:itemId,type:'agentMessage',text:echo,phase:'final_answer'}]
      thread.turns.push(turn)
      if(status==='completed' && m!=='no-text')event('item/completed',{item:turn.items[1]})
      send('turn/completed',{threadId:thread.id,turn:{...turn,items:[],...(m==='bad-terminal'?{status:undefined}:{})}})
    }
    interrupt=()=>finish('interrupted')
    if(m==='early')send('turn/started',{threadId:thread.id,turn})
    ok({turn})
    if(m!=='early')send('turn/started',{threadId:thread.id,turn})
    if(m==='malformed')return process.stdout.write('{broken\n')
    if(m==='wrong-turn')return event('item/agentMessage/delta',{turnId:'never-approved',itemId,delta:'leak'})
    if(m==='missing-id')return send('turn/completed',{threadId:thread.id,turn:{status:'completed'}})
    if(m==='bad-delta')return event('item/agentMessage/delta',{itemId,delta:123})
    if(m==='reroute')event('model/rerouted',{fromModel:p.model,toModel:'wrong-model',reason:'other'})
    if(m==='signout')return send('account/updated',{authMode:null})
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
