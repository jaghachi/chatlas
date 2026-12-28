import {randomUUID} from 'node:crypto'
import {setImmediate as idle} from 'node:timers/promises'
import type {DatabaseSync} from 'node:sqlite'
import type {Issue} from '../../core/contracts'
import {check,publicIssue} from '../../core/errors'
import type {ProvisionApproval} from '../../core/archives'
import {importBinding,importDestinations,importMemoryAction,type importTargets,type ImportMemoryAction,type ImportReview} from '../../core/importMemory'
import {policyModel} from '../../core/memoryPolicy'
import {fingerprint} from '../storage/library'
import {importChats,importOperation,importProjects,missingReview} from '../storage/importScope'
import {eligibleImport,emptyDestination,importPath,syncRuns,type HistoryMigration} from './migration'
import type {MemorySettingsStore} from './settings'

type Config=ReturnType<MemorySettingsStore['info']>
type Grant={profile:string;permissions:Map<string,string>}
type Activity=NonNullable<ImportReview['activity']>
type Draft={review:string;stamp:string;expires:number;paths:Map<string,string>;dirty:boolean;ids:string[]}
function permission(config:Config,project:string){
  const p=config.projects.find(p=>p.id===project)
  return fingerprint([config.workspaceId,project,!!p?.recall,!!p?.personal,config.defaults,config.bindings[project]])
}
function profile(config:Config){
  const p=config.provisioning
  return p?.active&&p.unlocked?p.id:undefined
}

// The owner keeps only transient, unapproved work here. The local operation,
// exact membership and completed assignments outlive this instance.
export class ImportMemory {
  private activity=new Map<string,Activity>()
  private setups=new Map<string,NonNullable<ImportReview['setup']>>()
  private choices=new Map<string,Map<string,string>>()
  private drafts=new Map<string,Draft>()
  private errors=new Map<string,Issue>()
  private preparing?:{operation:string;controller:AbortController}
  private provisioning=new Map<string,AbortController>()
  private closed=false
  onAssignment?:()=>void
  constructor(private db:DatabaseSync,private settings:MemorySettingsStore,private history:HistoryMigration,
    private invalidate:()=>void){
    // Approval requires a live review. Retain every job already authorized.
    db.exec("DELETE FROM memory_sync_runs WHERE state='preview' AND json_extract(summary,'$.importId') IS NOT NULL")
  }
  close(){
    this.closed=true
    this.preparing?.controller.abort()
    for(const c of this.provisioning.values())c.abort()
    this.activity.clear();this.setups.clear();this.choices.clear();this.drafts.clear()
  }

  authorize(targets:ReturnType<typeof importTargets>,approval:ProvisionApproval):Grant|undefined{
    const config=this.settings.info()
    if(!approval.confirmed||approval.stamp!==config.stamp||profile(config)!==approval.profile)return
    return {profile:approval.profile,permissions:new Map(importDestinations(config,targets)
      .filter(d=>d.status==='missing').map(d=>[d.project,permission(config,d.project)]))}
  }
  private status(operation:string,offset=0):ImportReview{
    const {progress,options,provisioned,issues}=importOperation(this.db,operation)
    const config=this.settings.info(),groups=importProjects(this.db,operation)
    const byProject=new Map(groups.map(g=>[g.project,g]))
    const targets=groups.map(g=>({projectId:g.project,name:''}))
    const destinations=importDestinations(config,targets).map(d=>{
      const group=byProject.get(d.project)!
      const issue=issues[d.project]
      return {...d,chats:group.chats,members:group.members,issue:d.source&&issue?.startsWith('provision')?undefined:issue,
        example:group.example??undefined,active:group.active,
        provisioned:!!d.source&&provisioned[d.project]===d.source.id}
    })
    const draft=this.drafts.get(operation),choices=this.choices.get(operation)
    const stamp=fingerprint([config.stamp,profile(config),operation,groups])
    const activity=this.activity.get(operation)
    const setup=this.setups.get(operation)
    const scan=activity?.phase==='preparing'&&this.history.progress
    const runs=syncRuns(this.db,operation).filter(r=>r.state!=='preview'||draft?.review===r.summary.review)
    const changed=runs.some(r=>r.state==='preview'&&r.summary.messages&&
      (r.counts.preview!==r.summary.messages||!this.settings.usable(r.connection)))
    return {progress,options,activity:activity&&{...activity,...(scan&&{scanned:scan.scanned})},
      destinations,profile:profile(config),stamp,issue:this.errors.get(operation),setup:setup&&{...setup},
      runs:runs.map(r=>({...r,target:config.connections.find(c=>c.id===r.connection)?.sourceId})),
      draft:draft&&{review:draft.review,expires:draft.expires,total:draft.paths.size,
        needed:[...draft.paths.keys()].filter(chat=>!choices?.has(chat)).length,
        stale:changed||draft.dirty||stamp!==draft.stamp||Date.now()>=draft.expires,
        paths:[...draft.paths].slice(offset,offset+10).map(([chat,project])=>({chat,project,chosen:choices?.get(chat)}))}}
  }
  async handle(action:ImportMemoryAction):Promise<ImportReview|null>{
    check(!this.closed&&importMemoryAction.safeParse(action).success)
    if(action.op==='missing'){
      check(!this.preparing&&!this.history.progress,'busy')
      const previous=this.db.prepare(`SELECT id FROM import_operations o WHERE state='review'
        AND json_extract(memoryOptions,'$.catchUp') AND NOT EXISTS(
          SELECT 1 FROM memory_sync_runs r WHERE json_extract(r.summary,'$.importId')=o.id AND r.state!='preview')
        ORDER BY updatedAt DESC LIMIT 1`).get()
      const reuse=previous?String(previous.id):undefined
      if(reuse){
        check(!this.activity.has(reuse),'busy')
        this.clearDraft(reuse)
        this.choices.delete(reuse)
      }
      const operation=missingReview(this.db,reuse)
      void this.prepare(this.status(operation))
      return this.status(operation)
    }
    if(action.op==='status'){
      const row=action.operation?this.db.prepare("SELECT id FROM import_operations WHERE state='review' AND id=?").get(action.operation):
        this.db.prepare("SELECT id FROM import_operations WHERE state='review' ORDER BY updatedAt DESC,rowid DESC LIMIT 1").get()
      return row?this.status(String(row.id),action.offset):null
    }
    const {operation}=action
    const state=this.status(operation)
    if(action.op==='stop'){
      const controller=this.preparing?.operation===operation?this.preparing.controller:this.provisioning.get(operation)
      check(controller,'changed')
      controller.abort()
      return state
    }
    if(action.op==='control'){
      const run=state.runs.find(r=>r.id===action.run&&r.state!=='preview')
      check(run,'changed')
      if(action.action==='retry'||action.action==='resume')check(this.settings.ready(run.connection),'memoryLocked')
      this.history.changeRuns([run.id],action.action)
      return this.status(operation)
    }
    check(!state.activity,'busy')
    if(action.op==='finish'){
      check(!state.runs.some(r=>r.state==='running'||r.state==='paused'||r.counts.verify||r.counts.writing),'busy')
      this.clearDraft(operation)
      this.errors.delete(operation)
      this.setups.delete(operation)
      this.choices.delete(operation)
      this.db.prepare("UPDATE import_operations SET state='closed',memoryOptions=NULL,updatedAt=? WHERE id=?")
        .run(Date.now(),operation)
      return null
    }
    if(action.op==='choose'){
      const draft=this.drafts.get(operation)
      const {chat,tip}=action
      const project=draft?.paths.get(chat)
      check(draft&&draft.review===action.review&&project&&draft.stamp===state.stamp,'changed')
      const entry=importPath(this.db,operation,project,chat,state.options,tip??undefined)
      check(entry&&!entry.main&&entry.members.size&&(!tip||entry.path.size),'restricted')
      const choices=this.choices.get(operation)!
      if(tip)choices.set(chat,tip)
      else choices.delete(chat)
      draft.dirty=true
      return this.status(operation)
    }
    check(action.stamp===state.stamp,'changed')
    if(action.op==='prepare'){
      check(!this.preparing&&!this.history.progress,'busy')
      void this.prepare(state)
      return this.status(operation)
    }
    if(action.op==='start'){
      const draft=this.drafts.get(operation)
      check(draft&&draft.review===action.review&&!state.draft?.stale&&draft.ids.length,'changed')
      check(draft.ids.every(id=>state.runs.some(r=>r.id===id&&r.state==='preview'&&r.counts.preview===r.summary.messages&&
        this.settings.usable(r.connection))),'changed')
      const omissions=state.destinations.filter(d=>!d.source||d.issue).map(d=>({
        project:d.project,reason:d.issue?'Source check failed':d.reason??(
          d.status==='native'?'Native storage':d.status==='disabled'?'Memory disabled':
          d.global?'Personal needs setup':'Needs source setup')
      }))
      const empty=state.runs.filter(r=>r.state==='preview'&&!r.summary.messages).map(emptyDestination)
      try{this.history.changeRuns(draft.ids,'start',{operation,review:action.review,omissions:[...omissions,...empty]})}
      catch(e){draft.dirty=true;throw e}
      this.clearDraft(operation)
      return this.status(operation)
    }
    const config=this.settings.info()
    if(action.op==='provision'){
      check(action.profile===state.profile,'changed')
      const permissions=new Map(state.destinations.filter(d=>d.status==='missing'&&(!action.project||d.project===action.project))
        .map(d=>[d.project,permission(config,d.project)]))
      check(permissions.size,'memoryScope')
      void this.provision(operation,{profile:action.profile,permissions})
    }else{
      const {project,connection}=action
      check(state.destinations.some(d=>d.project===project&&d.status==='unassigned'&&d.available.some(c=>c.id===connection)),'memoryScope')
      const activity:Activity={phase:'provisioning',project}
      this.setups.delete(operation)
      this.activity.set(operation,activity)
      try{
        const guard=()=>check(!this.closed&&this.settings.info().stamp===config.stamp,'changed')
        const eligible=await eligibleImport(this.db,operation,project,state.options,this.choices.get(operation)??new Map(),guard)
        check(eligible,'memoryScope')
        await this.verify(connection,guard)
        guard()
        check(eligible(),'changed')
        this.settings.configure(project,importBinding(config.bindings[project],connection,
          policyModel(config).nodes.get(project)?.mode==='isolated'),undefined,config.stamp)
        this.assigned()
        this.outcome(operation,project)
      }finally{this.activity.delete(operation)}
      this.advance(operation)
    }
    return this.status(operation)
  }
  // Automatic mode can verify access and build a local preview. It has
  // no path to start a run. Only an explicit approval can do that.
  async afterSave(operation:string,grant?:Grant){
    if(this.closed||!this.db.prepare("SELECT 1 FROM import_operations WHERE id=? AND state='review'").get(operation))return
    if(grant?.permissions.size)await this.provision(operation,grant)
    else this.advance(operation)
  }
  private advance(operation:string){
    if(this.closed||this.activity.has(operation)||this.preparing||this.history.progress||this.errors.has(operation))return
    try{
      const state=this.status(operation)
      if(state.options.mode==='automatic'&&!state.runs.some(r=>r.state!=='preview')&&
        state.destinations.some(d=>d.source&&d.source.state!=='locked'))void this.prepare(state)
    }catch(e){if(!this.closed)this.errors.set(operation,publicIssue(e,'memoryUnavailable'))}
  }
  private clearDraft(operation:string){
    this.drafts.delete(operation)
    this.db.prepare("DELETE FROM memory_sync_runs WHERE state='preview' AND json_extract(summary,'$.importId')=?").run(operation)
  }
  private async prepare(state:ImportReview){
    const {progress:{operation},options,stamp}=state
    const controller=new AbortController(),{signal}=controller
    const activity:Activity={phase:'preparing',project:''}
    this.preparing={operation,controller}
    this.activity.set(operation,activity)
    this.errors.delete(operation)
    const draft:Draft={review:randomUUID(),stamp,expires:Date.now()+3600000,paths:new Map(),ids:[],dirty:false}
    const choices=this.choices.get(operation)??new Map<string,string>()
    this.choices.set(operation,choices)
    const guard=()=>check(!this.closed&&!signal.aborted,'memoryCancelled')
    try{
      this.clearDraft(operation)
      const expected=this.settings.info().stamp
      const current=()=>{guard();check(this.settings.info().stamp===expected,'changed')}
      for(const d of state.destinations){
        current()
        const {project,source}=d
        activity.project=project
        if(d.status==='assigned'&&source){
          try{
            // Authenticate and verify write scope. Never send preview content.
            await this.verify(source.id,current,signal)
            current()
          }catch(error){
            current()
            this.outcome(operation,project,error)
            continue
          }
          this.outcome(operation,project)
          const run=await this.history.analyze({project,chats:[],paths:{},messages:true,assistants:options.assistants,
            unambiguous:options.unambiguous,allBranches:options.allBranches,summaries:false,memories:false},false,
            {operation,options,review:draft.review,choices,paths:draft.paths,signal,catchUp:!!state.progress.catchUp})
          if(run.summary.messages)draft.ids.push(run.id)
        }else if(!options.allBranches&&(d.status==='missing'||d.status==='unassigned')){
          // A missing source can itself be waiting on an explicit path.
          let after=''
          for(;;){
            guard()
            const rows=importChats(this.db,operation,project,after)
            if(!rows.length)break
            for(const row of rows){
              const chat=after=String(row.id)
              const entry=importPath(this.db,operation,project,chat,options,choices.get(chat))
              if(entry&&!entry.main&&(!entry.path.size||choices.has(chat)))draft.paths.set(chat,project)
            }
            await idle()
          }
        }
      }
      current()
      this.drafts.set(operation,draft)
    }catch(error){
      if(!this.closed){
        this.errors.set(operation,signal.aborted?'memoryCancelled':publicIssue(error,'memoryUnavailable'))
        this.clearDraft(operation)
      }
    }finally{
      this.activity.delete(operation)
      this.preparing=undefined
    }
  }
  private assigned(){
    this.invalidate()
    this.onAssignment?.()
  }
  private async verify(connection:string,guard:()=>void,signal?:AbortSignal){
    const source=this.settings.connection(connection).sourceId
    await this.settings.use(connection,guard,async brain=>{
      check(brain.session.who.write_source===source&&brain.capabilities().synchronization==='enabled','memoryScope')
    },signal)
  }
  private outcome(operation:string,project:string,error?:unknown,created?:string){
    if(this.closed)return
    const {provisioned,issues}=importOperation(this.db,operation)
    if(created)provisioned[project]=created
    if(error)issues[project]=publicIssue(error,'provisionUnavailable')
    else delete issues[project]
    this.db.prepare(`UPDATE import_operations SET memoryOptions=json_set(memoryOptions,
      '$.provisioned',json(?),'$.issues',json(?)),updatedAt=? WHERE id=? AND state='review'`)
      .run(JSON.stringify(provisioned),JSON.stringify(issues),Date.now(),operation)
  }
  // Called after local commit only. No durable permission to provision on
  // restart. A failed project can be explicitly retried with the same key.
  async provision(operation:string,grant:Grant){
    if(this.closed||this.activity.has(operation)||!grant.permissions.size)return
    if(!this.db.prepare("SELECT 1 FROM import_operations WHERE id=? AND state='review'").get(operation))return
    const activity:Activity={phase:'provisioning',project:''}
    const controller=new AbortController(),{signal}=controller
    this.provisioning.set(operation,controller)
    this.errors.delete(operation)
    this.setups.delete(operation)
    this.activity.set(operation,activity)
    try{
      const state=this.status(operation)
      // Count only this attempt. Earlier successes, the Personal connection and
      // destinations outside the approval must never appear in its progress.
      const targets=state.destinations.filter(d=>d.status==='missing'&&grant.permissions.has(d.project))
      const setup={total:targets.length,linked:0,failed:0,skipped:0}
      if(targets.length>1)this.setups.set(operation,setup)
      for(const {project} of targets){
        if(this.closed||signal.aborted)break
        activity.project=project
        try{
          const guard=()=>{
            check(!this.closed&&!signal.aborted,'provisionStopped')
            const config=this.settings.info()
            check(profile(config)===grant.profile&&permission(config,project)===grant.permissions.get(project),'changed')
          }
          const eligible=await eligibleImport(this.db,operation,project,state.options,this.choices.get(operation)??new Map(),guard)
          if(!eligible){
            setup.skipped++
            if(targets.length===1)this.errors.set(operation,'provisionIneligible')
            continue
          }
          await this.settings.provisioning.provision(grant.profile,[project],()=>{guard();check(eligible(),'changed')},signal)
          this.assigned()
          this.outcome(operation,project,undefined,this.settings.info().bindings[project]?.connection??undefined)
          setup.linked++
        }catch(error){
          if(signal.aborted)break
          this.outcome(operation,project,error)
          setup.failed++
        }
      }
    }catch(error){
      if(!this.closed&&this.db.isOpen)this.errors.set(operation,publicIssue(error,'provisionUnavailable'))
    }finally{
      if(!this.closed&&signal.aborted)this.errors.set(operation,'provisionStopped')
      this.provisioning.delete(operation)
      this.activity.delete(operation)
      this.advance(operation)
    }
  }
}
