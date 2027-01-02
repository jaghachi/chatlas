import { downgradeMoves } from './helpers'
import test,{type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {defaults,inherited,initialPolicy,type HistoryScope,type MemoryBinding,type WorkspacePolicy} from '../src/core/memory'
import {personalNode,policyModel} from '../src/core/memoryPolicy'
import {unassigned as global,type ExternalSource} from '../src/core/library'
import {Connections,type Provider} from '../src/core/connections'
import {Turns} from '../src/core/turns'
import {Vault} from '../src/main/credentials/vault'
import {MemoryService} from '../src/main/memory/service'
import {allowedSources,bindings} from '../src/main/storage/memoryScope'
import {simulatedMemory} from './memoryFixture'
import {mockProvisioning} from './provisioningFixture'
import {pending,request,route,temporary} from './helpers'

function setup(t:TestContext){
  const temp=temporary(t)
  const {store}=temp,lib=store.library,db=lib.db
  const vault=Vault.sessionOnly('')
  const service=new MemoryService(store,vault,false)
  const provider:Provider={
    async models(){return [route.model,'test:2']},
    async inspect(){return route},
    async *stream(){yield {kind:'text',text:'A derived response with solution'};yield {kind:'end',status:'completed'}}
  }
  const turns=new Turns(store,new Connections(store,provider),()=>{})
  t.after(()=>{turns.shutdown();service.close()})
  const project=(name:string)=>lib.change({op:'create',name})
  const status=()=>service.admin({op:'status'})
  const apply=(policy:Partial<WorkspacePolicy>,provider:'gbrain'|'native'='gbrain',automatic=true)=>
    service.admin({op:'defaults',settings:{...defaults,provider,automatic,policy:{...initialPolicy,...policy}},confirmed:true})
  const bind=async(id:string,values:Partial<MemoryBinding>={})=>{
    const old=(await status()).bindings[id]
    return service.admin({op:'bind',project:id,confirmed:true,binding:{
      ...inherited,mode:'inherit',captureMode:'inherit',summaries:'inherit',...old,...values}})
  }
  async function link(from:string,to:string,enabled=true,both=false){
    return service.admin({op:'link',from,to,enabled,both,confirmed:true,stamp:(await status()).stamp})
  }
  const add=(chat:string,text:string,answer='Solution',parentId:string|null=null)=>{
    const attempt=pending(chat)
    store.commit({attempt,selectionAtStart:parentId,newPrompt:{text,parentId}})
    store.save({...attempt,status:'completed',text:answer})
    return attempt
  }
  const row=(id:string)=>bindings(db,id).allowed.map(d=>d.to).sort()
  const tick=async()=>{db.exec('UPDATE memory_sync_jobs SET nextAt=0');await service.sync.tick()}
  return {...temp,lib,db,service,turns,project,status,apply,bind,link,add,row,tick,vault}
}
const everyone={global:'all',projects:'all',shareGlobal:true,shareProjects:true,sharePersonal:true} as const
const history:HistoryScope={project:global,chats:[],paths:{},unambiguous:true,messages:true,assistants:true,memories:false,summaries:false}

test('Functional matrix · independent Global, Personal, own, selected, isolated and disabled policies',async t=>{
  const {project,apply,bind,row,status,link,lib,service}=setup(t)
  const a=project('Chatlas'),b=project('TrueNAS'),c=project('Robotics'),d=project('Electronics'),p=project('Private')
  await apply({...everyone,projects:'own'},'native')
  await bind(a,{mode:'custom',selected:[global,b]})
  await bind(c,{mode:'custom',selected:[global,d]})
  await bind(p,{mode:'isolated'})
  const expected=[[global,a,b,c,d],[global,a,b],[b],[global,c,d],[d],[p]]
  for(const [i,key] of [global,a,b,c,d,p].entries())assert.deepEqual(row(key),expected[i]!.sort())
  await assert.rejects(link(a,p),{issue:'memoryScope'})
  await assert.rejects(link(p,global),{issue:'memoryScope'})
  await bind(b,{visibility:{global:true,projects:'none',selected:[]}})
  assert.deepEqual(row(a),[global,a].sort())
  assert.equal(policyModel(await status()).decide(a,b).reason,'Blocked by source visibility')
  const before=await status()
  await link(a,b)
  assert.ok(row(a).includes(b))
  assert.deepEqual(row(b),[b])
  await assert.rejects(service.admin({op:'link',from:b,to:c,enabled:true,both:false,stamp:before.stamp,confirmed:true}),{issue:'changed'})
  await link(b,d,true,true)
  assert.ok(!row(a).includes(d))
  assert.deepEqual(row(d),[b,d].sort())
  await link(b,d,false)
  assert.deepEqual(row(b),[b])
  assert.ok(row(d).includes(b))
  lib.change({op:'rename',projectId:b,name:'Renamed'})
  assert.ok(row(a).includes(b))
  await bind(b,{mode:'disabled'})
  assert.deepEqual(row(b),[])
  assert.ok(!row(a).includes(b)&&!row(global).includes(b))
})

test('Inheritance, stable layout, persistent exclusions, dynamic inclusion and larger workspaces',async t=>{
  const {store,project,apply,row,link,status,service,reopen,vault}=setup(t)
  const a=project('A'),b=project('B')
  await apply({...everyone,future:false},'native')
  const c=project('C')
  assert.ok(!row(global).includes(c))
  assert.deepEqual(row(c),[c])
  await link(a,b,false)
  await apply(everyone,'native')
  for(let i=0;i<10;i++)project('Further '+i)
  assert.equal(row(global).length,14)
  assert.equal(row(a).length,13)
  assert.ok(!row(a).includes(b)&&row(a).includes(c))
  const chat=store.create(a)
  const policy=store.policy(chat),stamp=(await status()).stamp
  const positions={[a]:{x:130,y:-314},[personalNode]:{x:0,y:9}}
  await service.admin({op:'layout',positions,reset:false})
  assert.equal(store.policy(chat),policy)
  assert.equal((await status()).stamp,stamp)
  service.close()
  const next=new MemoryService(reopen(),vault,false)
  try{
    const state=await next.admin({op:'status'})
    assert.deepEqual(state.positions,positions)
    assert.ok(!policyModel(state).decide(a,b).effective)
    assert.equal(policyModel(state).decide(a,c).inherited,true)
    assert.deepEqual((await next.admin({op:'layout',positions:{},reset:true})).positions,{})
  }finally{next.close()}
})

test('Zero projects · Personal GBrain captures complete exchanges with role, paired recovery and long-message search',async t=>{
  const {id,apply,service,add,tick,turns,store,status}=setup(t)
  const remote=await simulatedMemory(t)
  const personal=await remote.connect(service,'personal')
  const before=remote.state.requests
  add(id,'Older history')
  await apply({personal,capture:'complete'})
  assert.equal(remote.state.requests,before)
  assert.equal((await status()).activity.pending,undefined)
  const fresh=store.create()
  const answer=add(fresh,'Can both programs fit?', 'Visible plan. <think>hidden internal reasoning</think>\n'+
    '街'.repeat(98000)+' Force num_gpu 99 for the GPU.\npassword="not a test value to disclose"')
  assert.equal((await status()).activity.pending,2)
  await tick()
  assert.equal(remote.pages.size,2)
  assert.equal(remote.facts.size,0)
  const content=JSON.stringify([...remote.pages])
  assert.doesNotMatch(content,/hidden internal|not a test value|Older history/)
  assert.match(content,/Force num_gpu 99/)
  const search=await service.browse({conversationId:id,op:'search',mode:'hybrid',query:'num_gpu'})
  const assistant=search.items.find(i=>i.source.role==='assistant')!
  assert.match(assistant.label,/unverified/)
  assert.match(assistant.text,/num_gpu 99/)
  assert.equal(assistant.source.exchange,answer.promptId)
  assert.equal(assistant.source.model,route.model)
  assert.equal(assistant.canExtract,false)
  const pin=({id,revision}:ExternalSource)=>({id,revision})
  const prompt=(await service.browse({conversationId:id,op:'exchange',pin:pin(assistant.source)})).items[0]!
  assert.equal(prompt.source.role,'user')
  assert.match(prompt.text,/both programs/)
  assert.equal((await service.browse({conversationId:id,op:'exchange',pin:pin(prompt.source)})).items[0]?.source.id,assistant.source.id)
  const query=request(id,null,'num_gpu')
  const preview=await turns.preview(query)
  assert.ok(preview.recall?.included.some(e=>e.text.includes('num_gpu 99')&&e.label.includes('unverified')))
  const retry=await turns.preview({...query,model:'test:2'})
  assert.deepEqual(retry.recall?.included,preview.recall?.included)
  await turns.start({...query,stamp:preview.stamp,operationId:randomUUID(),shared:true})
  await t.waitFor(()=>assert.equal(store.hasOpen(id),false))
  assert.equal(remote.calls.filter(r=>r.name==='put_page').length,2)
  const again=await service.admin({op:'analyze',scope:{...history,chats:[fresh]}})
  assert.equal(again.preview!.summary.unchanged,2)
})

test('Saved records include automatic captures without changing the approved transfer or counting uncertain writes twice',async t=>{
  const {id,apply,service,add,tick,store}=setup(t)
  const remote=await simulatedMemory(t)
  const personal=await remote.connect(service,'personal')
  add(id,'Transferred history')
  await apply({personal,capture:'complete'})
  const status=()=>service.transfers(false)
  assert.equal(status().saved.total,0)
  assert.equal(status().headline,undefined)
  const run=await service.history.analyze({...history,chats:[id]})
  service.history.changeRuns([run.id],'start')
  assert.equal(status().saved.pending,0)
  assert.equal(status().headline?.pending,2)
  await tick()
  const batch=status().headline
  assert.equal(batch?.accepted,2)
  assert.equal(status().saved.automatic,0)
  const fresh=store.create()
  assert.equal(status().saved.total,2)
  const turn=add(fresh,'A new conversation')
  assert.deepEqual(status().saved,{total:2,messages:2,automatic:0,summaries:0,facts:0,pending:2,issues:0})
  remote.state.drop='put_page'
  await tick()
  assert.equal(status().saved.total,3)
  assert.equal(status().saved.pending,1)
  await tick()
  const before=remote.state.requests
  assert.deepEqual(status().saved,{total:4,messages:4,automatic:2,summaries:0,facts:0,pending:0,issues:0})
  assert.deepEqual(service.transfers(true).saved,status().saved)
  assert.deepEqual(status().headline,batch)
  assert.equal(remote.state.requests,before)
  assert.equal(remote.calls.filter(c=>c.name==='put_page').length,4)
  await service.admin({op:'withdraw',connection:personal,id:turn.answerId,confirmed:true})
  await tick()
  assert.equal(status().saved.total,3)
  assert.equal(status().saved.automatic,1)
  assert.deepEqual(status().headline,batch)
})

test('Scoped native multi-source recall and search exclude denied owners and never submit an empty filter',async t=>{
  const {project,apply,bind,id,link,turns,service,db}=setup(t)
  const server=await simulatedMemory(t,'home'),b=project('B'),c=project('C')
  const peer=server.peer('orchard')
  const closed=server.peer('unrelated')
  server.who.read_sources.push('orchard','unrelated')
  const grants=await service.admin({op:'connect',connection:server.connection('personal'),secret:server.secret,multi:true,confirmed:true})
  const personal=grants.connections[0]!.id
  async function assign(project:string,sourceId:string,secret:string){
    const saved=await service.admin({op:'connect',connection:{...server.connection(project),sourceId},secret,confirmed:true})
    return bind(project,{connection:saved.connections.find(c=>c.sourceId===sourceId)!.id})
  }
  await assign(b,'orchard',peer.secret)
  await assign(c,'unrelated',closed.secret)
  await apply({...everyone,personal})
  await bind(c,{mode:'isolated'})
  server.pages.set('same',{revision:'1',content:'Home record'})
  peer.pages.set('same',{revision:'1',content:'Project record'})
  closed.pages.set('same',{revision:'1',content:'Never disclose'})
  const preview=await turns.preview(request(id))
  assert.deepEqual(preview.recall!.included.map(e=>e.text),['Home record','Project record'])
  const calls=server.calls.filter(c=>c.name==='recall')
  assert.equal(calls.length,1)
  assert.deepEqual(calls[0]?.args.source_ids,['home','orchard'])
  assert.equal(calls[0]?.args.source_id,undefined)
  const result=await service.browse({op:'search',conversationId:id,all:true,query:'record'})
  assert.equal(result.items.length,2)
  assert.deepEqual(server.calls.find(c=>c.name==='query')!.args.source_ids,['home','orchard'])
  assert.deepEqual(allowedSources(db,global,true),[])
  assert.equal(service.settings.activeInfo(id).global,true)
  const requests=server.state.requests
  const forbidden=await service.prepare({query:{conversationId:id,query:'private',represented:[],room:1000,projectOnly:true},
    prompt:'private',representedText:[],route,mode:'preview',guard:()=>{}})
  assert.deepEqual(forbidden.plan.included,[])
  assert.equal(server.state.requests,requests)
  await link(global,b,false)
  await assert.rejects(turns.start({...request(id),stamp:preview.stamp,operationId:randomUUID(),shared:true}),{issue:'changed'})
  await apply({personal,global:'custom',globalSources:[]})
  const count=server.state.requests
  assert.deepEqual(allowedSources(db,global),[])
  assert.equal((await turns.preview(request(id))).recall,undefined)
  assert.equal(server.state.requests,count)
})

test('No indirect disclosure through a captured reply, a historical transfer, a cited fact, or a previously assembled turn',async t=>{
  const {project,apply,bind,link,turns,store,service,tick,db}=setup(t)
  const a=project('Consumer'),b=project('Writer'),c=project('Source')
  const first=await simulatedMemory(t,'first'),writer=await simulatedMemory(t,'writer'),source=await simulatedMemory(t,'source')
  await apply({capture:'complete'})
  for(const [id,peer] of [[a,first],[b,writer],[c,source]] as const)await bind(id,{connection:await peer.connect(service,id)})
  await link(a,b)
  await link(b,c)
  const chat=store.create(b)
  source.facts.set('private',{fact:'Restricted private source'})
  const input=request(chat,null,'Use available evidence')
  const preview=await turns.preview(input)
  assert.ok(preview.recall?.included.some(e=>e.text.includes('Restricted')))
  const ref=await turns.start({...input,stamp:preview.stamp,shared:true,operationId:randomUUID()})
  await t.waitFor(()=>assert.equal(store.hasOpen(chat),false))
  await tick()
  assert.equal(writer.pages.size,1)
  assert.doesNotMatch(JSON.stringify([...writer.pages]),/derived response|Restricted/)
  const selection=await service.admin({op:'analyze',scope:{...history,project:b}})
  assert.equal(selection.preview!.summary.messages,0)
  const sourceRef={id:ref.answerId,conversationId:chat,revision:0,kind:'message' as const,start:0,end:5}
  await assert.rejects(service.action({op:'remember',kind:'fact',text:'Derived',personal:false,source:sourceRef,confirmed:true,conversationId:chat}),{issue:'restricted'})
  await link(b,c,false)
  const next=await turns.preview(request(chat,ref.answerId,'Continue'))
  assert.doesNotMatch(JSON.stringify(next.messages),/derived response|Restricted/)
  assert.match(JSON.stringify(next.messages),/omitted because memory access changed/)
  assert.ok(store.read(chat).messages[1]?.text.includes('derived response'))
  assert.deepEqual(allowedSources(db,a),[...allowedSources(db,a,true),...allowedSources(db,b,true)])
  const ownerCalls=source.state.requests
  const other=await turns.preview(request(store.create(a)))
  assert.doesNotMatch(JSON.stringify(other.messages),/derived response|Restricted/)
  assert.equal(source.state.requests,ownerCalls)
})

test('Unavailable peers report partial recall. Offline isolation, disabled capture and grant changes never redirect writes',async t=>{
  const {store,service,project,turns,apply,add,bind,tick,db}=setup(t)
  const home=await simulatedMemory(t,'home'),a=await simulatedMemory(t,'one'),b=await simulatedMemory(t,'two')
  const id=project('A'),other=project('B'),chat=store.create(id)
  const personal=await home.connect(service,'personal')
  await apply({...everyone,personal,capture:'complete'})
  await bind(id,{connection:await a.connect(service,id)})
  await bind(other,{connection:await b.connect(service,other)})
  a.facts.set('yes',{fact:'Local fact'})
  b.state.offline=true
  const first=await turns.preview(request(chat))
  assert.deepEqual(first.recall?.included.map(e=>e.text),['Local fact'])
  assert.equal(first.recall?.unavailable?.length,1)
  const settings=(await service.admin({op:'status'})).defaults
  await service.admin({op:'defaults',settings:{...settings,review:'inline'},confirmed:true})
  const partial=await turns.preview(request(chat))
  assert.equal(partial.recall?.unavailable?.length,1)
  assert.equal(partial.recall?.review,true)
  const counts=[home.state.requests,b.state.requests]
  await bind(id,{mode:'isolated'})
  a.state.offline=true
  await assert.rejects(turns.preview(request(chat)),{issue:'memoryUnavailable'})
  assert.deepEqual([home.state.requests,b.state.requests],counts)
  a.state.offline=false
  add(chat,'queued')
  await bind(id,{mode:'disabled'})
  add(store.create(id),'do not capture')
  const prev=a.state.requests
  assert.equal((await turns.preview(request(chat))).recall,undefined)
  await tick()
  assert.equal(a.state.requests,prev)
  assert.equal(db.prepare("SELECT count(*) n FROM memory_sync_jobs WHERE state='pending'").get()!.n,2)
  await bind(id,{mode:'own',captureMode:'prompts'})
  await tick()
  assert.equal(a.pages.size,1)
  assert.doesNotMatch(JSON.stringify([...a.pages]),/Solution|do not capture/)
  assert.equal(home.pages.size,0)
  assert.equal(b.pages.size,0)
  assert.equal((await service.admin({op:'status'})).activity.pending,1)
})

test('Workspace transfer keeps Personal and isolated destinations separate, pauses and never copies disabled projects',async t=>{
  const {id,store,project,apply,service,bind,add,tick,db}=setup(t)
  const a=project('Office'),b=project('Private'),c=project('Disabled')
  const home=await simulatedMemory(t,'home'),office=await simulatedMemory(t,'work'),privateSource=await simulatedMemory(t,'private')
  add(id,'Personal records')
  add(store.create(a),'Office records')
  add(store.create(b),'Private records')
  add(store.create(c),'Disabled records')
  const personal=await home.connect(service,'personal')
  await apply({...everyone,personal})
  await bind(a,{connection:await office.connect(service,a)})
  await bind(b,{connection:await privateSource.connect(service,b),mode:'isolated'})
  await bind(c,{provider:'disabled'})
  const before=[home.state.requests,office.state.requests,privateSource.state.requests]
  const batch={op:'batch',scope:history,projects:[global,a,b,c]} as const
  const preview=await service.admin({...batch,projects:[...batch.projects]})
  assert.equal(preview.runs.length,3)
  assert.equal(preview.omissions?.[0]?.project,c)
  assert.ok(preview.runs.every(r=>r.summary.messages===2))
  assert.deepEqual([home.state.requests,office.state.requests,privateSource.state.requests],before)
  const ids=preview.runs.map(r=>r.id)
  const run=(action:'start'|'pause'|'resume')=>service.admin({op:'runs',ids,action,confirmed:true})
  await run('start')
  const transfers=service.transfers(true)
  assert.equal(transfers.batches.length,1)
  assert.equal(transfers.batches[0]?.origin,'Settings')
  assert.deepEqual(transfers.batches[0]?.omissions,[{project:c,name:'Disabled',reason:'Memory disabled'}])
  assert.equal(transfers.headline?.total,6)
  await run('pause')
  await tick()
  assert.equal(home.pages.size+office.pages.size+privateSource.pages.size,0)
  await run('resume')
  for(let i=0;i<3;i++)await tick()
  assert.equal(db.prepare("SELECT count(*) n FROM memory_sync_runs WHERE state='complete'").get()!.n,3)
  for(const [remote,word] of [[home,'Personal'],[office,'Office'],[privateSource,'Private']] as const){
    assert.equal(remote.pages.size,2)
    assert.deepEqual([...remote.pages.values()].map(p=>p.content.match(/(Personal|Office|Private|Disabled) records/)?.[1]).filter(Boolean),[word])
  }
  const repeat=await service.admin({...batch,projects:[...batch.projects]})
  assert.ok(repeat.runs.filter(r=>r.state==='preview').every(r=>r.summary.unchanged===2 && r.summary.messages===0))
})

test('Native sharing retrieves permitted user and assistant text and cannot chain permissions',async t=>{
  const {project,apply,bind,store,link,turns,add,lib,id}=setup(t)
  const a=project('Reader'),b=project('Owner'),c=project('Another')
  await apply({global:'all',shareGlobal:true},'native')
  const owner=store.create(b),consumer=store.create(a)
  add(owner,'Cobalt question','Cobalt solution')
  add(store.create(c),'Cobalt restricted','Cobalt private')
  await link(a,b)
  await link(b,c)
  const ask=(chat:string)=>turns.preview(request(chat,null,'Cobalt'))
  const view=await ask(consumer)
  assert.deepEqual(view.recall!.included.map(e=>e.text).sort(),['Cobalt question','Cobalt solution'])
  const answer=await turns.start({...request(consumer,null,'Cobalt'),stamp:view.stamp,operationId:randomUUID(),shared:true})
  await t.waitFor(()=>assert.equal(store.hasOpen(consumer),false))
  lib.memory({op:'remember',conversationId:consumer,scope:'project',kind:'fact',text:'Cobalt derived',accepted:true,
    sources:[{conversationId:consumer,id:answer.answerId,revision:0,kind:'message',start:0,end:4}]})
  await link(c,a)
  assert.doesNotMatch(JSON.stringify((await ask(store.create(c))).recall),/Cobalt derived|Cobalt solution/)
  await bind(b,{mode:'isolated'})
  assert.equal((await ask(consumer)).recall,undefined)
  const globalView=await ask(id)
  assert.ok(globalView.recall?.included.some(e=>e.text==='Cobalt private'))
  assert.doesNotMatch(JSON.stringify(globalView.recall),/Cobalt solution|Cobalt derived/)
  await link(a,c,true,true)
  await link(a,c,false)
  assert.equal((await ask(consumer)).recall,undefined)
})

test('Owner service · an authenticated opt-in creates a verified dedicated project grant without history or credentials in settings',async t=>{
  const {store,service,db,apply,status,bind,add,tick,reopen,vault,project}=setup(t)
  const server=await simulatedMemory(t,'personal'),peer=server.peer('separate')
  const personal=await server.connect(service,'personal')
  const fixture=await mockProvisioning(t,server.endpoint,'separate',peer.secret)
  const previous=project('Archived project')
  add(store.create(previous),'Earlier private text')
  await apply({...everyone,personal,server:personal,capture:'complete'})
  const saved=await service.admin({op:'provisioner',base:fixture.base+'/',server:personal,
    automatic:true,secret:fixture.secret,confirmed:true})
  assert.ok(saved.provisioning?.active&&saved.provisioning.unlocked)
  assert.equal(fixture.calls.length,1)
  const workspace=saved.workspaceId
  assert.equal(fixture.calls[0]?.path,'/provision/v1/workspaces/'+workspace+'/capabilities')
  const id=service.changeProject({op:'create',name:'Sensitive project title'})
  await t.waitFor(async()=>assert.ok((await status()).bindings[id]?.connection))
  assert.equal(fixture.calls.length,2)
  const call=fixture.calls[1]!
  assert.equal(call.method,'PUT')
  assert.equal(call.path,'/provision/v1/workspaces/'+workspace+'/projects/'+id+'/source')
  assert.equal(call.key,'chatlas-'+workspace+'-'+id)
  assert.deepEqual(JSON.parse(call.body),{version:1,mcp_endpoint:server.endpoint,access:'single_source_read_write',federated:false})
  const state=await status(),key=state.bindings[id]!.connection!
  const conn=state.connections.find(c=>c.id===key)!
  assert.equal(conn.owner,id)
  assert.deepEqual(conn.readSources,['separate'])
  assert.equal(conn.sourceId,'separate')
  assert.equal(conn.state,'ready')
  assert.equal(state.bindings[previous],undefined)
  assert.ok(policyModel(state).decide(global,id).effective)
  const stored=JSON.stringify([state,db.prepare('SELECT * FROM memory_connections').all(),db.prepare('SELECT * FROM memory_provisioner').all()])
  for(const value of [server.secret,fixture.secret,peer.secret])assert.ok(!stored.includes(value))
  assert.doesNotMatch(JSON.stringify(fixture.calls),/Sensitive project title|Earlier private text/)
  add(store.create(id),'Unique project question')
  await tick()
  assert.equal(server.pages.size,0)
  assert.equal(peer.pages.size,2)
  await bind(id,{mode:'isolated'})
  service.changeProject({op:'rename',projectId:id,name:'Different label'})
  assert.equal(fixture.calls.length,2)
  assert.equal((await status()).bindings[id]?.connection,key)
  service.close()
  const next=new MemoryService(reopen(),vault,false)
  try{
    const reopened=await next.admin({op:'status'})
    assert.equal(reopened.provisioning?.id,saved.provisioning.id)
    assert.equal(reopened.connections.find(c=>c.id===key)?.state,'untested')
    assert.equal(fixture.calls.length,2)
    await next.admin({op:'removeProvisioner',id:saved.provisioning.id,confirmed:true})
    next.changeProject({op:'create',name:'Stays pending'})
    assert.equal((await next.admin({op:'status'})).provisioning,undefined)
    assert.equal(fixture.calls.length,2)
  }finally{next.close()}
})

test('Provisioning refuses redirects, failed authorization, server and owner drift, broad grants, duplicate owners and stale responses',async t=>{
  const {service,project,status,apply,bind,db}=setup(t)
  const server=await simulatedMemory(t,'home')
  const peer=server.peer('mine')
  const personal=await server.connect(service,'personal')
  const fixture=await mockProvisioning(t,server.endpoint,'mine',peer.secret)
  await apply({personal})
  const input={op:'provisioner',base:fixture.base,server:personal,secret:fixture.secret,automatic:false,confirmed:true} as const
  for(const base of ['http://example.org','https://key@example.org','https://example.org?a=b',server.endpoint]){
    await assert.rejects(service.admin({...input,base}),{issue:'provisionEndpoint'})
  }
  assert.equal(fixture.calls.length,0)
  await assert.rejects(service.admin({...input,secret:'other'}),{issue:'provisionDenied'})
  fixture.result.redirect=true
  await assert.rejects(service.admin(input),{issue:'provisionUnavailable'})
  assert.equal(fixture.calls.length,1)
  fixture.result.redirect=false
  fixture.result.endpoint='https://other.example/mcp'
  await assert.rejects(service.admin(input),{issue:'provisionResponse'})
  fixture.result.endpoint=server.endpoint
  const config=await service.admin(input)
  const id=config.provisioning!.id
  const access={op:'testProvisioner',id} as const
  const tested=await service.admin(access)
  assert.equal(tested.provisioning?.id,id)
  assert.equal(tested.stamp,config.stamp)
  assert.equal(fixture.calls.at(-1)?.method,'GET')
  fixture.result.endpoint='https://other.example/mcp'
  await assert.rejects(service.admin(access),{issue:'provisionResponse'})
  fixture.result.endpoint=server.endpoint
  assert.ok(fixture.calls.every(call=>call.method==='GET'&&!call.body))
  const a=service.changeProject({op:'create',name:'One'})
  const b=project('Two')
  const issue=async (p=a)=>service.admin({op:'provision',projects:[p],id,stamp:(await status()).stamp,confirmed:true})
  const before=server.state.requests
  for(const [code,reason] of [[403,'provisionDenied'],[409,'provisionConflict'],[429,'provisionBusy'],
    [408,'provisionTimeout'],[504,'provisionTimeout'],[503,'provisionService'],[502,'provisionServer']] as const){
    fixture.result.status=code
    await assert.rejects(issue(),e=>e instanceof Error&&'issue' in e&&e.issue===reason&&!e.message.includes(fixture.secret))
  }
  fixture.result.status=503
  for(const [hint,reason] of [['source-registration','provisionRegistration'],['source-pending','provisionPending'],
    ['source-lock-addon','provisionLockAddon'],
    ['source-access','provisionAccess'],['source-binding','provisionBinding'],['source-receipt','provisionReceipt'],
    ['client-grant','provisionGrant'],['constructor','provisionService'],[fixture.secret,'provisionService']] as const){
    fixture.result.issue=hint
    await assert.rejects(issue(),{issue:reason})
    assert.ok(!JSON.stringify((await status()).provisioning).includes(fixture.secret))
  }
  fixture.result.issue='source-registration'
  await assert.rejects(service.admin(access),{issue:'provisionService'})
  fixture.result.status=409
  await assert.rejects(issue(),{issue:'provisionConflict'})
  fixture.result.issue=''
  fixture.result.status=0
  fixture.result.wrongProject=true
  await assert.rejects(issue(),{issue:'provisionResponse'})
  fixture.result.wrongProject=false
  fixture.result.invalid=true
  await assert.rejects(issue(),{issue:'provisionResponse'})
  fixture.result.invalid=false
  assert.equal(server.state.requests,before)
  const keys=fixture.calls.filter(r=>r.method==='PUT').map(r=>r.key)
  assert.ok(keys.length>=6&&new Set(keys).size===1)
  peer.who.read_sources.push('home')
  await assert.rejects(issue(),{issue:'gbrainMultiple'})
  peer.who.read_sources.pop()
  peer.who.scopes=['read']
  await assert.rejects(issue(),{issue:'memoryScope'})
  assert.equal((await status()).connections.length,1)
  peer.who.scopes.push('write')
  const wait=Promise.withResolvers<void>()
  fixture.result.delay=wait.promise
  const count=fixture.calls.length
  const inFlight=issue()
  const rejected=assert.rejects(inFlight)
  await t.waitFor(()=>assert.equal(fixture.calls.length,count+1))
  await bind(a,{mode:'disabled'})
  wait.resolve()
  await rejected
  assert.equal((await status()).connections.length,1)
  assert.equal((await status()).bindings[a]?.connection,null)
  await assert.rejects(issue(),{issue:'memoryScope'})
  await bind(a,{mode:'isolated'})
  const assigned=await issue()
  assert.ok(assigned.bindings[a]?.connection)
  await assert.rejects(issue(b),{issue:'duplicate'})
  assert.equal((await status()).connections.length,2)
  assert.equal(db.prepare('SELECT count(*) n FROM memory_sync_jobs').get()!.n,0)
  await apply({},'native')
  const n=fixture.calls.length
  await assert.rejects(issue(b),{issue:'changed'})
  service.changeProject({op:'create',name:'Offline'})
  assert.equal(fixture.calls.length,n)
})

test('Schema 15 upgrade preserves prompt-only authority, credentials, conversations, pending work and legacy grants',async t=>{
  const {service,store,project,lib,db,reopen,vault,add}=setup(t)
  const a=project('Existing'),b=project('Readable'),c=project('Local')
  const owner=await simulatedMemory(t,'previous'),shared=await simulatedMemory(t,'related'),home=await simulatedMemory(t,'home')
  const own=await owner.connect(service,a),other=await shared.enable(service,b),personal=await home.connect(service,'personal')
  lib.change({op:'settings',projectId:a,personal:true,recall:true})
  await service.admin({op:'defaults',settings:{...defaults,provider:'gbrain'},confirmed:true})
  await service.admin({op:'bind',project:a,confirmed:true,binding:{...inherited,connection:own,shared:[other],personal,capture:true}})
  await service.admin({op:'bind',project:c,confirmed:true,binding:{...inherited,provider:'native'}})
  const chat=store.create(a)
  const first=add(chat,'First authorized prompt','Assistant was never authorized')
  const credential=db.prepare('SELECT credentialRef FROM memory_connections WHERE id=?').get(own)!.credentialRef
  service.close()
  downgradeMoves(db)
  db.exec(`DROP TABLE codex_projects; DROP INDEX import_text; ALTER TABLE import_history DROP COLUMN textImportId;
    ALTER TABLE import_history DROP COLUMN transferBlock; DROP TABLE import_operations;
    DROP TABLE memory_provisioner; DROP TABLE memory_layout;
    ALTER TABLE memory_connections DROP COLUMN readSources; PRAGMA user_version=15`)
  const before=[owner.state.requests,shared.state.requests,home.state.requests]
  const next=reopen(),upgraded=new MemoryService(next,vault,false)
  try{
    assert.ok(next.migrationBackup)
    const info=await upgraded.admin({op:'status'})
    assert.equal(info.defaults.policy,undefined)
    assert.equal(info.provisioning,undefined)
    assert.equal(info.connections.length,3)
    assert.equal(next.library.db.prepare('SELECT credentialRef FROM memory_connections WHERE id=?').get(own)!.credentialRef,credential)
    assert.equal(next.read(chat).messages.at(-1)?.id,first.answerId)
    assert.equal(info.activity.pending,1)
    assert.equal(next.activeMemory(chat)?.captureMode,'prompts')
    assert.deepEqual(new Set(allowedSources(next.library.db,a)),new Set([own,other,personal]))
    assert.equal(next.activeMemory(next.create())?.provider,'native')
    assert.equal(next.activeMemory(next.create(c))?.provider,'native')
    await upgraded.admin({op:'defaults',confirmed:true,settings:{...defaults,provider:'gbrain',
      policy:{...initialPolicy,...everyone,personal,capture:'complete'}}})
    assert.equal(next.activeMemory(chat)?.captureMode,'prompts')
    assert.equal(next.activeMemory(next.create(b))?.captureMode,'off')
    assert.equal(next.activeMemory(next.create(c))?.provider,'native')
    const attempt=pending(chat)
    next.commit({attempt,selectionAtStart:first.answerId,newPrompt:{text:'Second authorized prompt',parentId:first.answerId}})
    next.save({...attempt,status:'completed',text:'Still not authorized'})
    assert.deepEqual([owner.state.requests,shared.state.requests,home.state.requests],before)
    await upgraded.sync.tick()
    assert.equal(owner.pages.size,2)
    assert.doesNotMatch(JSON.stringify([...owner.pages]),/never authorized|Still not authorized|assistant evidence/)
    assert.equal(home.pages.size,0)
    assert.equal(shared.pages.size,0)
  }finally{upgraded.close()}
})

test('Legacy approved Personal access does not silently open unassigned history or foreign editing',async t=>{
  const {lib,store,id,add,apply,bind,turns,project}=setup(t)
  const reader=project('Reader'),origin=project('Origin'),other=store.create(origin)
  const chat=store.create(reader)
  add(id,'Copper personal raw question','Copper raw solution')
  lib.memory({op:'remember',conversationId:other,scope:'personal',kind:'preference',text:'Copper approved',sources:[],accepted:true})
  lib.change({op:'settings',projectId:reader,recall:true,personal:true})
  const read=async()=>JSON.stringify((await turns.preview(request(chat,null,'Copper'))).recall??{})
  assert.match(await read(),/Copper approved/)
  assert.doesNotMatch(await read(),/Copper raw|personal raw/)
  assert.equal(lib.info(chat).memories.length,0)
  assert.equal(lib.memoryMap(chat).memories.length,1)
  await apply({},'native')
  assert.match(await read(),/Copper approved/)
  assert.doesNotMatch(await read(),/Copper raw|personal raw/)
  await apply(everyone,'native')
  await bind(reader,{mode:'personal'})
  assert.match(await read(),/Copper raw solution/)
  const preview=await turns.preview(request(chat,null,'Copper'))
  const answer=await turns.start({...request(chat,null,'Copper'),stamp:preview.stamp,operationId:randomUUID(),shared:true})
  await t.waitFor(()=>assert.equal(store.hasOpen(chat),false))
  const sent=()=>store.sent(chat,answer.answerId)
  assert.match(JSON.stringify(await sent()),/Copper approved/)
  await bind(origin,{mode:'isolated'})
  assert.doesNotMatch(await read(),/Copper approved/)
  const filtered=await sent()
  assert.equal(filtered?.canVerifyMemory,false)
  assert.doesNotMatch(JSON.stringify(filtered),/Copper approved/)
  assert.match(JSON.stringify(filtered),/Copper raw solution/)
  assert.equal(lib.memoryMap(chat).memories.length,0)
  await bind(reader,{mode:'isolated'})
  assert.doesNotMatch(await read(),/Copper/)
  assert.equal(lib.memoryMap(id).chats[0]?.mainId,store.read(id).messages.at(-1)?.id)
})

test('Cross-project Native citations and dependent answers follow the current main path',async t=>{
  const {project,apply,store,link,turns,add,lib}=setup(t)
  const reader=project('Reader'),owner=project('Owner')
  const chat=store.create(reader),origin=store.create(owner)
  await apply({},'native')
  await link(reader,owner)
  add(origin,'Quartz question','Quartz solution')
  const input=request(chat,null,'Quartz')
  const review=await turns.preview(input)
  const answer=await turns.start({...input,stamp:review.stamp,operationId:randomUUID(),shared:true})
  await t.waitFor(()=>assert.equal(store.hasOpen(chat),false))
  const sent=()=>store.sent(chat,answer.answerId)
  assert.match(JSON.stringify(await sent()),/Quartz solution/)
  assert.ok(store.contextAccess(chat,[answer.answerId],false))
  const other=add(origin,'Replacement question','New approach')
  lib.change({op:'main',conversationId:origin,tip:other.answerId})
  assert.doesNotMatch(JSON.stringify(await sent()),/Quartz solution/)
  assert.ok(!store.contextAccess(chat,[answer.answerId],false))
  const next=await turns.preview(request(chat,answer.answerId,'Follow up'))
  assert.doesNotMatch(JSON.stringify(next.messages),/A derived response|Quartz solution/)
})

test('A revoked or overbroad server grant cannot be activated by dragging an edge',async t=>{
  const {service,project,apply,bind,status,link,db}=setup(t)
  const a=project('Reader'),b=project('Source')
  const one=await simulatedMemory(t,'one'),two=await simulatedMemory(t,'two')
  await apply({})
  await bind(a,{connection:await one.connect(service,a)})
  await bind(b,{connection:await two.connect(service,b)})
  two.who.read_sources.push('extra')
  const before=await status()
  await assert.rejects(link(a,b),{issue:'memoryScope'})
  assert.equal((await status()).stamp,before.stamp)
  assert.ok(!policyModel(await status()).decide(a,b).effective)
  two.who.read_sources.pop()
  await link(a,b)
  two.state.offline=true
  const count=two.state.requests
  await link(a,b,false)
  assert.equal(two.state.requests,count)
  assert.equal(db.prepare('SELECT count(*) n FROM memory_sync_jobs').get()?.n,0)
  assert.ok(![...one.calls,...two.calls].some(c=>['recall','put_page','query','remember'].includes(c.name)))
  assert.ok(!policyModel(await service.admin({op:'status'})).decide(a,b).effective)
})

test('Read selection never changes the destination for new memories or grants writes to a shared source',async t=>{
  const {project,apply,bind,id,store,service}=setup(t)
  const reader=project('Reader'),chat=store.create(reader)
  const home=await simulatedMemory(t,'home'),other=await simulatedMemory(t,'other')
  const personal=await home.connect(service,'personal'),connection=await other.connect(service,reader)
  await apply({personal,global:'custom',globalSources:[],sharePersonal:true,projects:'personal'})
  await bind(reader,{connection})
  const remember={op:'remember',conversationId:id,text:'A verified preference',kind:'preference',personal:true,confirmed:true} as const
  assert.equal((await service.action(remember)).state,'saved')
  assert.equal(home.facts.size,1)
  const before=home.state.requests
  await assert.rejects(service.browse({op:'list',conversationId:id}),{issue:'memoryLocked'})
  await assert.rejects(service.action({...remember,conversationId:chat}),{issue:'memoryScope'})
  assert.equal(home.state.requests,before)
  const shared=(await service.browse({op:'list',conversationId:chat,personal:true})).items[0]!
  assert.equal(shared.canCorrect,false)
  assert.equal(shared.canForget,false)
  const {revision,id:fact}=shared.source
  await assert.rejects(service.action({op:'forget',conversationId:chat,pin:{id:fact,revision},confirmed:true}),{issue:'memoryScope'})
  assert.equal((await service.action({...remember,conversationId:chat,personal:false})).state,'saved')
  assert.equal(other.facts.size,1)
  assert.equal(home.facts.size,1)
})

test('A follow-up using owned pages stays eligible until a page changes or is withdrawn',async t=>{
  const {apply,service,store,turns,tick,add,id,status}=setup(t)
  const remote=await simulatedMemory(t)
  const personal=await remote.connect(service,'personal')
  await apply({personal,capture:'complete'})
  const seed=add(id,'Earlier question','Earlier answer')
  await tick()
  async function follow(){
    const chat=store.create()
    const input=request(chat,null,'Use the previous answer')
    const preview=await turns.preview(input)
    assert.ok(preview.recall?.included.some(i=>i.text==='Earlier answer'))
    const ref=await turns.start({...input,stamp:preview.stamp,shared:true,operationId:randomUUID()})
    await t.waitFor(()=>assert.equal(store.hasOpen(chat),false))
    return {...ref,promptId:store.read(chat).messages[0]!.id}
  }
  const key=(id:string)=>[...remote.pages.keys()].find(k=>k.endsWith(id))
  const normal=await follow()
  await tick()
  assert.ok(key(normal.promptId)&&key(normal.answerId))
  const changed=await follow()
  const page=remote.pages.get(key(seed.answerId)!)!
  const original=page.revision
  page.revision='changed-by-another-client'
  await tick()
  assert.ok(key(changed.promptId)&&!key(changed.answerId))
  assert.equal((await status()).activity.conflict,1)
  page.revision=original
  await service.admin({op:'withdraw',connection:personal,id:seed.answerId,confirmed:true})
  await tick()
  assert.ok(!key(seed.answerId)&&!key(normal.answerId))
  assert.ok(store.read(id).messages.some(m=>m.id===seed.answerId))
})

test('Tool steps and off-path messages cannot be exported indirectly via a completed reply',async t=>{
  const {project,service,bind,apply,store,db,add,tick}=setup(t)
  const remote=await simulatedMemory(t),owner=project('Mine'),chat=store.create(owner)
  const connection=await remote.connect(service,owner)
  const root=add(chat,'First prompt','Shown')
  const privateTurn=add(chat,'Hidden branch','Private solution',root.answerId)
  const attempt=pending(chat,[root.answerId,privateTurn.answerId])
  store.commit({attempt,selectionAtStart:root.answerId,newPrompt:{text:'Main question',parentId:root.answerId}})
  store.save({...attempt,status:'completed',text:'Derived from a hidden branch'})
  store.library.change({op:'main',conversationId:chat,tip:attempt.answerId})
  const withTool=add(store.create(owner),'Tool question','Private tool result')
  db.prepare('INSERT INTO tool_steps VALUES (?,?,?,?)').run(randomUUID(),withTool.attemptId,1,'[]')
  await apply({})
  await bind(owner,{connection})
  const preview=await service.history.analyze({...history,project:owner})
  await service.admin({op:'run',action:'start',id:preview.id,confirmed:true})
  await tick()
  await tick()
  const uploaded=JSON.stringify([...remote.pages])
  assert.match(uploaded,/Shown/)
  assert.doesNotMatch(uploaded,/hidden branch|Private solution|Private tool result/)
})

test('Revoked hub editors cannot publish pending conversations or saved summaries',async t=>{
  const {store,db,project,service,apply,bind,tick}=setup(t)
  const remote=await simulatedMemory(t),owner=project('Team')
  const connection=await remote.connect(service,owner)
  await apply({capture:'complete',summaries:true})
  await bind(owner,{connection,hubEditors:true})
  const client=randomUUID()
  db.prepare("INSERT INTO hub_clients(id,publicKey,role,expires) VALUES (?,?,'editor',?)").run(client,client,Date.now()+60000)
  const scoped=store.forClient(client),chat=store.create(owner)
  const attempt=pending(chat)
  scoped.commit({attempt,selectionAtStart:null,newPrompt:{text:'Edited by a client',parentId:null}})
  scoped.save({...attempt,status:'completed',text:'An eligible response'})
  const input={conversationId:chat,sources:[{id:attempt.promptId,revision:0}],operation:'Summarize into new node' as const,
    profileId:'local',model:'model',method:'extract' as const}
  scoped.graph.save({input,result:'Reviewed',originals:[],stamp:'test',instructions:'',batches:[],expires:Date.now()+1000},
    'Summary','Reviewed',{x:0,y:0,width:400,height:200},'test')
  const jobs=db.prepare("SELECT kind,json_extract(metadata,'$.editor') editor FROM memory_sync_jobs WHERE state='pending'").all()
  assert.deepEqual(jobs.map(j=>j.kind).sort(),['message','message','summary'])
  assert.ok(jobs.every(j=>j.editor===client))
  db.prepare('UPDATE hub_clients SET enabled=0 WHERE id=?').run(client)
  const calls=remote.state.requests
  await tick()
  assert.equal(remote.state.requests,calls)
  assert.equal(remote.pages.size,0)
})

test('Reassigning capture while a turn is open cannot redirect it to the newly authorized destination',async t=>{
  const {project,apply,bind,store,service,tick}=setup(t)
  const first=await simulatedMemory(t,'first'),second=await simulatedMemory(t,'second')
  const id=project('Old owner'),chat=store.create(id)
  const a=await first.connect(service,id),b=await second.connect(service,id)
  await apply({capture:'complete'})
  await bind(id,{connection:a})
  const attempt=pending(chat)
  store.commit({attempt,selectionAtStart:null,newPrompt:{text:'Original audience',parentId:null}})
  await t.waitFor(()=>assert.ok(Date.now()>attempt.createdAt))
  await bind(id,{connection:b})
  store.save({...attempt,status:'completed',text:'Local response'})
  await tick()
  assert.equal(first.pages.size+second.pages.size,0)
  assert.equal(store.read(chat).messages.length,2)
})

test('Regeneration, edits, explicit main-path transfer and hiding messages reconcile complete exchanges',async t=>{
  const {id,apply,add,tick,store,lib,service,status}=setup(t)
  const remote=await simulatedMemory(t)
  const personal=await remote.connect(service,'personal')
  await apply({personal,capture:'complete'})
  const original=add(id,'First prompt','Old answer')
  await tick()
  assert.equal(remote.pages.size,2)
  const retry={...pending(id),promptId:original.promptId,inputIds:[original.promptId]}
  store.commit({attempt:retry,selectionAtStart:original.answerId,newPrompt:null})
  store.save({...retry,text:'Regenerated answer',status:'completed'})
  await tick()
  assert.doesNotMatch(JSON.stringify([...remote.pages]),/Regenerated/)
  lib.change({op:'main',conversationId:id,tip:retry.answerId})
  await tick()
  assert.doesNotMatch(JSON.stringify([...remote.pages]),/Old answer/)
  const transfer=async()=>{
    const run=await service.history.analyze(history)
    await service.admin({op:'run',id:run.id,action:'start',confirmed:true})
    await tick()
    return run.summary
  }
  const next=await transfer()
  assert.equal(next.unchanged,1)
  assert.equal(next.messages,1)
  assert.match(JSON.stringify([...remote.pages]),/Regenerated/)
  const edit=add(id,'Edited prompt','Final answer')
  lib.change({op:'main',conversationId:id,tip:edit.answerId})
  await tick()
  await transfer()
  assert.equal(remote.pages.size,2)
  assert.doesNotMatch(JSON.stringify([...remote.pages]),/Old answer|Regenerated|First prompt/)
  store.graph.edit({conversationId:id,expected:store.graph.revisionAt(id),edit:{op:'messageVisibility',id:edit.promptId,hidden:true}})
  await tick()
  assert.equal(remote.pages.size,0)
  assert.equal((await status()).activity.pending,undefined)
  assert.equal((await service.history.analyze(history)).summary.messages,0)
  assert.equal(store.read(id).messages.length,5)
})

test('A previously used source is revalidated before dispatch, even when no new hit refers to it',async t=>{
  const {id,apply,service,turns,store}=setup(t)
  const remote=await simulatedMemory(t,'home')
  const personal=await remote.connect(service,'personal')
  await apply({personal})
  remote.facts.set('fact',{fact:'A private starting fact'})
  const first=request(id,null,'Find my fact')
  const preview=await turns.preview(first)
  const sent=await turns.start({...first,shared:true,stamp:preview.stamp,operationId:randomUUID()})
  await t.waitFor(()=>assert.equal(store.hasOpen(id),false))
  remote.facts.delete('fact')
  const second=request(id,sent.answerId,'Continue without more information')
  const next=await turns.preview(second)
  assert.equal(next.recall?.included.length,0)
  await assert.rejects(turns.start({...second,shared:true,stamp:next.stamp,operationId:randomUUID()}),{issue:'memoryConflict'})
  assert.equal(store.read(id).messages.length,2)
  const before=remote.state.requests
  const offline=await turns.preview({...second,recall:{skipExternal:true}})
  assert.doesNotMatch(JSON.stringify(offline.messages),/A derived response|private starting fact/)
  assert.equal(remote.state.requests,before)
})

test('Provisioning can return OAuth client credentials with no secret in settings, requests or the archive',async t=>{
  const {project,service,apply,status,db,store,tick,add}=setup(t)
  const remote=await simulatedMemory(t,'home')
  const personal=await remote.connect(service,'personal')
  const peer=remote.oauthPeer('work')
  const fixture=await mockProvisioning(t,remote.endpoint,'work','')
  await apply({personal,capture:'complete'})
  const config=await service.admin({op:'provisioner',server:personal,base:fixture.base,secret:fixture.secret,
    automatic:false,confirmed:true})
  const id=project('Private title')
  const issue=async()=>service.admin({op:'provision',id:config.provisioning!.id,projects:[id],stamp:(await status()).stamp,confirmed:true})
  fixture.result.credential={...peer.credential,extra:'unexpected'}
  await assert.rejects(issue(),{issue:'provisionResponse'})
  fixture.result.credential=peer.credential
  const assigned=await issue()
  const connection=assigned.connections.find(c=>c.owner===id)
  assert.equal(connection?.auth,'oauth')
  assert.equal(connection?.clientId,peer.credential.client_id)
  add(store.create(id),'Confidential query','Completed answer')
  await tick()
  assert.equal(peer.pages.size,2)
  assert.equal(remote.pages.size,0)
  const material=JSON.stringify([assigned,fixture.calls,db.prepare('SELECT * FROM memory_connections').all(),
    db.prepare('SELECT * FROM memory_sync_jobs').all(),remote.calls])
  assert.ok(!material.includes(peer.credential.client_secret)&&!material.includes(fixture.secret))
})

test('Recent-context disclosure omits private tool inputs and speculative branches',async t=>{
  const {id,service,turns,add,db}=setup(t)
  const server=await simulatedMemory(t,'home')
  const personal=await server.connect(service,'personal')
  await service.admin({op:'defaults',settings:{...defaults,provider:'gbrain',query:'recent',
    policy:{...initialPolicy,personal}},confirmed:true})
  const first=add(id,'Earlier prompt','Visible answer')
  const last=()=>server.calls.filter(c=>c.name==='recall').at(-1)!.args.question
  await turns.preview(request(id,first.answerId,'Follow up now'))
  assert.match(last()!,/Visible answer/)
  const alternative=add(id,'Off path','Unpublished idea')
  await turns.preview(request(id,alternative.answerId,'Other follow up'))
  assert.equal(last(),'Other follow up')
  db.prepare('INSERT INTO tool_steps VALUES (?,?,?,?)').run(randomUUID(),first.attemptId,1,'[]')
  await turns.preview(request(id,first.answerId,'Prompt only'))
  assert.equal(last(),'Prompt only')
})

test('Move · direct permission is required to the decision and each original source, even after correction',async t=>{
  const {project,apply,link,store,lib,db,add}=setup(t)
  const a=project('Research'),b=project('Decision'),c=project('Reader')
  await apply({},'native')
  const evidence=store.create(a),chat=store.create(a),reader=store.create(c)
  const input=add(evidence,'Private reference title','Independent research')
  const source={id:input.answerId,conversationId:evidence,kind:'message' as const,start:0,end:11,revision:0}
  const fields={kind:'decision',scope:'project',accepted:true,conversationId:chat} as const
  const decision=lib.memory({...fields,op:'remember',text:'Zephyr approved',sources:[source]})!
  const pending=lib.memory({...fields,op:'remember',text:'Zephyr pending',sources:[],accepted:false})!
  const lookup=(conversationId:string)=>store.recall({conversationId,query:'Zephyr',room:4096,represented:[]},route)
    .included.map(e=>e.text)
  const move=()=>lib.change({op:'move',projectId:b,chats:[chat,chat]})
  await link(c,b)
  const before=db.prepare('SELECT * FROM memory_bindings').all()
  move()
  const version=lib.version(chat)
  move()
  assert.deepEqual(db.prepare('SELECT * FROM memory_bindings').all(),before)
  assert.equal(lib.version(chat),version)
  assert.equal(db.prepare('SELECT count(*) n FROM memory_moves').get()!.n,1)
  assert.equal(db.prepare('SELECT status FROM memory WHERE id=?').get(decision.id)!.status,'accepted')
  assert.equal(lib.info(chat).memories.find(m=>m.id===pending.id)?.status,'proposal')
  assert.equal(lib.search({projectId:b,query:'Zephyr'}).matches.length,0)
  assert.deepEqual(lookup(chat),[])
  assert.deepEqual(lookup(evidence),[])
  await link(b,a)
  assert.deepEqual(lookup(chat),[decision.text])
  assert.deepEqual(lookup(reader),[])
  assert.deepEqual(lib.info(chat).memories.find(m=>m.id===decision.id)?.sources,[])
  assert.doesNotMatch(JSON.stringify(lib.memoryMap(chat)),new RegExp([evidence,input.answerId,'Private reference'].join('|')))
  await link(c,a)
  assert.deepEqual(lookup(reader),[decision.text])
  await link(a,b)
  assert.deepEqual(lookup(evidence),[decision.text])
  await link(a,b,false)
  assert.deepEqual(lookup(evidence),[])
  await link(b,a,false)
  assert.deepEqual(lookup(chat),[])
  assert.deepEqual(lookup(reader),[])
  assert.throws(()=>lib.source({projectId:b},{id:decision.id,kind:'memory',conversationId:chat,revision:1,start:0,end:5}),{issue:'restricted'})
  await link(b,a)
  const corrected=lib.memory({...fields,op:'correct',id:decision.id,revision:1,text:'Zephyr corrected',sources:[]})!
  assert.deepEqual(corrected.sources,[])
  assert.deepEqual(lookup(reader),[corrected.text])
  await link(c,a,false)
  assert.deepEqual(lookup(reader),[])
  assert.deepEqual(lookup(chat),[corrected.text])
  lib.memory({op:'forget',conversationId:chat,id:decision.id,revision:2})
  assert.deepEqual(lookup(chat),[])
  assert.equal(db.prepare('SELECT 1 FROM forgotten WHERE id=?').get(input.answerId),undefined)
  assert.equal(lib.source({projectId:a},source).text,'Independent')
  lib.change({op:'move',projectId:b,chats:[evidence]})
  assert.deepEqual(lookup(chat),[])
})

test('Move repair · only intact, independently proven approvals return across an interrupted upgrade',async t=>{
  const {store,project,lib,db,reopen,service,turns,add}=setup(t)
  const a=project('Old filing'),b=project('New filing')
  const research=store.create(a),chat=store.create(a),consumer=store.create(a)
  const evidence=add(research,'Document','Early study')
  const ref={conversationId:research,id:evidence.answerId,kind:'message' as const,revision:0,start:0,end:5}
  const base={op:'remember',conversationId:chat,kind:'decision',scope:'project',sources:[ref],accepted:true} as const
  const approved=lib.memory({...base,sources:[ref],text:'Jasmine approved'})!
  const uncertain=lib.memory({...base,sources:[ref],accepted:false,text:'Jasmine draft'})!
  const withdrawn=lib.memory({...base,sources:[],text:'Jasmine withdrawn'})!
  const input=request(consumer,null,'Jasmine')
  const view=await turns.preview(input)
  assert.ok(view.recall?.included.some(e=>e.source.id===approved.id))
  const answer=await turns.start({...input,stamp:view.stamp,shared:true,operationId:randomUUID()})
  await t.waitFor(()=>assert.equal(store.hasOpen(consumer),false))
  const original=db.prepare('SELECT * FROM effective_inputs').all()
  service.close()
  downgradeMoves(db)
  for(const id of [research,chat,consumer])
    db.prepare('UPDATE conversations SET projectId=?,epoch=epoch+1 WHERE id=?').run(b,id)
  db.prepare("UPDATE memory SET projectId=?,status='review' WHERE conversationId=?").run(b,chat)
  for(const row of [approved,uncertain,withdrawn])db.prepare("INSERT INTO restricted_items VALUES (?,?,'moved')").run(row.id,chat)
  db.prepare("INSERT INTO restricted_items VALUES (?,?,'moved')").run(answer.answerId,consumer)
  db.prepare("INSERT INTO memory_withdrawals VALUES ('old','fact','retired',?,1)").run(withdrawn.id)
  const first=reopen()
  assert.equal(first.library.db.prepare("SELECT 1 FROM memory WHERE status='accepted'").get(),undefined)
  const {repairMoveBatch}=await import('../src/main/storage/moveRepair')
  assert.equal(first.atomic(db=>repairMoveBatch(db,1)),true)
  const cursor=first.library.db.prepare('SELECT cursor FROM memory_move_repair').get()!.cursor
  const next=reopen()
  const work=next.library.db
  assert.equal(work.prepare('SELECT cursor FROM memory_move_repair').get()!.cursor,cursor)
  while(next.atomic(db=>repairMoveBatch(db,1))){}
  assert.deepEqual(work.prepare('SELECT * FROM effective_inputs').all(),original)
  assert.equal(work.prepare('SELECT status FROM memory WHERE id=?').get(approved.id)?.status,'accepted')
  assert.equal(work.prepare('SELECT status FROM memory WHERE id=?').get(uncertain.id)?.status,'review')
  assert.equal(work.prepare('SELECT status FROM memory WHERE id=?').get(withdrawn.id)?.status,'review')
  assert.deepEqual(next.library.search({projectId:b,query:'Jasmine approved'}).matches.map(m=>m.source.id),[approved.id])
  assert.equal(work.prepare('SELECT 1 FROM memory_sync_jobs').get(),undefined)
  const before=work.prepare('SELECT total_changes() n').get()!.n
  assert.equal(next.atomic(db=>repairMoveBatch(db)),false)
  assert.equal(work.prepare('SELECT total_changes() n').get()!.n,before)
})

test('Move · permitted excerpts reconnect without exposing source handles to other readers or tools',async t=>{
  const {store,project,apply,link,add,lib,db}=setup(t)
  const a=project('Source material'),b=project('Private reader')
  await apply({},'native')
  const chat=store.create(a)
  const reply=add(chat,'Private title','Pine is local')
  const source={id:reply.answerId,revision:0}
  const copy=store.graph.transfer({conversationId:chat,source,start:0,end:4,confirmed:true})
  const view=()=>store.graph.load(copy.conversationId).materials[0]!
  const decision=lib.memory({op:'remember',conversationId:copy.conversationId,kind:'decision',scope:'project',text:'Pine decision',
    sources:[{...source,kind:'message',conversationId:chat,start:0,end:4}],accepted:true})!
  const query={projectId:b,query:'Pine',limit:1}
  lib.change({op:'move',projectId:b,chats:[copy.conversationId]})
  assert.equal(view().unavailable,true)
  await link(b,a)
  assert.equal(view().body,'Pine')
  assert.equal(view().shared,true)
  assert.doesNotMatch(JSON.stringify(view()),new RegExp([chat,reply.answerId,'Private title'].join('|')))
  assert.equal(lib.search(query).matches.length,1)
  assert.deepEqual(lib.search(query,undefined,true).matches,[])
  assert.deepEqual(lib.search(query,{projectId:b,chats:[copy.conversationId]}).matches,[])
  const local=lib.memory({op:'remember',conversationId:copy.conversationId,kind:'fact',scope:'project',text:'Pine public',sources:[],accepted:true})!
  db.prepare('UPDATE search_items SET at=0 WHERE id=?').run(local.id)
  assert.equal(lib.search(query,undefined,true).matches[0]?.source.id,local.id)
  assert.equal(lib.search(query,undefined,true).more,false)
  await link(b,a,false)
  assert.equal(view().unavailable,true)
  await link(b,a)
  store.atomic(db=>db.prepare('DELETE FROM dependent_sources WHERE id=?').run(decision.id))
  assert.ok(!lib.info(copy.conversationId).memories.some(m=>m.id===decision.id))
  lib.change({op:'move',projectId:b,chats:[chat]})
  assert.equal(view().origin?.conversationId,chat)
  assert.equal(view().shared,undefined)
})

test('Move · replies created later require direct access to every source, including for new readers',async t=>{
  const {store,project,apply,link,add,lib,turns,db}=setup(t)
  const a=project('Before'),b=project('Current'),c=project('Reply'),d=project('Later')
  await apply({},'native')
  const origin=store.create(a),first=store.create(c),next=store.create(d)
  add(origin,'Research title','Marigold material')
  lib.change({op:'move',projectId:b,chats:[origin]})
  await link(c,b)
  const ask=request(first,null,'Marigold')
  const preview=await turns.preview(ask)
  assert.ok(preview.recall?.included.length)
  assert.doesNotMatch(preview.recall.included[0]!.label,/Research title/)
  const answer=await turns.start({...ask,stamp:preview.stamp,shared:true,operationId:randomUUID()})
  await t.waitFor(()=>assert.equal(store.hasOpen(first),false))
  const original=db.prepare('SELECT data FROM effective_inputs WHERE conversationId=?').get(first)!.data
  const responses=()=>store.recall({conversationId:next,query:'derived',represented:[],room:4096},route).included.map(e=>e.text)
  await link(d,c)
  assert.deepEqual(responses(),[])
  await link(d,b)
  assert.deepEqual(responses(),['A derived response with solution'])
  await link(c,b,false)
  assert.deepEqual(responses(),[])
  assert.equal(lib.search({projectId:c,query:'derived'}).matches.length,0)
  assert.equal(store.read(first).messages.find(m=>m.id===answer.answerId)?.restricted,true)
  await link(c,b)
  assert.equal(lib.search({projectId:c,query:'derived'}).matches.length,1)
  assert.equal(db.prepare('SELECT data FROM effective_inputs WHERE conversationId=?').get(first)!.data,original)
})

test('Move repair · forgetting a source and moving another chat between batches changes what can be restored',async t=>{
  const {store,project,lib,db,reopen,service,turns,add}=setup(t)
  const a=project('Old'),b=project('Current')
  const consumer=store.create(a)
  const rows=Array.from({length:3},(_,i)=>{
    const research=store.create(a),chat=store.create(a)
    const evidence=add(research,'Research '+i,'Original '+i)
    const ref={conversationId:research,id:evidence.answerId,kind:'message' as const,revision:0,start:0,end:8}
    const memory=lib.memory({op:'remember',conversationId:chat,kind:'decision',scope:'project',sources:[ref],
      text:'Verbena decision '+i,accepted:true})!
    return {chat,research,source:ref.id,id:memory.id}
  }).sort((l,r)=>l.id<r.id?-1:1)
  const input=request(consumer,null,'Verbena')
  const view=await turns.preview(input)
  for(const row of rows)assert.ok(view.recall?.included.some(e=>e.source.id===row.id))
  await turns.start({...input,stamp:view.stamp,shared:true,operationId:randomUUID()})
  await t.waitFor(()=>assert.equal(store.hasOpen(consumer),false))
  service.close()
  downgradeMoves(db)
  db.prepare('UPDATE conversations SET projectId=?,epoch=epoch+1 WHERE projectId=?').run(b,a)
  db.prepare("UPDATE memory SET projectId=?,status='review' WHERE projectId=?").run(b,a)
  for(const row of rows)db.prepare("INSERT INTO restricted_items VALUES (?,?,'moved')").run(row.id,row.chat)
  const {repairMoveBatch}=await import('../src/main/storage/moveRepair')
  const first=reopen()
  assert.equal(first.atomic(db=>repairMoveBatch(db,1)),true)
  const forgotten=rows[1]!,separated=rows[2]!
  first.atomic(db=>db.prepare('INSERT INTO forgotten VALUES (?)').run(forgotten.source))
  first.library.change({op:'move',chats:[separated.chat],projectId:a})
  const next=reopen()
  while(next.atomic(db=>repairMoveBatch(db,1))){}
  const restored=()=>rows.map(r=>next.library.db.prepare('SELECT status FROM memory WHERE id=?').get(r.id)?.status)
  assert.deepEqual(restored(),['accepted','review','review'])
  next.library.change({op:'move',chats:[separated.research,forgotten.research,forgotten.chat],projectId:a})
  assert.deepEqual(restored(),['accepted','review','accepted'])
  assert.equal(next.library.db.prepare('SELECT 1 FROM search_items WHERE id=?').get(forgotten.id),undefined)
  assert.equal(next.library.db.prepare('SELECT 1 FROM memory_sync_jobs').get(),undefined)
})

test('Move · a reply using a shared GBrain fact follows its exact source even without a local chat link',async t=>{
  const {store,service,project,turns,apply,bind,link,tick,lib,db}=setup(t)
  const a=project('Owner'),b=project('New location'),c=project('Shared reader')
  const owner=await simulatedMemory(t,'owner'),destination=await simulatedMemory(t,'new'),reader=await simulatedMemory(t,'reader')
  await apply({})
  for(const [id,peer] of [[a,owner],[b,destination],[c,reader]] as const)await bind(id,{connection:await peer.connect(service,id)})
  await link(c,a)
  const original=store.create(a),chat=store.create(c)
  await service.action({op:'remember',conversationId:original,kind:'fact',text:'A private source',personal:false,confirmed:true})
  const input=request(chat,null,'Use the fact')
  const preview=await turns.preview(input)
  assert.ok(preview.recall?.included.some(e=>e.text==='A private source'))
  assert.doesNotMatch(JSON.stringify(preview.recall),new RegExp(original))
  const answer=await turns.start({...input,stamp:preview.stamp,shared:true,operationId:randomUUID()})
  await t.waitFor(()=>assert.equal(store.hasOpen(chat),false))
  const frozen=db.prepare('SELECT data FROM effective_inputs WHERE conversationId=?').get(chat)?.data
  const matches=()=>lib.search({projectId:c,query:'derived response'}).matches.map(m=>m.source.id)
  assert.deepEqual(matches(),[answer.answerId])
  service.changeProject({op:'move',projectId:b,chats:[original]})
  assert.deepEqual(matches(),[])
  service.changeProject({op:'move',projectId:a,chats:[original]})
  assert.deepEqual(matches(),[])
  await tick()
  assert.deepEqual(matches(),[answer.answerId])
  await link(c,a,false)
  assert.deepEqual(matches(),[])
  await link(c,a)
  assert.deepEqual(matches(),[answer.answerId])
  assert.equal(db.prepare('SELECT data FROM effective_inputs WHERE conversationId=?').get(chat)?.data,frozen)
  const later=store.create(c),followup=request(later,null,'Read after the move')
  const again=await turns.preview(followup)
  assert.ok(again.recall?.included.some(e=>e.text==='A private source'))
  await turns.start({...followup,stamp:again.stamp,shared:true,operationId:randomUUID()})
  await t.waitFor(()=>assert.equal(store.hasOpen(later),false))
  assert.equal(matches().length,2)
  await link(c,a,false)
  assert.deepEqual(matches(),[])
})
