import assert from 'node:assert/strict'
import test,{type TestContext} from 'node:test'
import { randomUUID } from 'node:crypto'
import { Connections,type Provider } from '../src/core/connections'
import type { Input } from '../src/core/contracts'
import { unassigned } from '../src/core/library'
import { MapAnalysis } from '../src/main/memory/analysis'
import { NeighborReader } from '../src/main/memory/neighbors'
import type { BrainSession } from '../src/main/memory/gbrainTransport'
import { conversationEdges,detailLayout,overviewLayout } from '../src/core/memoryLayout'
import { mapFixture } from './mapFixture'
import { temporary,route } from './helpers'
import { simulatedMemory } from './memoryFixture'
import { inherited } from '../src/core/memory'
import { versionOf } from '../src/core/agents'

async function setup(t:TestContext,count=2){
  const env=temporary(t)
  const fixture=await mapFixture(t,env.store,env.filename+'.json',count)
  const {service,project,remote,connection}=fixture
  t.after(()=>service.close())
  const explorer=service.explorer,inventory=explorer.inventory
  const snapshot=await inventory.read({project})
  const scope={project,stamp:snapshot.view.stamp}
  const source=async(query?:string,mode:'everything'|'synthesize'|'check'|'facts'='everything')=>{
    const result=await explorer.explore({...scope,op:'source',connection,query,mode})
    assert.ok(result.op==='source')
    return result.result
  }
  remote.calls.length=0
  return {...env,...fixture,explorer,inventory,snapshot,scope,source}
}

test('Accepted conversations are visible without a fact query, remain project-scoped and support independent search',async t=>{
  const {chat,project,remote,snapshot,inventory,source,empty,explorer,scope,db}=await setup(t)
  assert.deepEqual(snapshot.view.chats.map(c=>c.count).sort(),[2,3])
  assert.equal(snapshot.view.sources[0]?.messages,5)
  assert.equal((await inventory.read({project:unassigned})).view.chats.length,0)
  assert.equal((await inventory.read({project:empty})).view.chats.length,0)
  const all=await inventory.read({project:'all'})
  assert.deepEqual(all.view.chats,snapshot.view.chats)
  const folder=snapshot.view.chats.find(c=>c.id===chat)!.folder
  assert.ok(folder)
  assert.deepEqual((await inventory.read({project,folder})).view.chats.map(c=>c.id),[chat])
  await assert.rejects(inventory.read({project:empty,folder}),{issue:'project'})
  assert.equal(remote.calls.length,0)
  const before=db.prepare('SELECT total_changes() n').get()!.n
  assert.deepEqual(await inventory.search(snapshot,'solar reserve'),[{chat,title:true,messages:[]}])
  assert.equal((await inventory.search(snapshot,'blackout'))[0]?.messages.length,1)
  assert.equal((await source()).items.length,0)
  remote.facts.set('one',{fact:'The inverter is violet.'})
  remote.facts.set('private',{fact:'Do not return this violet object.',visibility:'private'})
  remote.facts.set('retired',{fact:'Retired violet',expired_at:'2000-01-01'})
  const fact=await source('Violet')
  assert.deepEqual(fact.items.map(i=>i.text),['The inverter is violet.'])
  assert.deepEqual(fact.matches,[])
  assert.equal(remote.calls.findLast(c=>c.name==='recall')!.args.grep,'Violet')
  const page=await source('blackout')
  assert.deepEqual(page.matches,await inventory.search(snapshot,'blackout'))
  assert.equal(page.items.length,0)
  assert.match(page.askUnavailable!,/answer model is unavailable/)
  await assert.rejects(source('test','synthesize'),{issue:'memoryCapability'})
  assert.ok(!remote.calls.some(c=>c.name==='synthesize'||/put|delete|remember|forget/.test(c.name)))
  assert.equal(db.prepare('SELECT total_changes() n').get()!.n,before)
  await assert.rejects(explorer.explore({...scope,op:'source',connection:randomUUID(),mode:'check'}),{issue:'memoryScope'})
  remote.state.offline=true
  await assert.rejects(source('inverter'),{issue:'memoryUnavailable'})
  assert.deepEqual((await inventory.search(snapshot,'freezer')).map(m=>m.chat),[chat])
})

test('Visibility changes invalidate details, local and slow remote queries without disclosing withdrawn records',async t=>{
  const {snapshot,inventory,chat,project,db,remote,source}=await setup(t)
  const rows=inventory.detail(snapshot,chat).messages
  const secret=rows.find(m=>m.text.includes('blackout'))!
  const hold=Promise.withResolvers<void>()
  remote.state.delay=hold.promise
  const waiting=source('blackout')
  await t.waitFor(()=>assert.ok(remote.calls.some(c=>c.name==='recall')))
  db.prepare('INSERT INTO graph_states VALUES (?,1,0,?)').run(chat,JSON.stringify({hiddenMessages:[secret.id]}))
  hold.resolve()
  await assert.rejects(waiting,{issue:'changed'})
  assert.throws(()=>inventory.detail(snapshot,chat),{issue:'changed'})
  await assert.rejects(inventory.search(snapshot,'blackout'),{issue:'changed'})
  const updated=await inventory.read({project})
  assert.equal(updated.messages.has(secret.id),false)
  assert.deepEqual(await inventory.search(updated,'blackout'),[])
  assert.equal(inventory.detail(updated,chat).total,2)
})
test('The map distinguishes recorded links, real reply parents and scored neighbors with partial coverage',async t=>{
  const {explorer,chat,inventory,snapshot,remote,connection,scope}=await setup(t)
  const messages=inventory.detail(snapshot,chat).messages
  const root=messages.find(m=>!m.parent)!
  const reply=detailLayout(chat,messages,true,[],snapshot.view.chats)
  assert.equal(reply.edges.length,2)
  assert.ok(reply.edges.every(e=>e.from===root.id&&messages.some(m=>m.id===e.to&&m.parent===root.id)))
  const missing=overviewLayout(snapshot.view.chats,[])
  assert.equal(missing.ungrouped,2)
  assert.equal(missing.edges.length,0)
  const links=await explorer.explore({...scope,op:'links',message:root.id})
  assert.ok(links.op==='links'&&links.links.length>0&&links.links.every(e=>e.kind==='mentions'))
  assert.equal(detailLayout(chat,messages,false,[],snapshot.view.chats).edges.length,0)
  const read=async(offset:number)=>{
    const result=await explorer.explore({...scope,op:'neighbors',connection,offset})
    assert.ok(result.op==='neighbors')
    return result.batch
  }
  await assert.rejects(read(0),{issue:'memoryCapability'})
  remote.state.neighbors=true
  remote.state.embedded=4
  remote.calls.length=0
  const prepared=await explorer.explore({...scope,op:'source',connection,mode:'map'})
  assert.ok(prepared.op==='source'&&prepared.result.capabilities.neighbors==='enabled')
  assert.deepEqual(prepared.result.items,[])
  const refreshed=await explorer.explore({op:'inventory',project:scope.project})
  assert.ok(refreshed.op==='inventory')
  assert.equal(refreshed.inventory.stamp,scope.stamp)
  assert.equal(refreshed.inventory.sources[0]?.capabilities?.neighbors,'enabled')
  const staged=await read(0)
  assert.equal(staged.next,5)
  assert.deepEqual(staged.edges,[])
  const ranked=await read(staged.next)
  assert.equal(ranked.next,undefined)
  assert.equal(ranked.covered,4)
  assert.equal(ranked.checked,5)
  assert.equal(remote.calls.filter(c=>c.name==='whoami').length,1)
  assert.ok(ranked.edges.length)
  assert.equal(overviewLayout(snapshot.view.chats,ranked.edges).edges.length,1)
  const test=detailLayout(chat,messages,false,ranked.edges,snapshot.view.chats)
  assert.ok(test.points.some(p=>p.other))
  assert.deepEqual(test,detailLayout(chat,messages,false,ranked.edges,snapshot.view.chats))
  const sent=JSON.stringify(remote.calls)
  assert.doesNotMatch(sent,/freezer|blackout|panels|museum|Solar reserve/)
  const [edge]=ranked.edges.filter(e=>e.fromChat!==e.toChat)
  const duplicate={from:edge!.to,to:edge!.from,fromChat:edge!.toChat,toChat:edge!.fromChat,score:.2}
  assert.equal(conversationEdges(snapshot.view.chats,[edge!,duplicate])[0]?.score,edge!.score)
  assert.equal(conversationEdges(snapshot.view.chats,[{...edge!,toChat:randomUUID()}]).length,0)
  assert.equal(conversationEdges(snapshot.view.chats.map((c,i)=>({...c,connection:String(i)})),[edge!]).length,0)
})

test('Automatic links bind both revisions and endpoints to the visible folder without supplying cosine scores',async t=>{
  const {explorer,inventory,snapshot,remote,connection,scope,chat}=await setup(t)
  const fetch=async(view:typeof scope)=>{
    const edges=[]
    let offset:number|undefined=0,limited=false
    while(offset!=null){
      const r=await explorer.explore({...view,op:'mapLinks',connection,offset})
      assert.ok(r.op==='mapLinks')
      edges.push(...r.batch.edges)
      limited||=!!r.batch.limited
      offset=r.batch.next
    }
    return {edges,limited}
  }
  const {edges,limited}=await fetch(scope)
  assert.equal(edges.length,20)
  assert.equal(limited,false)
  assert.ok(remote.calls.filter(c=>c.name==='get_page').every(c=>c.args.body==='none'))
  assert.ok(!remote.calls.some(c=>['put_page','remember','forget','find_conflicts','entity_timeline','query','chatlas_neighbors'].includes(c.name)))
  const map=overviewLayout(snapshot.view.chats,[],edges)
  assert.equal(map.edges.length,0)
  assert.equal(map.recorded.length,1)
  assert.equal(map.ungrouped,0)
  assert.equal(overviewLayout(snapshot.view.chats.map((c,i)=>({...c,connection:String(i)})),[],edges).recorded.length,0)
  const folder=snapshot.view.chats.find(c=>c.id===chat)!.folder
  const restricted=await inventory.read({project:scope.project,folder})
  const selection={project:scope.project,stamp:restricted.view.stamp,folder}
  const inside=await fetch(selection)
  assert.equal(inside.edges.length,6)
  assert.ok(inside.edges.every(e=>e.fromChat===chat&&e.toChat===chat))
  assert.equal(overviewLayout(restricted.view.chats,[],inside.edges).recorded.length,0)
  const p=restricted.sources.get(connection)!.pages[0]!
  remote.pages.get(p.slug)!.revision=randomUUID()
  const changed=await fetch(selection)
  assert.equal(changed.limited,true)
  assert.equal(changed.edges.length,2)
  assert.ok(changed.edges.every(e=>e.from!==p.id&&e.to!==p.id))
  remote.state.foreignEdge=true
  await assert.rejects(fetch(scope),{issue:'memoryScope'})
  await assert.rejects(explorer.explore({...scope,op:'mapLinks',connection:randomUUID(),offset:0}),{issue:'memoryScope'})
})

test('Zero stored links skip page scans, and native graph walks stop on permission changes',async t=>{
  const {explorer,remote,connection,scope,db,chat,snapshot}=await setup(t)
  const pages=new Map(remote.pages)
  remote.pages.clear()
  const read=(offset:number)=>explorer.explore({...scope,op:'mapLinks',connection,offset})
  const empty=await read(0)
  assert.ok(empty.op==='mapLinks'&&empty.batch.method==='empty'&&empty.batch.checked===5&&!empty.batch.next)
  assert.ok(!remote.calls.some(c=>['traverse_graph','get_page'].includes(c.name)))
  for(const [id,page] of pages)remote.pages.set(id,page)
  remote.state.omit='list_link_sources'
  const first=await read(0)
  assert.ok(first.op==='mapLinks'&&first.batch.method==='native'&&first.batch.next)
  const hiddenMessages=[snapshot.conversations.get(chat)![0]!.id]
  db.prepare('INSERT INTO graph_states VALUES (?,1,0,?)').run(chat,JSON.stringify({hiddenMessages}))
  await assert.rejects(read(first.batch.next),{issue:'changed'})
})

test('Large maps rank across conversations and always resolve neighbors against the complete selection',async t=>{
  const {snapshot,connection}=await setup(t)
  const source=snapshot.sources.get(connection)!
  const pages=Array.from({length:151},(_,i)=>({...source.pages[0]!,slug:'item/'+i,id:String(i),chat:i<150?'long':'short'}))
  const many={...source,pages,bySlug:new Map(pages.map(p=>[p.slug,p]))}
  const ranked:string[]=[],staged:string[]=[]
  const client={has:()=>true,connection:{sourceId:'orchard'},grant:'a',call:async(_name:string,params:Record<string,unknown>)=>{
    const {session,source_id,phase,offset,total}=params
    const rows=(params.pages as {slug:string;revision:string}[]).map(p=>{
      const list=phase==='rank'?ranked:staged
      list.push(p.slug)
      const target=pages[149]!
      return {...p,embedded:true,neighbors:phase==='rank'&&p.slug==='item/150'?[{slug:target.slug,revision:target.revision,score:.8}]:[]}
    })
    return {data:{protocol_version:1,source_id,session,phase,offset,total,index:'alpha',rows}}
  }} as unknown as BrainSession
  const reader=new NeighborReader(),signal=new AbortController().signal
  const batch=(start:number)=>reader.read(client,many,start,signal)
  assert.equal((await batch(0)).next,128)
  assert.equal((await batch(128)).next,151)
  const first=await batch(151)
  assert.equal(first.checked,64)
  assert.deepEqual(first.edges,[{from:'150',fromChat:'short',to:'149',toChat:'long',score:.8}])
  assert.deepEqual(ranked.slice(0,3),['item/0','item/150','item/1'])
  await batch(215)
  assert.equal((await batch(279)).next,undefined)
  assert.deepEqual(staged,ranked)
  assert.equal(new Set(ranked).size,151)
})

test('Reject foreign, stale, duplicated, out-of-order and incompatible manifest results',async t=>{
  const {snapshot,connection}=await setup(t)
  const source=snapshot.sources.get(connection)!
  const other=source.pages[1]!
  const target={slug:other.slug,revision:other.revision,score:.8}
  const signal=new AbortController().signal
  const client={has:()=>true,connection:{sourceId:'orchard'},grant:'a',call:async(_name:string,params:Record<string,unknown>)=>{
    const rows=(params.pages as {slug:string;revision:string}[]).map((p,i)=>({...p,embedded:true,
      neighbors:i===0&&params.phase==='rank'?candidates:[]}))
    const {session,source_id,phase,offset,total}=params
    return {data:{protocol_version:1,source_id,session,phase,offset,total,index:phase==='rank'?index:'alpha',rows}}
  }} as unknown as BrainSession
  let candidates=[target],index='alpha'
  for(const row of [[{...target,slug:'other/secret'}],[{...target,revision:'changed'}],[target,target],[{...target,score:1.2}]]){
    const reader=new NeighborReader()
    candidates=row
    const stage=await reader.read(client,source,0,signal)
    await assert.rejects(reader.read(client,source,1,signal),{issue:'changed'})
    await assert.rejects(reader.read(client,source,stage.next!,signal),e=>['memoryScope','memoryConflict'].includes((e as {issue:string}).issue))
  }
  const reader=new NeighborReader()
  candidates=[target]
  const stage=await reader.read(client,source,0,signal)
  index='beta'
  await assert.rejects(reader.read(client,source,stage.next!,signal),{issue:'memoryConflict'})
  client.grant='revoked'
  await assert.rejects(reader.read(client,source,stage.next!,signal),{issue:'changed'})
})

async function analysisFixture(t:TestContext,n=2){
  const env=await setup(t,n)
  const {store,scope,chat,reader}=env
  const sends:(readonly Input[])[]=[]
  let pause=false
  const provider:Provider={
    models:async()=>[route.model],inspect:async()=>route,functions:true,
    async *stream(_route,inputs,signal,tools){
      assert.equal(tools,undefined)
      sends.push(inputs)
      if(pause)await new Promise<void>(done=>signal.addEventListener('abort',()=>done(),{once:true}))
      const passages=JSON.parse(inputs[1]!.content).passages
      const link={from:1,to:2,fromQuote:passages[0].text.slice(0,10),toQuote:passages[1].text.slice(0,10),explanation:'Both discuss backup power.'}
      yield {kind:'text',text:JSON.stringify({answer:'A connection [1] [2].',links:[link,link,
        {...link,to:24},{...link,to:3,toQuote:'unsupported quote'}]})}
      yield {kind:'end',status:'completed'}
    }
  }
  const analysis=new MapAnalysis(store,new Connections(store,provider))
  t.after(()=>analysis.close())
  const picks=[{chat}]
  const preview=async(selected=picks)=>{
    const r=await analysis.handle({...scope,op:'preview',picks:selected,agent:reader,question:'Compare these passages.'})
    assert.ok(r.op==='preview')
    return r.review
  }
  const run=(id:string)=>analysis.handle({op:'run',review:id,confirmed:true})
  return {...env,sends,picks,analysis,preview,run,delay:()=>{pause=true}}
}

test('Agent preview includes the exact request and source, sends only approved text and rejects fabricated suggestions',async t=>{
  const {scope,analysis,picks,blocked,remote,preview,sends,run,reader,db}=await analysisFixture(t)
  const candidates=await analysis.handle({...scope,op:'agents',picks})
  assert.ok(candidates.op==='agents')
  assert.deepEqual(candidates.agents.map(a=>a.ref),[reader])
  await assert.rejects(analysis.handle({...scope,op:'preview',agent:blocked,picks,question:'test'}),{issue:'memoryScope'})
  const before=db.prepare('SELECT total_changes() n').get()!.n
  const review=await preview()
  assert.equal(review.agent.destination,route.profile.destination)
  assert.equal(review.passages.length,3)
  assert.match(review.body,/blackout/)
  assert.doesNotMatch(review.body,/museum|mural|Chatlas .* evidence/)
  assert.equal(sends.length,0)
  const response=await run(review.id)
  assert.deepEqual(sends,[[{role:'system',content:review.instructions},{role:'user',content:review.body}]])
  assert.ok(response.op==='run')
  assert.equal(response.result.links.length,1)
  assert.ok(!remote.calls.some(c=>/remember|forget|put_page|delete_page|recall|synthesize/.test(c.name)))
  assert.equal(db.prepare('SELECT total_changes() n').get()!.n,before)
  await assert.rejects(run(review.id),{issue:'consent'})
})

test('Agent rechecks page revisions, grants and project visibility after review and permits cancellation',async t=>{
  const {remote,preview,sends,run,delay,analysis,db,chat}=await analysisFixture(t)
  const changed=await preview()
  const page=[...remote.pages].find(([slug])=>slug.endsWith(changed.passages[0]!.message))![1]
  const revision=page.revision
  page.revision=randomUUID()
  await assert.rejects(run(changed.id),{issue:'memoryConflict'})
  page.revision=revision
  const revoked=await preview()
  remote.who.grant_revision++
  await assert.rejects(run(revoked.id),{issue:'memoryScope'})
  const discarded=await preview()
  await analysis.handle({op:'cancel',review:discarded.id})
  await assert.rejects(run(discarded.id),{issue:'consent'})
  assert.equal(sends.length,0)
  const request=await preview()
  delay()
  const live=run(request.id)
  await t.waitFor(()=>assert.equal(sends.length,1))
  await analysis.handle({op:'cancel',review:request.id})
  await assert.rejects(live)
  const hidden=await preview()
  db.prepare('INSERT INTO graph_states VALUES (?,1,0,?)').run(chat,JSON.stringify({hiddenMessages:[hidden.passages[0]!.message]}))
  await assert.rejects(run(hidden.id),{issue:'changed'})
  assert.equal(sends.length,1)
})

test('Long multi-chat selections sample across conversations with a disclosed limit',async t=>{
  const {snapshot,preview,sends}=await analysisFixture(t,10)
  const review=await preview(snapshot.view.chats.map(c=>({chat:c.id})))
  assert.equal(review.passages.length,16)
  assert.equal(new Set(review.passages.map(p=>p.chat)).size,10)
  assert.match(review.omissions.join(' '),/5 messages omitted/)
  assert.equal(sends.length,0)
})

test('Message maps share space across anchors and keep original reply branches separate',()=>{
  const chats=['here','other','foreign'].map((id,i)=>({id,title:id,connection:i===2?'no':'ok',count:30,at:0,project:'p'}))
  const messages=['question','alternative'].map((id,ordinal)=>({id,ordinal,text:id,role:'user' as const,clipped:false}))
  const links=Array.from({length:20},(_,i)=>({from:'question',to:'next-'+i,fromChat:'here',toChat:'other',score:.99-i*.01}))
  links.push({from:'alternative',to:'less frequent',fromChat:'here',toChat:'other',score:.67},
    {from:'question',to:'inaccessible',fromChat:'here',toChat:'foreign',score:1})
  const layout=detailLayout('here',messages,false,links,chats)
  assert.equal(layout.points.filter(p=>p.other).length,12)
  assert.ok(layout.points.some(p=>p.id==='less frequent'))
  assert.ok(!layout.points.some(p=>p.id==='inaccessible'))
  assert.ok(layout.edges.some(e=>e.from==='alternative'))
  assert.equal(detailLayout('here',messages,true,links,chats).edges.length,0)
})

test('A shared source omits local titles and folders. Switching the browser scope never expands an agent grant',async t=>{
  const {empty,chat,inventory,service,project,store,analysis,reader}=await analysisFixture(t)
  const second=await simulatedMemory(t,'other')
  const id=await second.enable(service,empty)
  const personal=versionOf(store.definitions.change({op:'save',data:{kind:'agent',name:'Research team',expertise:'',
    memory:'personal',tools:[],profileId:route.profile.id,model:route.model}}))
  const list=()=>inventory.read({project:empty})
  assert.equal((await list()).view.chats.length,0)
  const update=async(enabled:boolean)=>{
    const {stamp}=service.settings.info()
    await service.admin({op:'link',from:empty,to:project,enabled,both:false,stamp,confirmed:true})
  }
  await update(true)
  const visible=await list()
  assert.equal(visible.view.chats.length,2)
  assert.ok(visible.view.chats.every(c=>!c.folder&&c.title.startsWith('Shared conversation')))
  assert.equal(visible.view.sources.find(s=>s.project===project)?.shared,true)
  assert.deepEqual(await inventory.search(visible,'Solar reserve'),[])
  assert.deepEqual((await inventory.search(visible,'blackout')).map(m=>m.chat),[chat])
  const combined=await inventory.read({project:'all'})
  assert.equal(combined.view.chats.length,2)
  const folder=combined.view.chats.find(c=>c.id===chat)!.folder!
  const narrow=await inventory.read({project:'all',folder})
  assert.deepEqual(narrow.view.sources.map(s=>s.project),[project])
  assert.equal(narrow.sources.has(id),false)
  await assert.rejects(service.explorer.explore({op:'source',project:'all',folder,stamp:narrow.view.stamp,
    connection:id,mode:'everything',query:'blackout'}),{issue:'memoryScope'})
  const request={op:'preview' as const,project:empty,stamp:visible.view.stamp,picks:[{chat}],agent:reader,question:'Explain'}
  await assert.rejects(analysis.handle(request),{issue:'memoryScope'})
  const review=await analysis.handle({...request,agent:personal})
  assert.ok(review.op==='preview')
  await update(false)
  await assert.rejects(analysis.handle({op:'run',review:review.review.id,confirmed:true}),{issue:'changed'})
  assert.equal((await list()).view.chats.length,0)
  assert.equal(service.settings.info().bindings[empty]?.connection,id)
  await service.admin({op:'bind',project,confirmed:true,binding:{...inherited,mode:'disabled'}})
  assert.equal((await inventory.read({project:'all'})).view.chats.length,0)
})

test('Move · late results are discarded, old folders and topic sessions stay behind and queries are never replayed',async t=>{
  const {chat,project,empty,service,scope,remote,inventory,explorer,connection,snapshot,store}=await setup(t)
  const target=await simulatedMemory(t,'destination')
  const next=await target.enable(service,empty)
  const current=await inventory.read({project})
  const fresh={project,stamp:current.view.stamp}
  const folder=snapshot.view.chats.find(c=>c.id===chat)!.folder!
  const hold=Promise.withResolvers<void>()
  remote.state.delay=hold.promise
  const waiting=explorer.explore({...fresh,op:'source',mode:'everything',query:'blackout',connection})
  try{
    await t.waitFor(()=>assert.ok(remote.calls.some(c=>c.name==='recall')))
    service.changeProject({op:'move',projectId:empty,chats:[chat]})
  }finally{hold.resolve()}
  await assert.rejects(waiting,{issue:'changed'})
  await assert.rejects(explorer.explore({...scope,op:'mapLinks',connection,offset:0}),{issue:'changed'})
  await assert.rejects(explorer.explore({...fresh,op:'neighbors',connection,offset:0}),{issue:'changed'})
  assert.equal(store.organizer().chats[chat]?.folder,undefined)
  assert.equal((await inventory.read({project,folder})).view.chats.length,0)
  assert.equal((await inventory.read({project:empty})).view.chats.length,0)
  for(let i=0;i<8&&target.pages.size<3;i++)await service.sync.tick()
  const after=await inventory.read({project:empty,folder:'unfiled'})
  assert.equal(after.view.chats.length,1)
  assert.equal(after.view.chats[0]!.count,3)
  assert.equal(after.view.chats[0]!.folder,undefined)
  assert.deepEqual([...after.sources.keys()],[next])
  assert.equal([...after.messages.values()].filter(p=>p.chat===chat&&p.connection===next).length,3)
  assert.equal((await inventory.read({project:'all'})).view.chats.filter(c=>c.id===chat).length,1)
  assert.ok(!target.calls.some(c=>JSON.stringify(c.args).includes('blackout')&&c.name!=='put_page'))
})
