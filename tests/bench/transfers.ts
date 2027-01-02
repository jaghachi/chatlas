import assert from 'node:assert/strict'
import { mkdirSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test,{type TestContext} from 'node:test'
import { initialImportMemory } from '../../src/core/archives'
import { importDestinations,type ImportReview } from '../../src/core/importMemory'
import { unassigned } from '../../src/core/library'
import { defaults,initialPolicy } from '../../src/core/memory'
import { Vault } from '../../src/main/credentials/vault'
import { MemoryService } from '../../src/main/memory/service'
import { repairMoveBatch } from '../../src/main/storage/moveRepair'
import { Archives } from '../../src/main/storage/archives'
import { temporary } from '../helpers'
import { simulatedMemory } from '../memoryFixture'
import { mockProvisioning } from '../provisioningFixture'
import { Samples } from './samples'
import { acceptFixtureQueue } from '../mapFixture'
import { button,desktop,temporaryProfile } from '../harness'
import { stub } from '../stub'
import { detailLayout,overviewLayout } from '../../src/core/memoryLayout'
import type { Neighbor } from '../../src/core/memoryExplore'

const chats=4500,projects=48,exchanges=5,branched=800
const original=(chats-branched)*exchanges*2,missing=branched*(exchanges*2+1)

function conversation(i:number) {
  const message=(parent:string|null,role:string,text:string)=>({parent,message:{
    author:{role},content:{parts:[text]},create_time:1640995200+i*26000}})
  const mapping:Record<string,unknown>={}
  for(let p=0;p<exchanges;p++){
    mapping['q'+p]=message(p?'a'+(p-1):null,'user','Question '+i+' step '+p)
    mapping['a'+p]=message('q'+p,'assistant','Response '+i+' step '+p)
  }
  // Split the ambiguous chats between named projects and a large Personal destination.
  if(i<branched/2||i>=chats-branched/2)mapping.alt=message('q'+(exchanges-1),'assistant','Alternative '+i)
  const group=i<1200?'Sample group '+(i%projects):undefined
  return {id:'sample'+i,title:'Example '+i,project_id:group,project_name:group,mapping}
}

test('catch up a large archive while an earlier single-path transfer is queued',{timeout:600000},async t=>{
  const data=new Samples('transfers')
  Object.assign(data.setup,{chats,projects,exchanges,branched,original,missing})
  const {store,filename}=temporary(t)
  // Disable the sync worker. Exercise real preview and approval against a disposable queue.
  const service=new MemoryService(store,Vault.sessionOnly(''),false)
  t.after(()=>service.close())
  const api=new Archives(store),db=store.library.db
  const server=await simulatedMemory(t,'personal')
  const personal=await server.connect(service,'personal')
  await service.admin({op:'defaults',settings:{...defaults,provider:'gbrain',policy:{...initialPolicy,server:personal,personal}},confirmed:true})
  const fixture=await mockProvisioning(t,server.endpoint,'unused','never')
  const setup=await service.admin({op:'provisioner',base:fixture.base,server:personal,automatic:false,secret:fixture.secret,confirmed:true})
  const file=filename+'.json'
  writeFileSync(file,JSON.stringify(Array.from({length:chats},(_,i)=>conversation(i))))
  const plan=await api.preview([file],{alias:'synthetic',projectId:unassigned,linkLegacy:false,restore:false,content:['text'],organization:'projects'})
  const targets=importDestinations(setup,plan.destinations)
  assert.equal(targets.length,projects+1)
  targets.filter(d=>!d.global).forEach((d,i)=>{
    const source='sample-'+i
    fixture.projects.set(d.project,{source,token:server.peer(source).secret})
  })
  const grant={profile:setup.provisioning!.id,stamp:setup.stamp,confirmed:true as const}
  const choice={...initialImportMemory,mode:'automatic' as const,allBranches:false,provision:true}
  const review=async(operation:string)=>{
    const status=()=>service.imports.handle({op:'status',operation})
    await t.waitFor(async()=>assert.ok(!(await status())?.activity),{timeout:360000,interval:500})
    const state=await status()
    assert.ok(state?.draft&&!state.draft.stale)
    return state
  }
  const approve=(state:ImportReview)=>service.imports.handle({op:'start',operation:state.progress.operation,
    stamp:state.stamp,confirmed:true,review:state.draft!.review})
  const messages=(state:ImportReview)=>state.runs.reduce((n,r)=>n+r.summary.messages,0)
  const first=await data.during('importAndSetup',async()=>{
    let saved=api.apply(plan.stamp,true,100,choice,grant)
    while(!saved.done)saved=api.apply(plan.stamp,true,100,choice,grant)
    assert.equal(saved.added,chats)
    return review(saved.operation)
  })
  assert.equal(first.runs.length,projects+1)
  assert.equal(first.draft!.needed,branched)
  assert.equal(messages(first),original)
  assert.equal(service.transfers(false).headline,undefined)
  await data.during('approveOriginal',()=>approve(first))
  assert.equal(service.transfers(false).headline!.pending,original)

  async function scan(queued:number) {
    const start=await service.imports.handle({op:'missing'})
    const state=await review(start!.progress.operation)
    assert.equal(state.draft!.needed,0)
    assert.equal(state.runs.reduce((n,r)=>n+(r.summary.skipped['Already queued']??0),0),queued)
    return state
  }
  const second=await data.during('catchUpPreview',()=>scan(original))
  assert.equal(messages(second),missing)
  assert.equal(second.runs.reduce((n,r)=>n+r.summary.eligible,0),branched)
  await data.during('approveMissing',()=>approve(second))
  for(let i=0;i<10;i++){
    const progress=data.timed('status',()=>service.transfers(false))
    assert.equal(progress.headline!.pending,original+missing)
    assert.equal(progress.saved.total,0)
    assert.equal(progress.saved.pending,0)
  }
  assert.equal(data.timed('details',()=>service.transfers(true)).batches.length,2)
  const repeat=await data.during('repeatPreview',()=>scan(original+missing))
  assert.equal(messages(repeat),0)
  const jobs=db.prepare("SELECT count(*) n,count(DISTINCT localId) ids FROM memory_sync_jobs WHERE state='pending'").get()!
  assert.equal(jobs.n,original+missing)
  assert.equal(jobs.ids,jobs.n)
  assert.equal(server.calls.filter(c=>c.name==='put_page').length,0)
  data.node('beforeInventory')
  data.timed('syntheticReceipts',()=>acceptFixtureQueue(db))
  const received=data.timed('acceptedStatus',()=>service.transfers(false))
  assert.equal(received.saved.total,original+missing)
  assert.equal(received.saved.automatic,0)
  const inventory=service.explorer.inventory
  const stop=await data.delay('inventory')
  const snapshot=await data.during('inventory',()=>inventory.read({project:'all'}))
  await stop()
  assert.equal(snapshot.view.sources.length,projects+1)
  assert.equal(snapshot.view.chats.length,chats)
  assert.equal(snapshot.messages.size,original+missing)
  assert.equal(snapshot.view.sources.reduce((n,s)=>n+s.indexed,0),original+missing)
  data.node('afterInventory')
  const titles=await data.during('findTitles',()=>inventory.search(snapshot,'Example'))
  assert.equal(titles.length,chats)
  const matches=await data.during('findAlternatives',()=>inventory.search(snapshot,'Alternative '))
  assert.equal(matches.length,branched)
  const visible=data.timed('ungrouped',()=>overviewLayout(snapshot.view.chats,[]))
  assert.equal(visible.ungrouped,chats)
  const sample=matches[0]!
  const detail=data.timed('readBranch',()=>inventory.detail(snapshot,sample.chat,sample.messages[0]))
  assert.equal(detail.total,11)
  const replies=data.timed('replies',()=>detailLayout(sample.chat,detail.messages,true,[],snapshot.view.chats))
  assert.equal(replies.edges.length,10)
  // Synthetic sparse same-source scores exercise layout cost independently
  // from embedding/index availability. See deploy/gbrain-neighbors for parity.
  const scores:Neighbor[]=[]
  for(const source of snapshot.sources.values()){
    for(const [i,p] of source.pages.entries()){
      const q=source.pages[(i+12)%source.pages.length]!
      scores.push({from:p.id,fromChat:p.chat,to:q.id,toChat:q.chat,score:.8})
    }
  }
  const map=data.timed('topicLayout',()=>overviewLayout(snapshot.view.chats,scores))
  assert.equal(map.points.length,chats)
  assert.ok(map.edges.length)
  data.node('afterLayout')
  if(process.env.CHATLAS_BENCH_MAP==='1'){
    const dir=temporaryProfile(t)
    db.prepare('VACUUM INTO ?').run(join(dir,'chatvas.sqlite'))
    server.state.neighbors=true
    const tokens=new Map([...fixture.projects.values()].map(item=>[item.source,item.token]))
    tokens.set('personal',server.secret)
    const grants=service.settings.info().connections.map(c=>({id:c.id,secret:tokens.get(c.sourceId)!}))
    await mapWindow(t,dir,data,grants)
    assert.equal(server.calls.filter(c=>c.name==='put_page').length,0)
  }
  // Include every named project and every previously approved branch.
  // The simulated receipt fixture never runs the network worker.
  const target=store.library.change({op:'create',name:'Combined research'})
  const receiver=await simulatedMemory(t,'combined')
  const destination=await receiver.enable(service,target)
  const selected=db.prepare('SELECT DISTINCT chat FROM memory_projections WHERE project!=?').all(unassigned).map(r=>String(r.chat))
  assert.equal(selected.length,1200)
  const count=Number(db.prepare('SELECT count(*) n FROM memory_projections WHERE project!=?').get(unassigned)!.n)
  assert.equal(count,selected.length*exchanges*2+branched/2)
  const calls=[server.state.requests,receiver.state.requests]
  data.node('beforeMove')
  data.timed('bulkMove',()=>service.changeProject({op:'move',projectId:target,chats:selected}))
  data.node('afterMove')
  assert.equal(db.prepare('SELECT count(*) n FROM memory_moves').get()!.n,selected.length)
  const moved=db.prepare('SELECT count(*) n,count(DISTINCT localId) ids FROM memory_move_transfers WHERE target=?').get(destination)!
  assert.equal(moved.n,count)
  assert.equal(moved.ids,count)
  assert.equal(db.prepare("SELECT count(*) n FROM memory_projections WHERE state='active'").get()!.n,original+missing-count)
  const status=data.timed('moveStatus',()=>service.transfers(true)).moves!
  assert.equal(status.removal.total,count)
  assert.equal(status.delivery.total,count)
  // Include genuine ambiguous historical approvals. No proof is available.
  db.exec(`INSERT INTO memory SELECT c.id,1,c.projectId,c.id,'Owner','project','fact','Unverified','[]',1,'review',NULL
    FROM conversations c WHERE c.projectId='${unassigned}' LIMIT 256;
    UPDATE conversations SET epoch=epoch+1 WHERE id IN (SELECT conversationId FROM memory WHERE status='review');
    UPDATE memory_move_repair SET done=0,cursor=''`)
  let more=true
  while(more)more=data.timed('repairBatch',()=>store.atomic(db=>repairMoveBatch(db)))
  const repair=db.prepare('SELECT done,skipped,restored FROM memory_move_repair').get()!
  assert.equal(repair.done,1)
  assert.equal(repair.skipped,256)
  assert.equal(repair.restored,0)
  assert.deepEqual([server.state.requests,receiver.state.requests],calls)
  Object.assign(data.setup,{movedChats:selected.length,movedRecords:count,repairSkipped:repair.skipped})
  data.finish()
})

async function mapWindow(t:TestContext,dir:string,data:Samples,grants:{id:string;secret:string}[]){
  await stub(t,0)
  const {app,page,close}=await desktop(dir)
  try{
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0]!.setContentSize(1420,940))
    await page.getByRole('meter').waitFor()
    const capture=async(name:string)=>{
      const folder=process.env.MEMORY_MAP_SHOTS
      if(!folder)return
      mkdirSync(folder,{recursive:true})
      await page.screenshot({path:join(folder,'large-'+name+'.png'),animations:'disabled',scale:'css'})
    }
    const map=page.getByRole('dialog',{name:'Memory map',exact:true})
    const select=map.getByLabel('Memory project')
    const sky=map.locator('canvas[aria-label="Conversation map"]')
    const action=(name:string)=>map.getByRole('button',{name,exact:true})
    await button(page,'Memory map').click()
    await select.selectOption('all')
    await data.during('desktopFirstDraw',async()=>{
      await sky.waitFor({timeout:45000})
      assert.equal(await sky.getAttribute('data-points'),String(chats))
      await sky.evaluate(()=>new Promise<void>(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))))
    })
    await capture('unavailable')
    await action('Close memory map').click()
    await page.evaluate(async grants=>{
      for(const credentials of grants){
        const r=await window.chatlas.memoryAdmin({op:'unlock',...credentials,confirmed:true})
        if(!r.ok)throw Error(r.issue)
      }
    },grants)
    await button(page,'Memory map').click()
    await select.selectOption('all')
    await data.during('desktopTopics',async()=>{
      await map.getByText(/45,800 \/ 45,800 messages with verified embeddings/).waitFor({timeout:180000})
      assert.ok(Number(await sky.getAttribute('data-lines'))>0)
    })
    await capture('topics')
    const frames=await sky.evaluate(async node=>{
      const durations:number[]=[]
      for(let i=0;i<10;i++){
        const {x,y,width,height}=node.getBoundingClientRect()
        const start=performance.now()
        node.dispatchEvent(new WheelEvent('wheel',{deltaY:i<5?-40:40,clientX:x+width/2,clientY:y+height/2,bubbles:true,cancelable:true}))
        await new Promise<void>(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done())))
        durations.push(performance.now()-start)
      }
      return durations
    })
    for(const duration of frames)data.add('zoomTwoFramesMs',duration)
    // With no selected conversation, magnification should reveal a dense
    // neighborhood without picking an arbitrary conversation at the center.
    await sky.press('Home')
    for(let i=0;i<3;i++)await action('Zoom in').click()
    assert.ok(Number(await sky.getAttribute('data-zoom'))>3)
    await capture('neighborhood')
    await sky.press('Home')
    await sky.press('ArrowRight')
    await data.during('desktopZoomToMessages',async()=>{
      await sky.press('Enter')
      await map.locator('canvas[aria-label="Message map"]').waitFor()
    })
    await action('By reply').click()
    await capture('branch')
    await action('Overview').click()
    await action('All conversations').click()
    await data.during('desktopSearch',async()=>{
      await map.getByLabel('Search GBrain',{exact:true}).fill('Alternative ')
      await action('Search').click()
      await map.getByText(/800 conversations matching/).waitFor()
    })
    await capture('highlight')
    const memory=await app.evaluate(({app})=>app.getAppMetrics().filter(m=>m.type==='Tab').map(m=>m.memory.workingSetSize))
    data.add('desktopRendererMiB',memory.reduce((n,m)=>n+m,0)/1024)
  }finally{await close()}
}
