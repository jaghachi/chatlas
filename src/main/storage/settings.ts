import { hostedInput,hostedSettings,resources,selectedResources,supportsResources,validateResources,validHostedInput,
  type HostedKind,type HostedSettings,type ResourceAccount,type Resources } from '../../core/hosted'
import type { SQLiteStore } from '.'
import { check } from '../../core/errors'
import { emptyPreferences,providers,runOverrides,settingsAction,toolChoices,type ProviderKey,type RunPreference,type Service,type SettingsAction } from '../../core/routing'
import type { RuntimeStatus } from '../../core/runtime'
import { digest } from '../runtime/policy'

function loadHosted(account:ResourceAccount,stored:unknown){
  const parsed=hostedSettings.safeParse(stored)
  if(parsed.success){
    const value=selectedResources(parsed.data)
    if(value && parsed.data.connections.every(c=>validHostedInput(account.profile,c)) && validateResources(account.profile,value))
      Object.assign(account,parsed.data,{value})
    return
  }
  // Earlier versions stored just the active destinations. Keep each one
  // selected under the same credential scope until the owner changes it.
  const legacy=resources.safeParse(stored)
  if(!legacy.success||!validateResources(account.profile,legacy.data))return
  const {stores,skills,endpoint,names}=legacy.data
  const add=(kind:HostedKind,name:string,value:Resources)=>{
    const id=digest([account.scope,kind,value])
    account.connections.push({id,kind,name,value})
    account.selected[kind]=id
  }
  if(stores?.length)add('files','Existing file stores',{stores})
  if(skills?.length)add('shell','Existing shell skills',{skills})
  if(endpoint)add('connectors','Existing MCP server',{endpoint,names})
  account.value=legacy.data
}

function changeHosted(account:ResourceAccount,action:Extract<SettingsAction,{op:'resources'|'saveResource'|'removeResource'}>):HostedSettings{
  const {connections,selected}=account
  if(action.op==='resources'){
    const value=selectedResources({connections,selected:action.selected})
    check(value && validateResources(account.profile,value),'invalid')
    return {connections,selected:action.selected}
  }
  const previous=connections.find(c=>c.id===action.id)
  if(action.id)check(previous,'changed')
  if(action.op==='removeResource'){
    check(previous && selected[previous.kind]!==previous.id,'toolAccess')
    return {connections:connections.filter(c=>c.id!==action.id),selected}
  }
  const input=hostedInput.parse(action.connection)
  check(validHostedInput(account.profile,input) && (!previous||previous.kind===input.kind),'invalid')
  check(!connections.some(c=>c.kind===input.kind && c.id!==action.id && c.name.toLowerCase()===input.name.toLowerCase()),'duplicateLabel')
  const id=digest([account.scope,input.kind,input.value])
  check(!connections.some(c=>c.id===id && c.id!==action.id),'duplicate')
  // Never redirect a selected service by editing its destination in place.
  if(previous && selected[previous.kind]===previous.id)check(id===previous.id,'toolAccess')
  return {connections:[...connections.filter(c=>c.id!==action.id),{...input,id}],selected}
}

export class SettingsStore {
  constructor(private readonly store:SQLiteStore){}
  private get db(){return this.store.library.db}
  revision(){return Number(this.db.prepare('SELECT revision FROM tool_revision WHERE singleton=1').get()!.revision)}
  project(chat:string){
    const id=this.db.prepare('SELECT projectId FROM conversations WHERE id=?').get(chat)?.projectId
    check(typeof id==='string','history')
    return id
  }
  read(chat:string,services:Service[]=[]){
    const data=emptyPreferences()
    data.revision=this.revision()
    data.services=services
    const project=this.project(chat)
    const accounts=new Map<string,ResourceAccount>()
    for(const profile of this.store.profiles().filter(supportsResources)){
      const scope=this.store.catalogScope(profile)
      if(scope)accounts.set(scope,{profile,scope,value:{},connections:[],selected:{}})
    }
    data.accounts=[...accounts.values()]
    for(const row of this.db.prepare('SELECT owner,choices FROM service_rules').all()){
      if(typeof row.owner==='string' && row.owner.startsWith('resources/')){
        const account=accounts.get(row.owner.slice('resources/'.length))
        if(account)loadHosted(account,JSON.parse(String(row.choices)))
        continue
      }
      if(row.owner!=='*' && !Object.hasOwn(providers,String(row.owner)))continue
      const value=toolChoices.parse(JSON.parse(String(row.choices)))
      if(row.owner==='*')data.global=value
      else if(Object.hasOwn(providers,String(row.owner)))data.providers[row.owner as ProviderKey]=value
    }
    for(const row of this.db.prepare('SELECT * FROM run_preferences WHERE project=? AND (chat IS NULL OR chat=?)').all(project,chat)){
      const {scope,owner,model,branch,settings}=row
      data.runs.push({scope:scope as RunPreference['scope'],owner:String(owner),model:String(model),project,
        ...(row.chat && {chat}),...(branch && {branch:String(branch)}),value:runOverrides.parse(JSON.parse(String(settings)))})
    }
    return data
  }
  change(action:SettingsAction,runtime:RuntimeStatus,services:Service[]){
    check(settingsAction.safeParse(action).success,'invalid')
    check(action.op!=='web','invalid')
    if(action.op==='read')return this.read(action.chat,services)
    this.store.atomic(db=>{
      check(action.op==='revoke' || this.revision()===action.revision,'changed')
      const project=this.project(action.chat)
      if(action.op==='resources' || action.op==='saveResource' || action.op==='removeResource'){
        const account=this.read(action.chat).accounts.find(a=>a.scope===action.scope)
        check(account,'changed')
        const settings=changeHosted(account,action)
        const owner='resources/'+action.scope
        if(settings.connections.length)
          db.prepare('INSERT OR REPLACE INTO service_rules VALUES (?,?)').run(owner,JSON.stringify(settings))
        else db.prepare('DELETE FROM service_rules WHERE owner=?').run(owner)
      }
      if(action.op==='tools'){
        const previous=this.read(action.chat)
        const before=action.provider?previous.providers[action.provider]:previous.global
        for(const [family,choice] of Object.entries(action.choices)){
          if(choice.kind!=='service')continue
          const old=before?.[family as keyof typeof action.choices]
          check((old?.kind==='service' && old.id===choice.id) ||
            services.some(v=>v.family===family && v.id===choice.id && !v.unavailable),'toolAccess')
        }
        db.prepare('INSERT OR REPLACE INTO service_rules VALUES (?,?)').run(action.provider ?? '*',JSON.stringify(action.choices))
      }
      if(action.op==='codex'){
        const {scope,branch,owner,model,value}=action
        const chat=scope==='project'?null:action.chat
        check(project===action.project && runtime.state==='ready' && runtime.catalog?.scope===owner &&
          runtime.catalog.models.includes(model),'runtimeUnavailable')
        check(!value.effort || runtime.catalog.capabilities?.[model]?.efforts?.includes(value.effort),'tuning')
        check(scope==='branch'?branch && db.prepare('SELECT 1 FROM messages WHERE conversationId=? AND id=?').get(action.chat,branch):!branch,'history')
        // Policy belongs to this project/folder pair. Only model-specific
        // controls such as reasoning levels and planning limits follow a model.
        const {context,effort,...policy}=value
        const save=(target:string,settings:typeof value)=>{
          const id=digest([project,owner,target,scope,chat,branch])
          if(Object.values(settings).some(v=>v!==undefined))
            db.prepare('INSERT OR REPLACE INTO run_preferences VALUES(?,?,?,?,?,?,?,?)')
              .run(id,project,chat,branch ?? null,owner,target,scope,JSON.stringify(settings))
          else db.prepare('DELETE FROM run_preferences WHERE id=?').run(id)
        }
        save('',policy)
        save(model,{effort,context})
      }
      db.exec('UPDATE tool_revision SET revision=revision+1')
    })
    return this.read(action.chat,services)
  }
}
