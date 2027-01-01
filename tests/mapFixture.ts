import { writeFileSync } from 'node:fs'
import type { TestContext } from 'node:test'
import type { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import { initialImportMemory } from '../src/core/archives'
import { defaults,initialPolicy } from '../src/core/memory'
import { versionOf } from '../src/core/agents'
import { MemoryService } from '../src/main/memory/service'
import { Vault } from '../src/main/credentials/vault'
import { Archives } from '../src/main/storage/archives'
import type { SQLiteStore } from '../src/main/storage'
import { simulatedMemory } from './memoryFixture'
import { route } from './helpers'

// Queue through the regular import review. Only larger synthetic performance
// tests replace the individual server receipts with deterministic test rows.
export function acceptFixtureQueue(db:DatabaseSync){
  db.exec(`INSERT INTO memory_projections
    SELECT connection,localId,chat,project,kind,
      'chatlas/'||(SELECT workspaceId FROM owner_state)||'/conversations/'||chat||'/messages/'||localId,
      localId,hash,hash,1,0,'active',json_set(metadata,'$.index','embedded','$.indexed',json('true'))
    FROM memory_sync_jobs WHERE state='pending' AND kind='message';
    UPDATE memory_sync_jobs SET state='indexed' WHERE state='pending' AND kind='message';
    UPDATE memory_sync_runs SET state='complete' WHERE state IN ('running','queued','approved')`)
}
export async function mapFixture(t:TestContext,store:SQLiteStore,file:string,n=2,quick=false){
  const service=new MemoryService(store,Vault.sessionOnly(''),false)
  const remote=await simulatedMemory(t)
  remote.state.filtered=true
  remote.who.readiness.push({capability:'chat_llm',state:'disabled_by_choice'})
  const project=store.library.change({op:'create',name:'Research'})
  const empty=store.library.change({op:'create',name:'Empty project'})
  const connection=await remote.enable(service,project)
  await service.admin({op:'defaults',settings:{...defaults,provider:'gbrain',policy:{...initialPolicy}},confirmed:true})
  const topic=['Energy storage','Marine life','Flight dynamics','City planning','Glass blowing','Oral history','Painting','Birdwatching','Recipes','Soil health','Research notes','Mars missions']
  const message=(parent:string|null,role:string,text:string)=>({parent,message:{author:{role},content:{parts:[text]}}})
  const chats=Array.from({length:n},(_,i)=>{
    const group=i===0?'Power':i===1?'Arts':'Experiments'
    return {id:'fixture'+i,title:i===0?'Solar reserve':i===1?'Oil paintings':topic[Math.floor(i/20)%topic.length]+' · '+i,
      project_id:group,project_name:group,mapping:{
        q:message(null,'user',i===0?'What powers the freezer?':i===1?'How did the museum acquire the mural?':'Question '+i),
        a:message('q','assistant',i===0?'Use the rooftop panels.':i===1?'A donation from the artist.':'Response '+i),
        ...(!i&&{b:message('q','assistant','Use a battery during a blackout.')})
      }}
  })
  writeFileSync(file,JSON.stringify(chats))
  const api=new Archives(store)
  const plan=await api.preview([file],{alias:'synthetic',projectId:project,linkLegacy:false,restore:false,content:['text'],organization:'folders'})
  const options={...initialImportMemory,allBranches:true}
  let saved=api.apply(plan.stamp,true,100,options)
  while(!saved.done)saved=api.apply(plan.stamp,true,100,options)
  assert.equal(saved.added,n)
  const {operation}=saved
  const status=()=>service.imports.handle({op:'status',operation})
  const state=(await status())!
  await service.imports.handle({op:'prepare',operation,stamp:state.stamp})
  await t.waitFor(async()=>assert.ok(!(await status())?.activity),{timeout:30000})
  const review=(await status())!
  assert.equal(review.runs[0]?.summary.messages,n*2+1)
  await service.imports.handle({op:'start',operation,stamp:review.stamp,review:review.draft!.review,confirmed:true})
  const db=store.library.db
  if(quick)acceptFixtureQueue(db)
  else{
    for(let i=0;i<12&&remote.pages.size!==n*2+1;i++){
      db.exec('UPDATE memory_sync_jobs SET nextAt=0')
      await service.sync.tick()
    }
    assert.equal(remote.pages.size,n*2+1)
  }
  const agent=(name:string,memory:'project'|'off'|'personal')=>versionOf(store.definitions.change({op:'save',data:{
    kind:'agent',name,expertise:'Check the selected evidence.',memory,tools:[],model:route.model,profileId:route.profile.id
  }}))
  const reader=agent('Researcher','project'),blocked=agent('Restricted','off')
  const chat=String(db.prepare("SELECT id FROM conversations WHERE title='Solar reserve'").get()!.id)
  return {service,remote,project,empty,connection,chat,db,reader,blocked}
}
