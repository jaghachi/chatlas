import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import test from 'node:test'
import { initialImportMemory } from '../../src/core/archives'
import { importDestinations,type ImportReview } from '../../src/core/importMemory'
import { unassigned } from '../../src/core/library'
import { defaults,initialPolicy } from '../../src/core/memory'
import { Vault } from '../../src/main/credentials/vault'
import { MemoryService } from '../../src/main/memory/service'
import { Archives } from '../../src/main/storage/archives'
import { temporary } from '../helpers'
import { simulatedMemory } from '../memoryFixture'
import { mockProvisioning } from '../provisioningFixture'
import { Samples } from './samples'

const chats=4500,projects=48,exchanges=5,branched=800
const original=(chats-branched)*exchanges*2,missing=branched*(exchanges*2+1)

function conversation(i:number) {
  const message=(parent:string|null,role:string,text:string)=>({parent,message:{author:{role},content:{parts:[text]}}})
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
  }
  assert.equal(data.timed('details',()=>service.transfers(true)).batches.length,2)
  const repeat=await data.during('repeatPreview',()=>scan(original+missing))
  assert.equal(messages(repeat),0)
  const jobs=db.prepare("SELECT count(*) n,count(DISTINCT localId) ids FROM memory_sync_jobs WHERE state='pending'").get()!
  assert.equal(jobs.n,original+missing)
  assert.equal(jobs.ids,jobs.n)
  assert.equal(server.calls.filter(c=>c.name==='put_page').length,0)
  data.finish()
})
