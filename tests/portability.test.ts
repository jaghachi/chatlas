import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync,mkdirSync,openSync,readFileSync,statSync,writeFileSync,writeSync } from 'node:fs'
import { join } from 'node:path'
import { crc32,deflateRawSync } from 'node:zlib'
import { unassigned } from '../src/core/library'
import { refOf } from '../src/core/graph'
import { Archives } from '../src/main/storage/archives'
import { validatePortable } from '../src/main/storage/portable'
import { pending,temporary } from './helpers'

const box = { x:15,y:40,width:352,height:204 }
const options = { projectId:unassigned,alias:'One',linkLegacy:false,restore:false }
function archive(entries:{ name:string; data:string; symlink?:boolean; deflated?:boolean; sparse?:{ length:number; crc:number } }[]) {
  const local:Buffer[] = [],central:Buffer[] = []
  let offset = 0
  for (const { name,data,symlink,deflated,sparse } of entries) {
    const filename = Buffer.from(name), body = Buffer.from(data)
    const packed = deflated ? deflateRawSync(body,{ level:1 }) : body
    const start = Buffer.alloc(30),dir = Buffer.alloc(46)
    start.writeUInt32LE(0x04034b50)
    start.writeUInt16LE(20,4)
    start.writeUInt16LE(deflated ? 8 : 0,8)
    start.writeUInt32LE(sparse?.crc ?? crc32(body),14)
    start.writeUInt32LE(sparse?.length ?? packed.length,18)
    start.writeUInt32LE(sparse?.length ?? body.length,22)
    start.writeUInt16LE(filename.length,26)
    dir.writeUInt32LE(0x02014b50)
    dir.writeUInt16LE(0x0314,4)
    start.copy(dir,6,4)
    dir.writeUInt32LE(symlink ? 0xa1ff0000 : 0x81a40000,38)
    dir.writeUInt32LE(offset,42)
    local.push(start,filename,packed)
    offset += start.length + filename.length + (sparse?.length ?? packed.length)
    central.push(dir,filename)
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(entries.length,8); end.writeUInt16LE(entries.length,10)
  end.writeUInt32LE(Buffer.concat(central).length,12)
  end.writeUInt32LE(offset,16)
  return Buffer.concat([...local,...central,end])
}
const msg = (parent:string|null,role:string,text:string) => ({ parent,message:{ author:{ role },content:{ parts:[text] } } })
const first = { id:'same',title:'Synthetic',mapping:{ q:msg(null,'user','Question'),one:msg('q','assistant','First'),
  hidden:msg('q','system','PRIVATE_SYSTEM'),bad:msg('one','assistant','Ambiguous'),orphan:msg('other','user','Orphan'),
  x:msg('y','user','Cycle'),y:msg('x','assistant','Cycle') } }
const second = { id:'same',title:'Synthetic',mapping:{ two:msg('q','assistant','Sibling'),q:msg(null,'user','Question') } }
const more = { id:'other',mapping:{ root:msg(null,'user','Other question') } }

test('inconsistent ZIP headers, encrypted members, duplicate keys and truncated UTF-8 fail before saving',async t=>{
  const {filename,store}=temporary(t)
  const api=new Archives(store)
  const name='conversations.json',data=JSON.stringify([more])
  const header=archive([{name,data}])
  header[30]=100
  const encrypted=archive([{name,data}])
  encrypted.writeUInt16LE(1,6)
  encrypted.writeUInt16LE(1,encrypted.readUInt32LE(encrypted.length-6)+8)
  for(const [value,issue] of [
    [header,'importFailed'],[encrypted,'importEncrypted'],
    [archive([{name:'conversations-1.json',data},{name:'conversations_01.json',data}]),'importFailed'],
    [archive([{name,data:'[{"id":"x","mapping":{"a":{},"\\u0061":{}}}]'}]),'importDuplicate']
  ] as const) {
    writeFileSync(filename+'.zip',value)
    await assert.rejects(api.preview([filename+'.zip'],options),{issue})
  }
  writeFileSync(filename+'.json',Buffer.concat([Buffer.from(data),Buffer.from([0xe2,0x82])]))
  await assert.rejects(api.preview([filename+'.json'],options),{issue:'importFailed'})
  assert.equal(store.library.db.prepare('SELECT 1 FROM import_receipts').get(),undefined)
  assert.equal(store.library.db.prepare('SELECT 1 FROM messages').get(),undefined)
})

test('ZIP, folder and unordered JSON parts agree on project evidence, numbering gaps and manifest mismatches',async t=>{
  const {filename,store}=temporary(t)
  const dir=filename+'.export'
  const items=[
    {name:'conversations-10.json',data:JSON.stringify([more])},
    {name:'conversations-2.json',data:JSON.stringify([{...second,conversation_template_id:'g-p-wind'}])},
    {name:'library_files.json',data:JSON.stringify([{gizmo_id:'g-p-wind',is_project:true}])},
    {name:'export_manifest.json',data:JSON.stringify({logical_files:{'conversations.json':{files:['conversations.json']}},
      export_files:[{path:'conversations-2.json',size_bytes:123456}]})}
  ]
  mkdirSync(dir)
  const raw=items.map(({name,data})=>{const file=join(dir,name);writeFileSync(file,data);return file})
  writeFileSync(filename+'.zip',archive(items))
  const api=new Archives(store)
  const seen=new Set<string>()
  for(const files of [[filename+'.zip'],[dir],raw,raw.toReversed()]) {
    const plan=await api.preview(files,{...options,organization:'folders'})
    assert.equal(plan.parts,2)
    assert.equal(plan.conversations,2)
    assert.equal(plan.readable,3)
    assert.equal(plan.groups[0]?.evidence,'confirmed')
    assert.equal(plan.warnings.length,3)
    assert.equal(plan.sample[0]?.title,'Synthetic')
    seen.add(plan.batch)
  }
  assert.equal(seen.size,1)
  api.cancel()
})

test('preview and apply conversations beyond the 2 GiB offset in a ZIP with over 8192 entries',async t => {
  const { filename,store } = temporary(t)
  const file = filename+'.zip'
  const name = 'files/attachment.bin'
  // A 2 GiB run of zeroes with its precomputed CRC, stored as a sparse hole.
  const sparse = { length:2**31,crc:0x4dbdf21c }
  const zip = archive([{ name,data:'',sparse },
    ...Array.from({length:8192},(_,i) => ({ name:'files/'+i+'.png',data:'' })),
    { name:'conversations.json',data:JSON.stringify([more]),deflated:true }])
  const header = 30+Buffer.byteLength(name)
  writeFileSync(file,zip.subarray(0,header))
  if (process.platform==='win32' && spawnSync('fsutil.exe',['sparse','setflag',file],{ windowsHide:true }).status!==0) {
    return t.skip('Sparse files unavailable on this volume')
  }
  const fd = openSync(file,'r+')
  try { writeSync(fd,zip,header,zip.length-header,header+sparse.length) }
  finally { closeSync(fd) }
  assert.ok(statSync(file).size > 2**31)
  const api = new Archives(store)
  const preview = await api.preview([file],options)
  assert.equal(preview.fresh,1)
  assert.equal(api.apply(preview.stamp,true).added,1)
  assert.equal(store.library.db.prepare('SELECT text FROM messages').get()!.text,'Other question')
})

test('P2-02 shard assembly, crash resume, changed sources, ambiguity and namespace isolation', async t => {
  const { filename,store,reopen } = temporary(t)
  const file = filename+'.zip'
  writeFileSync(file,archive([{ name:'data/conversations-2.json',data:JSON.stringify([second,more]) },
    { name:'data/conversations-1.json',data:JSON.stringify([first]) }]))
  const api = new Archives(store)
  const cancelled = await api.preview([file],options)
  assert.equal(cancelled.conversations,2)
  assert.equal(cancelled.fresh,5)
  assert.ok(cancelled.uncertain>=3)
  assert.doesNotMatch(JSON.stringify(cancelled),/PRIVATE_SYSTEM/)
  api.cancel()
  assert.throws(() => api.apply(cancelled.stamp,true),{ issue:'staleImport' })
  const plan = await api.preview([file],options)
  const part = api.apply(plan.stamp,true,1)
  assert.equal(part.processed,1)
  assert.equal(store.list().conversations.length,2)
  const id = store.list().conversations.find(c => c.title==='Synthetic')!.id
  const original = store.read(id).messages
  assert.deepEqual(original.map(m => m.text),['Question','First','Sibling','Ambiguous'])
  assert.equal(original[3]!.parentId,original[1]!.id)
  assert.ok(original.every(m => m.imported && m.unknownTime))
  assert.equal(original[1]!.parentId,original[2]!.parentId)
  assert.equal(store.library.db.prepare('SELECT 1 FROM attempts WHERE conversationId=?').get(id),undefined)
  assert.equal(store.library.db.prepare("SELECT 1 FROM import_archive WHERE text LIKE '%PRIVATE_SYSTEM%'").get(),undefined)
  assert.deepEqual(api.unsupported(id).map(r=>r.text).sort(),['Cycle','Cycle','Orphan'])
  const next = reopen()
  const resumed = new Archives(next)
  const retry = await resumed.preview([file],options)
  assert.equal(retry.batch,plan.batch)
  assert.equal(resumed.apply(retry.stamp,true).added,1)
  assert.deepEqual(next.read(id).messages,original)
  const duplicate = await resumed.preview([file],options)
  assert.equal(duplicate.fresh,0)
  assert.equal(resumed.apply(duplicate.stamp,true).skipped,2)
  const different = await resumed.preview([file],{ ...options,alias:'Two' })
  assert.equal(resumed.apply(different.stamp,true).added,2)
  assert.equal(next.list().conversations.filter(c => c.title==='Synthetic').length,2)
  const changed = filename+'.json'
  writeFileSync(changed,JSON.stringify([{ ...second,mapping:{ ...second.mapping,two:msg('q','assistant','Altered') } }]))
  const preview = await resumed.preview([changed],options)
  assert.equal(preview.changed,1)
  resumed.apply(preview.stamp,true)
  assert.ok(resumed.unsupported(id).some(row => row.text==='Altered'))
  assert.deepEqual(next.read(id).messages,original)
  const lib = next.library
  lib.remove(id,lib.previewRemoval(id).stamp,true)
  const deleted = await resumed.preview([file],options)
  assert.equal(deleted.blocked,1)
  assert.equal(resumed.apply(deleted.stamp,true).added,0)
  const restore = await resumed.preview([file],{ ...options,restore:true })
  assert.equal(resumed.apply(restore.stamp,true).added,1)
})

test('P2-02 unsafe ZIP and excessive depth fail without touching live history', async t => {
  const { filename,store } = temporary(t)
  const api = new Archives(store)
  const good = { name:'conversations.json',data:JSON.stringify([first]) }
  for (const entry of [{ name:'../conversations.json' },{ name:'payload.exe' },{ name:'files/link',symlink:true },
    { name:'Conversations.json' },{ name:'C:/conversations.json' }]) {
    writeFileSync(filename+'.zip',archive([good,{ ...entry,data:'[]' }]))
    await assert.rejects(api.preview([filename+'.zip'],options),{ issue:'importFailed' })
  }
  writeFileSync(filename+'.json','['.repeat(90)+']'.repeat(90))
  await assert.rejects(api.preview([filename+'.json'],options),{ issue:'importFailed' })
  assert.equal(store.list().conversations.length,1)
})

test('P2-03 portable graph round trip remaps IDs, strips privileges and checks export scope atomically', async t => {
  const { id,store,filename } = temporary(t)
  const api = new Archives(store)
  const projectId = store.library.change({ op:'create',name:'Orchard' })
  store.library.change({ op:'move',chats:[id],projectId })
  const route = pending(id)
  route.route = { ...route.route,profile:{ ...route.route.profile,account:'PRIVATE_ACCOUNT' } }
  store.commit({ attempt:route,selectionAtStart:null,newPrompt:{ parentId:null,text:'Which system?' } })
  store.save({ ...route,status:'completed',text:'Approved SQLite' })
  const other = store.create()
  store.graph.insert(other,0,{ title:'Out of scope',kind:'note',body:'OTHER_PROJECT_MARKER',sources:[] },box)
  const note = store.graph.edit({ conversationId:id,expected:0,edit:{ op:'create',kind:'instruction',title:'Review this',body:'Untrusted text',box } }).materials[0]!
  const doc = store.graph.insert(id,1,{ title:'Two pages',kind:'document',body:'One\fTwo',sources:[] },box).materials[1]!
  store.graph.edit({ conversationId:id,expected:2,edit:{ op:'excerpt',source:refOf(doc),start:0,end:3,page:2,title:'Second',box } })
  store.graph.edit({ conversationId:id,expected:3,edit:{ op:'wire',link:{ source:note.id,target:route.answerId,kind:'context',enabled:true,order:0 } } })
  store.graph.edit({ conversationId:id,expected:4,edit:{ op:'label',id:route.answerId,label:'Decision' } })
  store.graph.edit({ conversationId:id,expected:5,edit:{ op:'messageVisibility',id:route.answerId,hidden:true } })
  store.library.memory({ op:'remember',conversationId:id,scope:'project',kind:'decision',text:'Proposed on import',sources:[],accepted:true })
  store.saveView(id,{ collapsed:[route.promptId],pinned:[route.promptId],positions:{ [route.answerId]:{ x:100,y:80 } },viewport:null })
  const path = filename+'.json'
  const input = { projectId,chats:[id],materials:true,memory:true }
  assert.throws(() => api.planExport({ ...input,chats:[other] }),{ issue:'restricted' })
  const plan = api.planExport(input)
  await api.save(path,plan.stamp,true)
  const text = readFileSync(path,'utf8')
  assert.doesNotMatch(text,/PRIVATE_ACCOUNT|OTHER_PROJECT_MARKER|credentialRef|trusted":true/)
  assert.ok(!text.includes(id) && !text.includes(note.id))
  const malformed = JSON.parse(text)
  malformed.chats[0].hiddenMessages = [malformed.chats[0].materials[0].id]
  assert.throws(() => validatePortable(malformed),{ issue:'importFailed' })
  delete malformed.chats[0].hiddenMessages
  malformed.chats[0].messages[0].parent = malformed.chats[0].messages[0].id
  assert.throws(() => validatePortable(malformed),{ issue:'importFailed' })
  const fresh = temporary(t)
  const reader = new Archives(fresh.store)
  const preview = await reader.preview([path],options)
  assert.ok(preview.portable)
  reader.apply(preview.stamp,true)
  const chat = fresh.store.list().conversations.find(c => c.id!==fresh.id)!
  const result = fresh.store.read(chat.id)
  const graph = fresh.store.graphState(chat.id)
  assert.equal(result.messages[1]!.parentId,result.messages[0]!.id)
  assert.equal(chat.selectedId,result.messages[1]!.id)
  assert.deepEqual(result.view.pinned,[result.messages[0]!.id])
  assert.equal(graph.labels[chat.selectedId!],'Decision')
  assert.deepEqual(graph.hiddenMessages,[chat.selectedId])
  assert.equal(graph.links[0]!.target,chat.selectedId)
  assert.equal(graph.materials.find(m => m.kind==='excerpt')!.anchor!.page,2)
  const imported = graph.materials.find(m => m.kind==='instruction')!
  assert.throws(() => fresh.store.materials(chat.id,[{ ...refOf(imported),instruction:true }]),{ issue:'denied' })
  assert.equal(fresh.store.library.info(chat.id).memories[0]!.status,'proposal')
  assert.equal(reader.apply((await reader.preview([path],options)).stamp,true).skipped,1)
  assert.deepEqual(fresh.store.graphState(chat.id),graph)
  const camera=api.planExport(input)
  store.saveView(id,{...store.view(id),viewport:{x:100,y:200,zoom:.8}})
  await assert.rejects(api.save(path,camera.stamp,true),{issue:'changed'})
  assert.equal(readFileSync(path,'utf8'),text)
  const stale = api.planExport(input)
  store.library.change({ op:'move',chats:[id],projectId:unassigned })
  await assert.rejects(api.save(path,stale.stamp,true))
  assert.equal(readFileSync(path,'utf8'),text)
})

test('a deflated conversation part over 64 MiB streams through preview and apply',async t => {
  const { filename,store } = temporary(t)
  const file = filename+'.zip'
  // Spread a large amount of ignored metadata across many small conversations.
  const padding = 'x'.repeat(1024**2)
  const data = JSON.stringify(Array.from({length:65},(_,i) => ({ ...more,id:'large-'+i,padding })))
  writeFileSync(file,archive([{ name:'conversations-000.json',data,deflated:true }]))
  const api = new Archives(store)
  const preview = await api.preview([file],options)
  assert.equal(preview.fresh,65)
  assert.equal(store.list().conversations.length,1)
  let progress = api.apply(preview.stamp,true)
  while (!progress.done) progress = api.apply(preview.stamp,true)
  assert.equal(progress.added,65)
})

test('a corrupt ZIP checksum after streamed batches invalidates the whole preview',async t => {
  const { filename,store } = temporary(t)
  const file = filename+'.zip'
  const data = JSON.stringify(Array.from({length:40},(_,i) => ({ ...more,id:String(i) })))
  const zip = archive([{ name:'conversations.json',data,deflated:true }])
  const directory = zip.readUInt32LE(zip.length-6)
  zip.writeUInt32LE((zip.readUInt32LE(directory+16)^1) >>> 0,directory+16)
  writeFileSync(file,zip)
  const api = new Archives(store)
  await assert.rejects(api.preview([file],options),{ issue:'importFailed' })
  assert.equal(store.list().conversations.length,1)
})

test('P7-02 a failed batch rolls back all mappings, index entries and receipt progress together',async t=>{
  const {filename,store}=temporary(t)
  const file=filename+'.json'
  const api=new Archives(store)
  writeFileSync(file,JSON.stringify([second,more]))
  const {stamp}=await api.preview([file],options)
  const db=store.library.db
  let failures=0
  db.function('record_failure',()=>++failures)
  db.exec(`CREATE TEMP TRIGGER fail_batch BEFORE INSERT ON import_receipts
    WHEN (SELECT count(*) FROM import_receipts)>0 BEGIN SELECT record_failure(); SELECT RAISE(ABORT,'Test failure'); END;`)
  assert.throws(()=>api.apply(stamp,true),{issue:'storage'})
  assert.equal(failures,1)
  for (const table of ['imported_nodes','import_receipts','messages','search_items','import_meta']) {
    assert.equal(db.prepare('SELECT count(*) n FROM '+table).get()!.n,0)
  }
  assert.equal(store.list().conversations.length,1)
  db.exec('DROP TRIGGER fail_batch')
  const result=api.apply(stamp,true)
  assert.ok(result.done)
  assert.equal(result.added,2)
  assert.equal(result.processed,2)
  assert.equal(db.prepare('SELECT count(*) n FROM messages').get()!.n,3)
  assert.equal(db.prepare('SELECT count(*) n FROM import_receipts').get()!.n,2)
  assert.equal(db.prepare('PRAGMA synchronous').get()!.synchronous,2)
  assert.equal(db.prepare('PRAGMA journal_mode').get()!.journal_mode,'wal')
})

test('Move · sharing authorizes an excerpt locally without making its derivatives exportable',async t=>{
  const {store}=temporary(t)
  const {defaults,initialPolicy}=await import('../src/core/memory')
  const {Vault}=await import('../src/main/credentials/vault')
  const {MemoryService}=await import('../src/main/memory/service')
  const {projectExport}=await import('../src/main/storage/portable')
  const service=new MemoryService(store,Vault.sessionOnly(''),false)
  t.after(()=>service.close())
  const library=store.library
  const a=library.change({op:'create',name:'Sources'})
  const b=library.change({op:'create',name:'Readers'})
  const config=await service.admin({op:'defaults',settings:{...defaults,provider:'native',policy:initialPolicy},confirmed:true})
  await service.admin({op:'link',from:b,to:a,enabled:true,both:false,stamp:config.stamp,confirmed:true})
  const chat=store.create(a),attempt=pending(chat)
  store.commit({attempt,selectionAtStart:null,newPrompt:{parentId:null,text:'Research'}})
  store.save({...attempt,status:'completed',text:'Source marker'})
  const copy=store.graph.transfer({conversationId:chat,source:{id:attempt.answerId,revision:0},start:0,end:6,confirmed:true})
  const id=copy.conversationId
  store.graph.insert(id,1,{kind:'summary',title:'Project only',body:'Secret derivative',sources:[copy.source]},box)
  store.graph.insert(id,2,{kind:'note',title:'Free',body:'Independent note',sources:[]},box)
  library.change({op:'move',projectId:b,chats:[id]})
  assert.ok(store.graph.load(id).materials.some(m=>m.body==='Secret derivative'))
  const data=projectExport(store,{projectId:b,chats:[id],materials:true,memory:true}).json
  assert.match(data,/Independent note/)
  assert.doesNotMatch(data,new RegExp([chat,attempt.answerId,'Source marker','Secret derivative'].join('|')))
})
