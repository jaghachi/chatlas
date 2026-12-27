import { randomUUID } from 'node:crypto'
import type { Route,TurnRequest } from '../../core/contracts'
import type { Attempt } from '../../core/repository'
import type { AgentRuntime,RuntimeBinding,RuntimeEvent,RuntimePlan,RuntimePreview,RuntimeStatus } from '../../core/runtime'
import { check,Fault,publicIssue } from '../../core/errors'
import { object } from '../guards'
import { type Discovery,digest,list,scopeFor } from './catalog'
import { ConfigurationIssue,discoverFeatures,effectivePolicy,planMode,threadOptions,type Configuration } from './policy'
import { describePolicy } from '../../core/runtime'
import { Subagents,runtimeId as validId } from './subagents'
import { History,itemStamp,planSuffix } from './history'
import { launchServer,locateCodex,type Options,project } from './launch'
import { untrusted } from '../tools/shared'
import { searchOnce,searchOptions } from './search'
import { nativeResult,nativeUsage } from './results'
import type { ResultPart,Usage } from '../../core/results'
import { respond,decline } from './approval'
import { type Notification,Notifications,Stdio } from './stdio'

const tools:Record<string,string>={
  commandExecution:'Terminal command',fileChange:'File edit',mcpToolCall:'MCP connector',dynamicToolCall:'Connected tool',
  webSearch:'Web search',imageView:'Image inspection',imageGeneration:'Image generation',collabAgentToolCall:'Subagent',
  subAgentActivity:'Subagent activity',contextCompaction:'Context compaction',hookPrompt:'Hook',plan:'Planning',sleep:'Waiting'
}
const events=new Set(['thread/tokenUsage/updated','turn/started','turn/completed','item/started','item/completed','item/agentMessage/delta',
  'item/commandExecution/outputDelta','item/mcpToolCall/progress','hook/started','hook/completed','error','thread/compacted','model/rerouted'])

export class CodexRuntime implements AgentRuntime {
  private io?:Stdio
  private conversationId?:string
  private record:RuntimeStatus={state:'idle'}
  private file?:string
  private catalog?:Discovery
  private config?:Configuration
  private readonly servers=new Map<string,'starting'|'ready'|'failed'|'cancelled'>()
  private readonly history=new History()
  private queue?:Notifications
  private browserEpoch?:()=>number
  private pending?:{id:string|number;thread:string;parent?:string;cancel:AbortController}
  private resolved=new Set<string|number>()
  private connecting=false
  private running=false
  private interrupt?:()=>void
  constructor(private readonly options:Options={},private readonly searchOnly=false){}
  get status(){return this.record}
  statusFor(chat:string){return this.conversationId===chat ? this.record : undefined}
  get active(){return this.running || this.connecting}

  private disconnected(state:RuntimeStatus['state']) {
    this.record={state,workspace:this.record.workspace}
    this.history.clear()
    this.catalog=undefined
    this.config=undefined
    this.servers.clear()
    this.io=undefined
  }
  close(){
    this.interrupt?.()
    this.io?.close()
    this.disconnected('idle')
    this.conversationId=undefined
    this.record={state:'idle'}
  }
  private notification(io:Stdio,row:Notification) {
    if(this.io!==io)return
    if(row.method==='mcpServer/startupStatus/updated'){
      const {name,status}=row.params
      if(typeof name==='string' && this.servers.size<512 && (status==='starting'||status==='ready'||status==='failed'||status==='cancelled')){
        this.servers.set(name,status)
        const server=this.config?.native.servers.find(s=>s.name===name)
        if(server)server.status=status
      }
      return
    }
    if(row.method==='account/updated'){
      // Even a sign-in with the same display name invalidates previous grants.
      if(this.catalog || this.running){
        this.interrupt?.()
        io.close('runtimeSignin')
      }
      return
    }
    if(row.method==='currentTime/read' && row.id!==undefined){io.reply(row.id,{currentTimeAt:Date.now()});return}
    if(row.method==='serverRequest/resolved'){
      const id=row.params.requestId
      if(this.pending && this.pending.thread===row.params.threadId && this.pending.id===id)
        this.pending.cancel.abort(new Fault('changed'))
      if(this.queue && (typeof id==='string'||typeof id==='number') && this.resolved.size<4096)this.resolved.add(id)
      return
    }
    if(row.method==='turn/completed' && this.pending && (row.params.threadId===this.pending.thread ||
        this.pending.parent && row.params.threadId===this.pending.parent))
      this.pending.cancel.abort(new Fault('changed'))
    if(!this.queue){
      if(row.id!==undefined)decline(io,row)
      return
    }
    // Ignore reasoning, tool bodies and unrecognized progress. Bind every
    // visible item to both IDs before emitting text, status or asking approval.
    if(row.method==='thread/started' && row.id===undefined){
      const t=row.params.thread
      if(object(t) && t.parentThreadId)this.queue.push({method:row.method,
        params:{threadId:t.id,parent:t.parentThreadId,workspace:t.cwd,provider:t.modelProvider}})
      return
    }
    if(row.id===undefined && !events.has(row.method))return
    const {method,id,params:p}=row
    const {threadId,turnId,itemId}=p
    const params:Record<string,unknown>={threadId,turnId,itemId}
    if(id!==undefined) {
      // Confine server inputs to the bounded queue until their thread and
      // turn are verified. Only reviewed fields reach the trusted window.
      this.queue.push({...row,browserEpoch:this.browserEpoch?.()})
      return
    }else if(method==='item/started' || method==='item/completed'){
      const item=p.item
      if(object(item)){
        if(item.type==='reasoning' || item.type==='userMessage')return
        params.item={id:item.id,type:item.type,status:item.status,
          ...(method==='item/completed' && {stamp:itemStamp(item),result:nativeResult(item)}),
          ...(item.type==='fileChange' && {changes:item.changes}),
          ...(item.type==='agentMessage' && {text:item.text,phase:item.phase}),
          ...(item.type==='plan' && method==='item/completed' && {text:item.text})}
      }
    }else if(method==='error')params.willRetry=p.willRetry===true
    else if(method==='thread/tokenUsage/updated')params.usage=nativeUsage(p.tokenUsage)
    else if(method==='item/agentMessage/delta')params.delta=p.delta
    else if((method==='turn/started'||method==='turn/completed') && object(p.turn)) {
      // Keep only the terminal status and the presence of an error. The
      // event may also carry a full transcript, reasoning or remote errors.
      params.turn={id:p.turn.id,status:p.turn.status,clean:p.turn.error===null,items:Array.isArray(p.turn.items)}
    }
    this.queue.push({method,id,params})
  }
  async connect(path:string,conversationId?:string):Promise<RuntimeStatus>{
    check(!this.active,'runtimeBusy')
    this.close()
    this.conversationId=conversationId
    this.connecting=true
    let cwd:string|undefined
    try{
      try{
        cwd=project(path)
        // A saved directory must still resolve to the folder the user picked.
        if(conversationId)check(cwd===path,'runtimePolicy')
      }catch{return this.record={state:'project',workspace:conversationId ? path : undefined}}
      this.record={state:'idle',workspace:cwd}
      const file=(this.options.locate ?? locateCodex)()
      if(!file)return this.record={state:'missing',workspace:cwd}
      this.file=file
      const open=async(references:string[])=>{
        const child=launchServer(file,cwd!,this.options.launch,references)
        const io:Stdio=new Stdio(child,this.options.rpcMs ?? 15000,row=>this.notification(io,row),err=>{
          if(this.io===io)this.disconnected(err.issue==='runtimeSignin'?'signin':'offline')
        })
        this.io=io
        const init=await io.call('initialize',{clientInfo:{name:'chatlas',title:'Chatlas',version:'1.0.0'},
          capabilities:{experimentalApi:true,requestAttestation:false,optOutNotificationMethods:[
            'item/reasoning/summaryTextDelta','item/reasoning/summaryPartAdded','item/reasoning/textDelta',
            'rawResponseItem/completed','rawResponse/completed'
          ]}})
        check(typeof init.userAgent==='string','runtimeProtocol')
        const version=init.userAgent.match(/^[\w.-]+\/(\d+\.\d+\.\d+)(?:\b|$)/)?.[1]
        check(version && typeof init.platformOs==='string' && typeof init.codexHome==='string','runtimeProtocol')
        io.initialized()
        return {io,version,...await scopeFor(io,cwd!,file)}
      }
      let connection=await open([])
      if(connection.config.references.length) {
        const {io,scope,config}=connection
        io.close()
        connection=await open(config.references)
        check(connection.scope===scope && connection.config.revision===config.revision &&
          connection.config.registered===config.registered,'runtimePolicy')
      }
      const {io,version,scope,config}=connection
      this.config=config
      await discoverFeatures(io,config,version)
      for(const server of config.native.servers)server.status=this.servers.get(server.name)
      const required=config.native.servers.find(s=>s.required && s.status==='failed')
      if(required)throw new ConfigurationIssue('Required MCP server '+required.name+' failed to start. Check its installation and sign-in, then recheck.')
      const data=await list(io,scope,config,{file,cwd,launch:this.options.launch})
      check(this.io===io && !io.closed,'disconnected')
      if(!data.catalog.models.length){
        io.close()
        return this.record={state:'empty',workspace:cwd,version}
      }
      this.catalog=data
      const missing=typeof config.model==='string' && config.model && !data.bindings.has(config.model)
      this.record={state:'ready',version,workspace:cwd,native:config.native,catalog:data.catalog,primary:data.primary,discovery:randomUUID(),
        ...(missing && {detail:'This Codex CLI did not list your configured model. Check the signed-in account and CLI version, then recheck or choose a listed model.'})}
    }catch(error){
      this.io?.close()
      const issue=publicIssue(error,'disconnected')
      const state=issue==='runtimeSignin'?'signin':issue==='runtimePolicy'?'blocked':
        issue==='disconnected'||issue==='runtimeTimeout'?'offline':'incompatible'
      this.record={state,workspace:cwd,...(error instanceof ConfigurationIssue && {detail:error.detail})}
    }finally{this.connecting=false}
    return this.record
  }
  resolve(r:TurnRequest):Route{
    const {catalog,discovery}=this.record
    const binding=this.catalog?.bindings.get(r.model)
    check(this.io && !this.io.closed && this.record.state==='ready' && catalog && binding && r.runtime?.kind==='codex' &&
      (!this.conversationId || this.conversationId===r.conversationId) &&
      (!r.runtime.plan || this.record.native?.capabilities.plan===true) &&
      r.runtime.scope===catalog.scope && r.runtime.discovery===discovery && r.profileId===catalog.profile.id && !r.agent,'runtimeUnavailable')
    const caps=catalog.capabilities![r.model]!
    return {model:r.model,modelLabel:catalog.names?.[r.model],profile:catalog.profile,capabilities:caps,efforts:caps.efforts,
      catalogAt:catalog.refreshedAt,context:0,reserve:0,overhead:256,digest:binding}
  }
  plan(input:RuntimePlan){
    const workspace=this.record.workspace
    check(workspace,'runtimeUnavailable')
    check(this.config,'runtimeUnavailable')
    return this.history.plan(input,workspace,describePolicy(this.config.native,input.settings,input.searchLabel))
  }

  async *stream(input:RuntimePlan,preview:RuntimePreview,attempt:Attempt,signal:AbortSignal,
                guard:()=>void):AsyncIterable<RuntimeEvent>{
    const {request}=input
    const {workspace:cwd}=preview
    const {model}=request
    const io=this.io
    check(!this.active,'runtimeBusy')
    check(io && this.file && !io.closed,'runtimeUnavailable')
    const queue=new Notifications()
    const timeout=new AbortController()
    const timer=setTimeout(()=>timeout.abort(new Fault('runtimeTimeout')),this.options.turnMs ?? 10*60*1000)
    const stopped=AbortSignal.any([signal,io.signal,timeout.signal])
    let binding:RuntimeBinding|undefined,complete=false,reusable=true,interrupted=false
    const interrupt=()=>{
      if(interrupted || complete)return
      interrupted=true
      if(binding && !io.closed)void io.call('turn/interrupt',{threadId:binding.threadId,turnId:binding.turnId},750).catch(()=>{})
      io.close(timeout.signal.aborted?'runtimeTimeout':'disconnected')
    }
    this.interrupt=interrupt
    this.running=true
    const authorize=()=>{
      stopped.throwIfAborted()
      check(this.io===io && project(cwd)===cwd && this.resolve(request).digest===attempt.route.digest,'runtimeUnavailable')
      guard()
    }
    signal.addEventListener('abort',interrupt,{once:true})
    timeout.signal.addEventListener('abort',interrupt,{once:true})
    try{
      authorize()
      const {scope,config}=await scopeFor(io,cwd,this.file)
      check(scope===request.runtime!.scope && config.revision===this.config?.revision &&
        config.registered===this.config.registered,'runtimeUnavailable')
      const refreshed=await list(io,scope,config,this.catalog!.windows)
      check(refreshed.bindings.get(model)===attempt.route.digest,'runtimeUnavailable')
      check(digest(this.plan(input))===digest(preview),'changed')
      const method=preview.mode==='fresh'?'thread/start':'thread/'+preview.mode
      const settings=input.settings ?? {}
      const services=input.services
      const routing=services?.route.routing
      const dynamic=services?.tools.map(t=>({type:'function',name:t.name,description:t.description,inputSchema:t.inputSchema}))
      const search=this.searchOnly?searchOptions(this.config.native):undefined
      const options={cwd,model,modelProvider:'openai',allowProviderModelFallback:false,...search,...threadOptions(settings),
        ...(preview.mode==='fresh' && this.config.native.capabilities.paginatedHistory && {historyMode:'paginated'}),
        ...(dynamic?.length && preview.mode==='fresh' && {dynamicTools:dynamic})}
      const suppress=(family:'search'|'images')=>routing?.choices.some(s=>s.family===family &&
        (s.state==='service'||s.state==='disabled')) && !routing.native.includes(family)
      // Request the discovered window on this thread only. A manual planning
      // limit or an unverified fallback must not reconfigure Codex.
      const window=refreshed.catalog.capabilities![model]!.runtimeContext
      const overrides={...search?.config,...options.config,...(window && {model_context_window:window}),
        ...(suppress('search') && {web_search:'disabled'}),
        ...(suppress('images') && {'features.image_generation':false})}
      this.queue=queue
      this.browserEpoch=services?.browserEpoch
      authorize()
      const ready=await io.call(method,{...options,...(Object.keys(overrides).length && {config:overrides}),...(preview.threadId && {threadId:preview.threadId}),
        ...(preview.mode==='fork' && {lastTurnId:preview.lastTurnId})})
      const {thread}=ready
      check(object(thread) && validId(thread.id) && thread.cwd===cwd && ready.cwd===cwd &&
        thread.modelProvider==='openai' && ready.model===model && ready.modelProvider==='openai' &&
        Array.isArray(ready.instructionSources),'runtimePolicy')
      if(search)check(ready.instructionSources.length===0,'runtimePolicy')
      const access=effectivePolicy(ready,config,settings)
      yield {kind:'activity',label:'Codex · '+access+' · '+ready.instructionSources.length+' instruction sources'}
      const prior=await this.history.verify(input,preview,thread,io)
      const confirmed=await scopeFor(io,cwd,this.file)
      check(confirmed.scope===scope && confirmed.config.revision===config.revision &&
        (confirmed.config.registered===config.registered || (preview.mode==='fresh' && !config.registered)),'runtimeUnavailable')
      this.config.registered=confirmed.config.registered
      check(!this.config.native.servers.some(s=>s.required && s.status==='failed'),'runtimeUnavailable')
      authorize()
      const effort=attempt.route.tuning?.effort
      const {turn}=await io.call('turn/start',{threadId:thread.id,cwd,model,...(search && {environments:[]}),
        ...(effort && {effort}),...(preview.plan && {collaborationMode:planMode(model,effort)}),
        input:[{type:'text',text:preview.supplied,text_elements:[]}]})
      check(object(turn) && validId(turn.id) && turn.status==='inProgress' && turn.error===null && Array.isArray(turn.items),'runtimeProtocol')
      binding={threadId:thread.id,turnId:turn.id,conversationId:attempt.conversationId,attemptId:attempt.attemptId,
        promptId:attempt.promptId,answerId:attempt.answerId,branch:request.targetId}
      yield {kind:'thread',binding}
      const textById=new Map<string,string>(),finalized=new Set<string>()
      const plans:string[]=[]
      let body='',planLength=0,media=false,searched=false
      let usage:Usage|undefined
      const seenRequests=new Set<string|number>(),calls=new Set<string>()
      const edits=new Map<string,unknown>(),workers=new Subagents(thread.id,cwd)
      // Declined commands may complete twice, first without output and
      // again with the final exit status. Paginated history has one item.
      const items=new Map<string,string>(),commentary=new Set<string>()
      for(;;){
        const row=await queue.read(stopped)
        const {method,params:p}=row
        if(method==='thread/started' && row.id===undefined){
          check(!search,'runtimePolicy')
          const label=workers.start(p)
          if(label)yield {kind:'activity',label}
          continue
        }
        const worker=workers.has(p.threadId)
        const editId=(id:unknown)=>String(p.threadId)+'/'+String(id)
        if(row.id!==undefined){
          if(worker && (!workers.active(p.threadId,p.turnId) || method==='item/tool/call') ||
             !search && method==='mcpServer/elicitation/request' && p.threadId===thread.id && p.turnId==null){
            decline(io,row)
            yield {kind:'activity',label:'Declined a request outside its approved turn'}
            continue
          }
          if(search || !worker && (p.threadId!==binding.threadId || p.turnId!==binding.turnId) || seenRequests.has(row.id)) {
            decline(io,row)
            throw new Fault('runtimeProtocol')
          }
          seenRequests.add(row.id)
          if(this.resolved.has(row.id))continue
          if(method==='item/tool/call' && services?.tools.length){
            check(p.namespace==null && typeof p.tool==='string' && services.tools.some(t=>t.name===p.tool) &&
              validId(p.callId) && !calls.has(p.callId),'toolAccess')
            calls.add(p.callId)
            yield {kind:'activity',label:'Calling '+p.tool}
            const cancel=new AbortController()
            this.pending={id:row.id,thread:binding.threadId,cancel}
            let output
            try{
              output=await services.send(p.tool,p.arguments,randomUUID(),{browserEpoch:row.browserEpoch,
                search:searchOnce(()=>new CodexRuntime(this.options,true),cwd,input,attempt),
                signal:AbortSignal.any([stopped,cancel.signal])})
            }catch(error){
              if(cancel.signal.aborted)continue
              throw error
            }finally{this.pending=undefined}
            authorize()
            check(!this.resolved.has(row.id),'changed')
            if(output.result){
              if(output.result.files?.length)media=true
              yield {kind:'text',text:'',result:output.result}
            }
            authorize()
            io.reply(row.id,{success:true,contentItems:[{type:'inputText',text:untrusted(output.text)}]})
            continue
          }
          yield {kind:'activity',label:'Reviewing a Codex request'}
          const cancel=new AbortController()
          this.pending={id:row.id,thread:String(p.threadId),parent:binding.threadId,cancel}
          try{
            const signal=AbortSignal.any([stopped,cancel.signal])
            const actor=worker?'Subagent · '+String(p.threadId).slice(0,12):model
            const granted=await respond(io,row,cwd,actor,signal,this.options,authorize,edits.get(editId(p.itemId)))
            yield {kind:'activity',label:granted?'Codex request approved':'Codex request denied'}
          }catch(error){if(!cancel.signal.aborted)throw error}
          finally{this.pending=undefined}
          continue
        }
        if(worker){
          const label=workers.activity(row)
          const item=p.item
          if(object(item) && validId(item.id) && item.type==='fileChange' && workers.active(p.threadId,p.turnId)){
            if(method==='item/started')edits.set(editId(item.id),item.changes)
            else if(method==='item/completed')edits.delete(editId(item.id))
          }
          if(label)yield {kind:'activity',label}
          continue
        }
        if(method==='thread/tokenUsage/updated'){
          if(p.threadId===binding.threadId && p.turnId===binding.turnId)usage=p.usage as Usage|undefined
          continue
        }
        check(p.threadId===binding.threadId,'runtimeProtocol')
        if(method==='hook/started'||method==='hook/completed'){
          check(!search,'runtimePolicy')
          if(p.turnId===binding.turnId || p.turnId==null)
            yield {kind:'activity',label:method==='hook/started'?'Running Codex hook':'Codex hook finished'}
          continue
        }
        if(method==='turn/started'||method==='turn/completed'){
          check(object(p.turn) && p.turn.id===binding.turnId,'runtimeProtocol')
          if(method==='turn/started'){check(p.turn.status==='inProgress' && p.turn.clean,'runtimeProtocol');continue}
          if(p.turn.status==='interrupted') {
            complete=true
            reusable=false
            yield {kind:'end',status:'interrupted',failure:'disconnected'}
            return
          }
          if(p.turn.status==='failed'){complete=true;reusable=false;throw new Fault('runtimeFailed')}
          const suffix=planSuffix(body,plans)
          body+=suffix
          check(p.turn.status==='completed' && p.turn.clean && p.turn.items && (body.trim() || media) &&
            body.length<=8_000_000 && body.isWellFormed(),'runtimeProtocol')
          check(!search || searched,'toolUnavailable')
          authorize()
          if(suffix)yield {kind:'text',text:suffix}
          complete=true
          if(reusable)this.history.remember(input,preview,binding,prior,body,[...items.values()])
          else this.history.clear()
          yield {kind:'end',status:'completed',reportedModel:model,...(usage && {result:{usage}})}
          return
        }
        check(p.turnId===binding.turnId,'runtimeProtocol')
        if(method==='error'){
          if(!p.willRetry)throw new Fault('runtimeFailed')
          // The CLI owns the retry. Keep the original turn and never resend it.
          yield {kind:'activity',label:'Codex is retrying the connection'}
          continue
        }
        if(method==='model/rerouted')throw new Fault('runtimeRerouted')
        let id:unknown,delta:unknown
        if(method==='item/agentMessage/delta'){
          id=p.itemId
          if(typeof id==='string' && commentary.has(id))continue
          delta=p.delta
        }else if(method==='item/started'||method==='item/completed'){
          const item=p.item
          check(object(item) && validId(item.id) && typeof item.type==='string','runtimeProtocol')
          if(search){
            check(item.type==='agentMessage' || item.type==='webSearch','runtimePolicy')
            if(item.type==='webSearch' && method==='item/completed' && item.status!=='failed')searched=true
          }
          if((item.type==='webSearch' && suppress('search')) || (item.type==='imageGeneration' && suppress('images')))
            throw new Fault('runtimePolicy')
          if(method==='item/completed' && typeof item.stamp==='string')items.set(item.id,item.stamp)
          if(item.result){
            const result=item.result as ResultPart
            if(result.files?.length)media=true
            yield {kind:'text',text:'',result}
          }
          if(item.type==='agentMessage'){
            if(item.phase==='commentary' || commentary.has(item.id)){
              commentary.add(item.id)
              if(method==='item/completed' && typeof item.text==='string')yield {kind:'activity',label:item.text.slice(0,500)}
              continue
            }
            if(method==='item/started')continue
            id=item.id
            const partial=textById.get(item.id) ?? ''
            check(typeof item.text==='string' && item.text.startsWith(partial),'runtimeProtocol')
            delta=item.text.slice(partial.length)
          }else{
            // The CLI's plan deltas can differ from its final Markdown.
            // Only publish the completed parent-turn item in native Plan mode.
            if(preview.plan && item.type==='plan' && method==='item/completed'){
              check(!finalized.has(item.id) && !textById.has(item.id) && typeof item.text==='string' &&
                !item.text.includes('\0') && item.text.trim() && body.length+planLength+item.text.length<=8_000_000,'runtimeProtocol')
              finalized.add(item.id)
              plans.push(item.text)
              planLength+=item.text.length+2
            }
            if(item.type==='fileChange'){
              if(method==='item/started')edits.set(editId(item.id),item.changes)
              else edits.delete(editId(item.id))
            }
            if(item.type==='contextCompaction')reusable=false
            const label=Object.hasOwn(tools,item.type)?tools[item.type]:undefined
            if(label)yield {kind:'activity',label:label+' · '+(method==='item/started'?'Running':
              item.status==='failed'?'Failed':item.status==='declined'?'Declined':'Finished')}
            continue
          }
        }else{
          if(method==='thread/compacted')reusable=false
          yield {kind:'activity',label:method==='item/commandExecution/outputDelta'?'Terminal command running':'Codex tool activity'}
          continue
        }
        check(validId(id) && !finalized.has(id) && typeof delta==='string' && !delta.includes('\0') &&
          body.length+delta.length<=8_000_000,'runtimeProtocol')
        if(method==='item/completed')finalized.add(id)
        textById.set(id,(textById.get(id) ?? '')+delta)
        if(delta){body+=delta;yield {kind:'text',text:delta}}
      }
    }finally{
      clearTimeout(timer)
      timeout.signal.removeEventListener('abort',interrupt)
      signal.removeEventListener('abort',interrupt)
      this.queue=undefined
      this.browserEpoch=undefined
      this.resolved.clear()
      this.pending=undefined
      this.running=false
      this.interrupt=undefined
      if(!complete)interrupt()
      if(!complete || interrupted || !reusable)this.history.clear()
    }
  }
}
