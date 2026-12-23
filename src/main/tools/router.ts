import { nativeRead } from './fallback'
import { branchAnchor } from '../../core/browser'
import { publicText } from '../browser/content'
import type { Connections } from '../../core/connections'
import { isLocal,type Message,type Route,type TurnRequest } from '../../core/contracts'
import { ancestry } from '../../core/conversations'
import { invocation,type Caller,type Tool } from '../../core/tools'
import type { Ask } from '../../core/reviews'
import { check,Fault } from '../../core/errors'
import { combineServices,familyNames,nativeOffer,providerKey,resolveTools,runSettings,settingsTarget,
  type Service,type SettingsAction,type Preferences,type RoutingEngine,type RoutingPlan,type ServiceSession,type Selection } from '../../core/routing'
import type { RuntimeStatus } from '../../core/runtime'
import { digest } from '../runtime/policy'
import type { SQLiteStore } from '../storage'
import { SettingsStore } from '../storage/settings'
import { type Directory,type ServiceSpec,modelServices,publicSources,studioService } from './shared'
import { scrub,validateArgs } from './target'
import type { ToolGateway } from './gateway'

export class ToolRouter implements RoutingEngine {
  readonly settings:SettingsStore
  private readonly allowed=new Set<string>()
  private epoch=0
  constructor(readonly store:SQLiteStore,readonly connections:Connections,readonly gateway:ToolGateway,
      readonly status:()=>RuntimeStatus,readonly ask?:Ask,readonly additional:Directory=()=>[],
      readonly web?:import('./ollamaWeb').OllamaWeb,readonly browser?:import('../browser/controller').BrowserController){
    this.settings=new SettingsStore(store)
  }
  disconnect(){
    this.allowed.clear()
    this.browser?.disconnect()
    this.gateway.servers.release()
    this.epoch++
  }
  private directory(chat:string,route?:Route,accounts=this.settings.read(chat).accounts):ServiceSpec[]{
    const projectId=this.settings.project(chat)
    const available=[...this.additional(chat),...this.web?.services() ?? [],...modelServices(this.store,this.connections,accounts)]
    if(this.browser)available.push(this.browser.service())
    const caller:Caller={mode:'model',subject:'model',projectId,chat,tools:true,
      remote:!!route && !isLocal(route.profile),
      destination:route && route.profile.label+' · '+route.model+' · '+route.profile.destination}
    const connectors=this.gateway.rows('connector')
    for(const b of this.gateway.rows('binding')){
      const connector=connectors.find(c=>c.id===b.connector)
      if(!connector || !b.family)continue
      const family=b.family
      let stamp:string|undefined,expires=0
      try{
        const access=this.gateway.access(caller,b.name)
        stamp=access.stamp
        expires=access.grant.expires
      }catch{/* Listed for diagnosis only. */}
      const service:Service={id:digest(['mcp',connector.id,connector.digest,b.name,b.revision,family]),family,
        name:connector.name+' · '+b.name,destination:'MCP · '+b.resource,account:'Project connector',
        usage:(b.effect==='write'?'Separate write approval':'Connector terms')+
          (family==='browser'?' · External browser manages sign-in, isolation and control':''),
        execution:'connector',...(!stamp && {unavailable:'Review the connector, project policy and current model grant.'})}
      const validate=()=>check(stamp && this.gateway.access(caller,b.name).stamp===stamp,'toolAccess')
      available.push({service,stamp:stamp ?? '',binding:b.name,check:validate,
        ...(family==='browser' && {browser:{connector:connector.id,expires}}),
        tool:{name:family==='browser'?'chatlas_browser_'+(b.name.length>48?b.name.slice(0,39)+'_'+service.id.slice(0,8):b.name):'chatlas_'+family,
          description:familyNames[family]+' · '+b.description,inputSchema:b.inputSchema},
        invoke:async(args,{guard,attempt,operation,signal,browser})=>{
          const input=invocation.parse({name:b.name,args,operation})
          validateArgs(b,input.args)
          validate()
          const output=await this.gateway.invoke({...caller,attempt:attempt.attemptId},input,signal,guard,browser)
          if(output.status==='unknown')throw new Fault('toolUncertain')
          if(output.unavailable)throw new Fault('toolUnavailable')
          check(output.status==='success' && output.text,output.status==='failed'?'toolSchema':'toolDenied')
          validate()
          return {text:family==='browser'?publicText(output.text):output.text,
            result:{sources:family==='search'?publicSources(output.text):[]}}
        }})
    }
    // A reviewed browser can expose a separate function for each action.
    // Only the currently granted definitions for this server travel together.
    for(const connector of connectors){
      const members=available.filter(s=>s.browser?.connector===connector.id && s.stamp)
      if(!members.length)continue
      const group:Service={...members[0]!.service,id:digest(['browser',connector.id,members.map(s=>s.service.id).sort()]),
        name:connector.name+' · External browser',destination:'MCP · '+[...new Set(members.map(s=>s.service.destination.slice(6)))].join(', '),
        usage:'Actions · '+members.map(s=>s.binding).join(', ')+'. External session. Chatlas cannot guarantee tab isolation or take over. Changes require approval.'}
      for(const member of members)member.service=group
    }
    return available
  }
  services(chat:string){return [...new Map(this.directory(chat).map(s=>[s.service.id,s.service])).values()]}
  act(action:Exclude<SettingsAction,{op:'web'}>):Preferences
  act(action:SettingsAction):Preferences|Promise<Preferences>
  act(action:SettingsAction){
    if(action.op==='web'){
      check(this.web,'toolUnavailable')
      this.settings.project(action.chat)
      return this.web.configure(action).then(()=>this.applySettings(action))
    }
    return this.applySettings(action)
  }
  private applySettings(action:SettingsAction){
    const result=this.settings.change(action.op==='web'?{op:'read',chat:action.chat}:action,this.status(),this.services(action.chat))
    if(action.op==='resources')result.services=this.services(action.chat)
    if(this.web)result.web=this.web.status()
    if(action.op!=='read')this.disconnect()
    return result
  }
  private async permit(selection:Selection,spec:ServiceSpec,route:Route,project:string,args:unknown,signal:AbortSignal,guard:()=>void){
    const {service}=spec
    const serverReview=service.execution==='model' && service.family==='connectors'
    const permission=serverReview || service.execution==='server' && ['code','shell'].includes(service.family)?'ask':selection.permission
    check(permission && permission!=='disabled','toolAccess')
    const key=digest([this.epoch,project,route.profile.id,route.profile.account,route.profile.destination,
      this.store.credentialRef(route.profile.id),service.id,service.family,spec.stamp])
    guard()
    if(permission==='automatic'||permission==='session' && this.allowed.has(key))return
    check(this.ask,'consent')
    const detail=JSON.stringify(args,null,2)
    check(detail.length<=65536 && scrub(detail)===detail,'toolSchema')
    const reply=await this.ask({title:'Allow '+familyNames[service.family].toLowerCase()+'?',
      origin:service.name+' · '+service.account+'\n'+service.destination+'\n'+service.usage,
      detail:(serverReview?'The API may contact its hosted MCP server. Authorize only trusted read-only tools.\n\n':'')+'Input to send\n'+detail+'\n\nReturn the result to '+route.profile.label+' · '+route.model+
      (permission==='session'?'\nAllow this service for this project and connection until disconnect or revocation.':''),
      allow:permission==='session'?'Allow for session':'Allow once'},signal)
    guard()
    check(reply.allow,'toolDenied')
    if(permission==='session')this.allowed.add(key)
  }
  prepare(request:TurnRequest,route:Route,messages:Message[],parent:string|null):RoutingPlan{
    const {conversationId:chat,runtime,model,nodeSettings}=request
    const prefs=this.settings.read(chat)
    const project=this.settings.project(chat)
    const path=runtime && prefs.runs.length?ancestry(new Map(messages.map(m=>[m.id,m])),settingsTarget(request,parent)).map(m=>m.id):[]
    const run=runtime?runSettings(prefs.runs,runtime.scope,model,project,chat,path,nodeSettings?.run).effective:undefined
    const provider=providerKey(route.profile)
    const external=[prefs.global,prefs.providers[provider],nodeSettings?.choices].some(v=>v && Object.values(v).some(c=>c.kind==='service'))
    const entries=external?this.directory(chat,route,prefs.accounts):[]
    prefs.services=entries.map(e=>e.service)
    const status=runtime?this.status():undefined
    const resource=prefs.accounts.find(a=>a.profile.id===route.profile.id)?.value
    const offer=nativeOffer({...route,tuning:request.tuning},this.connections.supportsFunctions(route),status,run,resource)
    const routing=resolveTools(prefs,provider,offer,nodeSettings)
    if(run)routing.run=run
    if(resource){
      // A selected service may be unavailable before dispatch. Include its
      // possible fallback target in the reviewed preview, before consent.
      const needs=(family:string)=>routing.choices.some(c=>c.family===family && c.native &&
        (c.state==='native'||c.state==='unavailable'))
      const resources={
        ...(needs('connectors') && {endpoint:resource.endpoint,names:resource.names}),
        ...(needs('files') && {stores:resource.stores}),
        ...(needs('shell') && resource.skills?.length && {skills:resource.skills})}
      if(Object.keys(resources).length)routing.resources=resources
    }
    const projectPlan=offer.functions?this.gateway.model(chat,route):undefined
    const tools:Tool[]=[...projectPlan?.tools ?? []]
    const selected=new Map<string,{selection:Selection;spec:ServiceSpec}>()
    for(const selection of routing.choices){
      const local=provider==='unsloth' && selection.state==='native'
      if(!local && selection.state!=='service')continue
      const spec=local?studioService(this.connections,route,selection.family):entries.find(e=>e.service.id===selection.service?.id)
      if(local){selection.service=spec!.service;selection.permission='ask'}
      check(spec,'toolAccess')
      for(const member of spec.browser?entries.filter(s=>s.service.id===spec.service.id):[spec]){
        check(!tools.some(t=>t.name===member.tool.name),'toolAccess')
        selected.set(member.tool.name,{selection,spec:member})
        tools.push(member.tool)
      }
    }
    const desktop=Array.from(selected.values()).find(entry=>entry.spec.service.execution==='desktop')
    const browsing=desktop && this.browser?.plan(request,parent,messages)
    if(desktop && browsing){
      desktop.spec.stamp=browsing.stamp
      desktop.spec.service.account=browsing.profile?'Named browser profile':'Guest browser'
      routing.browserProfile=browsing.profile
    }
    combineServices(provider,model,routing,tools.length>0)
    const epoch=this.epoch
    const guard=()=>{
      check(this.settings.revision()===prefs.revision && (!external || epoch===this.epoch),'changed')
      if(projectPlan)this.gateway.verify(projectPlan)
      for(const {spec} of selected.values())spec.check?.()
    }
    const fingerprint=digest([tools,projectPlan?.stamps,Array.from(selected.values(),s=>s.spec.stamp),external?epoch:undefined])
    return {routing,guard,tools,fingerprint,activate:async(attempt,signal,authorize)=>{
      const checkCurrent=()=>{signal.throwIfAborted();authorize();guard()}
      const active=structuredClone(routing)
      const liveTools=[...tools]
      const activity:string[]=[]
      for(const selection of active.choices){
        if(selection.state==='disabled' && selection.reason)throw new Fault('toolUnavailable')
        if(selection.state!=='unavailable'||!selection.native||selection.source==='native')continue
        // A revoked project grant is never a reason to send data elsewhere.
        check(selection.service?.execution!=='connector' && this.ask,'toolAccess')
        checkCurrent()
        const reply=await this.ask({title:'Use native '+familyNames[selection.family].toLowerCase()+' for this turn?',
          origin:route.profile.label+' · '+(route.profile.account ?? route.profile.destination)+'\n'+route.profile.usage,
          detail:(selection.reason ?? 'The selected service is unavailable.')+'\nYour saved choice will stay unchanged.',
          allow:'Use native once'},signal)
        checkCurrent()
        check(reply.allow,'toolDenied')
        if(provider==='unsloth'){
          const spec=studioService(this.connections,route,selection.family)
          // Studio server tools must be reviewed separately at call time,
          // even after the user approves changing the service for this turn.
          selection.service=spec.service
          selection.permission='ask'
          selected.set(spec.tool.name,{selection,spec})
          liveTools.push(spec.tool)
        }
        active.native.push(selection.family)
        selection.fallback=true
        activity.push(familyNames[selection.family]+' · Native for this turn')
      }
      if(active.native.includes('connectors') && provider!=='openai'){
        check(this.ask && active.resources?.endpoint && active.resources?.names?.length,'toolAccess')
        checkCurrent()
        const reply=await this.ask({title:'Allow hosted MCP for this turn?',
          origin:route.profile.label+' · '+route.model+'\n'+active.resources.endpoint,
          detail:'The provider may send model-selected inputs to these tools without another prompt. Only allow read-only tools you trust. Use a project connector for writes.\n'+active.resources.names.join('\n'),
          allow:'Allow listed reads'},signal)
        checkCurrent()
        check(reply.allow,'toolDenied')
        activity.push('Hosted MCP · Approved reads for this turn')
      }
      const current={...attempt.route,routing:active}
      checkCurrent()
      const members=[...selected.values()].filter(entry=>entry.spec.browser)
      let connection:import('./target').BrowserConnection|undefined
      if(members.length){
        const rows=this.store.library.db.prepare('SELECT id,parentId,ordinal FROM messages WHERE conversationId=?').all(chat)
        const anchor=branchAnchor(rows as unknown as Message[],attempt.answerId)
        connection={key:digest([project,chat,anchor,route.profile.id,route.profile.account,route.profile.destination,
          this.store.credentialRef(route.profile.id),members.map(m=>m.spec.stamp)]),
          expires:Math.min(...members.map(m=>m.spec.browser!.expires)),
          check:()=>{for(const member of members)member.spec.check?.()}}
      }
      const abort=()=>{if(connection)this.gateway.servers.release(connection.key)}
      if(connection)signal.addEventListener('abort',abort,{once:true})
      const release=browsing?.bind(attempt,signal)
      const close=()=>{signal.removeEventListener('abort',abort);release?.()}
      const seen=new Set<string>()
      const browserEpoch=browsing?()=>this.browser!.epochFor(attempt):undefined
      const session:ServiceSession={route:current,tools:liveTools,activity,close,browserEpoch,send:async(name,args,operation,request)=>{
        const signalForCall=request?.signal?AbortSignal.any([signal,request.signal]):signal
        const validateCall=()=>{signalForCall.throwIfAborted();checkCurrent()}
        validateCall()
        check(!seen.has(operation) && seen.size<8 && liveTools.some(t=>t.name===name),'toolAccess')
        seen.add(operation)
        const parsed=invocation.safeParse({name,args,operation})
        check(parsed.success && Buffer.byteLength(JSON.stringify(args))<=16384,'toolSchema')
        const checkWriter=async()=>{
          if(isLocal(route.profile))await this.connections.verifyLocal(route)
          validateCall()
        }
        const entry=selected.get(name)
        if(!entry){
          await checkWriter()
          check(projectPlan && projectPlan.tools.some(t=>t.name===name),'toolAccess')
          const output=await this.gateway.invoke({...projectPlan.caller,attempt:attempt.attemptId},parsed.data,signalForCall,validateCall)
          if(output.status==='unknown')throw new Fault('toolUncertain')
          checkCurrent()
          check(output.status==='success' && output.text,'toolDenied')
          return {text:output.text,result:{activity:[name+' · Completed']}}
        }
        const {selection,spec}=entry
        const decision=active.choices.find(s=>s.family===selection.family)!
        check(!decision.fallback || selection===decision && spec.service.execution==='server','toolUnavailable')
        const invoke=async(activeSignal:AbortSignal,checkTab?:()=>void)=>{
          const verify=()=>{validateCall();checkTab?.()}
          if(!checkTab)await this.permit(selection,spec,current,project,args,activeSignal,verify)
          await checkWriter()
          verify()
          const context={guard:validateCall,signal:activeSignal,attempt,operation,
            askEach:selection.permission==='ask',browser:spec.browser?connection:undefined}
          try{return await spec.invoke(parsed.data.args,context)}
          catch(error){
            validateCall()
            check(!decision.fallback,'toolUnavailable')
            const read=await nativeRead(error,selection,current,parsed.data.args,context,this.ask,this.connections,request?.search)
            validateCall()
            decision.fallback=true
            // This definition has already failed. Do not offer it again in
            // a Direct chat continuation, even for a parallel call batch.
            const i=liveTools.findIndex(t=>t.name===name)
            if(i>=0)liveTools.splice(i,1)
            return read
          }
        }
        const outcome=spec.service.execution==='desktop' && this.browser
          ? await this.browser.protect(attempt,signalForCall,invoke,request?.browserEpoch) : await invoke(signalForCall)
        validateCall()
        check(typeof outcome.text==='string' && Buffer.byteLength(outcome.text)<=65536,'toolBudget')
        const projectData=spec.service.execution==='model' && ['files','connectors'].includes(selection.family)
        if(!decision.fallback && (spec.service.execution==='server' || projectData) && !isLocal(route.profile)){
          check(this.ask,'consent')
          const share=await this.ask({title:projectData?'Share this service result?':'Share this local result?',origin:spec.service.name+' → '+route.profile.label,
            detail:outcome.text,allow:'Share result'},signalForCall)
          validateCall()
          check(share.allow,'toolDenied')
        }
        const label=familyNames[selection.family]+' · '+(decision.fallback?'Native once after '+spec.service.name+' was unavailable':spec.service.name)
        return {text:outcome.text,result:{...outcome.result,activity:[label,...outcome.result?.activity ?? []]}}
      }}
      return session
    }}
  }
}
