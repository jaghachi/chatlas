import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join,dirname } from 'node:path'
import { readFileSync } from 'node:fs'
import { defaults, inherited, type HistoryScope, type MemoryBinding } from '../src/core/memory'
import { Connections, type Provider } from '../src/core/connections'
import { Turns } from '../src/core/turns'
import type { Input } from '../src/core/contracts'
import { Vault } from '../src/main/credentials/vault'
import { MemoryService } from '../src/main/memory/service'
import { SQLiteStore } from '../src/main/storage'
import { endpoint } from '../src/main/memory/gbrainTransport'
import { connectionFailure } from '../src/main/memory/gbrainCheck'
import { validate } from '../src/main/ipc/validate'
import { pathTips } from '../src/main/memory/migration'
import { simulatedMemory } from './memoryFixture'
import { pending, request, route, temporary } from './helpers'

function setup(t:TestContext){
  const env=temporary(t)
  const {store,id}=env,lib=store.library,db=lib.db
  const project=lib.change({op:'create',name:'Perceptile'})
  const other=lib.change({op:'create',name:'Academic OpenPI'})
  lib.change({op:'move',projectId:project,chats:[id]})
  const elsewhere=store.create(other)
  const vault=Vault.sessionOnly(join(dirname(env.filename),'vault'))
  const service=new MemoryService(store,vault,false)
  const calls:Input[][]=[]
  const provider:Provider={
    async models(){return [route.model,'other:2']},
    async inspect(){return route},
    async *stream(_,messages){calls.push([...messages]);yield {kind:'text',text:'Done.'};yield {kind:'end',status:'completed'}}
  }
  const remoteProfiles=['alpha','beta'].map(id=>({...route.profile,id,label:id,provider:'test-'+id,
    authorization:'apiKey' as const,destination:'https://'+id+'.invalid'}))
  const turns=new Turns(store,new Connections(store,provider,{
    profiles:()=>remoteProfiles,catalog:async()=>{throw Error('Unused test catalog')},
    resolve:(id,model)=>({...route,profile:remoteProfiles.find(p=>p.id===id)!,model}),
    stream:provider.stream
  }),()=>{})
  t.after(()=>{turns.shutdown();service.close()})
  function add(text:string,chat:string=id,parentId:string|null=null,ok=true){
    const attempt=pending(chat)
    store.commit({attempt,selectionAtStart:parentId,newPrompt:{text,parentId}})
    store.save({...attempt,status:ok?'completed':'interrupted',text:'Unverified reply to '+text})
    return attempt
  }
  const scope:HistoryScope={project,chats:[],paths:{},messages:true,summaries:false,memories:false,assistants:false,unambiguous:false}
  const bind=(connection:string,options:Partial<MemoryBinding>={},target=project)=>service.admin({op:'bind',
    project:target,binding:{...inherited,provider:'gbrain',connection,...options},confirmed:true})
  const pin=(s:{id:string;revision:string})=>({id:s.id,revision:s.revision})
  const status=()=>service.admin({op:'status'})
  const advance=async()=>{db.exec('UPDATE memory_sync_jobs SET nextAt=0');await service.sync.tick()}
  return {...env,service,turns,calls,bind,project,other,elsewhere,vault,lib,db,scope,add,status,advance,pin}
}

test('Native default never attempts a provider request, even with dormant grants and queued writes',async t=>{
  const {service,turns,id,lib,project,bind,advance,add,status,store}=setup(t)
  const remote=await simulatedMemory(t)
  const record=await service.native({op:'remember',conversationId:id,scope:'project',kind:'preference',accepted:true,
    text:'Prefer spruce',sources:[]})
  const turn=request(id)
  assert.ok((await turns.preview(turn)).recall?.included.some(i=>i.source.id===record?.id))
  assert.equal(remote.state.requests,0)
  assert.equal((await status()).defaults.provider,'native')
  const connection=await remote.enable(service,project,true)
  add('Captured later')
  assert.equal((await status()).activity.pending,1)
  await bind(connection,{provider:'native',capture:true})
  const before=remote.state.requests
  await advance()
  assert.equal(store.activeMemory(id)?.provider,'native')
  assert.ok((await turns.preview(turn)).recall?.included.some(i=>i.source.id===record?.id))
  assert.equal((await status()).activity.pending,1)
  await assert.rejects(service.browse({op:'list',conversationId:id}),{issue:'memoryScope'})
  await bind(connection,{provider:'disabled'})
  assert.equal((await turns.preview(turn)).recall,undefined)
  assert.ok(lib.info(id).memories.length)
  assert.equal(remote.state.requests,before)
})

test('GBrain endpoint checks and host IPC reject untrusted destinations and forged records',()=>{
  for(const url of ['http://10.0.0.1/mcp','http://100.64.12.1/mcp','https://user@host/mcp','https://host/mcp?key=1',
    'ftp://127.0.0.1/mcp','https://host/mcp#secret','https://host/mcp/other','file:///mcp','http://127.0.0.1.evil.invalid/mcp'])
    assert.throws(()=>endpoint(url),{issue:'memoryEndpoint'})
  for(const url of ['https://machine.example.ts.net/mcp','http://127.0.0.1:12345/mcp','http://[::1]:9000/mcp',
    'https://brain.example/work/mcp'])assert.equal(endpoint(url).href,url)
  assert.throws(()=>validate('memoryAdmin',{op:'defaults',settings:{...defaults,provider:'gbrain'}}))
  assert.throws(()=>validate('memoryAction',{op:'forget',confirmed:true,conversationId:randomUUID(),pin:{id:randomUUID(),revision:'1'}}))
  assert.throws(()=>validate('memoryBrowse',{conversationId:randomUUID(),op:'inspect',source_id:'any',remoteId:'other'}))
})

test('GBrain validates connection fields independently of conversations and rejects invalid requests before contacting the server',async t=>{
  const server=await simulatedMemory(t)
  const store=new SQLiteStore(':memory:')
  const service=new MemoryService(store,Vault.sessionOnly(''),false)
  t.after(()=>{service.close();store.close()})
  const connection={...server.connection('personal'),name:'Personal memory'}
  const input={op:'connect',connection,confirmed:true} as const
  const invalid={...input,connection:{...connection,sourceId:'two words'}}
  assert.throws(()=>validate('memoryCredential',invalid),{issue:'gbrainSourceId'})
  assert.throws(()=>validate('memoryAdmin',{...invalid,secret:server.secret}),{issue:'gbrainSourceId'})
  await assert.rejects(service.admin({...invalid,secret:server.secret}),{issue:'gbrainSourceId'})
  assert.throws(()=>validate('memoryAdmin',{...input,secret:'secret\nvalue'}),{issue:'gbrainSecret'})
  assert.throws(()=>validate('memoryCredential',{...input,connection:{...connection,name:'   '}}),{issue:'gbrainName'})
  assert.throws(()=>validate('memoryAdmin',{...input,secret:server.secret,conversationId:randomUUID()}),
    {issue:'memorySettingsInput'})
  assert.equal(server.state.requests,0)
  const saved=await service.admin({...input,secret:server.secret})
  assert.equal(saved.connections[0]?.owner,'personal')
  assert.equal(store.list().conversations.length,0)
  assert.deepEqual(server.calls.map(c=>c.name),['whoami','sources_list'])
})

test('GBrain setup reports the failed check without saving rejected credentials or echoing private data',async t=>{
  const {service,project,status}=setup(t)
  const server=await simulatedMemory(t)
  const connection=server.connection(project)
  const connect=(secret=server.secret)=>service.admin({op:'connect',connection,secret,confirmed:true})
  await assert.rejects(connect('invalid-bearer'),{issue:'memoryUnavailable',diagnostic:'gbrainToken'})
  server.state.redirect=true
  await assert.rejects(connect(),{issue:'memoryUnavailable',diagnostic:'gbrainRedirect'})
  server.state.redirect=false
  server.state.offline=true
  await assert.rejects(connect(),{issue:'memoryUnavailable',diagnostic:'gbrainServer'})
  server.state.offline=false
  server.state.omit='sources_list'
  await assert.rejects(connect(),{issue:'memoryScope',diagnostic:'gbrainTools'})
  server.state.omit=''
  server.state.malformed='whoami'
  await assert.rejects(connect(),{issue:'memoryScope',diagnostic:'gbrainIdentity'})
  server.state.malformed=''
  const {credential}=server.oauthPeer('second')
  await assert.rejects(service.admin({op:'connect',confirmed:true,secret:'invalid-oauth',
    connection:{...connection,sourceId:'second',auth:'oauth',clientId:credential.client_id}}),
    {issue:'memoryUnavailable',diagnostic:'gbrainOAuth'})
  assert.equal((await status()).connections.length,0)
  const id=await server.connect(service,project)
  server.who.write_source='different'
  await assert.rejects(service.admin({op:'test',id}),{issue:'memoryScope',diagnostic:'gbrainSource'})
  assert.equal((await status()).connections[0]?.issue,'gbrainSource')
  server.who.write_source=connection.sourceId
  assert.equal((await service.admin({op:'test',id})).connections[0]?.issue,undefined)
  assert.ok(server.calls.every(c=>['whoami','sources_list'].includes(c.name)))
})

test('GBrain classifies network errors without passing request or server text to the desktop',()=>{
  for(const [code,diagnostic] of [
    ['ENOTFOUND','gbrainDns'],['ECONNREFUSED','gbrainRefused'],['ERR_TLS_CERT_ALTNAME_INVALID','gbrainTls'],
    ['UNABLE_TO_VERIFY_LEAF_SIGNATURE','gbrainTls'],['ENETUNREACH','gbrainNetwork'],['UND_ERR_CONNECT_TIMEOUT','gbrainTimeout'],
    ['UNRECOGNIZED','gbrainHandshake']
  ]){
    const cause=Object.assign(new Error('private response'),{code})
    const failure=connectionFailure(new TypeError('private URL',{cause}),'bearer')
    assert.equal('diagnostic' in failure && failure.diagnostic,diagnostic)
    assert.equal(failure.cause,undefined)
    assert.doesNotMatch(failure.message+JSON.stringify(failure),/private/)
  }
})

test('Source-restricted grants, hidden tool discovery, locked restart and independent defaults',async t=>{
  const {service,id,store,reopen,project,elsewhere,vault,filename,bind,status}=setup(t)
  const server=await simulatedMemory(t)
  server.state.hidden=true
  server.who.read_sources.push('harbor')
  await assert.rejects(server.connect(service,project),{issue:'memoryScope',diagnostic:'gbrainMultiple'})
  server.who.read_sources.pop()
  server.state.federated=true
  await assert.rejects(server.connect(service,project),{issue:'memoryScope',diagnostic:'gbrainSources'})
  server.state.federated=false
  server.who.read_shared=true
  await assert.rejects(server.connect(service,project),{issue:'memoryScope',diagnostic:'gbrainGrant'})
  server.who.read_shared=false
  server.who.scopes.push('admin')
  await assert.rejects(server.connect(service,project),{issue:'memoryScope'})
  server.who.scopes.pop()
  assert.equal((await status()).connections.length,0)
  const key=await server.connect(service,project)
  assert.equal(server.state.wrongAuth,0)
  const saved=await bind(key,{provider:'inherit'})
  assert.equal(saved.connections[0]?.capabilities?.semantic,'unavailable')
  assert.equal(saved.connections[0]?.capabilities?.maintenance,'unknown')
  assert.ok(!JSON.stringify(saved).includes(server.secret))
  assert.equal(store.activeMemory(id)?.provider,'native')
  await service.admin({op:'defaults',confirmed:true,settings:{...defaults,provider:'gbrain'}})
  assert.equal(store.activeMemory(id)?.provider,'gbrain')
  assert.equal(store.activeMemory(elsewhere)?.online,'locked')
  const current=server.state.requests
  service.close()
  const next=reopen()
  const after=new MemoryService(next,Vault.sessionOnly(''),false)
  assert.equal(next.activeMemory(id)?.provider,'gbrain')
  assert.equal(next.activeMemory(id)?.online,'locked')
  assert.equal(server.state.requests,current)
  after.close()
  const stillUnlocked=new MemoryService(next,vault,false)
  try{
    assert.equal(next.activeMemory(id)?.online,'untested')
    await stillUnlocked.admin({op:'test',id:key})
    assert.equal(next.activeMemory(id)?.online,'ready')
    assert.ok(!readFileSync(filename).includes(server.secret))
  }finally{stillUnlocked.close()}
})

test('External recall freezes candidates across pins, rejects changed grants and matches tool-free dispatch',async t=>{
  const {service,turns,store,id,project,calls,pin}=setup(t)
  const server=await simulatedMemory(t)
  const key=await server.enable(service,project)
  server.facts.set('alpha',{fact:'Use a lemon yellow label.'})
  server.facts.set('beta',{fact:'Keep both panels vertical.'})
  const turn=request(id,null,'How should the package look?')
  const searches=()=>server.calls.filter(c=>c.name==='recall' && c.args.question)
  const before=server.state.requests
  for(let i=0;i<5;i++)assert.ok(store.estimateRecall({conversationId:id,query:'type'+i,represented:[],room:3000}).pending)
  assert.equal(server.state.requests,before)
  const first=await turns.preview(turn)
  assert.equal(first.recall?.included.length,2)
  const [a,b]=first.recall!.included.map(e=>e.source)
  assert.ok(a?.kind==='external'&&b?.kind==='external')
  const adjusted={...turn,recall:{reuse:first.stamp,external:[pin(b)],exclude:[a.id]}}
  const preview=await turns.preview(adjusted)
  assert.deepEqual(preview.recall?.included.map(e=>[e.source.id,e.required]),[[b.id,true]])
  assert.equal(searches().length,1)
  assert.ok(preview.recall?.review)
  await assert.rejects(turns.start({...adjusted,operationId:randomUUID(),stamp:preview.stamp}),{issue:'consent'})
  server.who.grant_revision++
  await assert.rejects(turns.start({...adjusted,operationId:randomUUID(),stamp:preview.stamp,shared:true}),{issue:'memoryScope'})
  assert.equal(calls.length,0)
  const again=await turns.preview(turn)
  server.facts.set('alpha',{fact:'A different label.'})
  await assert.rejects(turns.start({...turn,operationId:randomUUID(),stamp:again.stamp,shared:true}),{issue:'memoryConflict'})
  assert.equal(store.read(id).messages.length,0)
  const last=await turns.preview(turn)
  server.facts.set('new',{fact:'Unreviewed new fact.'})
  const attempt=await turns.start({...turn,operationId:randomUUID(),stamp:last.stamp,shared:true})
  await t.waitFor(()=>assert.equal(store.hasOpen(id),false))
  assert.deepEqual(calls[0],last.messages.map(({role,content})=>({role,content})))
  assert.equal(searches().length,3)
  const readRequests=server.state.requests
  const record=await store.sent(id,attempt.answerId)
  assert.equal(record?.hiddenMemory,2)
  assert.ok(!JSON.stringify(record).includes('both panels'))
  assert.equal(server.state.requests,readRequests)
  assert.ok(JSON.stringify(await store.sent(id,attempt.answerId,true)).includes('both panels'))
  server.facts.delete('beta')
  await assert.rejects(store.sent(id,attempt.answerId,true),{issue:'memoryConflict'})
  await service.admin({op:'lock',id:key})
  await assert.rejects(turns.preview({...turn,model:'other:2'}),{issue:'memoryLocked'})
  assert.equal((await turns.preview({...turn,recall:{skipExternal:true}})).recall,undefined)
})

test('Archive preview uses the existing imported tree, skips ambiguous paths, supports cancellation, and never mutates a branch',async t=>{
  const {id,project,lib,db,scope,service,store,status,advance}=setup(t)
  const server=await simulatedMemory(t)
  const node=(parent:string|null,role:string,text:string)=>({parent,message:{author:{role},content:{parts:[text]}}})
  const source={conversation_id:'fixture',title:'Imports',current_node:'b',mapping:{root:{parent:null},
    q:node('root','user','Where is the orchard?'),a:node('q','assistant','Main evidence'),
    b:node('q','assistant','Rejected answer'),c:node('b','user','Hidden speculation')}}
  assert.equal(store.importChats([source]).added,1)
  const imported=store.list().conversations.find(c=>c.title==='Imports')!.id
  lib.change({op:'move',projectId:project,chats:[imported]})
  const original=store.read(imported)
  const tip=pathTips(db,project,imported).find(p=>p.excerpt==='Main evidence')!
  assert.equal(tip.messages,2)
  await server.enable(service,project)
  assert.ok(!(await status()).activity.pending)
  const before=server.state.requests
  const single={...scope,unambiguous:true,chats:[imported],assistants:true}
  const preview=await service.history.analyze(single)
  assert.deepEqual(preview.summary.ambiguous,[imported])
  assert.equal(preview.summary.messages,0)
  const selected={...single,paths:{[imported]:tip.id}}
  const second=await service.history.analyze(selected)
  assert.equal(second.summary.messages,2)
  const outgoing=service.history.records({project,run:second.id,offset:0})
  assert.match(JSON.stringify(outgoing),/Main evidence/)
  assert.doesNotMatch(JSON.stringify(outgoing),/Rejected answer|Hidden speculation/)
  await service.admin({op:'run',action:'cancel',id:second.id,confirmed:true})
  await advance()
  assert.equal(server.state.requests,before)
  const next=await service.history.analyze(selected)
  await service.admin({op:'run',action:'start',id:next.id,confirmed:true})
  await service.admin({op:'run',action:'pause',id:next.id,confirmed:true})
  await advance()
  assert.equal(server.state.requests,before)
  await service.admin({op:'run',action:'resume',id:next.id,confirmed:true})
  await advance()
  assert.equal(server.pages.size,2)
  assert.equal((await status()).activity.committed,2)
  assert.equal((await service.history.analyze(selected)).summary.unchanged,2)
  assert.equal(server.receipts.size,2)
  assert.deepEqual(store.read(imported),original)
  assert.equal(store.read(id).messages.length,0)
  lib.change({op:'main',conversationId:imported,tip:original.messages.find(m=>m.text==='Rejected answer')!.id})
  await advance()
  assert.equal(server.pages.size,1)
  assert.ok([...server.pages.values()][0]?.content.includes('Where is the orchard?'))
})

test('Dropped write replies reconcile once after restart and missing receipts replay exactly the same request ID',async t=>{
  const {project,service,add,store,db,vault,reopen}=setup(t)
  const server=await simulatedMemory(t)
  await server.enable(service,project,true)
  const a=add('Capture this message')
  add('Other branch')
  add('Draft failure',a.conversationId,a.answerId,false)
  server.state.drop='put_page'
  await service.sync.tick()
  assert.equal(server.pages.size,1)
  assert.equal(db.prepare('SELECT state FROM memory_sync_jobs').get()?.state,'verify')
  assert.equal(store.read(a.conversationId).messages.length,6)
  service.close()
  const opened=reopen(),next=new MemoryService(opened,vault,false)
  const advance=async()=>{opened.library.db.exec('UPDATE memory_sync_jobs SET nextAt=0');await next.sync.tick()}
  try{
    await advance()
    assert.equal(server.calls.filter(c=>c.name==='put_page').length,1)
    assert.equal(server.calls.filter(c=>c.name==='get_write_request').length,1)
    assert.equal((await next.admin({op:'status'})).activity.committed,1)
    const attempt=pending(a.conversationId)
    opened.commit({attempt,selectionAtStart:null,newPrompt:{text:'Network lost before write',parentId:a.answerId}})
    opened.save({...attempt,text:'Complete',status:'completed'})
    server.state.beforeWrite=true
    await advance()
    assert.equal(server.pages.size,1)
    await advance()
    await advance()
    const writes=server.calls.filter(c=>c.name==='put_page')
    assert.equal(writes.length,3)
    assert.deepEqual(writes[1]!.args,writes[2]!.args)
    assert.equal(server.pages.size,2)
    assert.equal((await next.admin({op:'status'})).activity.committed,2)
  }finally{next.close()}
})

test('A pending withdrawal is locally suppressed, including after reassignment and deletion, and does not erase an edited remote page',async t=>{
  const {project,other,id,lib,db,service,add,status,advance,turns}=setup(t)
  const server=await simulatedMemory(t)
  await server.enable(service,project,true)
  const a=add('Move this record')
  add('Delete this record',id,a.answerId)
  await advance()
  assert.equal(server.pages.size,2)
  const [slug]=server.pages.keys()
  server.pages.set(slug!,{content:'Changed by an external client',revision:'newer'})
  lib.change({op:'move',chats:[id],projectId:other})
  assert.equal((await status()).activity.pending,2)
  const target=service.settings.db.prepare('SELECT count(*) n FROM memory_withdrawals').get()!.n
  assert.equal(target,2)
  lib.remove(id,lib.previewRemoval(id).stamp,true)
  assert.equal(db.prepare('SELECT id FROM conversations WHERE id=?').get(id),undefined)
  await advance()
  assert.equal(server.pages.size,1)
  assert.equal(server.pages.get(slug!)?.content,'Changed by an external client')
  assert.equal((await status()).activity.conflict,1)
  const otherChat=service.settings.db.prepare('SELECT id FROM conversations WHERE projectId=?').get(other)
  assert.equal((await turns.preview(request(String(otherChat!.id)))).recall,undefined)
})

test('Deleting a project cancels uploads, finishes owned withdrawals and leaves other projects syncing',async t=>{
  const {project,other,elsewhere,lib,db,service,add,advance}=setup(t)
  const server=await simulatedMemory(t)
  const peer=await simulatedMemory(t)
  await server.enable(service,project,true)
  await peer.enable(service,other,true)
  add('Already captured')
  await advance()
  assert.equal(server.pages.size,1)
  add('Still queued')
  add('Other source',elsewhere)
  const revision=lib.projects().find(p=>p.id===project)!.revision
  service.changeProject({op:'delete',projectId:project,revision,chatCount:1,confirmed:true})
  await advance()
  assert.equal(server.pages.size,0)
  assert.equal(server.calls.filter(c=>c.name==='put_page').length,1)
  assert.equal(peer.pages.size,1)
  assert.equal(db.prepare('PRAGMA foreign_key_check').get(),undefined)
  assert.equal(service.settings.info().bindings[project],undefined)
})

test('Network failures and settings changes during retrieval leave the draft uncommitted and avoid Native fallback',async t=>{
  const {id,turns,service,project,store,bind}=setup(t)
  const server=await simulatedMemory(t)
  await service.native({op:'remember',conversationId:id,accepted:true,scope:'project',kind:'preference',text:'NATIVE_ONLY',sources:[]})
  const key=await server.enable(service,project)
  const turn=request(id,null,'My draft')
  server.state.offline=true
  await assert.rejects(turns.preview(turn),{issue:'memoryUnavailable'})
  const requests=server.state.requests
  const resume=await turns.preview({...turn,recall:{skipExternal:true}})
  assert.equal(server.state.requests,requests)
  assert.equal(resume.recall,undefined)
  server.state.offline=false
  const gate=Promise.withResolvers<void>()
  server.state.delay=gate.promise
  const pending=turns.preview(turn)
  await t.waitFor(()=>assert.ok(server.calls.some(c=>c.name==='recall')))
  const denied=assert.rejects(pending)
  await bind(key,{provider:'native'})
  gate.resolve()
  await denied
  assert.equal(store.read(id).messages.length,0)
  assert.ok((await turns.preview(turn)).recall?.included[0]?.text.includes('NATIVE_ONLY'))
})

test('Shared, personal, disabled and agent-only scopes apply before querying each server and following links',async t=>{
  const {project,other,elsewhere,service,lib,turns,bind,id,pin}=setup(t)
  const a=await simulatedMemory(t),b=await simulatedMemory(t,'harbor'),p=await simulatedMemory(t,'personal')
  const aId=await a.enable(service,project),bId=await b.enable(service,other),pId=await p.connect(service,'personal')
  a.facts.set('a',{fact:'First project'})
  b.facts.set('b',{fact:'Second project'})
  p.facts.set('p',{fact:'Private preference'})
  const normal=request(id)
  const before=[b.state.requests,p.state.requests]
  assert.deepEqual((await turns.preview(normal)).recall?.included.map(e=>e.text),['First project'])
  assert.deepEqual([b.state.requests,p.state.requests],before)
  assert.deepEqual((await turns.preview(request(elsewhere))).recall?.included.map(e=>e.text),['Second project'])
  await assert.rejects(bind(bId),{issue:'memoryScope'})
  await bind(aId,{personal:pId,shared:[bId]})
  assert.equal((await turns.preview(normal)).recall?.included.length,2)
  lib.change({op:'settings',projectId:project,recall:true,personal:true})
  assert.equal((await turns.preview(normal)).recall?.included.length,3)
  const personal=(await service.browse({op:'list',conversationId:id,personal:true})).items[0]!
  const query={conversationId:id,query:'Only here',projectOnly:true,represented:[],room:6000}
  const restricted={query,route,mode:'preview' as const,prompt:query.query,representedText:[],guard:()=>{}}
  const counts=[b.state.requests,p.state.requests]
  assert.equal((await service.prepare(restricted)).plan.included.length,1)
  await assert.rejects(service.prepare({...restricted,query:{...query,options:{external:[pin(personal.source)]}}}),{issue:'memoryScope'})
  assert.deepEqual([b.state.requests,p.state.requests],counts)
  await bind(bId,{provider:'native'},other)
  assert.equal((await turns.preview(normal)).recall?.included.length,2)
  assert.equal(b.state.requests,counts[0])
  a.pages.set('open',{revision:'r1',content:'First'})
  a.pages.set('next',{revision:'r2',content:'Second'})
  const root=(await service.browse({conversationId:id,op:'search',query:'test'})).items[0]!
  const input={conversationId:id,op:'related' as const,pin:pin(root.source)}
  const related=await service.browse(input)
  assert.equal(related.links?.length,1)
  assert.match(related.notice!,/contradictions.*Superseded/)
  a.state.foreignEdge=true
  await assert.rejects(service.browse(input),{issue:'memoryScope'})
})

test('Corrections, withdrawal and a staged return to Native only publish verified records',async t=>{
  const {id,project,service,lib,pin,advance,db}=setup(t)
  const server=await simulatedMemory(t)
  await server.enable(service,project)
  const base={conversationId:id,confirmed:true} as const
  const browse=()=>service.browse({op:'list',conversationId:id})
  const old=await service.action({...base,op:'remember',kind:'decision',text:'Old value',personal:false})
  assert.equal(lib.info(id).memories.length,0)
  const first=(await browse()).items[0]!
  assert.equal(first.source.category,'decision')
  const revised=await service.action({...base,op:'correct',kind:'decision',text:'New value',pin:pin(first.source)})
  server.facts.set(old.id!,{fact:'Old value'})
  const current=await browse()
  assert.equal(current.items.length,1)
  assert.equal(current.items[0]?.source.remoteId,revised.id)
  await assert.rejects(service.action({...base,op:'forget',pin:pin(first.source)}),{issue:'memoryConflict'})
  server.state.drop='forget'
  await assert.rejects(service.action({...base,op:'toNative',kind:'decision',pin:pin(current.items[0]!.source)}))
  assert.equal(lib.info(id).memories.length,0)
  assert.equal(lib.search({projectId:project,query:'New value'}).matches.length,0)
  assert.equal(db.prepare("SELECT count(*) n FROM memory WHERE status='incoming'").get()!.n,1)
  await advance()
  assert.equal(lib.info(id).memories[0]?.text,'New value')
  assert.equal(lib.search({projectId:project,query:'New value'}).matches.length,1)
  assert.equal((await browse()).items.length,0)
  assert.equal(server.calls.filter(c=>c.name==='forget').length,1)
})

test('Reviewed summary capture is opt-in, coalesces revisions and skips private paths',async t=>{
  const {id,project,add,store,service,advance,bind,status}=setup(t)
  const remote=await simulatedMemory(t)
  const key=await remote.enable(service,project)
  const main=add('A saved user input')
  const other=add('A speculative branch')
  function save(source:string,body:string){
    const input={conversationId:id,sources:[{id:source,revision:0}],operation:'Summarize into new node' as const,
      profileId:'local',model:'model',method:'extract' as const}
    const result=store.graph.save({input,result:body,originals:[],stamp:'test',instructions:'',batches:[],expires:Date.now()+1000},
      'Summary',body,{x:0,y:0,width:400,height:200},'test')
    return result.materials.find(c=>c.body===body)!
  }
  save(main.promptId,'Prior summary')
  await bind(key,{captureSummaries:true})
  save(other.promptId,'An off-path summary')
  await advance()
  assert.equal(remote.pages.size,0)
  const card=save(main.promptId,'Reviewed summary')
  assert.equal((await status()).activity.pending,1)
  const revise=(body:string)=>store.graph.edit({conversationId:id,expected:store.graph.revisionAt(id),
    edit:{op:'revise',id:card.id,title:'Summary',body}})
  const gate=Promise.withResolvers<void>()
  remote.state.delay=gate.promise
  remote.state.delayOp='put_page'
  const pending=advance()
  await t.waitFor(()=>assert.ok(remote.calls.some(c=>c.name==='put_page')))
  revise('First correction')
  revise('Final revision')
  gate.resolve()
  await pending
  const search=()=>service.browse({op:'search',query:'summary',conversationId:id})
  assert.equal((await search()).items.length,0)
  await advance()
  assert.equal(remote.pages.size,1)
  const [slug,page]=[...remote.pages.entries()][0]!
  assert.equal(remote.calls.filter(c=>c.name==='put_page').length,2)
  assert.match(page.content,/Final revision/)
  const repeat=await service.history.analyze({project,chats:[id],paths:{},unambiguous:false,
    messages:false,assistants:false,summaries:true,memories:false})
  assert.equal(repeat.summary.unchanged,1)
  assert.equal(repeat.summary.summaries,1) // The earlier reviewed card predates automatic capture.
  assert.equal((await search()).items[0]?.source.origin?.id,card.id)
  remote.pages.set(slug,{...page,content:'Edited by another application',revision:'other'})
  assert.equal((await search()).items.length,0)
  remote.pages.set(slug,page)
  await bind(key,{captureSummaries:false})
  revise('Private revision')
  await advance()
  assert.equal(remote.pages.size,0)
  assert.equal(store.graph.load(id).materials.find(m=>m.id===card.id)?.body,'Private revision')
})

test('A moved source retracts a transferred fact in another conversation, including its correction',async t=>{
  const {id,project,store,lib,add,service,advance,pin,other}=setup(t)
  const remote=await simulatedMemory(t)
  const prompt=add('Preference from first chat')
  const destination=store.create(project)
  const source={id:prompt.promptId,conversationId:id,kind:'message' as const,start:0,end:10,revision:0}
  const memory=lib.memory({op:'remember',conversationId:destination,scope:'project',kind:'preference',
    accepted:true,text:'A new preference',sources:[source]})!
  await remote.enable(service,project)
  const approved={conversationId:destination,confirmed:true} as const
  await service.action({...approved,op:'toExternal',id:memory.id,revision:memory.revision})
  await advance()
  assert.equal(lib.info(destination).memories[0]?.text,'')
  const item=(await service.browse({op:'list',conversationId:destination})).items[0]!
  await service.action({...approved,op:'correct',pin:pin(item.source),text:'Revised preference',kind:'preference'})
  const updated=(await service.browse({op:'list',conversationId:destination})).items[0]!
  assert.equal(updated.source.origin?.id,source.id)
  assert.equal(updated.source.origin?.conversationId,id)
  lib.change({op:'move',projectId:other,chats:[id]})
  assert.equal((await service.browse({op:'list',conversationId:destination})).items.length,0)
  await advance()
  assert.equal(remote.facts.size,0)
  assert.equal(store.read(id).messages[0]?.text,'Preference from first chat')
})

test('One manual approval cannot create two writes after a lost response and a temporary hub unlock leaves no secret reference',async t=>{
  const {id,project,service,advance,db}=setup(t)
  const remote=await simulatedMemory(t)
  const key=await remote.enable(service,project)
  service.settings.lock(key)
  assert.equal(service.settings.ready(key),false)
  await service.settings.unlock(key,remote.secret,true)
  assert.equal(service.settings.ready(key),true)
  assert.equal(db.prepare('SELECT credentialRef FROM memory_connections WHERE id=?').get(key)?.credentialRef,null)
  remote.state.drop='remember'
  const action={op:'remember',conversationId:id,personal:false,text:'Once only',kind:'fact',confirmed:true} as const
  await assert.rejects(service.action(action))
  await assert.rejects(service.action(action),{issue:'memoryPending'})
  await advance()
  assert.equal(remote.facts.size,1)
  assert.equal(remote.calls.filter(c=>c.name==='remember').length,1)
  assert.equal(db.prepare("SELECT state FROM memory_sync_jobs WHERE kind='manual'").get()?.state,'committed')
  service.settings.lock(key)
  assert.equal(service.settings.ready(key),false)
})

test('Archive selection spans 4,499 synthetic imported conversations without disclosing history during preview',async t=>{
  const store=new SQLiteStore(':memory:')
  const service=new MemoryService(store,Vault.sessionOnly(''),false)
  t.after(()=>{service.close();store.close()})
  const remote=await simulatedMemory(t)
  const project=store.library.change({op:'create',name:'Test collection'})
  const rows=Array.from({length:4499},(_,i)=>({conversation_id:'synthetic-'+i,title:'Local record '+i,current_node:'a',
    mapping:{root:{parent:null},q:{parent:'root',message:{author:{role:'user'},content:{parts:['Question '+i]}}},
      a:{parent:'q',message:{author:{role:'assistant'},content:{parts:['Unverified answer '+i]}}}}}))
  assert.equal(store.importChats(rows).added,4499)
  const chats=store.list().conversations.filter(c=>c.title.startsWith('Local record ')).map(c=>c.id)
  store.library.change({op:'move',projectId:project,chats})
  await remote.enable(service,project,true)
  const before=remote.state.requests
  const scope={project,chats:[],paths:{},messages:true,summaries:false,memories:false,assistants:false,unambiguous:true}
  const building=service.history.analyze(scope)
  service.history.cancel()
  await assert.rejects(building,{issue:'memoryCancelled'})
  const preview=await service.history.analyze(scope)
  assert.equal(preview.summary.selected,4499)
  assert.equal(preview.summary.eligible,4499)
  assert.equal(preview.summary.messages,4499)
  assert.equal(preview.summary.proposed,4499)
  const last=service.history.records({project,run:preview.id,offset:4490})
  assert.equal(last.more,false)
  assert.equal(last.records.length,9)
  assert.doesNotMatch(JSON.stringify(last.records),/Unverified answer/)
  await service.admin({op:'run',id:preview.id,action:'cancel',confirmed:true})
  const all=await service.history.analyze({...scope,allBranches:true,assistants:true})
  assert.equal(all.summary.messages,8998)
  assert.equal(all.summary.eligible,4499)
  assert.equal(all.summary.proposed,0)
  assert.equal(all.summary.ambiguous.length,0)
  assert.equal(service.transfers(false).headline,undefined)
  assert.equal(remote.state.requests,before)
  await service.admin({op:'run',id:all.id,action:'start',confirmed:true})
  assert.equal(service.transfers(false).headline?.pending,8998)
  await service.admin({op:'run',id:all.id,action:'cancel',confirmed:true})
  assert.equal(service.transfers(true).headline?.cancelled,8998)
  await service.sync.tick()
  assert.equal(remote.state.requests,before)
  assert.equal(store.library.db.prepare('SELECT count(*) AS n FROM messages').get()!.n,8998)
})

test('A turn with memory disabled or bypassed never queues its prompt for later disclosure',async t=>{
  const {service,turns,id,store,project,advance,status}=setup(t)
  const server=await simulatedMemory(t)
  await server.enable(service,project,true)
  const before=server.state.requests
  let parent:string|null=null
  for(const recall of [{disabled:true},{skipExternal:true}]){
    const turn={...request(id,parent,'Keep this turn private'),recall}
    const preview=await turns.preview(turn)
    const attempt=await turns.start({...turn,stamp:preview.stamp,operationId:randomUUID()})
    parent=attempt.answerId
    await t.waitFor(()=>assert.equal(store.hasOpen(id),false))
    assert.equal((await store.sent(id,parent))?.skipCapture,true)
  }
  await advance()
  assert.equal(server.state.requests,before)
  assert.equal((await status()).activity.pending,undefined)
  assert.equal(store.read(id).messages.length,4)
})

test('Forgetting a sourced fact hides the synced evidence without deleting the original or silently deleting a page',async t=>{
  const {id,project,store,add,service,advance,pin,scope}=setup(t)
  const remote=await simulatedMemory(t)
  await remote.enable(service,project,true)
  const original=add('Use the old label')
  await advance()
  assert.equal(remote.pages.size,1)
  const approved={conversationId:id,confirmed:true} as const
  const source={id:original.promptId,conversationId:id,kind:'message' as const,revision:0,start:0,end:17}
  await service.action({...approved,op:'remember',text:'Use the old label',personal:false,kind:'fact',source})
  const fact=(await service.browse({op:'list',conversationId:id})).items[0]!
  await service.action({...approved,op:'forget',pin:pin(fact.source)})
  assert.equal((await service.browse({op:'search',conversationId:id,query:'label'})).items.length,0)
  assert.equal(store.read(id).messages[0]?.text,'Use the old label')
  assert.equal((await service.history.analyze(scope)).summary.messages,0)
  await advance()
  assert.equal(remote.pages.size,1)
  const page=service.history.records({project,offset:0}).records.find(r=>r.kind==='message')!
  assert.equal(page.state,'hidden from recall')
  assert.equal(page.canWithdraw,true)
  await service.admin({op:'withdraw',id:page.id,connection:page.connection,confirmed:true})
  await advance()
  assert.equal(remote.pages.size,0)
})

test('A read-only grant can retrieve without offering writes or advertising a working embedding pipeline',async t=>{
  const {id,project,store,service,pin,turns,status}=setup(t)
  const remote=await simulatedMemory(t)
  remote.who.scopes=['read']
  remote.who.readiness=[]
  remote.facts.set('active',{fact:'Check the label.'})
  remote.facts.set('future',{fact:'A future version',valid_from:'2999-01-01T00:00:00Z'})
  remote.facts.set('retired',{fact:'Withdrawn',expired_at:'2022-01-01T00:00:00Z'})
  remote.facts.set('disputed',{fact:'Conflicting',contested:true})
  await remote.enable(service,project,true)
  const caps=store.activeMemory(id)?.capabilities
  assert.equal(caps?.writes,'unavailable')
  assert.equal(caps?.withdrawals,'unavailable')
  assert.equal(caps?.corrections,'unavailable')
  assert.equal(caps?.semantic,'unknown')
  const result=await service.browse({op:'list',conversationId:id})
  assert.equal(result.items.length,1)
  assert.equal(result.items[0]?.writable,false)
  const approval={conversationId:id,confirmed:true} as const
  await assert.rejects(service.action({...approval,op:'forget',pin:pin(result.items[0]!.source)}))
  await assert.rejects(service.action({...approval,op:'remember',text:'Blocked',kind:'preference',personal:false}),
    {issue:'memoryCapability'})
  assert.equal((await status()).connections[0]?.state,'ready')
  assert.equal((await turns.preview(request(id))).recall?.included.length,1)
  assert.equal(remote.calls.some(c=>['put_page','remember','forget'].includes(c.name)),false)
})

test('A hub editor needs a project grant and cannot complete a lookup after editor revocation',async t=>{
  const {id,project,store,db,service,bind}=setup(t)
  const remote=await simulatedMemory(t)
  const client=randomUUID()
  db.prepare("INSERT INTO hub_clients(id,publicKey,role,expires) VALUES (?,?,'editor',?)").run(client,client,Date.now()+60000)
  const scoped=store.forClient(client)
  const key=await remote.enable(service,project,true)
  remote.facts.set('one',{fact:'Only while authorized.'})
  const query={conversationId:id,represented:[],query:'Scoped query',room:5000}
  const input={query,route,prompt:query.query,representedText:[],mode:'preview' as const,guard:()=>{}}
  const before=remote.state.requests
  assert.equal((await scoped.prepareMemory(input)).plan.included.length,0)
  assert.equal(remote.state.requests,before)
  await bind(key,{hubEditors:true,capture:true})
  assert.equal((await scoped.prepareMemory(input)).plan.included.length,1)
  const count=remote.calls.filter(c=>c.name==='recall').length
  const gate=Promise.withResolvers<void>()
  remote.state.delay=gate.promise
  const pending=scoped.prepareMemory(input)
  await t.waitFor(()=>assert.ok(remote.calls.filter(c=>c.name==='recall').length>count))
  db.prepare('UPDATE hub_clients SET enabled=0 WHERE id=?').run(client)
  gate.resolve()
  await assert.rejects(pending,{issue:'restricted'})
})

test('Model and inference-provider changes keep the memory grant but require independent disclosure review',async t=>{
  const {id,project,store,service,turns,bind,status,calls}=setup(t)
  const server=await simulatedMemory(t)
  const key=await server.connect(service,project)
  await bind(key,{provider:'inherit'})
  await service.admin({op:'defaults',settings:{...defaults,provider:'gbrain',review:'changes'},confirmed:true})
  server.facts.set('approved',{fact:'An authorized fact.'})
  const local=request(id,null,'Which fact is relevant?')
  const alpha={...local,profileId:'alpha',model:'different'}
  const beta={...alpha,profileId:'beta',model:'other'}
  const first=await turns.preview(local)
  const next=await turns.preview(alpha)
  assert.equal(first.recall?.included[0]?.text,'An authorized fact.')
  assert.deepEqual(first.recall?.included,next.recall?.included)
  assert.ok(!first.recall?.review)
  assert.ok(next.recall?.review)
  await assert.rejects(turns.start({...alpha,stamp:next.stamp,operationId:randomUUID(),confirmed:true}),{issue:'consent'})
  assert.equal(calls.length,0)
  await turns.start({...alpha,stamp:next.stamp,operationId:randomUUID(),confirmed:true,shared:true})
  await t.waitFor(()=>assert.equal(store.hasOpen(id),false))
  assert.deepEqual(calls[0],next.messages.map(({role,content})=>({role,content})))
  const sibling=store.create(project)
  assert.ok(!(await turns.preview({...alpha,conversationId:sibling})).recall?.review)
  const different=await turns.preview({...beta,conversationId:sibling})
  assert.ok(different.recall?.review)
  assert.deepEqual(different.recall?.included,next.recall?.included)
  assert.equal((await status()).defaults.provider,'gbrain')
  assert.equal((await status()).bindings[project]?.connection,key)
})

test('Explicit synthesis needs current source-qualified citations and a skipped extraction is never a saved fact',async t=>{
  const {service,id,project,pin}=setup(t)
  const remote=await simulatedMemory(t)
  await remote.enable(service,project)
  remote.pages.set('notes',{content:'Current evidence',revision:'a'})
  const query={op:'synthesize',query:'Which pages are relevant?',conversationId:id} as const
  const answer=await service.browse(query)
  assert.match(answer.notice!,/Simulated answer/)
  assert.equal(answer.items[0]?.text,'Current evidence')
  const result=await service.action({op:'extract',conversationId:id,pin:pin(answer.items[0]!.source),confirmed:true})
  assert.equal(result.state,'skipped')
  assert.equal(remote.facts.size,0)
  remote.state.foreignEdge=true
  await assert.rejects(service.browse(query),{issue:'memoryScope'})
  remote.state.foreignEdge=false
  remote.pages.clear()
  await assert.rejects(service.browse(query),{issue:'memoryScope'})
})
