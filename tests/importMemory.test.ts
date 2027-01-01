import assert from 'node:assert/strict'
import {writeFileSync} from 'node:fs'
import test,{type TestContext} from 'node:test'
import {defaults,initialPolicy,inherited} from '../src/core/memory'
import {importDestinations,importTargets} from '../src/core/importMemory'
import {policyModel} from '../src/core/memoryPolicy'
import {transferProgress} from '../src/core/transfers'
import {Vault} from '../src/main/credentials/vault'
import {MemoryService} from '../src/main/memory/service'
import {pathTips} from '../src/main/memory/migration'
import {simulatedMemory} from './memoryFixture'
import {mockProvisioning} from './provisioningFixture'
import {initialImportMemory,type ImportOptions} from '../src/core/archives'
import {unassigned} from '../src/core/library'
import {Archives} from '../src/main/storage/archives'
import {importChats,importMembers,importOperation,importProjects} from '../src/main/storage/importScope'
import {pending,route,temporary} from './helpers'

const options:ImportOptions={alias:'synthetic',projectId:unassigned,linkLegacy:false,restore:false,content:['text']}
const prefs=initialImportMemory
function message(parent:string|null,role:string,text:string,status?:string){
  return {parent,message:{author:{role},content:{parts:[text]},status}}
}
function conversation(id:string,group?:string){
  return {id,title:'Example '+id,project_id:group,project_name:group,mapping:{
    q:message(null,'user','Question '+id),a:message('q','assistant','Response '+id)}}
}

test('Import operation membership is transactional, exact on resume and empty on a fresh repeat',async t=>{
  const {store,reopen,filename}=temporary(t)
  const file=filename+'.json'
  const config:ImportOptions={...options,organization:'projects'}
  const data=[conversation('first','Research'),conversation('second','Research'),conversation('global')]
  writeFileSync(file,JSON.stringify(data))
  const start=new Archives(store),db=store.library.db
  const preview=await start.preview([file],config)
  db.exec(`CREATE TEMP TRIGGER reject_receipt BEFORE INSERT ON import_receipts BEGIN SELECT RAISE(ABORT,'test rollback'); END`)
  assert.throws(()=>start.apply(preview.stamp,true,1,prefs))
  assert.equal(db.prepare('SELECT * FROM import_operations').get(),undefined)
  assert.equal(db.prepare('SELECT * FROM import_history').get(),undefined)
  db.exec('DROP TRIGGER reject_receipt')
  const first=start.apply(preview.stamp,true,1,prefs)
  assert.equal(first.done,false)
  start.cancel()
  const next=reopen(),api=new Archives(next),saved=next.library.db
  const matches=(op:string)=>saved.prepare('SELECT messageId FROM import_history WHERE textImportId=?').all(op).length
  const pending=await api.preview([file],config)
  assert.equal(pending.resume?.id,first.operation)
  await assert.rejects(api.revise(pending.stamp,{...config,alias:'other',resume:first.operation}),{issue:'staleImport'})
  const rest=await api.preview([file],{...config,resume:first.operation})
  const done=api.apply(rest.stamp,true,8,prefs)
  assert.equal(done.operation,first.operation)
  assert.equal(done.added,3)
  assert.equal(matches(done.operation),6)
  assert.equal(saved.prepare('SELECT count(DISTINCT projectId) n FROM conversations WHERE title LIKE ?').get('Example %')!.n,2)
  const again=await api.preview([file],config)
  assert.equal(again.resume,undefined)
  const duplicate=api.apply(again.stamp,true,8,prefs)
  assert.equal(duplicate.batch,done.batch)
  assert.notEqual(duplicate.operation,done.operation)
  assert.equal(matches(duplicate.operation),0)
  assert.deepEqual(importProjects(saved,duplicate.operation),[])
  assert.deepEqual(importChats(saved,duplicate.operation,unassigned,''),[])
  assert.throws(()=>importOperation(saved,duplicate.operation),{issue:'changed'})
  assert.equal(saved.prepare('SELECT state FROM import_operations WHERE id=?').get(duplicate.operation)?.state,'closed')
  Object.assign(data[0]!.mapping,{u:message('a','user','New question'),r:message('u','assistant','Cut short','in_progress')})
  writeFileSync(file,JSON.stringify(data))
  const delta=api.apply((await api.preview([file],config)).stamp,true,8,prefs)
  assert.equal(delta.updated,1)
  assert.equal(matches(delta.operation),2)
  const destinations=importProjects(saved,delta.operation)
  assert.equal(destinations.length,1)
  const chats=importChats(saved,delta.operation,destinations[0]!.project,'')
  assert.equal(chats.length,1)
  assert.equal(importMembers(saved,delta.operation,String(chats[0]!.id)).size,2)
  assert.deepEqual(importOperation(saved,delta.operation).options,prefs)
  assert.equal(matches(done.operation),6)
  assert.equal(saved.prepare("SELECT count(*) n FROM import_history WHERE transferBlock='unfinished'").get()?.n,1)
  assert.equal(saved.prepare('SELECT 1 FROM memory_sync_jobs').get(),undefined)
})

async function connected(t:TestContext){
  const temp=temporary(t)
  const {store,filename}=temp,file=filename+'.json',db=store.library.db
  const vault=Vault.sessionOnly('')
  const service=new MemoryService(store,vault,false)
  t.after(()=>service.close())
  const api=new Archives(store)
  const server=await simulatedMemory(t,'personal')
  const personal=await server.connect(service,'personal')
  const configure=(sharing=false)=>service.admin({op:'defaults',settings:{...defaults,provider:'gbrain',
    policy:{...initialPolicy,server:personal,personal,...(sharing&&{projects:'all',global:'all',capture:'complete',
      summaries:true,shareProjects:true,sharePersonal:true,shareGlobal:true})}},confirmed:true})
  await configure()
  const preview=async(data:unknown[],config:ImportOptions=options)=>{
    writeFileSync(file,JSON.stringify(data))
    return api.preview([file],config)
  }
  const status=async(operation:string)=>{
    const state=await service.imports.handle({op:'status',operation})
    assert.ok(state)
    return state
  }
  const settle=async(operation:string)=>{
    await t.waitFor(async()=>assert.ok(!(await status(operation)).activity))
    return status(operation)
  }
  const prepare=async(operation:string)=>{
    const state=await status(operation)
    await service.imports.handle({op:'prepare',operation,stamp:state.stamp})
    const review=await settle(operation)
    assert.equal(review.issue,undefined)
    assert.ok(review.draft)
    return review
  }
  const start=async(operation:string)=>{
    const state=await prepare(operation)
    const approved=await service.imports.handle({op:'start',operation,stamp:state.stamp,review:state.draft!.review,confirmed:true})
    return approved!.runs[0]!
  }
  const tick=async()=>{db.exec('UPDATE memory_sync_jobs SET nextAt=0');await service.sync.tick()}
  return {...temp,db,api,vault,service,server,personal,configure,preview,status,settle,prepare,start,tick}
}

test('Approved provisioning is scoped to committed eligible projects, private and independently retryable',async t=>{
  const {db,api,service,server,personal,configure,preview,settle}=await connected(t)
  await configure(true)
  const fixture=await mockProvisioning(t,server.endpoint,'unused','never')
  const setup=await service.admin({op:'provisioner',base:fixture.base,server:personal,automatic:true,secret:fixture.secret,confirmed:true})
  const unrelated=service.settings.db.prepare('SELECT count(*) n FROM projects').get()?.n
  const plan=await preview([conversation('global'),conversation('one','First'),conversation('two','Second'),
    {...conversation('old','Closed'),is_archived:true}],{...options,organization:'projects'})
  const routes=importDestinations(setup,plan.destinations)
  const named=routes.filter(d=>d.status==='missing')
  assert.equal(named.length,3)
  assert.equal(routes.find(d=>d.global)?.source?.id,personal)
  const [a,b,c]=named.map(d=>d.project)
  const first=server.peer('first'),second=server.peer('second')
  fixture.projects.set(a!,{source:'first',token:first.secret})
  fixture.projects.set(b!,{source:'second',token:second.secret,status:503})
  const approval={profile:setup.provisioning!.id,stamp:setup.stamp,confirmed:true as const}
  const choice={...prefs,provision:true}
  assert.equal(api.apply(plan.stamp,true,1,choice,approval).done,false)
  assert.equal(fixture.calls.length,1)
  const result=api.apply(plan.stamp,true,8,choice,approval)
  assert.equal(result.added,4)
  const operation=result.operation,state=await settle(operation)
  assert.deepEqual(state.setup,{total:3,linked:1,failed:1,skipped:1})
  assert.equal(db.prepare('SELECT count(*) n FROM projects').get()?.n,Number(unrelated)+3)
  assert.equal(fixture.calls.length,3)
  assert.equal(state.destinations.find(d=>d.project===b)?.issue,'provisionService')
  assert.ok(state.destinations.find(d=>d.project===a)?.provisioned)
  assert.equal(state.destinations.find(d=>d.project===c)?.status,'missing')
  const prior=service.settings.info().bindings[a!]!.connection
  fixture.projects.get(b!)!.status=0
  await service.imports.handle({op:'provision',operation,profile:approval.profile,stamp:state.stamp,confirmed:true})
  const retried=await settle(operation)
  assert.deepEqual(retried.setup,{total:2,linked:1,failed:0,skipped:1})
  assert.equal(retried.destinations.filter(d=>d.provisioned).length,2)
  assert.equal(fixture.calls.length,4)
  assert.equal(fixture.calls.filter(r=>r.key==='chatlas-'+setup.workspaceId+'-'+b).length,2)
  const config=service.settings.info(),model=policyModel(config)
  assert.equal(config.bindings[a!]!.connection,prior)
  for(const id of [a!,b!]){
    assert.equal(config.bindings[id]?.captureMode,'inherit')
    assert.equal(config.bindings[id]?.summaries,'inherit')
    assert.equal(model.nodes.get(id)?.capture,'complete')
    assert.equal(model.nodes.get(id)?.summaries,true)
    assert.equal(config.bindings[id]?.hubEditors,false)
  }
  assert.equal(model.nodes.get(a!)?.project.recall,false)
  assert.equal(model.decide(a!,b!).effective,false)
  assert.equal(model.decide(unassigned,b!).effective,false)
  assert.equal(model.decide(b!,unassigned).effective,false)
  assert.equal(db.prepare('SELECT * FROM memory_sync_jobs').get(),undefined)
  const visible=JSON.stringify([state,retried,db.prepare('SELECT * FROM import_operations').all(),db.prepare('SELECT * FROM import_receipts').all()])
  for(const secret of [first.secret,second.secret,fixture.secret,server.secret])assert.ok(!visible.includes(secret))
})

test('A verified import source follows workspace capture changes for new turns only',async t=>{
  const {api,service,server,store,preview,status,configure,tick,personal}=await connected(t)
  const plan=await preview([conversation('history','Garden')],{...options,organization:'projects'})
  const {operation}=api.apply(plan.stamp,true,8,prefs)
  const project=(await status(operation)).destinations[0]!.project
  const source=await simulatedMemory(t,'garden')
  const connection=await source.connect(service,project)
  const {stamp}=await status(operation)
  const assigned=await service.imports.handle({op:'assign',operation,project,connection,stamp,confirmed:true})
  assert.equal(assigned?.destinations[0]?.capture,'off')
  const exchange=async(text:string)=>{
    const attempt=pending(store.create(project))
    store.commit({attempt,selectionAtStart:null,newPrompt:{text,parentId:null}})
    store.save({...attempt,status:'completed',text:'Reply to '+text})
    await tick()
  }
  await exchange('Disabled initially')
  assert.equal(source.pages.size,0)
  await configure(true)
  await exchange('Both roles')
  assert.equal(source.pages.size,2)
  await service.admin({op:'defaults',settings:{...defaults,provider:'gbrain',policy:{
    ...initialPolicy,personal,server:personal,capture:'prompts'}},confirmed:true})
  await exchange('Prompt alone')
  assert.equal(source.pages.size,3)
  await configure()
  await exchange('Disabled again')
  assert.equal(source.pages.size,3)
  const sent=JSON.stringify([...source.pages])
  assert.match(sent,/Reply to Both roles/)
  assert.match(sent,/Prompt alone/)
  assert.doesNotMatch(sent,/Question history|Response history|Disabled initially|Reply to Prompt alone|Disabled again/)
  assert.equal(server.pages.size,0)
})

test('Retrying one failed import destination cannot authorize its siblings or send messages',async t=>{
  const {api,service,server,personal,preview,settle,db}=await connected(t)
  const peer=server.peer('first')
  const fixture=await mockProvisioning(t,server.endpoint,'first',peer.secret)
  const setup=await service.admin({op:'provisioner',base:fixture.base,server:personal,automatic:false,secret:fixture.secret,confirmed:true})
  const profile=setup.provisioning!.id
  const plan=await preview([conversation('one','First'),conversation('two','Second')],{...options,organization:'projects'})
  fixture.result.status=503
  fixture.result.issue='source-registration'
  const {operation}=api.apply(plan.stamp,true,8,{...prefs,provision:true},{profile,stamp:setup.stamp,confirmed:true})
  const failed=await settle(operation)
  assert.equal(failed.destinations.filter(d=>d.issue==='provisionRegistration').length,2)
  const request={op:'provision',operation,profile,stamp:failed.stamp,confirmed:true} as const
  await assert.rejects(service.imports.handle({...request,project:unassigned}),{issue:'memoryScope'})
  const project=failed.destinations[0]!.project
  fixture.result.status=0
  await service.imports.handle({...request,project})
  const updated=await settle(operation)
  assert.equal(updated.setup,undefined)
  assert.equal(fixture.calls.length,4)
  assert.ok(fixture.calls.at(-1)?.path.endsWith('/projects/'+project+'/source'))
  assert.equal(updated.destinations.find(d=>d.project===project)?.issue,undefined)
  assert.equal(updated.destinations.find(d=>d.project!==project)?.issue,'provisionRegistration')
  assert.equal(updated.destinations.filter(d=>d.provisioned).length,1)
  assert.equal(db.prepare('SELECT 1 FROM memory_sync_jobs').get(),undefined)
})

test('Resuming proposes earlier committed projects and respects skipped groups with saved mappings',async t=>{
  const {api,service,server,personal,preview,settle}=await connected(t)
  const fixture=await mockProvisioning(t,server.endpoint,'unused','never')
  await service.admin({op:'provisioner',base:fixture.base,server:personal,automatic:false,secret:fixture.secret,confirmed:true})
  const config:ImportOptions={...options,organization:'projects'}
  api.apply((await preview([conversation('old','Skip')],config)).stamp,true)
  const data=[conversation('first','First'),conversation('skip1','Skip'),conversation('skip2','Skip'),conversation('last')]
  config.groups=[{key:'Skip',action:'skip'}]
  const plan=await preview(data,config)
  const first=api.apply(plan.stamp,true,2,prefs)
  api.cancel()
  const next=await preview(data,config)
  assert.equal(importTargets(next).length,1)
  const rest=await api.revise(next.stamp,{...config,resume:first.operation})
  assert.equal(rest.skippedByGroup,1)
  const setup=service.settings.info(),targets=importDestinations(setup,importTargets(rest))
  assert.equal(targets.length,2)
  const project=targets.find(d=>d.status==='missing')!.project
  assert.equal(project,plan.destinations.find(d=>d.create==='project')!.projectId)
  const peer=server.peer('resumed')
  fixture.projects.set(project,{source:'resumed',token:peer.secret})
  const done=api.apply(rest.stamp,true,8,{...prefs,provision:true},{profile:setup.provisioning!.id,stamp:setup.stamp,confirmed:true})
  assert.equal(done.added,2)
  assert.equal(done.skipped,2)
  const state=await settle(done.operation)
  assert.equal(state.destinations.length,2)
  assert.ok(state.destinations.find(d=>d.project===project)?.provisioned)
  assert.equal(fixture.calls.filter(c=>c.key).length,1)
})

test('Folders share their owner and an existing unassigned connection requires explicit verification',async t=>{
  const {db,api,service,server,store,preview,status,configure}=await connected(t)
  await configure(true)
  const project=store.library.change({op:'create',name:'Only this project'})
  const peer=server.peer('single')
  const config=await service.admin({op:'connect',connection:{...server.connection(project),sourceId:'single'},secret:peer.secret,confirmed:true})
  const connection=config.connections.find(c=>c.owner===project)!.id
  await service.admin({op:'bind',project,binding:{...inherited,mode:'isolated',captureMode:'off',summaries:'off'},confirmed:true})
  const plan=await preview([conversation('one','A'),conversation('two','B')],{...options,projectId:project,organization:'folders'})
  assert.equal(plan.destinations.length,2)
  const {operation}=api.apply(plan.stamp,true,8,{...prefs,provision:true})
  const first=await status(operation)
  assert.equal(first.profile,undefined)
  assert.equal(first.destinations.length,1)
  assert.equal(first.destinations[0]?.status,'unassigned')
  assert.equal(first.destinations[0]?.chats,2)
  const action={op:'assign' as const,operation,project,connection,stamp:first.stamp,confirmed:true as const}
  await assert.rejects(service.imports.handle({...action,project:unassigned}),{issue:'memoryScope'})
  const assigned=await service.imports.handle(action)
  assert.equal(assigned?.destinations[0]?.source?.id,connection)
  const saved=service.settings.info().bindings[project]
  assert.equal(saved?.mode,'isolated')
  assert.equal(saved?.captureMode,'off')
  assert.equal(saved?.summaries,'off')
  await assert.rejects(service.imports.handle(action),{issue:'changed'})
  assert.equal(db.prepare('SELECT * FROM memory_sync_jobs').get(),undefined)
})

test('Review intersects completed branches with new messages, keeps the full tree, and requires a fresh explicit approval',async t=>{
  const {db,api,service,server,preview,prepare,status}=await connected(t)
  const plain=conversation('plain'),ambiguous=conversation('branch')
  Object.assign(ambiguous.mapping,{b:message('q','assistant','Alternative')})
  const {operation}=api.apply((await preview([plain,ambiguous,{...conversation('archived'),is_archived:true}])).stamp,true,8,prefs)
  const original=db.prepare('SELECT id,classified,mainId,selectedId FROM conversations ORDER BY id').all()
  const before=await prepare(operation)
  const draft=before.draft!,first=before.runs[0]!
  assert.equal(draft.needed,1)
  assert.equal(first.summary.selected,3)
  assert.equal(first.summary.eligible,1)
  assert.equal(first.summary.proposed,1)
  assert.equal(first.summary.users,1)
  assert.equal(first.summary.assistants,1)
  assert.equal(first.summary.skipped['Archived or trashed'],1)
  assert.equal(first.counts.preview,2)
  assert.equal((await service.admin({op:'status'})).runs.length,0)
  await assert.rejects(service.admin({op:'run',id:first.id,action:'start',confirmed:true}),{issue:'memoryScope'})
  const generic=await service.history.analyze({project:unassigned,chats:[],paths:{},messages:true,
    assistants:true,unambiguous:true,memories:false,summaries:false})
  const records=service.history.records({project:unassigned,run:first.id,offset:0})
  assert.equal(records.records.length,2)
  assert.match(records.records[0]!.payload!,/Question plain/)
  assert.match(records.records[1]!.payload!,/Unverified assistant response/)
  for(const item of records.records)assert.match(item.payload!,/facts_backstop: false/)
  const pick={op:'choose' as const,operation,chat:draft.paths[0]!.chat,review:draft.review}
  await assert.rejects(service.imports.handle({...pick,tip:records.records[0]!.id}),{issue:'restricted'})
  const tip=String(db.prepare("SELECT id FROM messages WHERE text='Alternative'").get()!.id)
  await service.imports.handle({...pick,tip})
  const start={op:'start' as const,operation,review:draft.review,stamp:before.stamp,confirmed:true as const}
  await assert.rejects(service.imports.handle(start),{issue:'changed'})
  const current=await prepare(operation),run=current.runs[0]!
  assert.equal(current.draft!.needed,0)
  assert.equal(current.runs.length,1)
  assert.equal(run.counts.preview,4)
  const out=JSON.stringify(service.history.records({project:unassigned,run:run.id,offset:0}))
  assert.match(out,/Alternative/)
  assert.doesNotMatch(out,/Response branch|archived/)
  await assert.rejects(service.imports.handle(start),{issue:'changed'})
  assert.deepEqual(db.prepare('SELECT id,classified,mainId,selectedId FROM conversations ORDER BY id').all(),original)
  assert.equal(db.prepare('SELECT count(*) n FROM messages').get()!.n,7)
  assert.equal((await service.admin({op:'status'})).runs[0]!.id,generic.id)
  await service.sync.tick()
  assert.equal(server.pages.size,0)
  const approved={...start,stamp:current.stamp,review:current.draft!.review}
  await service.imports.handle(approved)
  await assert.rejects(service.imports.handle(approved),{issue:'changed'})
  assert.equal((await status(operation)).runs[0]?.counts.pending,4)
  for(let i=0;i<3;i++)await service.sync.tick()
  assert.equal(server.pages.size,4)
  const recheck=await prepare(operation)
  assert.equal(recheck.runs.find(r=>r.state==='preview')?.summary.unchanged,4)
  assert.equal(recheck.runs.find(r=>r.state==='preview')?.summary.messages,0)
})

test('A designated main path takes precedence and changing it invalidates the unapproved outgoing preview',async t=>{
  const {api,db,service,store,server,preview,prepare,tick}=await connected(t)
  const branch=conversation('main')
  Object.assign(branch.mapping,{other:message('q','assistant','Separate branch')})
  const {operation}=api.apply((await preview([branch])).stamp,true,8,{...prefs,unambiguous:false})
  const conversationId=store.list().conversations.find(c=>c.title==='Example main')!.id
  const designate=(text:string)=>{
    const tip=String(db.prepare('SELECT id FROM messages WHERE conversationId=? AND text=?').get(conversationId,text)!.id)
    store.library.change({op:'main',conversationId,tip})
    return tip
  }
  const records=(run:string)=>JSON.stringify(service.history.records({project:unassigned,run,offset:0}))
  designate('Response main')
  const first=await prepare(operation),run=first.runs[0]!
  assert.equal(first.draft!.total,0)
  assert.equal(run.summary.proposed,0)
  assert.equal(run.summary.messages,2)
  assert.match(records(run.id),/Response main/)
  assert.doesNotMatch(records(run.id),/Separate branch/)
  const main=designate('Separate branch')
  await assert.rejects(service.imports.handle({op:'start',operation,stamp:first.stamp,
    review:first.draft!.review,confirmed:true}),{issue:'changed'})
  await tick()
  assert.equal(server.pages.size,0)
  const next=await prepare(operation)
  assert.match(records(next.runs[0]!.id),/Separate branch/)
  assert.doesNotMatch(records(next.runs[0]!.id),/Response main/)
  await service.imports.handle({op:'start',operation,stamp:next.stamp,review:next.draft!.review,confirmed:true})
  await tick()
  assert.equal(server.pages.size,2)
  assert.equal(db.prepare('SELECT mainId FROM conversations WHERE id=?').get(conversationId)!.mainId,main)
  assert.equal(db.prepare('SELECT count(*) n FROM messages WHERE conversationId=?').get(conversationId)!.n,3)
})

test('Delta review never sweeps earlier messages and assistant-only transfer does not include user text',async t=>{
  const {db,api,service,server,preview,prepare}=await connected(t)
  const chat=conversation('old')
  api.apply((await preview([chat,conversation('unrelated')])).stamp,true)
  Object.assign(chat.mapping,{next:message('a','user','Keep me local'),last:message('next','assistant','New reply')})
  const {operation}=api.apply((await preview([chat])).stamp,true,8,{...prefs,users:false})
  const ready=await prepare(operation),run=ready.runs[0]!
  assert.equal(run.summary.users,0)
  assert.equal(run.summary.assistants,1)
  assert.equal(run.summary.selected,1)
  assert.equal(run.counts.preview,1)
  const page=service.history.records({project:unassigned,run:run.id,offset:0})
  const out=page.records[0]!.payload!
  assert.match(out,/New reply/)
  assert.doesNotMatch(out,/Keep me local|Question old|Response old|unrelated/)
  const start={op:'start' as const,operation,stamp:ready.stamp,review:ready.draft!.review,confirmed:true as const}
  db.prepare('UPDATE memory_sync_runs SET createdAt=createdAt-3600001 WHERE id=?').run(run.id)
  await assert.rejects(service.imports.handle(start),{issue:'changed'})
  await service.sync.tick()
  assert.equal(server.pages.size,0)
  const duplicate=api.apply((await preview([chat])).stamp,true,8,prefs)
  assert.equal(await service.imports.handle({op:'status',operation:duplicate.operation}),null)
  await assert.rejects(service.imports.handle({...start,operation:duplicate.operation}),{issue:'changed'})
})

test('No chosen or eligible path gives zero outgoing messages, including unfinished conversations',async t=>{
  const {api,service,server,preview,prepare}=await connected(t)
  const incomplete=conversation('partial')
  incomplete.mapping.a=message('q','assistant','Not finished','in_progress')
  const {operation}=api.apply((await preview([incomplete])).stamp,true,8,prefs)
  const state=await prepare(operation)
  assert.equal(state.runs[0]!.summary.messages,0)
  await assert.rejects(service.imports.handle({op:'start',operation,review:state.draft!.review,
    stamp:state.stamp,confirmed:true}),{issue:'changed'})
  await service.sync.tick()
  assert.equal(server.pages.size,0)
})

test('An explicit completion can unblock a new turn without reattributing its earlier partial answer',async t=>{
  const {db,api,service,preview,prepare}=await connected(t)
  const data=conversation('partial')
  data.mapping.a=message('q','assistant','Same response','in_progress')
  const first=api.apply((await preview([data])).stamp,true)
  data.mapping.a.message.status=undefined
  assert.equal(api.apply((await preview([data])).stamp,true).updated,0)
  assert.equal(db.prepare("SELECT textImportId FROM import_history WHERE transferBlock='unfinished'").get()?.textImportId,first.operation)
  data.mapping.a.message.status='finished_successfully'
  Object.assign(data.mapping,{u:message('a','user','Added prompt'),r:message('u','assistant','Added reply')})
  const delta=api.apply((await preview([data])).stamp,true,8,prefs)
  const run=(await prepare(delta.operation)).runs[0]!
  assert.equal(run.summary.messages,2)
  assert.equal(importProjects(db,first.operation)[0]?.members,2)
  const records=service.history.records({project:unassigned,run:run.id,offset:0}).records
  assert.match(records[0]!.payload!,/Added prompt/)
  assert.match(records[1]!.payload!,/Added reply/)
  assert.doesNotMatch(JSON.stringify(records),/Same response/)
  assert.equal(api.apply((await preview([data])).stamp,true,8,prefs).updated,0)
})

test('Import preview pages exact membership, outgoing records and ambiguous path choices',async t=>{
  const {db,api,service,preview,prepare}=await connected(t)
  const data=Array.from({length:42},(_,i)=>conversation(String(i)))
  for(const item of data.slice(0,11))Object.assign(item.mapping,{alt:message('q','assistant','Other')})
  for(let i=0;i<50;i++)Object.assign(data[0]!.mapping,{['alt'+i]:message('q','assistant','Choice '+i)})
  const plan=await preview(data)
  let result
  do{result=api.apply(plan.stamp,true,8,prefs)}while(!result.done)
  const operation=result.operation
  const ready=await prepare(operation),run=ready.runs[0]!
  assert.equal(run.summary.selected,42)
  assert.equal(run.summary.messages,62)
  assert.equal(ready.draft?.needed,11)
  assert.equal(ready.draft?.paths.length,10)
  const last=await service.imports.handle({op:'status',operation,offset:10})
  assert.equal(last?.draft?.paths.length,1)
  assert.equal(service.history.records({project:unassigned,run:run.id,offset:60}).records.length,2)
  const chat=String(db.prepare("SELECT id FROM conversations WHERE title='Example 0'").get()!.id)
  assert.equal(pathTips(db,unassigned,chat,50).length,2)
})

test('A fresh session locks GBrain and provisioning and pauses approved import work until explicitly resumed',async t=>{
  const {api,service,server,preview,personal,start,reopen}=await connected(t)
  const fixture=await mockProvisioning(t,server.endpoint,'unused','never')
  const provision={op:'provisioner',base:fixture.base,server:personal,automatic:true,secret:fixture.secret,confirmed:true} as const
  await service.admin(provision)
  const {operation}=api.apply((await preview([conversation('session')])).stamp,true,8,{...prefs,assistants:false})
  const run=await start(operation)
  service.close()
  const requests=server.state.requests
  const next=new MemoryService(reopen(),Vault.sessionOnly(''),false)
  t.after(()=>next.close())
  const locked=await next.admin({op:'status'})
  assert.equal(locked.connections.find(c=>c.id===personal)?.state,'locked')
  assert.equal(locked.provisioning?.unlocked,false)
  next.changeProject({op:'create',name:'Pending while locked'})
  await next.sync.tick()
  const status=()=>next.imports.handle({op:'status',operation})
  assert.equal((await status())?.runs[0]?.state,'paused')
  assert.equal(server.state.requests,requests)
  assert.equal(fixture.calls.length,1)
  await next.admin({op:'unlock',id:personal,secret:server.secret,confirmed:true})
  const restored=await next.admin(provision)
  assert.equal(restored.provisioning?.unlocked,true)
  assert.equal(fixture.calls.length,2)
  await next.sync.tick()
  assert.equal(server.pages.size,0)
  await next.imports.handle({op:'control',operation,run:run.id,action:'resume',confirmed:true})
  await next.sync.tick()
  await next.sync.tick()
  assert.equal((await status())?.runs[0]?.state,'complete')
  assert.equal(server.calls.filter(c=>c.name==='put_page').length,1)
  assert.equal(server.pages.size,1)
})

test('Only approved jobs survive restart. A lost acknowledgement is reconciled on the same source without another write',async t=>{
  const {api,service,server,preview,prepare,start,reopen,vault}=await connected(t)
  const {operation}=api.apply((await preview([conversation('sent')])).stamp,true,8,{...prefs,assistants:false})
  const approved=await start(operation)
  const nextImport=api.apply((await preview([conversation('draft')])).stamp,true,8,prefs)
  const unapproved=await prepare(nextImport.operation)
  server.state.drop='put_page'
  await service.sync.tick()
  assert.equal(server.pages.size,1)
  service.close()
  const opened=reopen(),db=opened.library.db
  const next=new MemoryService(opened,vault,false)
  t.after(()=>next.close())
  const current=await next.imports.handle({op:'status'})
  assert.equal(current?.progress.operation,nextImport.operation)
  assert.equal(current?.draft,undefined)
  assert.equal(current?.runs.length,0)
  await assert.rejects(next.imports.handle({op:'start',operation:nextImport.operation,
    stamp:unapproved.stamp,review:unapproved.draft!.review,confirmed:true}),{issue:'changed'})
  db.exec('UPDATE memory_sync_jobs SET nextAt=0')
  await next.sync.tick()
  const state=await next.imports.handle({op:'status',operation})
  assert.equal(state?.runs[0]?.id,approved.id)
  assert.equal(state?.runs[0]?.counts.committed,1)
  assert.equal(state?.runs[0]?.submitted,1)
  assert.equal(state?.runs[0]?.state,'complete')
  assert.equal(server.calls.filter(c=>c.name==='put_page').length,1)
  assert.equal(server.calls.filter(c=>c.name==='get_write_request').length,1)
  assert.equal(server.pages.size,1)
})

test('Pause, reconciliation, missing receipt and cancellation never authorize an unintended replay',async t=>{
  const {api,service,server,preview,start,status,tick}=await connected(t)
  const {operation}=api.apply((await preview([conversation('cancel')])).stamp,true,8,{...prefs,assistants:false})
  const run=await start(operation)
  const control=(action:'pause'|'resume'|'cancel')=>service.imports.handle({op:'control',operation,run:run.id,action,confirmed:true})
  await control('pause')
  await tick()
  assert.equal(server.pages.size,0)
  await control('resume')
  server.state.beforeWrite=true
  await tick()
  assert.equal((await status(operation)).runs[0]?.counts.verify,1)
  await control('cancel')
  await tick()
  await tick()
  const cancelled=(await status(operation)).runs[0]!
  assert.equal(cancelled.counts.cancelled,1)
  assert.equal(server.pages.size,0)
  assert.equal(server.calls.filter(c=>c.name==='get_write_request').length,1)
  assert.equal(server.calls.filter(c=>c.name==='put_page').length,1)
  await assert.rejects(control('resume'),{issue:'changed'})
  await service.imports.handle({op:'finish',operation,confirmed:true})
  assert.equal(await service.imports.handle({op:'status'}),null)
})

test('Local success during an outage, retry after a failed upload, and separate embedding and index receipts',async t=>{
  const {api,server,preview,prepare,status,start,tick,service,db}=await connected(t)
  server.state.offline=true
  const {operation,added}=api.apply((await preview([conversation('offline')])).stamp,true,8,prefs)
  assert.equal(added,1)
  const failed=await prepare(operation)
  assert.equal(failed.runs.length,0)
  assert.ok(failed.destinations[0]!.issue)
  assert.equal(db.prepare('SELECT count(*) n FROM messages').get()!.n,2)
  server.state.offline=false
  const run=await start(operation)
  server.state.offline=true
  for(let i=0;i<6;i++)await tick()
  const stopped=(await status(operation)).runs[0]!
  assert.equal(stopped.counts.failed,2)
  assert.equal(stopped.submitted,0)
  assert.ok(stopped.problems?.length)
  server.state.offline=false
  server.state.embedding='embedded'
  await service.imports.handle({op:'control',operation,run:run.id,action:'retry',confirmed:true})
  await tick()
  const embedded=(await status(operation)).runs[0]!
  assert.equal(embedded.counts.embedded,2)
  assert.equal(embedded.counts.indexed,undefined)
  server.state.index='indexed'
  const additional=api.apply((await preview([conversation('confirmed')])).stamp,true,8,prefs)
  await start(additional.operation)
  await tick()
  assert.equal((await status(additional.operation)).runs[0]?.counts.indexed,2)
  assert.equal(server.pages.size,4)
})

test('Revoking access pauses a running import. Reassignment cannot redirect it or bypass a withdrawal',async t=>{
  const {api,db,store,server,personal,service,preview,start,status,tick,prepare}=await connected(t)
  const project=store.library.change({op:'create',name:'Private project'})
  const original=server.peer('original'),replacement=server.peer('replacement')
  const add=async(sourceId:string,secret:string)=>{
    const config=await service.admin({op:'connect',connection:{...server.connection(project),sourceId},secret,confirmed:true})
    return config.connections.find(c=>c.sourceId===sourceId)!.id
  }
  const a=await add('original',original.secret),b=await add('replacement',replacement.secret)
  const bind=(connection:string,disabled=false)=>service.admin({op:'bind',project,confirmed:true,
    binding:{...inherited,connection,mode:disabled?'disabled':'own'}})
  await bind(a)
  const {operation}=api.apply((await preview([conversation('first'),conversation('second')],{...options,projectId:project})).stamp,true,8,prefs)
  const run=await start(operation)
  await tick()
  assert.equal(original.pages.size,2)
  await bind(a,true)
  await tick()
  assert.equal((await status(operation)).runs[0]!.state,'paused')
  await bind(b)
  const control=(action:'resume'|'cancel')=>service.imports.handle({op:'control',operation,run:run.id,action,confirmed:true})
  await assert.rejects(control('resume'),{issue:'memoryScope'})
  await tick()
  assert.equal(replacement.pages.size,0)
  assert.equal(server.pages.size,0)
  assert.notEqual(run.connection,personal)
  const local=String(db.prepare('SELECT localId FROM memory_projections LIMIT 1').get()!.localId)
  await service.admin({op:'withdraw',id:local,connection:a,confirmed:true})
  await control('cancel')
  const draft=await prepare(operation)
  const remaining=draft.runs.find(r=>r.state==='preview')!
  assert.equal(remaining.connection,b)
  assert.equal(remaining.summary.messages,2)
  assert.equal(remaining.summary.skipped['Previously withdrawn'],1)
  assert.equal(remaining.summary.skipped['Previously synchronized elsewhere'],1)
  assert.equal(replacement.pages.size,0)
})

test('Project permissions and hidden replies are checked again between approval and transmission',async t=>{
  const {api,db,store,service,server,preview,start,status,tick,prepare}=await connected(t)
  const project=store.library.change({op:'create',name:'Permission check'})
  const peer=server.peer('private')
  const config=await service.admin({op:'connect',connection:{...server.connection(project),sourceId:'private'},secret:peer.secret,confirmed:true})
  const connection=config.connections.find(c=>c.owner===project)!.id
  await service.admin({op:'bind',project,confirmed:true,binding:{...inherited,connection,mode:'own'}})
  const data=await preview([conversation('hidden')],{...options,projectId:project})
  const {operation}=api.apply(data.stamp,true,8,prefs)
  const run=await start(operation)
  const before=store.library.projects().find(p=>p.id===project)!
  store.library.change({op:'settings',projectId:project,recall:!before.recall,personal:before.personal})
  await tick()
  assert.equal((await status(operation)).runs[0]?.state,'paused')
  assert.equal(peer.pages.size,0)
  const tip=db.prepare("SELECT conversationId,id FROM messages WHERE text='Response hidden'").get()!
  db.prepare('INSERT INTO graph_states VALUES (?,1,0,?)').run(tip.conversationId!,JSON.stringify({hiddenMessages:[tip.id]}))
  await service.imports.handle({op:'control',operation,run:run.id,action:'resume',confirmed:true})
  await tick()
  assert.equal((await status(operation)).runs[0]?.counts.skipped,2)
  assert.equal((await prepare(operation)).runs.find(r=>r.state==='preview')?.summary.messages,0)
  assert.equal(peer.pages.size,0)
})

test('Moving previously synchronized messages alone cannot authorize a new project source',async t=>{
  const {api,service,store,server,personal,preview,start,status,settle,tick}=await connected(t)
  const fixture=await mockProvisioning(t,server.endpoint,'unused','never')
  const settings=await service.admin({op:'provisioner',base:fixture.base,server:personal,automatic:false,secret:fixture.secret,confirmed:true})
  const {operation}=api.apply((await preview([conversation('move')])).stamp,true,8,prefs)
  await start(operation)
  await tick()
  assert.equal(server.pages.size,2)
  const projectId=store.library.change({op:'create',name:'New location'})
  const chat=store.list().conversations.find(c=>c.title==='Example move')!.id
  store.library.change({op:'move',projectId,chats:[chat]})
  const state=await status(operation)
  assert.equal(state.destinations[0]?.status,'missing')
  await service.imports.handle({op:'provision',operation,profile:settings.provisioning!.id,stamp:state.stamp,confirmed:true})
  await settle(operation)
  assert.equal(fixture.calls.length,1)
})

test('Local, Native and disabled imports never contact dormant services, even with capture defaults configured',async t=>{
  const {api,service,server,store,preview,prepare,tick,db}=await connected(t)
  const project=store.library.change({op:'create',name:'Offline'})
  const personal=service.settings.info().defaults.policy!.personal
  await service.admin({op:'defaults',settings:{...defaults,provider:'gbrain',policy:{...initialPolicy,
    server:personal,personal,capture:'complete'}},confirmed:true})
  const initial=server.state.requests
  const local=api.apply((await preview([conversation('only here')])).stamp,true)
  assert.equal(await service.imports.handle({op:'status',operation:local.operation}),null)
  const empty=api.apply((await preview([conversation('roles')])).stamp,true,8,{...prefs,users:false,assistants:false})
  assert.equal(await service.imports.handle({op:'status',operation:empty.operation}),null)
  for(const provider of ['native','disabled'] as const){
    await service.admin({op:'bind',project,confirmed:true,binding:{...inherited,provider}})
    const id=store.create(project)
    if(provider==='native')await service.native({op:'remember',scope:'project',conversationId:id,kind:'fact',
      accepted:true,sources:[],text:'Private Native fact'})
    const source=await preview([conversation(provider)],{...options,projectId:project})
    const result=api.apply(source.stamp,true,8,{...prefs,provision:true})
    const state=await prepare(result.operation)
    assert.equal(state.destinations[0]?.status,provider)
    assert.equal(state.runs.length,0)
  }
  assert.equal(db.prepare("SELECT count(*) n FROM memory WHERE status='accepted'").get()!.n,1)
  await tick()
  assert.equal(server.state.requests,initial)
  assert.equal(db.prepare('SELECT count(*) n FROM memory_sync_jobs').get()!.n,0)
})

test('Trash, intentional deletion, local restoration, and a changed source never silently reauthorize old text',async t=>{
  const {api,store,server,preview,prepare,start,tick,db,status}=await connected(t)
  const data=[conversation('erase'),conversation('trash')]
  const {operation}=api.apply((await preview(data)).stamp,true,8,prefs)
  const erased=store.list().conversations.find(c=>c.title==='Example erase')!.id
  const trashed=store.list().conversations.find(c=>c.title==='Example trash')!.id
  await start(operation)
  const org=store.organizer()
  org.chats[trashed]={state:'trash'}
  store.organize(org)
  store.library.remove(erased,store.library.previewRemoval(erased).stamp,true)
  await tick()
  assert.equal(server.pages.size,0)
  assert.equal((await status(operation)).runs[0]?.counts.skipped,4)
  const normal=await preview(data)
  assert.equal(normal.blocked,2)
  api.apply(normal.stamp,true,8,prefs)
  const restore=api.apply((await preview(data,{...options,restore:true})).stamp,true,8,prefs)
  assert.equal(restore.added,1)
  const back=await prepare(restore.operation)
  assert.equal(back.runs[0]?.summary.messages,0)
  assert.equal(back.runs[0]?.summary.skipped['Restored after deletion'],2)
  data[0]!.mapping.a=message('q','assistant','Changed response')
  const changed=await preview(data)
  assert.equal(changed.changed,1)
  const ignored=api.apply(changed.stamp,true,8,prefs)
  assert.equal(db.prepare('SELECT count(*) n FROM import_history WHERE textImportId=?').get(ignored.operation)!.n,0)
  await tick()
  assert.equal(server.pages.size,0)
})

test('Expired assignment consent, interrupted preview and unavailable provisioning leave the local result recoverable',async t=>{
  const {api,service,preview,server,personal,settle,prepare,db}=await connected(t)
  const peer=server.peer('later')
  const fixture=await mockProvisioning(t,server.endpoint,'later',peer.secret)
  const setup=await service.admin({op:'provisioner',server:personal,base:fixture.base,secret:fixture.secret,confirmed:true,automatic:false})
  const profile=setup.provisioning!.id
  const data=[conversation('named','Later'),conversation('home')]
  const plan=await preview(data,{...options,organization:'projects'})
  const local=api.apply(plan.stamp,true,8,{...prefs,provision:true},{stamp:'0'.repeat(64),profile,confirmed:true})
  const operation=local.operation,first=await settle(operation)
  assert.equal(first.destinations.filter(d=>d.status==='missing').length,1)
  assert.equal(fixture.calls.length,1)
  fixture.result.status=503
  await service.imports.handle({op:'provision',operation,profile,stamp:first.stamp,confirmed:true})
  const failed=await settle(operation)
  assert.equal(failed.destinations.find(d=>!d.global)?.issue,'provisionService')
  assert.equal(failed.progress.added,2)
  const gate=Promise.withResolvers<void>()
  server.state.delayOp='whoami'
  server.state.delay=gate.promise
  try{
    await service.imports.handle({op:'prepare',operation,stamp:failed.stamp})
    await service.imports.handle({op:'stop',operation})
    const stopped=await settle(operation)
    assert.equal(stopped.issue,'memoryCancelled')
    assert.equal(stopped.draft,undefined)
    assert.equal(db.prepare('SELECT 1 FROM memory_sync_jobs').get(),undefined)
  }finally{gate.resolve();server.state.delay=undefined}
  const available=await prepare(operation)
  assert.equal(available.runs.length,1)
  assert.equal(available.runs[0]!.connection,personal)
  assert.equal(available.runs[0]!.summary.messages,2)
  assert.equal(server.pages.size,0)
})

test('Stopping provisioning interrupts only that import and a retry recovers the same source identity',async t=>{
  const {service,api,server,preview,personal,settle}=await connected(t)
  const a=server.peer('alpha'),b=server.peer('beta')
  const fixture=await mockProvisioning(t,server.endpoint,'unused','never')
  const saved=await service.admin({op:'provisioner',base:fixture.base,secret:fixture.secret,server:personal,automatic:false,confirmed:true})
  const plan=await preview([conversation('a','A'),conversation('b','B')],{...options,organization:'projects'})
  const [first,second]=plan.destinations
  fixture.projects.set(first!.projectId,{source:'alpha',token:a.secret})
  fixture.projects.set(second!.projectId,{source:'beta',token:b.secret})
  const profile=saved.provisioning!.id
  const hold=Promise.withResolvers<void>()
  fixture.result.delay=hold.promise
  const {operation}=api.apply(plan.stamp,true,8,{...prefs,provision:true},{profile,stamp:saved.stamp,confirmed:true})
  try{
    await t.waitFor(()=>assert.equal(fixture.calls.length,2))
    const running=await service.imports.handle({op:'status',operation})
    assert.deepEqual(running?.setup,{total:2,linked:0,failed:0,skipped:0})
    await assert.rejects(service.imports.handle({op:'provision',operation,profile,stamp:running!.stamp,confirmed:true}),{issue:'busy'})
    await service.imports.handle({op:'stop',operation})
    const stopped=await settle(operation)
    assert.equal(stopped.issue,'provisionStopped')
    assert.deepEqual(stopped.setup,{total:2,linked:0,failed:0,skipped:0})
    assert.equal(stopped.destinations.filter(d=>d.status==='missing').length,2)
    assert.equal(fixture.calls.length,2)
    fixture.result.delay=undefined
    await service.imports.handle({op:'provision',operation,profile,stamp:stopped.stamp,confirmed:true})
    const completed=await settle(operation)
    assert.deepEqual(completed.setup,{total:2,linked:2,failed:0,skipped:0})
    assert.equal(completed.destinations.filter(d=>d.provisioned).length,2)
    assert.equal(fixture.calls[1]?.key,fixture.calls[2]?.key)
  }finally{hold.resolve()}
})

test('Only approved mixed records contribute to the total, and cancellation stays distinct from indexing',()=>{
  const result=transferProgress([
    {state:'preview',counts:{preview:15},summaries:5,memories:10},
    {state:'cancelled',counts:{indexed:1,committed:1,cancelled:2,skipped:1},summaries:1,memories:1}
  ])
  assert.deepEqual([result.total,result.accepted,result.indexed,result.cancelled,result.skipped],[5,2,1,2,1])
  assert.deepEqual([result.messages,result.summaries,result.memories,result.mixed],[3,1,1,true])
  assert.equal(result.label,'Cancelled')
})

test('Transfer status counts approved jobs once, reads all batch members and never contacts GBrain',async t=>{
  const {db,service,server,personal}=await connected(t)
  const requests=server.state.requests
  const addRun=db.prepare("INSERT INTO memory_sync_runs VALUES (?,?,?,?,1234,'test',?)")
  const addJob=db.prepare(`INSERT INTO memory_sync_jobs(id,connection,run,project,chat,localId,kind,hash,metadata,state,createdAt)
    VALUES (?,?,?,?,'chat',?,'message','hash','{}',?,1234)`)
  function run(id:string,state:string,states:string[],batchId?:string){
    addRun.run(id,unassigned,personal,state,JSON.stringify({messages:states.length,summaries:0,memories:0,batchId}))
    states.forEach((s,i)=>addJob.run(id+'-'+i,personal,id,unassigned,id+'-'+i,s))
  }
  run('unapproved','preview',['preview'])
  run('scanning','building',['preview'])
  run('unknown1','complete',['committed'])
  run('unknown2','complete',['committed'])
  run('current','running',['committed','committed','committed','committed','embedded','indexed','pending','pending','verify','failed'],'one')
  for(let n=0;n<58;n++)run('old-'+n,'complete',['indexed'],'large')
  const status=service.transfers(false)
  assert.equal(status.batches.length,0)
  const p=status.headline!
  assert.deepEqual([p.total,p.accepted,p.percent,p.indexed,p.pending,p.verify,p.failed],[10,6,60,1,2,1,1])
  const detail=service.transfers(true)
  assert.deepEqual(detail.headline,p)
  assert.equal(detail.batches.length,4)
  assert.equal(detail.batches.find(b=>b.id==='large')!.runs.length,58)
  const settings=await service.admin({op:'status'})
  assert.equal(settings.runs.filter(r=>r.summary.batchId==='large').length,58)
  assert.equal(detail.batches.filter(b=>b.origin==='Earlier transfer').length,2)
  assert.deepEqual(detail.batches[0]!.runs[0]!.actions,['pause','cancel','retry'])
  service.history.changeRuns(['current'],'pause')
  assert.equal(service.transfers(false).headline?.paused,1)
  service.history.changeRuns(['current'],'resume')
  assert.equal(service.transfers(false).headline?.active,1)
  assert.equal(server.state.requests,requests)
  assert.ok(!JSON.stringify(detail).includes(server.secret))
})

test('Automatic preparation stops at one review for 46 ready projects, preserving both failed destinations and Personal',async t=>{
  const {service,personal,preview,api,settle,server,db}=await connected(t)
  const fixture=await mockProvisioning(t,server.endpoint,'unused','never')
  const setup=await service.admin({op:'provisioner',base:fixture.base,server:personal,automatic:false,secret:fixture.secret,confirmed:true})
  const plan=await preview(Array.from({length:48},(_,i)=>conversation('chat'+i,'Project '+i)),{...options,organization:'projects'})
  const targets=importDestinations(setup,plan.destinations)
  assert.equal(targets.length,48)
  targets.forEach((d,i)=>{
    const source='test-'+i
    fixture.projects.set(d.project,{source,token:server.peer(source).secret,status:i<2?503:0})
  })
  const grant={profile:setup.provisioning!.id,stamp:setup.stamp,confirmed:true as const}
  const choice={...prefs,mode:'automatic' as const,provision:true}
  let progress=api.apply(plan.stamp,true,50,choice,grant)
  while(!progress.done)progress=api.apply(plan.stamp,true,50,choice,grant)
  const {operation}=progress
  await t.waitFor(async()=>assert.ok(!(await service.imports.handle({op:'status',operation}))?.activity),{timeout:30000})
  const state=await settle(operation)
  assert.ok(state.draft)
  assert.equal(state.draft.stale,false)
  assert.equal(state.runs.length,46)
  assert.equal(state.destinations.filter(d=>d.issue).length,2)
  assert.ok(state.runs.every(r=>r.state==='preview'&&r.connection!==personal&&r.summary.messages===2))
  assert.equal(service.transfers(false).headline,undefined)
  assert.equal(server.calls.filter(c=>c.name==='put_page').length,0)
  await service.imports.handle({op:'start',operation,stamp:state.stamp,confirmed:true,review:state.draft.review})
  const detail=service.transfers(true)
  assert.equal(detail.reviews[0]?.errors,2)
  assert.equal(detail.batches.length,1)
  assert.equal(detail.batches[0]?.runs.length,46)
  assert.equal(detail.headline?.pending,92)
  assert.equal(detail.batches[0]?.omissions.length,2)
  assert.deepEqual(detail.batches[0]?.omissions.map(o=>o.project),state.destinations.filter(d=>d.issue).map(d=>d.project))
  assert.equal(new Set(db.prepare("SELECT json_extract(summary,'$.batchId') id FROM memory_sync_runs").all().map(r=>r.id)).size,1)
  assert.equal(server.pages.size,0)
  for(const p of fixture.projects.values())p.status=0
  await service.imports.handle({op:'provision',operation,profile:grant.profile,stamp:state.stamp,confirmed:true})
  assert.equal((await settle(operation)).destinations.filter(d=>d.source).length,48)
  const repaired=service.transfers(true)
  assert.equal(repaired.batches[0]?.runs.length,46)
  assert.equal(repaired.reviews[0]?.errors,0)
  assert.deepEqual(repaired.batches[0]?.omissions,detail.batches[0]?.omissions)
  const catchUp=(await service.imports.handle({op:'missing'}))!.progress.operation
  await t.waitFor(async()=>assert.ok(!(await service.imports.handle({op:'status',operation:catchUp}))?.activity),{timeout:30000})
  const review=await settle(catchUp)
  assert.equal(review.runs.filter(r=>r.summary.messages).length,2)
  assert.equal(review.runs.reduce((n,r)=>n+r.summary.messages,0),4)
  assert.equal(service.transfers(true).batches.length,1)
  await service.imports.handle({op:'start',operation:catchUp,stamp:review.stamp,review:review.draft!.review,confirmed:true})
  const batches=service.transfers(true).batches
  assert.equal(batches.length,2)
  assert.equal(batches.find(b=>b.origin==='Import')!.runs.length,46)
  const separate=batches.find(b=>b.origin==='Missing messages')!
  assert.equal(separate.runs.length,2)
  assert.equal(separate.exclusions['Already queued'],92)
  assert.equal(service.transfers(false).headline?.total,96)
  assert.equal(server.calls.filter(c=>c.name==='put_page').length,0)
})

test('Automatic setup with no ready projects leaves the local import and permissions untouched',async t=>{
  const {service,preview,api,settle,store,server,db}=await connected(t)
  const plan=await preview([conversation('blocked','Needs access')],{...options,organization:'projects'})
  const before=server.state.requests
  const {operation}=api.apply(plan.stamp,true,8,{...prefs,allBranches:true,mode:'automatic',provision:true})
  const state=await settle(operation)
  assert.equal(state.draft,undefined)
  assert.equal(state.destinations[0]?.status,'missing')
  assert.equal(state.runs.length,0)
  assert.equal(service.transfers(true).headline,undefined)
  assert.ok(store.list().conversations.some(c=>c.title==='Example blocked'))
  assert.equal(db.prepare('SELECT count(*) n FROM memory_sync_jobs').get()!.n,0)
  assert.equal(server.state.requests,before)
})

test('An expired review cannot start and a new preview needs its own approval',async t=>{
  const {service,api,preview,prepare,db,server,settle}=await connected(t)
  const {operation}=api.apply((await preview([conversation('expired')])).stamp,true,8,{...prefs,allBranches:true})
  const original=await prepare(operation)
  db.prepare('UPDATE memory_sync_runs SET createdAt=createdAt-3600001 WHERE id=?').run(original.runs[0]!.id)
  const start={op:'start' as const,operation,stamp:original.stamp,review:original.draft!.review,confirmed:true as const}
  await assert.rejects(service.imports.handle(start),{issue:'changed'})
  assert.ok((await settle(operation)).draft?.stale)
  const next=await prepare(operation)
  assert.notEqual(next.draft?.review,start.review)
  await assert.rejects(service.imports.handle(start),{issue:'changed'})
  assert.equal(service.transfers(false).headline,undefined)
  assert.equal(server.pages.size,0)
})

test('Guided setup waits for preview, and a locked connection makes approval stale',async t=>{
  const {service,personal,preview,api,settle,prepare,server}=await connected(t)
  const local=await preview([conversation('guided')])
  const before=server.state.requests
  const {operation}=api.apply(local.stamp,true,1,{...prefs,mode:'guided'})
  assert.equal((await settle(operation)).draft,undefined)
  assert.equal(server.state.requests,before)
  const state=await prepare(operation)
  await service.admin({op:'lock',id:personal})
  assert.ok((await settle(operation)).draft?.stale)
  await assert.rejects(service.imports.handle({op:'start',operation,review:state.draft!.review,stamp:state.stamp,confirmed:true}),{issue:'changed'})
  assert.equal(server.pages.size,0)
})

test('Completed branches share one prompt, preserve the selected main and let explicit pins outrank it',async t=>{
  const {api,db,service,store,server,preview,prepare,personal,tick}=await connected(t)
  const data=conversation('tree')
  Object.assign(data.mapping,{b:message('q','assistant','Second choice'),
    f:message('a','user','Unanswered prompt'),part:message('f','assistant','Still typing','in_progress')})
  const {operation}=api.apply((await preview([data])).stamp,true,8,{...prefs,allBranches:true})
  const chat=store.list().conversations.find(c=>c.title==='Example tree')!.id
  const id=(text:string)=>String(db.prepare('SELECT id FROM messages WHERE text=?').get(text)!.id)
  const a=id('Response tree'),b=id('Second choice'),q=id('Question tree')
  const main=(tip:string|null)=>store.library.change({op:'main',conversationId:chat,tip})
  main(b)
  const state=await prepare(operation),run=state.runs[0]!
  assert.equal(state.draft?.needed,0)
  assert.deepEqual([run.summary.eligible,run.summary.users,run.summary.assistants],[1,1,2])
  const records=service.history.records({project:unassigned,run:run.id,offset:0}).records
  assert.deepEqual(new Set(records.map(r=>r.id)),new Set([q,a,b]))
  assert.ok(records.every(r=>r.payload))
  assert.doesNotMatch(JSON.stringify(records),/Unanswered prompt|Still typing/)
  await service.imports.handle({op:'start',operation,stamp:state.stamp,review:state.draft!.review,confirmed:true})
  await tick();await tick()
  assert.equal(server.pages.size,3)
  const inventory=service.explorer.inventory
  const view=await inventory.read({project:unassigned})
  assert.deepEqual(view.view.chats.map(dot=>[dot.id,dot.count]),[[chat,3]])
  assert.equal(view.view.sources[0]?.messages,3)
  assert.equal(view.view.sources[0]?.queued,3)
  assert.equal(view.view.sources[0]?.indexed,0)
  assert.equal(view.view.sources[0]?.embedded,0)
  assert.equal(view.view.nativeFacts.length,0)
  const detail=inventory.detail(view,chat)
  assert.deepEqual(detail.messages.map(m=>[m.id,m.parent]),[[q,undefined],[a,q],[b,q]])
  assert.deepEqual((await inventory.search(view,'second choice'))[0]?.messages,[b])
  assert.deepEqual(await inventory.search(view,'Still typing'),[])
  const result=service.transfers(true).batches[0]!
  assert.deepEqual(result.exclusions,run.summary.skipped)
  assert.equal(result.exclusions['Unfinished reply'],1)
  assert.equal(db.prepare('SELECT mainId FROM conversations WHERE id=?').get(chat)?.mainId,b)
  const other=store.create(unassigned)
  const search=async()=> (await service.browse({op:'search',mode:'hybrid',query:'tree',conversationId:other})).items
  const pin=({id,revision}:{id:string;revision:string})=>({id,revision})
  const results=await search()
  const prompt=results.find(r=>r.source.role==='user')!
  const first=results.find(r=>r.source.origin?.id===a)!
  assert.match(first.label,/Alternative branch/)
  assert.equal(prompt.source.replies?.length,2)
  assert.ok(prompt.source.replies![0]!.main)
  const exchange={op:'exchange' as const,conversationId:other,pin:pin(prompt.source)}
  assert.equal((await service.browse(exchange)).items[0]!.source.origin?.id,b)
  assert.equal((await service.browse({...exchange,reply:first.source.remoteId})).items[0]!.source.origin?.id,a)
  await assert.rejects(service.browse({...exchange,reply:'not-an-approved-reply'}),{issue:'memoryScope'})
  const recall=async(external:ReturnType<typeof pin>[]=[])=>(await service.prepare({route,mode:'preview',
    query:{conversationId:other,query:'tree',room:50000,options:{external},represented:[]},
    prompt:'tree',representedText:[],guard:()=>{}})).plan.included.filter(e=>e.source.kind==='external'&&e.source.role==='assistant')
  assert.match((await recall())[0]!.text,/Second choice/)
  const pinned=await recall([pin(first.source)])
  assert.match(pinned[0]!.text,/Response tree/)
  assert.ok(pinned[0]!.required)
  main(a)
  await tick()
  assert.equal((await search()).length,3)
  assert.match((await recall())[0]!.text,/Response tree/)
  main(null)
  assert.ok((await recall()).every(item=>item.label.includes('no main selected')))
  assert.equal(server.pages.size,3)
  const config=service.settings.info()
  await service.admin({op:'defaults',settings:{...config.defaults,automatic:false},confirmed:true})
  const reads=server.state.requests
  assert.equal((await recall()).length,0)
  assert.equal(server.state.requests,reads)
  assert.equal((await search()).length,3)
  await service.admin({op:'withdraw',connection:personal,id:a,confirmed:true})
  await tick()
  assert.equal(server.pages.size,2)
  assert.ok(!(await search()).some(r=>r.source.origin?.id===a))
  await assert.rejects(inventory.read({project:unassigned},view.view.stamp),{issue:'changed'})
  const current=await inventory.read({project:'all'})
  assert.deepEqual(current.view.chats.map(dot=>dot.count),[2])
  assert.deepEqual(inventory.detail(current,chat).messages.map(m=>m.id),[q,b])
  assert.deepEqual(await inventory.search(current,'Response tree'),[])
  assert.equal((await prepare(operation)).runs.find(r=>r.state==='preview')!.summary.messages,0)
  api.apply((await preview([data])).stamp,true,8,{...prefs,allBranches:true})
  assert.deepEqual((await inventory.read({project:'all'})).view.chats.map(dot=>dot.count),[2])
})

test('Only completed, visible ancestry qualifies for linking. A later hidden reply cannot be uploaded',async t=>{
  const {api,db,service,server,personal,preview,settle,prepare,tick}=await connected(t)
  const peer=server.peer('tree')
  const fixture=await mockProvisioning(t,server.endpoint,'tree',peer.secret)
  const setup=await service.admin({op:'provisioner',base:fixture.base,server:personal,automatic:false,secret:fixture.secret,confirmed:true})
  const data=conversation('branched','Branches')
  Object.assign(data.mapping,{b:message('q','assistant','Other reply')})
  const plan=await preview([data],{...options,organization:'projects'})
  const {operation}=api.apply(plan.stamp,true,8,{...prefs,allBranches:true,provision:true},
    {profile:setup.provisioning!.id,stamp:setup.stamp,confirmed:true})
  const state=await settle(operation)
  assert.equal(state.destinations[0]?.provisioned,true)
  assert.equal(peer.pages.size,0)
  const draft=await prepare(operation)
  assert.equal(draft.runs[0]?.summary.messages,3)
  await service.imports.handle({op:'start',operation,stamp:draft.stamp,review:draft.draft!.review,confirmed:true})
  const prompt=db.prepare(`SELECT chat,metadata FROM memory_sync_jobs WHERE run=?
    AND json_extract(metadata,'$.message.role')='user'`).get(draft.runs[0]!.id)!
  const tips=JSON.parse(String(prompt.metadata)).branchTips as string[]
  assert.equal(tips.length,2)
  db.prepare('INSERT INTO graph_states VALUES (?,1,0,?)').run(prompt.chat!,JSON.stringify({hiddenMessages:[tips[0]]}))
  await tick();await tick()
  assert.equal(peer.pages.size,2)
  assert.ok([...peer.pages.values()].some(p=>p.content.includes('Question branched')))
  assert.ok([...peer.pages.keys()].some(id=>id.endsWith(tips[1]!)))
  assert.ok(![...peer.pages.keys()].some(id=>id.endsWith(tips[0]!)))
  assert.equal(service.transfers(false).headline?.skipped,1)
})

test('Missing messages uses closed receipts, excludes Settings writes and sends just the omitted sibling once',async t=>{
  const {api,db,service,store,server,preview,settle,tick,personal}=await connected(t)
  const data=conversation('old')
  Object.assign(data.mapping,{b:message('q','assistant','Missed reply')})
  const original=api.apply((await preview([data])).stamp,true,8,prefs)
  await service.imports.handle({op:'finish',operation:original.operation,confirmed:true})
  const chat=store.list().conversations.find(c=>c.title==='Example old')!.id
  const tip=String(db.prepare("SELECT id FROM messages WHERE text='Response old'").get()!.id)
  const single=await service.history.analyze({project:unassigned,chats:[chat],paths:{[chat]:tip},messages:true,
    unambiguous:true,assistants:true,summaries:false,memories:false})
  service.history.changeRuns([single.id],'start')
  await tick()
  assert.equal(server.pages.size,2)
  const scan=async()=>settle((await service.imports.handle({op:'missing'}))!.progress.operation)
  const draft=await scan()
  assert.deepEqual(draft.progress.catchUp,{imports:1,unmatched:0})
  const operation=draft.progress.operation
  const pending=draft.runs[0]!
  assert.equal(pending.summary.unchanged,2)
  assert.equal(pending.summary.messages,1)
  assert.equal(server.pages.size,2)
  const record=service.history.records({project:unassigned,run:pending.id,offset:0}).records[0]!
  assert.match(record.payload!,/Missed reply/)
  const meta=JSON.parse(String(db.prepare('SELECT metadata FROM memory_sync_jobs WHERE run=?').get(pending.id)!.metadata))
  assert.equal(meta.textImportId,original.operation)
  assert.equal(meta.importId,operation)
  const start={op:'start' as const,operation,stamp:draft.stamp,review:draft.draft!.review,confirmed:true as const}
  await service.imports.handle(start)
  assert.equal((await scan()).runs[0]?.summary.skipped['Already queued'],1)
  assert.equal(service.transfers(true).batches[0]?.origin,'Missing messages')
  await tick()
  const done=await scan()
  assert.equal(done.runs[0]?.summary.unchanged,3)
  assert.equal(done.runs[0]?.summary.messages,0)
  assert.deepEqual(done.runs[0]?.summary.skipped,{})
  assert.equal(server.pages.size,3)
  assert.equal(server.calls.filter(c=>c.name==='put_page').length,3)
  await service.admin({op:'withdraw',id:record.id,connection:personal,confirmed:true})
  await tick()
  assert.equal((await scan()).runs[0]?.summary.skipped['Previously withdrawn'],1)
  assert.equal(server.pages.size,2)
  assert.equal(db.prepare('SELECT state FROM import_operations WHERE id=?').get(original.operation)?.state,'closed')
})

test('A competing approval stales a catch-up review. Cancelled uncertain writes reconcile after restart on the original request',async t=>{
  const {api,db,service,server,preview,prepare,settle,tick,reopen,vault}=await connected(t)
  const {operation}=api.apply((await preview([conversation('concurrent')])).stamp,true,8,{...prefs,allBranches:true})
  const original=await prepare(operation)
  const missing=await settle((await service.imports.handle({op:'missing'}))!.progress.operation)
  const catchUp=missing.progress.operation
  assert.equal(missing.runs[0]!.summary.messages,2)
  const approved=await service.imports.handle({op:'start',operation,stamp:original.stamp,review:original.draft!.review,confirmed:true})
  const run=approved!.runs[0]!
  await assert.rejects(service.imports.handle({op:'start',operation:catchUp,stamp:missing.stamp,
    review:missing.draft!.review,confirmed:true}),{issue:'changed'})
  assert.ok((await settle(catchUp)).draft?.stale)
  assert.equal(service.transfers(false).headline?.total,2)
  server.state.drop='put_page'
  await tick()
  assert.equal(server.pages.size,2)
  const uncertain=String(db.prepare("SELECT id FROM memory_sync_jobs WHERE state='verify'").get()!.id)
  await service.imports.handle({op:'control',operation,run:run.id,action:'cancel',confirmed:true})
  const checking=await settle((await service.imports.handle({op:'missing'}))!.progress.operation)
  assert.equal(checking.runs[0]?.summary.skipped['Awaiting receipt'],1)
  assert.equal(checking.runs[0]?.summary.messages,0)
  service.close()
  const next=reopen(),recovered=new MemoryService(next,vault,false)
  t.after(()=>recovered.close())
  // A cancelled run stays cancelled even if its receipt check exhausts
  // retries and the user requests another lookup.
  next.library.db.prepare("UPDATE memory_sync_jobs SET state='failed',issue='memoryUnavailable' WHERE id=?").run(uncertain)
  const cancelled=recovered.transfers(true).batches[0]!.runs[0]!
  assert.deepEqual(cancelled.actions,['verify'])
  await assert.rejects(recovered.admin({op:'run',id:cancelled.id,action:'retry',confirmed:true}),{issue:'changed'})
  await recovered.admin({op:'runs',ids:[cancelled.id],action:'verify',confirmed:true})
  assert.equal(recovered.transfers(true).batches[0]!.runs[0]!.state,'cancelled')
  assert.equal(recovered.transfers(false).headline?.verify,1)
  await recovered.sync.tick()
  assert.equal(server.calls.find(c=>c.name==='get_write_request')?.args.request_id,uncertain)
  assert.equal(server.calls.filter(c=>c.name==='put_page').length,2)
  assert.equal(recovered.transfers(false).headline?.accepted,2)
  const recheck=await recovered.imports.handle({op:'missing'})
  const status=()=>recovered.imports.handle({op:'status',operation:recheck!.progress.operation})
  await t.waitFor(async()=>assert.ok((await status())!.draft))
  assert.equal((await status())!.runs[0]?.summary.unchanged,2)
})

test('Catch-up scans only finished imports, reports unmatched older records and leaves failures on their retry route',async t=>{
  const {api,db,service,preview,settle,start}=await connected(t)
  const earlier=api.apply((await preview([conversation('legacy')])).stamp,true,8)
  db.prepare('UPDATE import_history SET textImportId=NULL WHERE textImportId=?').run(earlier.operation)
  const imported=api.apply((await preview([conversation('new')])).stamp,true,8,prefs)
  const run=await start(imported.operation)
  db.prepare("UPDATE memory_sync_jobs SET state='failed',issue='memoryUnavailable' WHERE run=?").run(run.id)
  const partial=api.apply((await preview([conversation('partial'),conversation('later')])).stamp,true,1)
  assert.equal(partial.done,false)
  const review=await settle((await service.imports.handle({op:'missing'}))!.progress.operation)
  assert.deepEqual(review.progress.catchUp,{imports:1,unmatched:2})
  assert.equal(review.progress.total,1)
  assert.equal(review.runs[0]!.summary.messages,0)
  assert.equal(review.runs[0]!.summary.skipped['Retry previous transfer'],2)
  assert.equal(service.transfers(true).batches[0]?.runs[0]?.counts.failed,2)
})

test('Optional search checks a single accepted message, requires a semantic first hit and leaves receipt counts untouched',async t=>{
  const {api,service,server,preview,start,tick,personal,db}=await connected(t)
  const first=api.apply((await preview([conversation('sample')])).stamp,true,8,prefs)
  server.state.embedding='embedded'
  const run=await start(first.operation)
  const empty=await service.searchTransfer({op:'samples',run:run.id,offset:0})
  assert.ok('messages' in empty&&!empty.messages.length)
  await tick()
  const before=server.state.requests
  const progress=service.transfers(true).headline!
  assert.equal(progress.label,'Transfer complete')
  assert.equal(service.transfers(true).batches[0]?.runs[0]?.hasAcceptedMessage,true)
  assert.deepEqual([progress.accepted,progress.indexed,progress.embedded],[2,0,2])
  const page=await service.searchTransfer({op:'samples',run:run.id,offset:0})
  assert.ok('messages' in page)
  assert.equal(page.messages.length,2)
  assert.equal(page.source,'personal')
  assert.equal(server.state.requests,before)
  const sample=page.messages[0]!
  const local=String(db.prepare('SELECT localId FROM memory_sync_jobs WHERE id=?').get(sample.job)!.localId)
  const slug=String(db.prepare('SELECT remoteId FROM memory_projections WHERE localId=?').get(local)!.remoteId)
  const input={op:'check' as const,run:run.id,job:sample.job,question:'Where was that discussed?',confirmed:true as const}
  server.state.semanticPage=slug
  assert.deepEqual(await service.searchTransfer(input),{verified:true})
  assert.deepEqual(server.calls.filter(c=>c.name==='search'||c.name==='query').map(c=>c.args.source_id),['personal','personal'])
  server.state.degraded=[{stage:'reranker_skipped',reason:'no_key'}]
  assert.deepEqual(await service.searchTransfer(input),{verified:true})
  server.state.degraded.push({stage:'vector_search'})
  assert.deepEqual(await service.searchTransfer(input),{verified:false})
  server.state.degraded=[null]
  assert.deepEqual(await service.searchTransfer(input),{verified:false})
  server.state.degraded=[]
  server.state.semanticPage='unknown-page'
  assert.deepEqual(await service.searchTransfer(input),{verified:false})
  server.state.semanticPage=''
  assert.deepEqual(await service.searchTransfer(input),{verified:false})
  assert.deepEqual(service.transfers(true).headline,progress)
  const next=api.apply((await preview([conversation('unrelated')])).stamp,true,8,prefs)
  const other=await start(next.operation)
  const count=server.state.requests
  await assert.rejects(service.searchTransfer({...input,run:other.id}),{issue:'changed'})
  await service.admin({op:'withdraw',connection:personal,id:local,confirmed:true})
  await assert.rejects(service.searchTransfer(input),{issue:'changed'})
  assert.equal(server.state.requests,count)
})

test('Move · a partially delivered import moves exactly its committed pages without redirecting the backlog',async t=>{
  const {api,db,service,store,server,preview,start,tick}=await connected(t)
  const a=store.library.change({op:'create',name:'Initial destination'})
  const b=store.library.change({op:'create',name:'New destination'})
  const source=await simulatedMemory(t,'initial'),target=await simulatedMemory(t,'new')
  const from=await source.enable(service,a),to=await target.enable(service,b)
  const input=conversation('mid-transfer')
  Object.assign(input.mapping,{next:message('a','user','Second question'),reply:message('next','assistant','Second reply')})
  const {operation}=api.apply((await preview([input],{...options,projectId:a})).stamp,true,8,prefs)
  const run=await start(operation)
  await tick()
  const committed=[...source.pages.keys()].sort()
  assert.equal(committed.length,2)
  const chat=store.list().conversations.find(c=>c.title===input.title)!.id
  const pending=db.prepare("SELECT id,connection FROM memory_sync_jobs WHERE run=? AND state='pending'").all(run.id)
  assert.equal(pending.length,2)
  service.changeProject({op:'move',projectId:b,chats:[chat]})
  for(let n=0;n<6;n++)await tick()
  assert.deepEqual([...target.pages.keys()].sort(),committed)
  assert.equal(source.pages.size,0)
  assert.equal(server.pages.size,0)
  assert.equal(target.calls.filter(c=>c.name==='put_page').length,2)
  assert.equal(db.prepare("SELECT count(*) n FROM memory_projections WHERE connection=? AND state='active'").get(to)?.n,2)
  for(const {id} of pending){
    const job=db.prepare('SELECT connection,state FROM memory_sync_jobs WHERE id=?').get(id!)
    assert.equal(job?.state,'skipped')
    assert.equal(job?.connection,from)
  }
})
