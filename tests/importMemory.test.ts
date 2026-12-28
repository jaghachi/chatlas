import assert from 'node:assert/strict'
import {writeFileSync} from 'node:fs'
import test,{type TestContext} from 'node:test'
import {defaults,initialPolicy,inherited} from '../src/core/memory'
import {importDestinations,importTargets} from '../src/core/importMemory'
import {policyModel} from '../src/core/memoryPolicy'
import {Vault} from '../src/main/credentials/vault'
import {MemoryService} from '../src/main/memory/service'
import {pathTips} from '../src/main/memory/migration'
import {simulatedMemory} from './memoryFixture'
import {mockProvisioning} from './provisioningFixture'
import {initialImportMemory,type ImportOptions} from '../src/core/archives'
import {unassigned} from '../src/core/library'
import {Archives} from '../src/main/storage/archives'
import {importChats,importMembers,importOperation,importProjects} from '../src/main/storage/importScope'
import {temporary} from './helpers'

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
  assert.equal(model.nodes.get(a!)?.capture,'off')
  assert.equal(model.nodes.get(a!)?.summaries,false)
  assert.equal(model.nodes.get(a!)?.project.recall,false)
  assert.equal(model.decide(a!,b!).effective,false)
  assert.equal(model.decide(unassigned,b!).effective,false)
  assert.equal(model.decide(b!,unassigned).effective,false)
  assert.equal(db.prepare('SELECT * FROM memory_sync_jobs').get(),undefined)
  const visible=JSON.stringify([state,retried,db.prepare('SELECT * FROM import_operations').all(),db.prepare('SELECT * FROM import_receipts').all()])
  for(const secret of [first.secret,second.secret,fixture.secret,server.secret])assert.ok(!visible.includes(secret))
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
  const {db,api,service,server,store,preview,status}=await connected(t)
  const project=store.library.change({op:'create',name:'Only this project'})
  const peer=server.peer('single')
  const config=await service.admin({op:'connect',connection:{...server.connection(project),sourceId:'single'},secret:peer.secret,confirmed:true})
  const connection=config.connections.find(c=>c.owner===project)!.id
  await service.admin({op:'bind',project,binding:{...inherited,mode:'isolated'},confirmed:true})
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
  assert.equal(service.settings.info().bindings[project]?.mode,'isolated')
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
