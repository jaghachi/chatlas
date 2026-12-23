import { resources,supportsResources,validateResources,type ResourceAccount } from '../../core/hosted'
import type { SQLiteStore } from '.'
import { check } from '../../core/errors'
import { emptyPreferences,providers,runOverrides,settingsAction,toolChoices,type ProviderKey,type RunPreference,type Service,type SettingsAction } from '../../core/routing'
import type { RuntimeStatus } from '../../core/runtime'
import { digest } from '../runtime/policy'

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
      if(scope)accounts.set(scope,{profile,scope,value:{}})
    }
    data.accounts=[...accounts.values()]
    for(const row of this.db.prepare('SELECT owner,choices FROM service_rules').all()){
      if(typeof row.owner==='string' && row.owner.startsWith('resources/')){
        const account=accounts.get(row.owner.slice('resources/'.length))
        const parsed=resources.safeParse(JSON.parse(String(row.choices)))
        if(account && parsed.success && validateResources(account.profile,parsed.data))account.value=parsed.data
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
      if(action.op==='resources'){
        const account=this.read(action.chat).accounts.find(a=>a.scope===action.scope)
        check(account && validateResources(account.profile,action.value),'invalid')
        const owner='resources/'+action.scope
        if(action.value.stores?.length || action.value.endpoint || action.value.skills?.length)
          db.prepare('INSERT OR REPLACE INTO service_rules VALUES (?,?)').run(owner,JSON.stringify(action.value))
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
