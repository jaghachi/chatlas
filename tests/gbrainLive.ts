// Opt-in only. Requires an isolated loopback server and two disposable OAuth
// handoffs for non-federated test sources. Never open the desktop workspace.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { GBrainTransport } from '../src/main/memory/gbrainTransport'
import { GBrainMemory } from '../src/main/memory/gbrain'
import { MemoryService } from '../src/main/memory/service'
import { SQLiteStore } from '../src/main/storage'
import { Vault } from '../src/main/credentials/vault'
import { defaults, inherited } from '../src/core/memory'
import { Connections } from '../src/core/connections'
import { Turns } from '../src/core/turns'
import { pending, request, route } from './helpers'
import { setTimeout as delay } from 'node:timers/promises'

export function fixture(sourceId:'orchard'|'harbor') {
  const root=process.env.CHATLAS_GBRAIN_FIXTURE
  assert.ok(root,'Set CHATLAS_GBRAIN_FIXTURE to the isolated test grant directory.')
  const credentials=JSON.parse(readFileSync(join(root,sourceId+'.json'),'utf8'))
  assert.equal(credentials.source_id,sourceId)
  assert.match(credentials.mcp_url,/^https?:\/\/127\.0\.0\.1:\d+\/mcp$/)
  return {connection:{name:sourceId,sourceId,owner:randomUUID(),endpoint:String(credentials.mcp_url),
    clientId:String(credentials.client_id),auth:'oauth' as const},secret:String(credentials.client_secret)}
}

async function semantic(brain:GBrainMemory){
  const cases=[
    ['A physician treated the infant at a medical clinic.','Which doctor cared for a sick baby?'],
    ['The automobile broke down beside the highway.','Where did the car stop working near a freeway?'],
    ['An enormous feline napped on a soft cushion.','Where was the large cat sleeping?']
  ] as const
  const pages:{slug:string;revision:string}[]=[]
  const nonce=randomUUID()
  try{
    for(const [i,[text]] of cases.entries()){
      const slug='chatlas/semantic/'+nonce+'/'+i
      const r=await brain.mutate({requestId:randomUUID(),op:'page',slug,content:'---\nfacts_backstop: false\n---\n# Record\n\n'+text})
      console.log('Embedding fixture',i,r.index)
      assert.ok(r.revision)
      pages.push({slug,revision:r.revision})
    }
    for(let i=0;i<cases.length;i++){
      const query=cases[i]![1],conversationId=randomUUID()
      const expected=pages[i]!.slug
      const control=await brain.list({op:'search',mode:'keyword',conversationId,query})
      const result=await brain.retrieve({query,conversationId,represented:[],room:4096})
      const hybrid=await brain.session.call('query',{query,include_meta:true,source_id:'orchard',expand:false})
      const order=result.candidates.filter(c=>c.source.remoteId.includes(nonce)).map(c=>c.source.remoteId.split('/').at(-1))
      console.log('Semantic case',i,'ranking',order,'vector',hybrid.meta?.retrieval?.vector_enabled,'keyword hits',control.items.length)
      assert.equal(hybrid.meta?.retrieval?.vector_enabled,true)
      assert.equal(control.items.some(r=>r.source.remoteId===expected),false)
      assert.equal(order[0],String(i))
      await brain.diagnose(query,expected)
      assert.equal(brain.capabilities().semantic,'verified')
    }
  }finally{
    for(const p of pages)await brain.mutate({op:'delete',...p,requestId:randomUUID()})
  }
}

async function workflow(){
  const {connection,secret}=fixture('orchard')
  const store=new SQLiteStore(':memory:')
  const service=new MemoryService(store,Vault.sessionOnly(''),false)
  const {library:lib}=store,db=lib.db
  const project=lib.change({op:'create',name:'Disposable orchard'}),chat=store.create(project)
  const nonce='work'+randomUUID().slice(0,10)
  const recorded:string[][]=[]
  const turns=new Turns(store,new Connections(store,{
    async models(){return [route.model]},async inspect(){return route},functions:false,
    async *stream(_route,inputs){recorded.push(inputs.map(i=>i.content));yield {kind:'text',text:'Received.'};yield {kind:'end',status:'completed'}}
  }),()=>{})
  const add=(text:string,parentId:string|null=null)=>{
    const attempt=pending(chat)
    store.commit({attempt,selectionAtStart:parentId,newPrompt:{text,parentId}})
    store.save({...attempt,status:'completed',text:'Unverified '+text})
    return attempt
  }
  const drain=async()=>{
    for(let i=0;i<20;i++){
      await service.sync.tick()
      const status=await service.admin({op:'status'})
      if(status.activity.failed||status.activity.conflict)throw Error('Sync issue '+status.issues.map(i=>i.issue).join(','))
      if(!status.activity.pending&&!status.activity.verify&&!status.activity.writing)return status
      await delay(250)
    }
    throw Error('Unconfirmed jobs')
  }
  const prior=add('Historical message '+nonce)
  add('Excluded sibling '+nonce)
  const accepted=lib.memory({op:'remember',scope:'project',kind:'decision',text:'We chose an amber gateway for '+nonce,
    sources:[],conversationId:chat,accepted:true})!
  try{
    const configured=await service.admin({op:'connect',connection:{...connection,owner:project},secret,confirmed:true})
    const id=configured.connections[0]!.id
    assert.ok(!JSON.stringify(configured).includes(secret))
    assert.equal(configured.defaults.provider,'native')
    await service.admin({op:'bind',project,binding:{...inherited,connection:id,capture:true},confirmed:true})
    await service.admin({op:'defaults',settings:{...defaults,provider:'gbrain'},confirmed:true})
    assert.equal(db.prepare('SELECT count(*) n FROM memory_sync_jobs').get()!.n,0)
    const next=add('Newly captured prompt '+nonce,prior.answerId)
    const scope={project,chats:[chat],messages:true,summaries:false,assistants:false,memories:true,unambiguous:false,paths:{}}
    const preview=(await service.admin({op:'analyze',scope})).preview!
    assert.equal(preview.summary.messages,1)
    assert.equal(preview.summary.memories,1)
    assert.equal(preview.summary.unchanged,1)
    const manifest=JSON.stringify(service.history.records({project,run:preview.id,offset:0}))
    assert.ok(manifest.includes('Historical message') && !manifest.includes('Excluded sibling') && !manifest.includes('Unverified'))
    const run={op:'run',id:preview.id,confirmed:true} as const
    await service.admin({...run,action:'start'})
    await service.admin({...run,action:'pause'})
    await drainPaused()
    async function drainPaused(){
      await service.sync.tick()
      assert.equal(db.prepare("SELECT count(*) n FROM memory_sync_jobs WHERE run=? AND state='pending'").get(preview.id)!.n,2)
    }
    await service.admin({...run,action:'resume'})
    const done=await drain()
    assert.equal(done.runs[0]!.state,'complete')
    assert.equal(lib.info(chat).memories.find(m=>m.id===accepted.id)?.status,'transferred')
    assert.equal(service.history.records({project,offset:0}).records.length,3)
    const again=await service.history.analyze(scope)
    assert.equal(again.summary.eligible,0)
    assert.equal(again.summary.unchanged,2)
    console.log('Verified archive preview, main paths, future capture, transfer ownership, stop/resume and duplicate prevention.')
    const current=store.create(project)
    const turn=request(current,null,nonce)
    const previewTurn=await turns.preview(turn)
    const items=previewTurn.recall?.included??[]
    assert.ok(items.some(i=>i.source.kind==='external'&&i.source.origin?.id===next.promptId))
    assert.ok(items.some(i=>i.text.includes('amber gateway')))
    assert.ok(previewTurn.recall?.review)
    await turns.start({...turn,stamp:previewTurn.stamp,shared:true,operationId:randomUUID()})
    for(let i=0;i<100&&store.hasOpen(current);i++)await delay(20)
    assert.deepEqual(recorded,[previewTurn.messages.map(i=>i.content)])
    console.log('Verified reviewed context, provenance and exact dispatch using a model stub without tool calling.')
    const base={conversationId:chat,confirmed:true,kind:'fact'} as const
    const created=await service.action({...base,op:'remember',personal:false,text:'Sample '+nonce+' is violet.'})
    assert.equal(created.state,'saved')
    async function getPin(value:string){
      const facts=await service.browse({op:'list',conversationId:chat,query:nonce})
      const item=facts.items.find(i=>i.text.includes(value))!
      assert.ok(item?.writable)
      return {id:item.source.id,revision:item.source.revision}
    }
    const violet=await getPin('violet')
    await service.action({...base,op:'correct',pin:violet,text:'Sample '+nonce+' is silver.'})
    const silver=await getPin('silver')
    const moved=await service.action({...base,op:'toNative',pin:silver})
    assert.equal(moved.state,'saved')
    assert.ok(lib.info(chat).memories.some(m=>m.status==='accepted'&&m.text.includes('silver')))
    assert.ok(lib.search({projectId:project,query:'silver'}).matches.length)
    console.log('Verified GBrain controls and staged transfer back to Native after remote withdrawal.')
    const original=store.read(chat).messages
    store.organize({folders:{},chats:{[chat]:{state:'trash'},[current]:{state:'trash'}}})
    await service.admin({op:'defaults',settings:defaults,confirmed:true})
    await service.sync.tick()
    assert.ok((await service.admin({op:'status'})).activity.pending)
    await service.admin({op:'defaults',settings:{...defaults,provider:'gbrain'},confirmed:true})
    await drain()
    store.organize({folders:{},chats:{}})
    assert.deepEqual(store.read(chat).messages,original)
    assert.equal((await service.browse({op:'list',conversationId:chat,query:nonce})).items.length,0)
    console.log('Verified provider switching pauses withdrawals, resumes with the right destination and preserves transcripts.')
  }finally{
    turns.shutdown()
    service.close()
    store.close()
  }
}

async function run(){
  if(process.argv.includes('--workflow'))return workflow()
  const {connection,secret}=fixture('orchard')
  const session=new GBrainTransport({...connection,id:randomUUID()})
  try{
    await session.open(secret,AbortSignal.timeout(18000))
    console.log('Connected',session.version,session.who.read_sources)
    assert.ok(session.has('recall','question','source_id'))
    assert.ok(session.has('put_page','slug','content','request_id','expected_revision'))
    assert.ok(session.has('remember','fact','provenance','replaces'))
    const r=await session.call('recall',{question:'orchard',source_id:'orchard'})
    assert.ok(r.data)
    console.log('Verified OAuth, discovery and source-scoped retrieval.')
    const brain=new GBrainMemory(session)
    console.log('Capabilities',brain.capabilities())
    if(process.argv.includes('--semantic'))return await semantic(brain)
    const nonce='fixture'+randomUUID().slice(0,8)
    const slug='chatlas/live/'+nonce
    const page={op:'page' as const,slug,content:'---\nfacts_backstop: false\n---\n# '+nonce+'\n\nA test of '+nonce+' in the orchard.',requestId:randomUUID()}
    const saved=await brain.mutate(page)
    assert.ok(saved.revision && saved.id===slug)
    assert.equal((await brain.mutate(page)).revision,saved.revision)
    assert.equal((await brain.mutate({op:'receipt',requestId:page.requestId})).revision,saved.revision)
    await assert.rejects(brain.mutate({...page,content:page.content+' Changed without a revision.',requestId:randomUUID()}),
      {issue:'memoryConflict'})
    assert.equal((await brain.pageItem(slug)).source.pageRevision,saved.revision)
    console.log('Verified page creation, durable receipts, revision protection and retry.')
    const neighbor=await brain.mutate({...page,slug:slug+'-neighbor',requestId:randomUUID(),
      content:'---\nfacts_backstop: false\n---\n# Related\n\nA reference to [['+slug+']].'})
    assert.ok(neighbor.revision && neighbor.id)
    try {
      const {source}=await brain.pageItem(slug)
      const graph=await brain.related(source)
      assert.ok(graph.links?.some(l=>l.to===slug && l.from===neighbor.id))
      assert.ok((await brain.list({op:'pack',conversationId:randomUUID(),query:slug})).items.some(i=>i.source.remoteId===slug))
      assert.ok((await brain.list({op:'changes',conversationId:randomUUID(),since:Date.now()-30000})).items.some(i=>i.source.remoteId===slug))
      console.log('Verified graph traversal, backlinks, entity context and changes.')
    }finally{await brain.mutate({op:'delete',slug:neighbor.id,revision:neighbor.revision,requestId:randomUUID()})}
    const remember={op:'remember' as const,text:'The '+nonce+' orchard has a blue gate.',category:'fact',
      provenance:'Chatlas fact · disposable test',requestId:randomUUID()}
    const fact=await brain.mutate(remember)
    assert.ok(fact.id)
    const query={conversationId:randomUUID(),query:nonce,represented:[],room:4096}
    const first=await brain.retrieve(query)
    console.log('Retrieved',first.candidates.map(c=>c.source.object),{degraded:first.degraded})
    assert.ok(first.candidates.some(c=>c.source.remoteId===slug))
    assert.ok(first.candidates.some(c=>c.source.remoteId===fact.id))
    await brain.validate(first.candidates)
    const other=fixture('harbor')
    const peer=new GBrainTransport({...other.connection,id:randomUUID()})
    try {
      await peer.open(other.secret,AbortSignal.timeout(15000))
      assert.equal((await new GBrainMemory(peer).retrieve(query)).candidates.some(c=>c.text.includes(nonce)),false)
      await assert.rejects(peer.call('recall',{source_id:'orchard',question:nonce}),{issue:'memoryScope'})
    }finally{peer.close()}
    console.log('Verified fresh evidence, page attribution and two isolated grants.')
    const corrected=await brain.mutate({...remember,text:'The '+nonce+' orchard has a red gate.',
      requestId:randomUUID(),replaces:fact.id})
    assert.ok(corrected.id && corrected.superseded===fact.id)
    await assert.rejects(brain.validate(first.candidates),{issue:'memoryConflict'})
    assert.equal((await brain.mutate({op:'forget',id:corrected.id,requestId:randomUUID()})).state,'withdrawn')
    assert.equal((await brain.mutate({op:'delete',slug,revision:saved.revision,requestId:randomUUID()})).state,'withdrawn')
    assert.equal((await brain.retrieve(query)).candidates.some(c=>c.text.includes(nonce)),false)
    console.log('Verified corrections, stale review rejection, withdrawal and page deletion.')
  }finally{session.close()}
}
void run().catch(error=>{
  console.error(error?.name,error?.issue??error?.code,error?.cause?.code, String(error?.message).slice(0,140)
    .replace(/[a-z0-9_-]{18,}/gi,'[redacted]'))
  console.error(String(error?.stack).split('\n').filter(l=>l.includes('    at ')&&l.includes('chatlas')).slice(0,6).join('\n'))
  process.exitCode=1
})
