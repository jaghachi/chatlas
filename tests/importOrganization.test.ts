import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Archives } from '../src/main/storage/archives'
import { estimateTypes } from '../src/core/archives'
import { unassigned } from '../src/core/library'
import { temporary } from './helpers'
import type { Folder } from '../src/core/contracts'

const options={projectId:unassigned,alias:'Local',linkLegacy:false,restore:false}
const node=(text:string)=>({parent:null,message:{author:{role:'user'},content:{parts:[text]}}})
const chat=(id:string,group='')=>({id,title:id,conversation_template_id:group,mapping:{q:node(id)}})
const input=[{...chat('A','g-p-one'),is_starred:true,pinned_time:1234.5},chat('B','g-p-one'),
  {...chat('C','g-p-two'),is_archived:true},{...chat('D','g-ordinary'),gizmo_id:'g-custom-bot'},chat('E')]
const folder:Folder={name:'My folder',notes:'',instructions:'',parent:'',icon:'',color:'#abc123',isolated:false}
test('live content estimates track skipped groups without double-counting assets also used in a different group',async t=>{
  const {store,filename}=temporary(t)
  const dir=filename+'.export'
  mkdirSync(dir)
  const source=(id:string,group:string)=>({...chat(id,group),mapping:{q:{parent:null,message:{author:{role:'user'},
    content:{parts:[id]},metadata:{attachments:[{id:'shared',name:'example.txt',size:3}]}}}}})
  writeFileSync(join(dir,'conversations.json'),JSON.stringify([source('One','g-p-one'),source('Second','g-p-two'),chat('Free')]))
  writeFileSync(join(dir,'shared.dat'),'abc')
  const api=new Archives(store)
  const plan=await api.preview([dir],options)
  const one={key:'g-p-one',action:'skip' as const},two={key:'g-p-two',action:'skip' as const}
  assert.deepEqual(estimateTypes(plan,[]),plan.types)
  assert.equal(estimateTypes(plan,[]).text.bytes,13)
  assert.equal(estimateTypes(plan,[one]).text.bytes,10)
  assert.equal(estimateTypes(plan,[two]).documents.bytes,3)
  assert.equal(estimateTypes(plan,[one,two]).documents.count,0)
  const revised=await api.revise(plan.stamp,{...options,organization:'review',groups:[one,two]})
  assert.equal(revised.readable,1)
  assert.deepEqual(revised.types,estimateTypes(plan,[one,two]))
  assert.deepEqual(estimateTypes(revised,[]),plan.types)
  api.cancel()
})
test('auto and review assign the same project candidates, preserve flags, scope folders and keep ordinary templates outside',async t=>{
  for(const method of ['folders','projects','review'] as const) {
    const {store,filename}=temporary(t)
    const projectId=store.library.change({op:'create',name:'Scope'})
    mkdirSync(filename+'.dir')
    writeFileSync(join(filename+'.dir','conversations-001.json'),JSON.stringify(input))
    writeFileSync(join(filename+'.dir','library_files.json'),JSON.stringify([{gizmo_id:'g-p-one',is_project:true}]))
    const api=new Archives(store)
    const plan=await api.preview([filename+'.dir'],{...options,projectId,organization:method})
    assert.deepEqual(plan.groups.map(g=>[g.label,g.count,g.evidence]),[['Project 01',2,'confirmed'],['Project 02',1,'possible']])
    assert.equal(plan.destinations.filter(d=>d.create).length,2)
    const result=api.apply(plan.stamp,true)
    assert.equal(result.added,5)
    const org=store.organizer()
    const find=(title:string)=>store.list().conversations.find(c=>c.title===title)!
    const where=(id:string)=>method==='projects'?find(id).projectId:org.chats[find(id).id]?.folder
    assert.ok(where('A'))
    assert.equal(where('A'),where('B'))
    assert.notEqual(where('A'),where('C'))
    assert.equal(where('D'),method==='projects'?projectId:undefined)
    assert.equal(where('D'),where('E'))
    assert.equal(find('C').importedArchive,1)
    assert.equal(org.chats[find('A').id]?.pinnedAt,1234500)
    assert.equal(org.chats[find('A').id]?.favorite,true)
    for(const entry of Object.values(org.folders)) {
      assert.equal(entry.projectId,projectId)
      assert.equal(entry.instructions,'')
      assert.equal(entry.notes,'')
    }
    if(method==='projects') {
      const groups=store.library.projects().filter(p=>[where('A'),where('C')].includes(p.id))
      assert.equal(groups.length,2)
      assert.ok(groups.every(p=>!p.recall))
    }
    const next=await api.preview([filename+'.dir'],{...options,projectId,organization:method})
    assert.equal(next.groups.filter(g=>g.saved).length,2)
    assert.equal(next.destinations.length,0)
    assert.equal(api.apply(next.stamp,true).added,0)
    assert.equal(store.library.db.prepare('SELECT count(*) n FROM import_groups').get()!.n,2)
  }
})
test('same names across accounts remain separate, saved destinations follow renames while local filing stays put',async t=>{
  const {store,filename}=temporary(t)
  const file=filename+'.json',api=new Archives(store)
  const fixture=[input[0],input[2],{...chat('Blank','g-p-empty'),mapping:{}}]
  writeFileSync(file,JSON.stringify(fixture))
  const choices={...options,organization:'review' as const,groups:[
    {key:'g-p-one',action:'folder' as const,name:'Forecast'},{key:'g-p-two',action:'skip' as const}
  ]}
  const plan=await api.preview([file],choices)
  assert.equal(plan.skippedChats,2)
  assert.equal(api.apply(plan.stamp,true).added,1)
  const org=store.organizer()
  const first=store.list().conversations.find(c=>c.title==='A')!
  const old=org.chats[first.id]!.folder!
  assert.equal(Object.keys(org.folders).length,1)
  assert.equal(org.folders[old]?.name,'Forecast')
  org.folders[old]!.name='Renamed'
  org.chats[first.id]={favorite:false,pinned:false,folder:''}
  store.organize(org)
  const different=await api.preview([file],{...choices,alias:'Second'})
  assert.equal(api.apply(different.stamp,true).added,1)
  const third=await api.preview([file],{...choices,alias:'Third'})
  assert.equal(third.groups.find(g=>g.key==='g-p-one')!.name,'Forecast (2)')
  assert.equal(api.apply(third.stamp,true).added,1)
  writeFileSync(file,JSON.stringify([input[0],input[1]]))
  const next=await api.preview([file],{...options,organization:'folders'})
  assert.equal(next.destinations[0]?.name,'Renamed')
  assert.equal(api.apply(next.stamp,true).added,1)
  const friend=store.list().conversations.find(c=>c.title==='B')!
  assert.equal(store.organizer().chats[friend.id]!.folder,old)
  assert.deepEqual(store.organizer().chats[first.id],org.chats[first.id])
})
test('reviewed existing destinations, unfiled groups and stale access checks leave no half-created folders',async t=>{
  const {store,filename}=temporary(t)
  const file=filename+'.json',api=new Archives(store)
  const id=randomUUID(),projectId=store.library.change({op:'create',name:'Destination'})
  store.organize({folders:{[id]:{...folder,instructions:'Context'}},chats:{}})
  writeFileSync(file,JSON.stringify([...input,chat('F','g-p-three')]))
  const choices={...options,organization:'review' as const,groups:[
    {key:'g-p-one',action:'existingFolder' as const,target:id},
    {key:'g-p-two',action:'existingProject' as const,target:projectId},
    {key:'g-p-three',action:'unfiled' as const}
  ]}
  const plan=await api.preview([file],choices)
  assert.match(plan.warnings.join(' '),/shared folder instructions/)
  store.library.change({op:'settings',projectId,recall:false,personal:false})
  assert.throws(()=>api.apply(plan.stamp,true),{issue:'staleImport'})
  const refresh=await api.revise(plan.stamp,choices)
  const org=store.organizer()
  org.folders[id]!.projectId=projectId
  store.organize(org)
  assert.throws(()=>api.apply(refresh.stamp,true),{issue:'staleImport'})
  const invalid=await api.revise(refresh.stamp,choices)
  assert.equal(invalid.ready,false)
  assert.ok(invalid.groups.find(g=>g.key==='g-p-one')!.conflict)
  assert.equal(store.library.db.prepare('SELECT count(*) n FROM import_receipts').get()!.n,0)
  org.folders[id]!.projectId=unassigned
  store.organize(org)
  const fresh=await api.revise(invalid.stamp,choices)
  assert.equal(api.apply(fresh.stamp,true).added,6)
  const find=(name:string)=>store.list().conversations.find(c=>c.title===name)!
  assert.equal(find('C').projectId,projectId)
  assert.equal(store.organizer().chats[find('A').id]!.folder,id)
  assert.equal(store.organizer().chats[find('F').id]?.folder,undefined)
  const other=store.organizer()
  other.chats[find('A').id]!.state='trash'
  store.organize(other)
  assert.equal((await api.preview([file],choices)).blocked,1)
  api.cancel()
})
