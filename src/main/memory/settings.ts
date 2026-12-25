import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { check, Fault, publicIssue } from '../../core/errors'
import { memoryBinding, memoryDefaults, type ActiveMemory, type ConnectionInfo,
  type ConnectionInput, type MemoryBinding, type MemoryConnection, type MemoryDefaults } from '../../core/memory'
import { unassigned } from '../../core/library'
import type { Vault } from '../credentials/vault'
import { fingerprint } from '../storage/library'
import { ownership } from '../storage/policy'
import { bindings,liveBinding,allowedSources } from '../storage/memoryScope'
import { hiddenEvidence } from '../storage/memorySync'
import { GBrainTransport, endpoint } from './gbrainTransport'
import { GBrainMemory } from './gbrain'

type Saved=MemoryConnection & {credentialRef:string|null;principal:string}
type Health=Pick<ConnectionInfo,'state'|'issue'|'capabilities'|'verifiedAt'|'serverVersion'>
function credentialKey({id,owner,endpoint,auth,clientId,sourceId,principal}:Saved){
  return fingerprint([id,owner,endpoint,auth,clientId,sourceId,principal])
}

export class MemorySettingsStore {
  private health=new Map<string,Health>()
  private temporaryRefs=new Map<string,string>()
  private closing=false
  private active=new Set<AbortController>()
  constructor(readonly db:DatabaseSync,private vault:Vault,private atomic:<T>(run:()=>T)=>T) {}
  private project(id:string) {
    check(id!==unassigned && this.db.prepare('SELECT 1 FROM projects WHERE id=?').get(id),'project')
  }
  connection(id:string) {
    const row=this.db.prepare('SELECT * FROM memory_connections WHERE id=?').get(id) as unknown as Saved|undefined
    check(row,'memoryScope')
    return row
  }
  info() {
    const all=this.db.prepare('SELECT * FROM memory_connections ORDER BY name').all() as unknown as Saved[]
    const connections:ConnectionInfo[]=all.map(({credentialRef,principal,...record})=>{
      const ref=this.temporaryRefs.get(record.id)??credentialRef
      const unlocked=!!ref && this.vault.has(ref)
      return {...record,...(unlocked?this.health.get(record.id)??{state:'untested' as const}:{state:'locked' as const})}
    })
    const rows=this.db.prepare("SELECT scope,data FROM memory_bindings WHERE scope!='workspace'").all()
    return {connections,defaults:bindings(this.db,unassigned).settings,vault:this.vault.mode,
      bindings:Object.fromEntries(rows.map(r=>[String(r.scope),memoryBinding.parse(JSON.parse(String(r.data)))]))}
  }
  activeInfo(chat:string,editor=false):ActiveMemory {
    const scope=ownership(this.db,chat)
    const {settings,rule,provider}=bindings(this.db,scope.projectId)
    const external=provider==='gbrain'
    const ids=external?allowedSources(this.db,scope.projectId,false,editor):[]
    const destinations=ids.map(id=>this.connection(id))
    const current=destinations[0]
    const online=current && this.ready(current.id)?this.health.get(current.id)?.state??'untested':'locked'
    return {provider,automatic:provider!=='disabled' && settings.automatic && scope.recall &&
      (!external||settings.query!=='manual' && (!editor||rule.hubEditors)),
      query:settings.query,destinations:destinations.map(c=>c.name+' · '+c.sourceId),
      ...(external && {online,capture:!!current && rule.capture && (!editor||rule.hubEditors),
        capabilities:current && this.health.get(current.id)?.capabilities,
        personalCapabilities:rule.personal && ids.includes(rule.personal)?this.health.get(rule.personal)?.capabilities:undefined}),
      personal:scope.personal && (!external||!!rule.personal&&ids.includes(rule.personal))}
  }
  configure(project:string|undefined,value:MemoryDefaults|MemoryBinding,permissions?:{revision:number;recall:boolean;personal:boolean}){
    const scope=project??'workspace'
    if(project){
      this.project(project)
      const rule=memoryBinding.parse(value)
      if(rule.connection)check(this.connection(rule.connection).owner===project,'memoryScope')
      if(rule.personal)check(this.connection(rule.personal).owner==='personal','memoryScope')
      check(new Set(rule.shared).size===rule.shared.length,'duplicate')
      for(const id of rule.shared){
        const owner=this.connection(id).owner
        check(owner!=='personal' && owner!==project && liveBinding(this.db,owner,id),'memoryScope')
      }
      if(rule.capture||rule.captureSummaries||rule.hubEditors||rule.provider==='gbrain')check(rule.connection,'memoryScope')
    }else memoryDefaults.parse(value)
    this.abort()
    this.atomic(()=>{
      const now=Date.now()
      if(project && permissions)check(this.db.prepare('UPDATE projects SET recall=?,personal=? WHERE id=? AND revision=?')
        .run(+permissions.recall,+permissions.personal,project,permissions.revision).changes,'changed')
      this.db.prepare(`INSERT INTO memory_bindings(scope,data,enabledAt) VALUES (?,?,?)
        ON CONFLICT(scope) DO UPDATE SET revision=revision+1,data=excluded.data,enabledAt=excluded.enabledAt`)
        .run(scope,JSON.stringify(value),now)
      this.bump(project)
    })
  }
  private bump(project?:string) {
    this.db.prepare('UPDATE projects SET revision=revision+1 WHERE ? IS NULL OR id=?').run(project??null,project??null)
  }
  private abort(){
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
    this.abort()
    for(const id of this.temporaryRefs.keys())this.clearTemporary(id)
  }
  async connect(value:ConnectionInput,secret:string,previous?:Saved,temporary=false) {
    check(!this.closing,'memoryLocked')
    if(value.owner!=='personal')this.project(value.owner)
    const url=endpoint(value.endpoint)
    check(value.auth==='bearer' ? !value.clientId : value.clientId.trim() && !/[\r\n]/.test(value.clientId),'memoryEndpoint')
    const conn:MemoryConnection={name:value.name,owner:value.owner,sourceId:value.sourceId,auth:value.auth,clientId:value.clientId,
      id:previous?.id??randomUUID(),endpoint:url.href}
    if(!previous)check(!this.db.prepare('SELECT 1 FROM memory_connections WHERE endpoint=? AND sourceId=?').get(url.href,value.sourceId),'duplicate')
    const principal=await this.session(conn,secret,()=>{},async brain=>brain.session.principal)
    check(!previous || principal===previous.principal,'memoryScope')
    check(!temporary||previous && this.vault.mode==='session','memoryLocked')
    const ref=randomUUID()
    const saved={...conn,principal,credentialRef:ref}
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
          this.db.prepare('INSERT INTO memory_connections VALUES (?,?,?,?,?,?,?,?,?)')
            .run(conn.id,conn.name,conn.endpoint,conn.sourceId,conn.owner,conn.auth,conn.clientId,ref,principal)
        }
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
  async use<T>(id:string,guard:()=>void,run:(brain:GBrainMemory,signal:AbortSignal)=>Promise<T>,signal?:AbortSignal){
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
    return this.session(record,secret.key,authorize,async(brain,signal)=>{
      check(brain.session.principal===record.principal,'memoryScope')
      return run(brain,signal)
    },signal)
  }
  private async session<T>(conn:MemoryConnection,key:string,guard:()=>void,run:(brain:GBrainMemory,signal:AbortSignal)=>Promise<T>,signal?:AbortSignal){
    const ctrl=new AbortController()
    const stop=AbortSignal.any([ctrl.signal,AbortSignal.timeout(30000),...(signal?[signal]:[])])
    const current=()=>{check(!this.closing && !stop.aborted,'memoryUnavailable');guard()}
    current()
    this.active.add(ctrl)
    const transport=new GBrainTransport(conn,current)
    let connected:Health|undefined
    try{
      await transport.open(key,stop)
      current()
      const allowed=(object:string,id:string)=>{
        if(this.db.prepare('SELECT 1 FROM memory_withdrawals WHERE connection=? AND object=? AND remoteId=?')
          .get(conn.id,object,id))return false
        if(object==='page'){
          const row=this.db.prepare(`SELECT localId,metadata FROM memory_projections WHERE connection=? AND remoteId=?
            AND kind IN ('summary','message')`).get(conn.id,id)
          if(row && hiddenEvidence(this.db,conn.id,String(row.localId),JSON.parse(String(row.metadata)).dependencies))return false
        }
        return true
      }
      const brain=new GBrainMemory(transport,allowed)
      connected={state:'ready',capabilities:brain.capabilities(),verifiedAt:Date.now(),serverVersion:transport.version}
      const data=await run(brain,stop)
      current()
      this.health.set(conn.id,{state:'ready',capabilities:brain.capabilities(),verifiedAt:Date.now(),serverVersion:transport.version})
      return data
    }catch(error){
      const issue=publicIssue(error,'memoryUnavailable')
      if(!this.closing && !ctrl.signal.aborted && ['memoryLocked','memoryUnavailable','memoryScope','memoryCapability'].includes(issue))
        this.health.set(conn.id,connected && issue==='memoryCapability'?connected:
          {state:issue==='memoryUnavailable'?'offline':'denied',issue})
      throw new Fault(issue)
    }finally{
      this.active.delete(ctrl)
      transport.close()
    }
  }
}
