import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { check, Fault, publicIssue } from '../../core/errors'
import { bindProjectSource, memoryBinding, memoryDefaults, type ActiveMemory, type ConnectionInfo,
  type ConnectionInput, type MemoryBinding, type MemoryConnection, type MemoryDefaults } from '../../core/memory'
import { personalNode,policyModel,reconcileSelection } from '../../core/memoryPolicy'
import { importBinding } from '../../core/importMemory'
import { unassigned } from '../../core/library'
import type { Vault } from '../credentials/vault'
import { fingerprint } from '../storage/library'
import { ownership } from '../storage/policy'
import { bindings,grantSources,memoryConfig } from '../storage/memoryScope'
import { hiddenEvidence,loadPayload,workspaceId,type Projection } from '../storage/memorySync'
import { ProjectProvisioning } from './provisioning'
import { GBrainTransport, endpoint } from './gbrainTransport'
import { connectionFailure, GBrainCheckError } from './gbrainCheck'
import { GBrainMemory } from './gbrain'

type Saved=MemoryConnection & {credentialRef:string|null;principal:string;readSources?:string}
type Health=Pick<ConnectionInfo,'state'|'issue'|'capabilities'|'verifiedAt'|'serverVersion'>
function credentialKey({id,owner,endpoint,auth,clientId,sourceId,principal}:Saved){
  return fingerprint([id,owner,endpoint,auth,clientId,sourceId,principal])
}

export class MemorySettingsStore {
  private health=new Map<string,Health>()
  private temporaryRefs=new Map<string,string>()
  private closing=false
  private active=new Set<AbortController>()
  readonly provisioning:ProjectProvisioning
  constructor(readonly db:DatabaseSync,private vault:Vault,private atomic:<T>(run:()=>T)=>T) {
    this.provisioning=new ProjectProvisioning(db,vault,(value,secret,guard,fromImport)=>
      this.connect(value,secret,undefined,false,false,guard,fromImport))
  }
  private project(id:string) {
    check(id!==unassigned && this.db.prepare('SELECT 1 FROM projects WHERE id=?').get(id),'project')
  }
  connection(id:string) {
    const row=this.db.prepare('SELECT * FROM memory_connections WHERE id=?').get(id) as unknown as Saved|undefined
    check(row,'memoryScope')
    return row
  }
  private stamp(){
    return fingerprint([this.db.prepare('SELECT id,revision FROM projects ORDER BY id').all(),
      this.db.prepare('SELECT scope,revision FROM memory_bindings ORDER BY scope').all(),
      this.db.prepare('SELECT id,readSources FROM memory_connections ORDER BY id').all()])
  }
  info() {
    const all=this.db.prepare('SELECT * FROM memory_connections ORDER BY name').all() as unknown as Saved[]
    const connections:ConnectionInfo[]=all.map(({credentialRef,principal,...record})=>{
      const ref=this.temporaryRefs.get(record.id)??credentialRef
      const unlocked=!!ref && this.vault.has(ref)
      return {...record,readSources:grantSources(record),...(unlocked?this.health.get(record.id)??{state:'untested' as const}:{state:'locked' as const})}
    })
    const {defaults,projects,bindings}=memoryConfig(this.db)
    const positions=Object.fromEntries(this.db.prepare('SELECT * FROM memory_layout').all().map(row=>
      [String(row.id),{x:Number(row.x),y:Number(row.y)}]))
    const pending=Object.fromEntries(this.db.prepare(`SELECT project,count(*) n FROM memory_sync_jobs
      WHERE state IN ('pending','verify','writing','failed','conflict') GROUP BY project`).all().map(r=>[String(r.project),Number(r.n)]))
    return {connections,defaults,projects,bindings,positions,pending,stamp:this.stamp(),vault:this.vault.mode,
      workspaceId:workspaceId(this.db),provisioning:this.provisioning.info()}
  }
  activeInfo(chat:string,editor=false):ActiveMemory {
    const scope=ownership(this.db,chat)
    const {settings,rule,provider,node,ids,personal}=bindings(this.db,scope.projectId,false,editor)
    const external=provider==='gbrain'
    const destinations=ids.map(id=>this.connection(id))
    const current=rule.connection && (!editor||rule.hubEditors)?this.connection(rule.connection):undefined
    const online=current && this.ready(current.id)?this.health.get(current.id)?.state??'untested':'locked'
    return {provider,automatic:node.automatic && (!external||(!editor||rule.hubEditors) && (!!node.pending||!!ids.length)),
      query:settings.query,destinations:destinations.map(c=>c.name+' · '+c.sourceId),mode:node.mode,global:node.global,
      sharing:!!settings.policy||!!node.binding.mode||!!node.binding.requested?.length||!!node.binding.excluded?.length,
      provisioning:this.provisioning.isRunning(scope.projectId),
      ...(external && {online,pending:!!node.pending,capture:!!rule.connection && rule.capture && (!editor||rule.hubEditors),
        writeDestination:current && current.name+' · '+current.sourceId,
        captureMode:node.capture,sources:destinations.map(c=>({id:c.id,name:c.name+' · '+c.sourceId,own:c.id===rule.connection,personal:c.owner==='personal'})),
        capabilities:current && this.health.get(current.id)?.capabilities,
        personalCapabilities:rule.personal && ids.includes(rule.personal)?this.health.get(rule.personal)?.capabilities:undefined}),
      personal:personal && (!external || !!rule.personal)}
  }
  private save(scope:string,value:MemoryBinding|MemoryDefaults) {
    const current=this.db.prepare('SELECT data FROM memory_bindings WHERE scope=?').get(scope)
    const captureKey=(data:MemoryBinding|MemoryDefaults)=>'connection' in data?
      [data.connection,data.provider,data.mode==='disabled',data.captureMode??data.capture,data.summaries??data.captureSummaries,data.hubEditors]:
      [data.provider,data.policy?.personal,data.policy?.capture,data.policy?.summaries,
        data.policy?.global==='disabled',data.policy?.projects==='disabled']
    const same=current&&fingerprint(captureKey(JSON.parse(String(current.data))))===fingerprint(captureKey(value))
    this.db.prepare(`INSERT INTO memory_bindings(scope,data,enabledAt) VALUES (?,?,?)
      ON CONFLICT(scope) DO UPDATE SET revision=revision+1,data=excluded.data,
        enabledAt=CASE WHEN ? THEN enabledAt ELSE excluded.enabledAt END`)
      .run(scope,JSON.stringify(value),Date.now(),+!!same)
  }
  configure(project:string|undefined,value:MemoryDefaults|MemoryBinding,permissions?:{revision:number;recall:boolean;personal:boolean},
    stamp?:string,editGlobalSelection=false){
    if(stamp)check(stamp===this.stamp(),'changed')
    const existing=memoryConfig(this.db)
    const valid=new Set(existing.projects.map(p=>p.id))
    if(project){
      check(valid.has(project),'project')
      const rule=memoryBinding.parse(value)
      const old=existing.bindings[project]
      if(existing.defaults.policy)check((!rule.personal || rule.personal===old?.personal) &&
        rule.shared.every(id=>old?.shared.includes(id)),'memoryScope')
      if(project===unassigned)check(!rule.connection && !rule.personal && rule.provider==='inherit' && !rule.hubEditors,'memoryScope')
      if(rule.connection)check(this.connection(rule.connection).owner===project,'memoryScope')
      if(rule.personal)check(this.connection(rule.personal).owner==='personal','memoryScope')
      for(const id of rule.shared){
        const owner=this.connection(id).owner
        check(owner!=='personal' && owner!==project && (old?.shared.includes(id)||existing.bindings[owner]?.connection===id),'memoryScope')
      }
      for(const list of [rule.selected,rule.requested,rule.excluded,rule.granted,rule.visibility?.selected]){
        check(!list||list.every(id=>valid.has(id)),'project')
      }
      if(rule.hubEditors)check(rule.connection,'memoryScope')
      value=rule
    }else{
      value=memoryDefaults.parse(value)
      const policy=value.policy
      if(policy){
        if(policy.personal)check(this.connection(policy.personal).owner==='personal','memoryScope')
        if(policy.server)this.connection(policy.server)
        if(policy.server&&policy.personal)check(this.connection(policy.server).endpoint===this.connection(policy.personal).endpoint,'memoryScope')
        check([...policy.globalSources,...policy.projectSources].every(id=>valid.has(id)),'project')
        policy.members=policy.future?[]:existing.defaults.policy?.future===false?
          existing.defaults.policy.members.filter(id=>valid.has(id)):[...valid]
      }
    }
    this.abort()
    this.atomic(()=>{
      if(editGlobalSelection){
        check('policy' in value && value.policy?.global==='custom','memoryScope')
        const reader=existing.bindings[unassigned]
        if(reader)this.save(unassigned,reconcileSelection(value.policy.globalSources,reader))
      }
      if(project && permissions)check(this.db.prepare('UPDATE projects SET recall=?,personal=? WHERE id=? AND revision=?')
        .run(+permissions.recall,+permissions.personal,project,permissions.revision).changes,'changed')
      this.save(project??'workspace',value)
      this.bump()
    })
  }
  async link(action:Extract<import('../../core/memory').MemoryAdmin,{op:'link'}>) {
    const {from,to,both,enabled,stamp}=action
    const guard=()=>check(this.stamp()===stamp,'changed')
    guard()
    const config=memoryConfig(this.db),model=policyModel(config)
    check(model.nodes.has(from) && model.nodes.has(to) && (from!==to||from===unassigned) &&
      (!both || from!==unassigned && to!==unassigned),'memoryScope')
    const changes=new Map<string,MemoryBinding>()
    const verify=new Set<string>()
    const edit=(id:string)=>changes.get(id)??model.nodes.get(id)!.binding
    function set(list:string[]|undefined,id:string,add:boolean){
      return [...(list??[]).filter(v=>v!==id),...(add?[id]:[])]
    }
    const change=(a:string,b:string)=>{
      const d=model.decide(a,b),reader=edit(a)
      check(!d.mandatory && (!enabled || !d.blocked),'memoryScope')
      if(enabled && d.connection)for(const id of [model.nodes.get(a)!.primary,d.connection]){
        check(id && this.ready(id),'memoryLocked')
        verify.add(id)
      }
      changes.set(a,{...reader,requested:set(reader.requested,b,enabled),excluded:set(reader.excluded,b,!enabled)})
      const owner=edit(b)
      if(enabled && !d.permitted || !enabled && owner.granted?.includes(a))
        changes.set(b,{...owner,granted:set(owner.granted,a,enabled)})
    }
    change(from,to)
    if(both)change(to,from)
    // Dragging a relationship cannot substitute for either server grant.
    // This validates metadata only. No query or indexing request is made.
    for(const id of verify)await this.use(id,guard,async()=>{})
    guard()
    this.abort()
    this.atomic(()=>{
      for(const [id,rule] of changes)this.save(id,memoryBinding.parse(rule))
      this.bump()
    })
  }
  layout(positions:Record<string,{x:number;y:number}>,reset:boolean){
    const ids=new Set(this.db.prepare('SELECT id FROM projects').all().map(r=>String(r.id)))
    ids.add(personalNode)
    this.atomic(()=>{
      if(reset)this.db.exec('DELETE FROM memory_layout')
      const put=this.db.prepare('INSERT OR REPLACE INTO memory_layout VALUES (?,?,?)')
      for(const [id,pos] of Object.entries(positions)){check(ids.has(id),'project');put.run(id,pos.x,pos.y)}
    })
  }
  private bump(project?:string) {
    this.db.prepare('UPDATE projects SET revision=revision+1 WHERE ? IS NULL OR id=?').run(project??null,project??null)
  }
  private abort(){
    this.provisioning.interrupt()
    for(const ctrl of this.active)ctrl.abort()
    this.active.clear()
  }
  private clearTemporary(id:string){
    const ref=this.temporaryRefs.get(id)
    this.temporaryRefs.delete(id)
    if(ref)this.vault.remove(ref)
  }
  close(){
    this.closing=true
    this.provisioning.close()
    this.abort()
    for(const id of this.temporaryRefs.keys())this.clearTemporary(id)
  }
  async connect(value:ConnectionInput,secret:string,previous?:Saved,temporary=false,multi=false,assign?:()=>void,fromImport=false) {
    check(!this.closing,'memoryLocked')
    if(!previous && value.owner!=='personal')this.project(value.owner)
    const url=endpoint(value.endpoint)
    if(value.auth==='oauth')check(value.clientId.trim() && !/[\r\n]/.test(value.clientId),'gbrainClientId')
    else check(!value.clientId,'memorySettingsInput')
    const conn:MemoryConnection={name:value.name,owner:value.owner,sourceId:value.sourceId,auth:value.auth,clientId:value.clientId,
      id:previous?.id??randomUUID(),endpoint:url.href}
    if(!previous)check(!this.db.prepare('SELECT 1 FROM memory_connections WHERE endpoint=? AND sourceId=?').get(url.href,value.sourceId),'duplicate')
    const {principal,readSources,grant}=await this.session(conn,secret,assign??(()=>{}),async brain=>{
      if(assign)check(brain.session.who.write_source===conn.sourceId &&
        brain.capabilities().synchronization==='enabled','memoryScope')
      return {principal:brain.session.principal,grant:brain.session.grant,readSources:JSON.stringify(brain.session.who.read_sources)}
    },undefined,
      previous?grantSources(previous):multi?true:[conn.sourceId])
    check(!previous || principal===previous.principal,'memoryScope')
    check(!temporary||previous && this.vault.mode==='session','memoryLocked')
    const ref=randomUUID()
    const saved={...conn,principal,credentialRef:ref,readSources}
    await this.vault.put(ref,{kind:'memory',profileId:conn.id,binding:credentialKey(saved),key:secret})
    try{
      check(!this.closing,'memoryLocked')
      if(temporary){
        check(this.connection(conn.id).credentialRef===previous?.credentialRef,'changed')
        this.clearTemporary(conn.id)
        this.temporaryRefs.set(conn.id,ref)
        return
      }
      this.atomic(()=>{
        if(previous){
          check(this.connection(conn.id).credentialRef===previous.credentialRef,'changed')
          this.db.prepare('UPDATE memory_connections SET credentialRef=? WHERE id=?').run(ref,conn.id)
        }else{
          assign?.()
          if(conn.owner!=='personal')this.project(conn.owner)
          check(!this.db.prepare('SELECT 1 FROM memory_connections WHERE endpoint=? AND sourceId=?').get(conn.endpoint,conn.sourceId),'duplicate')
          this.db.prepare('INSERT INTO memory_connections VALUES (?,?,?,?,?,?,?,?,?,?)')
            .run(conn.id,conn.name,conn.endpoint,conn.sourceId,conn.owner,conn.auth,conn.clientId,ref,principal,readSources)
          if(assign){
            const config=memoryConfig(this.db),old=config.bindings[conn.owner]
            this.save(conn.owner,fromImport?importBinding(old,conn.id,policyModel(config).nodes.get(conn.owner)?.mode==='isolated'):
              bindProjectSource(old,conn.id))
          }
        }
        this.db.prepare('INSERT OR REPLACE INTO memory_move_grants VALUES (?,?)').run(conn.id,grant)
        this.bump()
      })
    }catch(error){this.vault.remove(ref);throw error}
    this.clearTemporary(conn.id)
    if(previous?.credentialRef)this.vault.remove(previous.credentialRef)
  }
  async unlock(id:string,secret:string,temporary=false) {
    const record=this.connection(id)
    return this.connect(record,secret,record,temporary)
  }
  lock(id:string){
    const current=this.connection(id)
    this.abort()
    this.clearTemporary(id)
    this.health.delete(id)
    this.atomic(()=>{
      this.db.prepare('UPDATE memory_connections SET credentialRef=NULL WHERE id=?').run(id)
      this.bump()
    })
    if(current.credentialRef)this.vault.remove(current.credentialRef)
  }
  remove(id:string) {
    const current=this.connection(id)
    check(!this.db.prepare(`SELECT 1 FROM memory_bindings b,json_tree(b.data) t WHERE t.value=?
      UNION ALL SELECT 1 FROM memory_sync_jobs WHERE connection=?
      UNION ALL SELECT 1 FROM memory_sync_runs WHERE connection=?
      UNION ALL SELECT 1 FROM memory_withdrawals WHERE connection=?
      UNION ALL SELECT 1 FROM memory_projections WHERE connection=?`).get(id,id,id,id,id),'memoryConflict')
    this.abort()
    this.health.delete(id)
    this.db.prepare('DELETE FROM memory_connections WHERE id=?').run(id)
    this.clearTemporary(id)
    if(current.credentialRef)this.vault.remove(current.credentialRef)
  }
  ready(id:string) {
    const ref=this.temporaryRefs.get(id)??this.connection(id).credentialRef
    return !!ref && this.vault.has(ref)
  }
  availability(id:string){
    return this.ready(id)?this.health.get(id)?.state??'untested':'locked'
  }
  checked(id:string){
    const health=this.health.get(id)
    return health?.state==='ready'?{capabilities:health.capabilities,version:health.serverVersion}:{}
  }
  usable(id:string){
    return !['locked','offline','denied'].includes(this.availability(id))
  }
  private async credentials(id:string,guard:()=>void){
    const record=this.connection(id)
    guard()
    const ref=this.temporaryRefs.get(id)??record.credentialRef
    check(!this.closing && ref,'memoryLocked')
    const secret=await this.vault.get(ref).catch(()=>undefined)
    check(secret?.kind==='memory' && secret.profileId===id && secret.binding===credentialKey(record),'memoryLocked')
    const authorize=()=>{
      check((this.temporaryRefs.get(id)??this.connection(id).credentialRef)===ref,'memoryLocked')
      guard()
    }
    return {record,secret,authorize}
  }
  // A full map can take hundreds of short reads. Keep a checked transport
  // across adjacent batches so each one doesn't mint a new OAuth token.
  async openMapReader(id:string,guard:()=>void){
    const {record,secret,authorize}=await this.credentials(id,guard)
    const ctrl=new AbortController()
    const current=()=>{check(!this.closing&&!ctrl.signal.aborted,'memoryUnavailable');authorize()}
    current()
    const transport=new GBrainTransport(record,current,grantSources(record))
    this.active.add(ctrl)
    ctrl.signal.addEventListener('abort',()=>{
      this.active.delete(ctrl)
      transport.close()
    },{once:true})
    try{
      await transport.open(secret.key,AbortSignal.any([ctrl.signal,AbortSignal.timeout(30000)]))
      current()
      check(transport.principal===record.principal,'memoryScope')
      const brain=new GBrainMemory(transport)
      const capabilities=brain.capabilities(),version=transport.version
      this.health.set(id,{state:'ready',capabilities,verifiedAt:Date.now(),serverVersion:version})
      const info={version,capabilities,askUnavailable:brain.askUnavailable(),items:[],matches:[]}
      return {transport,info,signal:ctrl.signal,close:()=>ctrl.abort()}
    }catch(error){
      ctrl.abort()
      throw connectionFailure(error,record.auth)
    }
  }
  async use<T>(id:string,guard:()=>void,run:(brain:GBrainMemory,signal:AbortSignal)=>Promise<T>,signal?:AbortSignal){
    const {record,secret,authorize}=await this.credentials(id,guard)
    return this.session(record,secret.key,authorize,async(brain,signal)=>{
      check(brain.session.principal===record.principal,'memoryScope')
      return run(brain,signal)
    },signal,grantSources(record))
  }
  private async session<T>(conn:MemoryConnection,key:string,guard:()=>void,run:(brain:GBrainMemory,signal:AbortSignal)=>Promise<T>,signal?:AbortSignal,approved?:string[]|true){
    const ctrl=new AbortController()
    const stop=AbortSignal.any([ctrl.signal,AbortSignal.timeout(30000),...(signal?[signal]:[])])
    const current=()=>{check(!this.closing && !stop.aborted,'memoryUnavailable');guard()}
    current()
    this.active.add(ctrl)
    const transport=new GBrainTransport(conn,current,approved)
    let connected:Health|undefined
    try{
      await transport.open(key,stop)
      current()
      const allowed=(object:string,id:string)=>{
        if(this.db.prepare('SELECT 1 FROM memory_withdrawals WHERE connection=? AND object=? AND remoteId=?')
          .get(conn.id,object,id))return false
        if(this.db.prepare(`SELECT 1 FROM memory_projections WHERE connection=? AND remoteId=?
          AND (kind IN ('message','summary'))=? AND state IN ('moving','relocated')`)
          .get(conn.id,id,+(object==='page')))return false
        if(object==='page'){
          const row=this.db.prepare(`SELECT localId,metadata FROM memory_projections WHERE connection=? AND remoteId=?
            AND kind IN ('summary','message')`).get(conn.id,id)
          if(row && hiddenEvidence(this.db,conn.id,String(row.localId),JSON.parse(String(row.metadata)).dependencies))return false
        }
        return true
      }
      const brain=new GBrainMemory(transport,allowed,slug=>{
        // GBrain windows large bodies. For a Chatlas-owned projection use
        // the exact local bytes only after get_page confirms its revision.
        if(!slug.startsWith('chatlas/'))return
        const row=this.db.prepare(`SELECT * FROM memory_projections WHERE connection=? AND remoteId=?
          AND kind IN ('message','summary') AND owned=1 AND state='active'`).get(conn.id,slug) as unknown as Projection|undefined
        if(!row||row.kind!=='message'&&row.kind!=='summary')return
        const payload=loadPayload(this.db,{...row,kind:row.kind},JSON.parse(row.metadata))
        if(payload?.hash===row.hash && payload.mutation.op==='page' && Buffer.byteLength(payload.mutation.content)>240*1024)
          return {revision:row.revision,content:payload.mutation.content}
      })
      connected={state:'ready',capabilities:brain.capabilities(),verifiedAt:Date.now(),serverVersion:transport.version}
      const data=await run(brain,stop)
      current()
      this.health.set(conn.id,{state:'ready',capabilities:brain.capabilities(),verifiedAt:Date.now(),serverVersion:transport.version})
      return data
    }catch(error){
      const issue=publicIssue(error,'memoryUnavailable')
      const failure=connected?new Fault(issue):connectionFailure(error,conn.auth)
      if(!this.closing && !ctrl.signal.aborted && ['memoryLocked','memoryUnavailable','memoryScope','memoryCapability'].includes(issue))
        this.health.set(conn.id,connected && issue==='memoryCapability'?connected:
          {state:issue==='memoryUnavailable'?'offline':'denied',issue:failure instanceof GBrainCheckError?failure.diagnostic:issue})
      throw failure
    }finally{
      this.active.delete(ctrl)
      transport.close()
    }
  }
}
