import { downgradeMoves } from './helpers'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync,readFileSync,writeFileSync,symlinkSync,utimesSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { contentTypes,type ImportOptions } from '../src/core/archives'
import { unassigned } from '../src/core/library'
import { buildContext } from '../src/core/conversations'
import { Archives } from '../src/main/storage/archives'
import { fileAccess,readChunks,saveImportedFile } from '../src/main/storage/importFiles'
import { verifyDatabase } from '../src/main/storage/migrations'
import { Vault } from '../src/main/credentials/vault'
import { MemoryService } from '../src/main/memory/service'
import { request,temporary } from './helpers'
import { simulatedMemory } from './memoryFixture'

const all:ImportOptions={projectId:unassigned,alias:'Sample',linkLegacy:false,restore:false,folder:true,content:contentTypes}
const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a9sAAAAASUVORK5CYII=','base64')
const audio=Buffer.from('RIFF1234WAVEdata')
const pointer=(id:string,n=image.length)=>({content_type:'image_asset_pointer',asset_pointer:'file-service://'+id,size_bytes:n})
const message=(parent:string|null,role:string,parts:unknown[])=>({parent,message:{author:{role},content:{content_type:'multimodal_text',parts}}})
const rows=[{id:'one',title:'First',current_node:'a',mapping:{
  q:message(null,'user',['Photo',pointer('png')]),
  p:message('q','user',[pointer('png')]),
  v:message('p','user',[{content_type:'audio_transcription',text:'Spoken'},{content_type:'real_time_user_audio_video_asset_pointer',
    audio_asset_pointer:{content_type:'audio_asset_pointer',asset_pointer:'file-service://wav',size_bytes:audio.length}}]),
  a:message('v','assistant',['Answer',pointer('copy'),pointer('absent'),pointer('png2',image.length+2),pointer('wrong')])
}},{id:'two',title:'Second',mapping:{q:message(null,'assistant',['Shared',pointer('png')])}}]
function fixture(name:string) {
  const dir=name+'.folder'
  mkdirSync(dir)
  for(const f of ['png','copy','png2'])writeFileSync(join(dir,f+'.dat'),image)
  writeFileSync(join(dir,'wav.dat'),audio)
  writeFileSync(join(dir,'wrong.dat'),Buffer.alloc(image.length,70))
  writeFileSync(join(dir,'orphan.dat'),'Unrelated')
  const pdf=Buffer.from('%PDF-1.5\n'+'a'.repeat(1100000))
  writeFileSync(join(dir,'doc.dat'),pdf)
  writeFileSync(join(dir,'conversations.json'),JSON.stringify(rows))
  const entry={origination_thread_id:'one',origination_message_id:'q',file_id:'doc',file_name:'paper.pdf',file_size_bytes:pdf.length,mime_type:'application/pdf'}
  writeFileSync(join(dir,'library_files.json'),JSON.stringify([entry,{...entry,origination_thread_id:'other'}]))
  return dir
}

test('Schema 16 upgrade preserves imported attachments and the project source without assigning old text to a transfer',async t=>{
  const {store,filename,reopen}=temporary(t)
  const projectId=store.library.change({op:'create',name:'Orchard'})
  const service=new MemoryService(store,Vault.sessionOnly(''),false)
  const server=await simulatedMemory(t)
  try { await server.enable(service,projectId) } finally { service.close() }
  const dir=fixture(filename+' · Photos été'),api=new Archives(store),options={...all,projectId}
  api.apply((await api.preview([dir],options)).stamp,true)
  const chat=store.list().conversations.find(c=>c.title==='First')!
  const saved=store.read(chat.id),user=saved.messages[0]!
  const ref={conversationId:chat.id,messageId:user.id,id:user.attachments![0]!.id}
  const db=store.library.db
  const bindings=db.prepare('SELECT * FROM memory_bindings ORDER BY scope').all()
  const source=db.prepare('SELECT * FROM memory_connections WHERE owner=?').get(projectId)
  assert.ok(source)
  downgradeMoves(db)
  db.exec(`DROP TABLE codex_projects; DROP INDEX import_text; ALTER TABLE import_history DROP COLUMN textImportId;
    ALTER TABLE import_history DROP COLUMN transferBlock; DROP TABLE import_operations; PRAGMA user_version=16`)
  const upgraded=reopen()
  assert.ok(upgraded.migrationBackup)
  {
    using copy=new DatabaseSync(upgraded.migrationBackup,{readOnly:true})
    verifyDatabase(copy,16)
    assert.deepEqual(Buffer.concat([...readChunks(copy,fileAccess(copy,ref))]),image)
  }
  const current=upgraded.library.db
  verifyDatabase(current)
  assert.deepEqual(current.prepare('SELECT * FROM memory_bindings ORDER BY scope').all(),bindings)
  assert.deepEqual(current.prepare('SELECT * FROM memory_connections WHERE owner=?').get(projectId),source)
  assert.equal(current.prepare('SELECT 1 FROM import_operations').get(),undefined)
  const repeat=new Archives(upgraded)
  const result=repeat.apply((await repeat.preview([dir],options)).stamp,true)
  assert.equal(result.added,0)
  assert.equal(current.prepare('SELECT 1 FROM import_history WHERE textImportId IS NOT NULL').get(),undefined)
  assert.equal(current.prepare('SELECT 1 FROM memory_sync_jobs').get(),undefined)
  const again=reopen()
  assert.equal(again.migrationBackup,undefined)
  assert.deepEqual(again.read(chat.id),saved)
  const final=again.library.db
  assert.deepEqual(Buffer.concat([...readChunks(final,fileAccess(final,ref))]),image)
})

test('a case-sensitive export with ambiguous filenames is rejected before saving',async t=>{
  const {filename,store}=temporary(t)
  const dir=fixture(filename)
  try { writeFileSync(join(dir,'Conversations.json'),'[]',{flag:'wx'}) }
  catch(e) { if((e as NodeJS.ErrnoException).code==='EEXIST')return t.skip('Case-insensitive volume'); throw e }
  await assert.rejects(new Archives(store).preview([dir],all),{issue:'importFailed'})
  assert.equal(store.library.db.prepare('SELECT 1 FROM import_receipts').get(),undefined)
})

test('text-only to full enrichment keeps paths, verified media and both speakers with per-message access',async t=>{
  const {store,filename,reopen}=temporary(t)
  const dir=fixture(filename),api=new Archives(store)
  const plan=await api.preview([dir],{...all,content:['text']})
  assert.equal(plan.files,0)
  api.apply(plan.stamp,true)
  const chat=store.list().conversations.find(c=>c.title==='First')!
  const prior=store.read(chat.id)
  assert.deepEqual(prior.messages.map(m=>m.text),['Photo','Answer'])
  assert.equal(prior.messages[1]!.parentId,prior.messages[0]!.id)
  assert.ok(prior.messages[0]!.attachments!.every(f=>f.state==='skipped'))
  assert.equal(store.library.db.prepare('SELECT count(*) n FROM import_blobs').get()!.n,0)
  const voice=await api.preview([dir],{...all,content:['transcripts']})
  const voiceImport=api.apply(voice.stamp,true)
  const membership=store.library.db.prepare('SELECT m.text FROM messages m JOIN import_history h ON h.messageId=m.id WHERE h.textImportId=?')
  assert.deepEqual(membership.all(voiceImport.operation).map(r=>r.text),['Spoken'])
  assert.deepEqual(store.read(chat.id).messages.map(m=>m.text),['Photo','Spoken','Answer'])
  assert.equal(store.read(chat.id).messages[1]!.attachments![0]!.state,'skipped')
  const full=await api.preview([dir],all)
  assert.equal(full.files,3)
  assert.equal(full.unavailable,1)
  assert.equal(full.unverified,2)
  assert.equal(full.unlinked,1)
  const fileImport=api.apply(full.stamp,true)
  assert.equal(fileImport.added,0)
  assert.equal(membership.all(fileImport.operation).length,0)
  const current=reopen(),db=current.library.db
  const saved=current.read(chat.id)
  assert.deepEqual(saved.messages.map(m=>m.text),['Photo','','Spoken','Answer'])
  assert.equal(saved.messages[0]!.id,prior.messages[0]!.id)
  assert.equal(saved.conversation.selectedId,prior.conversation.selectedId)
  for(let i=1;i<saved.messages.length;i++)assert.equal(saved.messages[i]!.parentId,saved.messages[i-1]!.id)
  const output=buildContext(saved.messages,request(chat.id,saved.conversation.selectedId))
  assert.deepEqual(output.inputs.map(i=>i.content),['Photo','Spoken','Answer','First'])
  assert.equal(db.prepare('SELECT count(*) n FROM import_blobs').get()!.n,3)
  assert.ok(Number(db.prepare('SELECT count(*) n FROM import_chunks').get()!.n)>=5)
  const [user,,speech,assistant]=saved.messages
  assert.equal(user!.attachments!.length,2)
  assert.equal(speech!.attachments![0]!.mime,'audio/wav')
  assert.deepEqual(assistant!.attachments!.map(f=>f.state),['available','missing','unverified','unverified'])
  const ref={conversationId:chat.id,messageId:user!.id,id:user!.attachments![0]!.id}
  assert.deepEqual(Buffer.concat([...readChunks(db,fileAccess(db,ref))]),image)
  assert.throws(()=>fileAccess(db,{...ref,messageId:assistant!.id}),{issue:'restricted'})
  assert.throws(()=>fileAccess(db,{...ref,conversationId:current.list().conversations.find(c=>c.id!==chat.id)!.id}),{issue:'restricted'})
  const pdf={...ref,id:user!.attachments![1]!.id}
  const out=filename+'.saved'
  await saveImportedFile(db,pdf,out)
  assert.deepEqual(readFileSync(out),readFileSync(join(dir,'doc.dat')))
  await current.library.rebuildOnline()
  assert.equal(db.prepare("SELECT count(*) n FROM search_items WHERE body=''").get()!.n,0)
  const again=new Archives(current)
  const same=await again.preview([dir],all)
  assert.equal(same.enrichments,0)
  assert.equal(same.fresh,0)
  assert.equal(same.files,0)
  assert.equal(same.updatedChats,0)
  assert.equal(same.skippedChats,2)
  assert.equal(same.destinations.length,0)
  assert.equal(again.apply(same.stamp,true).updated,0)
  current.library.remove(chat.id,current.library.previewRemoval(chat.id).stamp,true)
  assert.equal(db.prepare('SELECT count(*) n FROM import_blobs').get()!.n,1)
  assert.equal(db.prepare('SELECT count(*) n FROM import_chunks').get()!.n,1)
  assert.equal(db.prepare('PRAGMA foreign_key_check').get(),undefined)
})
test('JSON-only imports keep places for later library-only attachments without changing known replies',async t=>{
  const {store,filename}=temporary(t)
  const dir=filename+'.folder'
  mkdirSync(dir)
  const file=join(dir,'conversations.json')
  const metadata=join(dir,'library_files.json')
  writeFileSync(file,JSON.stringify([{id:'thread',title:'Linked later',current_node:'last',mapping:{
    q:message(null,'user',['Look at this']),asset:message('q','user',[]),last:message('asset','assistant',['The answer'])
  }}]))
  writeFileSync(metadata,JSON.stringify([{origination_thread_id:'thread',origination_message_id:'asset',
    file_id:'paper',file_size_bytes:9,file_name:'paper.txt',mime_type:'text/plain'}]))
  writeFileSync(join(dir,'paper.dat'),'Page one.')
  const api=new Archives(store)
  const chat=await api.preview([file],all)
  assert.equal(chat.empty,1)
  assert.equal(chat.fresh,2)
  assert.equal(api.apply(chat.stamp,true).added,1)
  const id=store.list().conversations.find(c=>c.title==='Linked later')!.id
  const original=store.read(id)
  assert.equal(original.messages.length,2)
  const extra=await api.preview([metadata,file],all)
  assert.equal(extra.unavailable,1)
  assert.equal(extra.recovery,0)
  assert.equal(api.apply(extra.stamp,true).updated,1)
  assert.equal(store.read(id).messages[1]!.attachments![0]!.state,'missing')
  const full=await api.preview([dir],all)
  assert.equal(full.files,1)
  assert.equal(full.recovery,0)
  assert.equal(api.apply(full.stamp,true).updated,1)
  const result=store.read(id)
  assert.equal(result.messages.length,3)
  assert.equal(result.messages[1]!.attachments![0]!.state,'available')
  assert.equal(result.messages[2]!.id,original.messages[1]!.id)
  assert.equal(result.messages[2]!.parentId,result.messages[1]!.id)
  assert.equal(result.conversation.selectedId,original.conversation.selectedId)
})

test('source changes and a failed file write cannot publish files or receipts',async t=>{
  const {store,filename}=temporary(t)
  const dir=fixture(filename),api=new Archives(store),db=store.library.db
  const before=await api.preview([dir],all)
  utimesSync(join(dir,'png.dat'),new Date(1000),new Date(1000))
  assert.throws(()=>api.apply(before.stamp,true),{issue:'staleImport'})
  const fresh=await api.preview([dir],all)
  db.exec("CREATE TEMP TRIGGER interrupted BEFORE INSERT ON import_chunks WHEN NEW.part=1 BEGIN SELECT RAISE(ABORT,'interrupted'); END")
  assert.throws(()=>api.apply(fresh.stamp,true),{issue:'storage'})
  for(const table of ['import_blobs','import_chunks','import_history','import_files','import_receipts','messages'])
    assert.equal(db.prepare('SELECT count(*) n FROM '+table).get()!.n,0)
  db.exec('DROP TRIGGER interrupted')
  assert.equal(api.apply(fresh.stamp,true).added,2)
})
test('links out of an extracted export are rejected without changes',async t=>{
  const {filename,store}=temporary(t)
  const dir=fixture(filename),outside=filename+'.outside'
  mkdirSync(outside)
  try {symlinkSync(outside,join(dir,'through'),process.platform==='win32'?'junction':'dir')}
  catch(e) {if((e as NodeJS.ErrnoException).code==='EPERM')return t.skip('The test volume forbids links');throw e}
  const api=new Archives(store)
  await assert.rejects(api.preview([dir],all),{issue:'importFailed'})
  assert.equal(store.list().conversations.length,1)
})
test('free space is checked before copying and again before the first write',async t=>{
  const {store,filename}=temporary(t)
  const dir=fixture(filename)
  let space=1024
  const api=new Archives(store,()=>space)
  await assert.rejects(api.preview([dir],all),{issue:'importSpace'})
  space=10*1024**3
  const plan=await api.preview([dir],all)
  space=0
  assert.throws(()=>api.apply(plan.stamp,true),{issue:'importSpace'})
  assert.equal(store.library.db.prepare('SELECT count(*) n FROM import_receipts').get()!.n,0)
  assert.equal(store.library.db.prepare('SELECT count(*) n FROM import_chunks').get()!.n,0)
  api.cancel()
})
