import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync,readFileSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { contentTypes } from '../src/core/archives'
import { unassigned } from '../src/core/library'
import { Archives } from '../src/main/storage/archives'
import { fileAccess,readChunks } from '../src/main/storage/importFiles'
import { validatePortable } from '../src/main/storage/portable'
import { temporary } from './helpers'

const options={projectId:unassigned,alias:'Local',restore:false,linkLegacy:false,content:contentTypes}

test('portable v2 preserves a folder, speaker labels, assistant openings, long bodies, voice and either speaker’s files',async t=>{
  const {store,filename}=temporary(t)
  const input=filename+'.dir'
  mkdirSync(input)
  const long='A'.repeat(288488)
  const pdf=Buffer.from('%PDF-1.7\nexample')
  writeFileSync(join(input,'paper.pdf'),pdf)
  const attachment={path:'paper.pdf',size:pdf.length,mime:'application/pdf'}
  writeFileSync(join(input,'conversations.json'),JSON.stringify({
    format:'Chatlas Conversations',version:1,provider:'Local test',conversations:[{
      id:'chat',title:'Round trip',project:{id:'group',name:'Archive folder'},archived:true,
      mode:'transcript',messages:[
        {id:'open',role:'assistant',speaker:'Guide',text:'Hello',attachments:[attachment]},
        {id:'more',role:'assistant',text:long},
        {id:'voice',role:'user',text:'Spoken',kind:'transcript'},
        {id:'file',role:'user',attachments:[attachment]}
      ]}]
  }))
  const api=new Archives(store)
  const plan=await api.preview([input],{...options,organization:'folders'})
  assert.equal(api.apply(plan.stamp,true).added,1)
  const chat=store.list().conversations.find(c=>c.title==='Round trip')!
  const opts={projectId:unassigned,chats:[chat.id],materials:true,memory:false}
  const path=filename+'.json'
  await api.save(path,api.planExport(opts).stamp,true)
  const doc=JSON.parse(readFileSync(path,'utf8'))
  assert.equal(doc.version,2)
  assert.throws(()=>validatePortable({...doc,version:1}),{issue:'importFailed'})
  const bad=structuredClone(doc)
  bad.chats[0].messages[0].history.files[0].data='broken'
  assert.throws(()=>validatePortable(bad),{issue:'importFailed'})
  const fresh=temporary(t).store
  const reader=new Archives(fresh)
  const preview=await reader.preview([path],options)
  assert.equal(preview.files,2)
  assert.equal(preview.recovery,0)
  assert.equal(reader.apply(preview.stamp,true).added,1)
  const restored=fresh.list().conversations.find(c=>c.title==='Round trip')!
  assert.equal(restored.importedArchive,1)
  const org=fresh.organizer()
  assert.equal(org.folders[org.chats[restored.id]!.folder!]!.name,'Archive folder')
  const messages=fresh.read(restored.id).messages
  assert.deepEqual(messages.map(m=>m.text),['Hello',long,'Spoken',''])
  assert.deepEqual(messages.map(m=>m.role),['assistant','assistant','user','user'])
  assert.equal(messages[0]!.sourceSpeaker,'Guide')
  assert.equal(messages[0]!.sourceProvider,'Local test')
  assert.equal(messages[2]!.contentKind,'transcripts')
  assert.equal(messages[3]!.contentKind,'attachment')
  for(const m of [messages[0]!,messages[3]!]) {
    const file=fileAccess(fresh.library.db,{id:m.attachments![0]!.id,messageId:m.id,conversationId:restored.id})
    assert.deepEqual(Buffer.concat([...readChunks(fresh.library.db,file)]),pdf)
  }
  assert.equal(fresh.library.db.prepare('SELECT count(*) n FROM import_blobs').get()!.n,1)
  assert.equal(reader.apply((await reader.preview([path],options)).stamp,true).skipped,1)
  const excluded=api.planExport({...opts,materials:false})
  assert.equal(excluded.excluded,2)
  await api.save(path,excluded.stamp,true)
  assert.ok(!readFileSync(path,'utf8').includes(pdf.toString('base64')))
  assert.equal(validatePortable(JSON.parse(readFileSync(path,'utf8'))).chats[0]!.messages[3]!.history!.files[0]!.state,'skipped')
  store.library.db.prepare("UPDATE import_files SET size=134217728 WHERE state='available'").run()
  assert.throws(()=>api.planExport(opts),{issue:'portableSize'})
})
