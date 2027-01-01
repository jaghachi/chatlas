import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import { cite, unassigned, type Citation } from '../src/core/library'
import { hubMethods } from '../src/hub/protocol'
import { validate } from '../src/main/ipc/validate'
import { pending, temporary } from './helpers'

function fixture(t:TestContext) {
  const { store,id } = temporary(t)
  const lib = store.library
  const project = lib.change({ op:'create',name:'Orchard' })
  const chat = store.create(project)
  function remember(conversationId:string,text:string,scope:'project'|'personal'='project',accepted=true,sources:Citation[]=[]) {
    return lib.memory({ op:'remember',kind:'fact',conversationId,text,scope,accepted,sources })!
  }
  function source(conversationId:string,text:string) {
    const attempt = pending(conversationId)
    store.commit({ attempt,selectionAtStart:null,newPrompt:{ text,parentId:null } })
    store.save({ ...attempt,status:'completed',text })
    return cite(conversationId,attempt.answerId,'message',text)
  }
  return { store,id,lib,project,chat,remember,source }
}

test('map reads the active project, current revisions and visible chat metadata without changing the workspace', t => {
  const { store,id,lib,project,chat,remember,source } = fixture(t)
  const tip = source(chat,'Design')
  const prior = remember(chat,'First')
  const corrected = lib.memory({ op:'correct',conversationId:chat,id:prior.id,revision:1,kind:'fact',
    text:'Corrected',scope:'project',sources:[tip],accepted:true })!
  const pending = remember(chat,'Pending','project',false)
  const reviewed = remember(id,'Moved')
  lib.change({ op:'move',projectId:project,chats:[id] })
  const hidden = remember(chat,'Restricted')
  lib.db.prepare("INSERT INTO restricted_items VALUES (?,?,'moved')").run(hidden.id,chat)
  const retired = remember(chat,'Forgotten')
  lib.memory({ op:'forget',id:retired.id,revision:1,conversationId:chat })
  const archive = store.create(project),trash = store.create(project),imported = store.create(project)
  for (const other of [archive,trash,imported]) remember(other,'Hidden')
  lib.db.prepare('UPDATE conversations SET importedArchive=1 WHERE id=?').run(imported)
  store.organize({ folders:{},chats:{ [archive]:{ state:'archive' },[trash]:{ state:'trash' } } })
  const before = lib.db.prepare('SELECT total_changes() AS n').get()
  const map = lib.memoryMap(chat)
  assert.deepEqual(lib.db.prepare('SELECT total_changes() AS n').get(),before)
  assert.equal(map.project.id,project)
  assert.deepEqual(new Set(map.chats.map(c=>c.id)),new Set([chat,id]))
  assert.deepEqual(map.chats.find(c=>c.id===chat),{ id:chat,title:'Design',mainId:tip.id,mainText:'Design' })
  assert.deepEqual(map.memories.find(m=>m.id===corrected.id),corrected)
  assert.deepEqual(map.memories.find(m=>m.id===pending.id),pending)
  assert.equal(map.memories.find(m=>m.id===reviewed.id)?.status,'accepted')
  assert.equal(map.memories.length,3)
  assert.equal(map.truncated,false)
  store.organize({ folders:{},chats:{ ...store.organizer().chats,[imported]:{ state:'' } } })
  assert.ok(lib.memoryMap(chat).chats.some(c=>c.id===imported))
})

test('map exposes only opted-in approved personal text and strips foreign chat identities and sources', t => {
  const { store,lib,project,chat,remember,source } = fixture(t)
  const other = lib.change({ op:'create',name:'Private collection' })
  const foreign = store.create(other)
  const row = source(foreign,'Private title')
  const accepted = remember(foreign,'Shared preference','personal',true,[row])
  remember(foreign,'Private project fact')
  remember(foreign,'Private proposal','personal',false)
  const local = remember(chat,'Local preference','personal')
  assert.deepEqual(lib.memoryMap(chat).memories,[])
  lib.change({ op:'settings',projectId:project,recall:false,personal:true })
  const map = lib.memoryMap(chat)
  assert.equal(map.project.recall,false)
  assert.equal(map.memories.length,2)
  assert.deepEqual(map.memories.find(m=>m.id===local.id),local)
  const shared = map.memories.find(m=>m.id===accepted.id)!
  assert.equal(shared.text,accepted.text)
  assert.deepEqual(shared.sources,[])
  for (const hidden of [other,foreign,row.id,'Private']) assert.ok(!JSON.stringify(map).includes(hidden))
  store.organize({ folders:{},chats:{ [foreign]:{ state:'archive' } } })
  assert.deepEqual(lib.memoryMap(chat).memories,[local])
})

test('Unassigned stays chat-local and the map accepts only a valid conversation ID', t => {
  const { store,id,lib,remember } = fixture(t)
  const here = remember(id,'Here')
  remember(id,'Personal','personal')
  remember(store.create(),'Elsewhere')
  const map = lib.memoryMap(id)
  assert.equal(map.project.id,unassigned)
  assert.deepEqual(map.chats.map(c=>c.id),[id])
  assert.deepEqual(map.memories,[here])
  assert.ok(hubMethods.includes('memoryMap'))
  validate('memoryMap',id)
  assert.throws(()=>validate('memoryMap',{ id }),{ issue:'invalid' })
  assert.throws(()=>lib.memoryMap(randomUUID()),{ issue:'restricted' })
})

test('map prioritizes accepted records and reports truncation only beyond 1,000 visible rows', t => {
  const { store,lib,project,chat,remember } = fixture(t)
  const accepted = remember(chat,'Earliest')
  store.atomic(db => {
    const insert = db.prepare(`INSERT INTO memory VALUES (?,1,?,?,'Owner','project','fact',?,'[]',?,'proposal',NULL)`)
    for (let n=1;n<=999;n++) insert.run(randomUUID(),project,chat,String(n),accepted.effectiveAt+n)
  })
  assert.equal(lib.memoryMap(chat).truncated,false)
  const another = remember(chat,'Another')
  const map = lib.memoryMap(chat)
  assert.equal(map.truncated,true)
  assert.equal(map.memories.length,1000)
  assert.deepEqual(new Set(map.memories.slice(0,2).map(m=>m.id)),new Set([accepted.id,another.id]))
  assert.equal(map.memories[2]!.text,'999')
  assert.equal(map.memories.at(-1)!.text,'2')
})
