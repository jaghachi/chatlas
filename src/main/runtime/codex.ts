import { randomUUID } from 'node:crypto'
import type { Route,TurnRequest } from '../../core/contracts'
import type { Attempt } from '../../core/repository'
import type { AgentRuntime,RuntimeBinding,RuntimeEvent,RuntimePlan,RuntimePreview,RuntimeStatus } from '../../core/runtime'
import { check,Fault,publicIssue } from '../../core/errors'
import { object } from '../guards'
import { type Discovery,digest,list,scopeFor } from './catalog'
import { History } from './history'
import { launchServer,locateCodex,type Options,project } from './launch'
import { approveRead,decline } from './approval'
import { type Notification,Notifications,Stdio } from './stdio'

const validId=(s:unknown):s is string=>typeof s==='string' && /^[A-Za-z0-9_.:-]{1,180}$/.test(s)
const toolNames=new Set(['commandExecution','fileChange','mcpToolCall','dynamicToolCall','webSearch','imageView',
  'imageGeneration','collabAgentToolCall','subAgentActivity','contextCompaction','hookPrompt'])
const events=new Set(['turn/started','turn/completed','item/started','item/completed','item/agentMessage/delta',
  'item/commandExecution/outputDelta','item/mcpToolCall/progress','error','thread/compacted','model/rerouted'])

export class CodexRuntime implements AgentRuntime {
  private io?:Stdio
  private record:RuntimeStatus={state:'idle'}
  private file?:string
  private catalog?:Discovery
  private readonly history=new History()
  private queue?:Notifications
  private connecting=false
  private running=false
  private interrupt?:()=>void
  constructor(private readonly options:Options={}){}
  get status(){return this.record}
  get active(){return this.running || this.connecting}

  private disconnected(state:RuntimeStatus['state']) {
    this.record={state,workspace:this.record.workspace}
    this.history.clear()
    this.catalog=undefined
    this.io=undefined
  }
  close(){
    this.interrupt?.()
    this.io?.close()
    this.disconnected('idle')
    this.record={state:'idle'}
  }
  private notification(io:Stdio,row:Notification) {
    if(row.method==='account/updated'){
      // Even a sign-in with the same display name invalidates previous grants.
      if(this.catalog || this.running){
        this.interrupt?.()
        io.close('runtimeSignin')
      }
      return
    }
    if(!this.queue){
      if(row.id!==undefined)decline(io,row)
      return
    }
    // Ignore reasoning, tool bodies and unrecognized progress. Bind every
    // visible item to both IDs before emitting text, status or asking approval.
    if(row.id===undefined && !events.has(row.method))return
    const {method,id,params:p}=row
    const {threadId,turnId,itemId}=p
    const params:Record<string,unknown>={threadId,turnId,itemId}
    if(id!==undefined) {
      // Requests never carry arbitrary command text, reasons or tool arguments into the queue.
      if(method==='item/permissions/requestApproval')Object.assign(params,{
        permissions:p.permissions,environmentId:p.environmentId,cwd:p.cwd
      })
    }else if(method==='item/started' || method==='item/completed'){
      const item=p.item
      if(object(item)){
        if(item.type==='reasoning' || item.type==='userMessage')return
        params.item={id:item.id,type:item.type,...(item.type==='agentMessage' && {text:item.text})}
      }
    }else if(method==='item/agentMessage/delta')params.delta=p.delta
    else if((method==='turn/started'||method==='turn/completed') && object(p.turn)) {
      // Keep only the terminal status and the presence of an error. The
      // event may also carry a full transcript, reasoning or remote errors.
      params.turn={id:p.turn.id,status:p.turn.status,clean:p.turn.error===null,items:Array.isArray(p.turn.items)}
    }
    this.queue.push({method,id,params})
  }
  async connect(path:string):Promise<RuntimeStatus>{
    check(!this.active,'runtimeBusy')
    this.close()
    this.connecting=true
    let cwd:string|undefined
    try{
      try{cwd=project(path)}catch{return this.record={state:'project'}}
      this.record={state:'idle',workspace:cwd}
      const file=(this.options.locate ?? locateCodex)()
      if(!file)return this.record={state:'missing',workspace:cwd}
      this.file=file
      const child=launchServer(file,cwd,this.options.launch)
      const io:Stdio=new Stdio(child,this.options.rpcMs ?? 15000,row=>this.notification(io,row),err=>{
        if(this.io===io)this.disconnected(err.issue==='runtimeSignin'?'signin':'offline')
      })
      this.io=io
      const init=await io.call('initialize',{clientInfo:{name:'chatlas',title:'Chatlas',version:'1.0.0'},
        capabilities:{experimentalApi:false,requestAttestation:false,optOutNotificationMethods:[
          'item/reasoning/summaryTextDelta','item/reasoning/summaryPartAdded','item/reasoning/textDelta',
          'rawResponseItem/completed','rawResponse/completed'
        ]}})
      check(typeof init.userAgent==='string','runtimeProtocol')
      const version=init.userAgent.match(/^[\w.-]+\/(\d+\.\d+\.\d+)(?:\b|$)/)?.[1]
      check(version && typeof init.platformOs==='string' && typeof init.codexHome==='string','runtimeProtocol')
      io.initialized()
      const scope=await scopeFor(io,cwd,file)
      const data=await list(io,scope)
      check(this.io===io && !io.closed,'disconnected')
      if(!data.catalog.models.length){
        io.close()
        return this.record={state:'empty',workspace:cwd,version}
      }
      this.catalog=data
      this.record={state:'ready',version,workspace:cwd,catalog:data.catalog,primary:data.primary,discovery:randomUUID()}
    }catch(error){
      this.io?.close()
      const issue=publicIssue(error,'disconnected')
      const state=issue==='runtimeSignin'?'signin':issue==='runtimePolicy'?'blocked':
        issue==='disconnected'||issue==='runtimeTimeout'?'offline':'incompatible'
      this.record={state,workspace:cwd}
    }finally{this.connecting=false}
    return this.record
  }
  resolve(r:TurnRequest):Route{
    const {catalog,discovery}=this.record
    const binding=this.catalog?.bindings.get(r.model)
    check(this.io && !this.io.closed && this.record.state==='ready' && catalog && binding && r.runtime?.kind==='codex' &&
      r.runtime.scope===catalog.scope && r.runtime.discovery===discovery && r.profileId===catalog.profile.id && !r.agent,'runtimeUnavailable')
    const caps=catalog.capabilities![r.model]!
    return {model:r.model,modelLabel:catalog.names?.[r.model],profile:catalog.profile,capabilities:caps,efforts:caps.efforts,
      catalogAt:catalog.refreshedAt,context:0,reserve:0,overhead:256,digest:binding}
  }
  plan(input:RuntimePlan){
    const workspace=this.record.workspace
    check(workspace,'runtimeUnavailable')
    return this.history.plan(input,workspace)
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
      const scope=await scopeFor(io,cwd,this.file)
      check(scope===request.runtime!.scope,'runtimeUnavailable')
      const refreshed=await list(io,scope)
      check(refreshed.bindings.get(model)===attempt.route.digest,'runtimeUnavailable')
      check(digest(this.plan(input))===digest(preview),'changed')
      const method=preview.mode==='fresh'?'thread/start':'thread/'+preview.mode
      const options={cwd,model,modelProvider:'openai',approvalPolicy:'untrusted',approvalsReviewer:'user'}
      authorize()
      const ready=await io.call(method,{...options,...(preview.threadId && {threadId:preview.threadId}),
        ...(preview.mode==='fork' && {lastTurnId:preview.lastTurnId})})
      const {thread,sandbox,activePermissionProfile}=ready
      check(object(thread) && validId(thread.id) && thread.cwd===cwd && ready.cwd===cwd &&
        thread.modelProvider==='openai' && ready.model===model && ready.modelProvider==='openai' &&
        ready.approvalPolicy==='untrusted' && ready.approvalsReviewer==='user' &&
        Array.isArray(ready.instructionSources) && ready.instructionSources.length===0 &&
        // A legacy readOnly projection alone can still allow unrelated files.
        object(activePermissionProfile) && activePermissionProfile.id==='chatlas' && activePermissionProfile.extends==null &&
        object(sandbox) && sandbox.type==='readOnly' && sandbox.networkAccess===false,'runtimePolicy')
      const prior=this.history.verify(input,preview,thread)
      check(await scopeFor(io,cwd,this.file)===scope,'runtimeUnavailable')
      authorize()
      this.queue=queue
      const {turn}=await io.call('turn/start',{threadId:thread.id,cwd,model,
        ...(request.tuning?.effort && {effort:request.tuning.effort}),summary:'none',
        approvalPolicy:'untrusted',approvalsReviewer:'user',
        input:[{type:'text',text:preview.supplied,text_elements:[]}]})
      check(object(turn) && validId(turn.id) && turn.status==='inProgress' && turn.error===null && Array.isArray(turn.items),'runtimeProtocol')
      binding={threadId:thread.id,turnId:turn.id,conversationId:attempt.conversationId,attemptId:attempt.attemptId,
        promptId:attempt.promptId,answerId:attempt.answerId,branch:request.targetId}
      yield {kind:'thread',binding}
      const textById=new Map<string,string>(),finalized=new Set<string>()
      let body=''
      const seenRequests=new Set<string|number>()
      for(;;){
        const row=await queue.read(stopped)
        const {method,params:p}=row
        if(row.id!==undefined){
          reusable=false
          if(p.threadId!==binding.threadId || p.turnId!==binding.turnId || seenRequests.has(row.id)) {
            decline(io,row)
            throw new Fault('runtimeProtocol')
          }
          seenRequests.add(row.id)
          yield {kind:'activity',label:'Reviewing a Codex permission request'}
          const granted=await approveRead(io,row,cwd,model,stopped,this.options.approve,authorize)
          yield {kind:'activity',label:granted?'Project file read approved for this turn':'Tool request denied'}
          continue
        }
        check(p.threadId===binding.threadId,'runtimeProtocol')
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
          check(p.turn.status==='completed' && p.turn.clean && p.turn.items && body.trim() && body.isWellFormed(),'runtimeProtocol')
          authorize()
          complete=true
          if(reusable)this.history.remember(input,preview,binding,prior,body)
          else this.history.clear()
          yield {kind:'end',status:'completed',reportedModel:model}
          return
        }
        check(p.turnId===binding.turnId,'runtimeProtocol')
        if(method==='error')throw new Fault('runtimeFailed')
        if(method==='model/rerouted')throw new Fault('runtimeRerouted')
        let id:unknown,delta:unknown
        if(method==='item/agentMessage/delta'){
          id=p.itemId
          delta=p.delta
        }else if(method==='item/started'||method==='item/completed'){
          const item=p.item
          check(object(item) && validId(item.id) && typeof item.type==='string','runtimeProtocol')
          if(item.type==='agentMessage'){
            if(method==='item/started')continue
            id=item.id
            const partial=textById.get(item.id) ?? ''
            check(typeof item.text==='string' && item.text.startsWith(partial),'runtimeProtocol')
            delta=item.text.slice(partial.length)
          }else{
            reusable=false
            if(toolNames.has(item.type))yield {kind:'activity',label:method==='item/started'?'Codex tool activity':'Codex tool finished'}
            continue
          }
        }else{
          reusable=false
          yield {kind:'activity',label:'Codex tool activity'}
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
      this.running=false
      this.interrupt=undefined
      if(!complete)interrupt()
      if(!complete || interrupted || !reusable)this.history.clear()
    }
  }
}
