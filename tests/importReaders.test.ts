import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync,writeFileSync } from 'node:fs'
import Ajv from 'ajv'
import { universal as template } from '../src/core/universal'
import { Archives } from '../src/main/storage/archives'
import { unassigned } from '../src/core/library'
import { temporary } from './helpers'
import type { ImportMapping } from '../src/core/archives'

const options={projectId:unassigned,alias:'Account A',restore:false,linkLegacy:false}
const question={id:'one',sender:'Human',text:'Question',time:100}
const reply={id:'two',sender:'Bot',text:'Reply',time:101}
const messages=[reply,question]
const doc={threads:[{id:'chat',title:'Example',entries:messages}]}
test('published JSON templates validate against the schema and go through the same preview as external data',async t=>{
  const {store}=temporary(t)
  const api=new Archives(store)
  const directory='docs/chatlas/imports/'
  const load=(name:string)=>JSON.parse(readFileSync(directory+name+'.json','utf8'))
  const validate=new Ajv({strict:true,strictRequired:false}).compile(load('chatlas-conversations-v1.schema'))
  for(const name of ['transcript','tree']) {
    const original:Record<string,unknown>=load(name)
    assert.ok(validate(original),JSON.stringify(validate.errors))
    const item=template.parse(original).conversations[0]!
    const plan=await api.preview([directory+name+'.json'],{...options,organization:'folders'})
    assert.equal(plan.readable,item.messages.length)
    assert.equal(plan.provider,'Example notebook')
    assert.equal(api.apply(plan.stamp,true).added,1)
    for(const incorrect of [{settings:{}},{version:2},{conversations:[{...item,mode:name==='tree'?'transcript':'tree'}]},
      {conversations:[{...item,messages:[{...item.messages[0],attachments:[{path:'../secret'}]}]}]}]) {
      const invalid:Record<string,unknown>={...original,...incorrect}
      assert.equal(validate(invalid),false)
      assert.equal(template.safeParse(invalid).success,false)
    }
  }
  assert.equal(store.library.db.prepare("SELECT count(*) n FROM import_history WHERE kind='transcripts'").get()!.n,1)
})
const universal={format:'Chatlas Conversations',version:1,provider:'Example source',
  conversations:[{id:'chat',title:'Example',mode:'transcript',messages:[
    {id:'one',role:'user',text:'Question',speaker:'Human',at:100},
    {id:'two',role:'assistant',text:'Reply',speaker:'Bot',at:101}
  ]}]}
test('guided import checks order and speakers, persists rules alone and deduplicates equivalent universal data',async t=>{
  const {store,filename}=temporary(t)
  const file=filename+'.json'
  writeFileSync(file,JSON.stringify(doc))
  const api=new Archives(store)
  const guide=await api.preview([file],options)
  assert.equal(guide.ready,false)
  assert.ok(guide.mapping)
  assert.throws(()=>api.apply(guide.stamp,true),{issue:'staleImport'})
  const mapping:ImportMapping={...guide.mapping.suggested,provider:'Example source',save:true}
  const order=await api.revise(guide.stamp,{...options,mapping})
  assert.match(order.mapping!.problems.join(' '),/Dates disagree/)
  const corrected={...mapping,order:'reverse' as const,confirmOrder:true}
  const invalid=await api.revise(order.stamp,{...options,mapping:{...corrected,user:'Bot,Human'}})
  assert.equal(invalid.ready,false)
  assert.match(invalid.mapping!.problems.join(' '),/single role/)
  const preview=await api.revise(invalid.stamp,{...options,mapping:corrected})
  assert.ok(preview.ready)
  assert.equal(preview.fresh,2)
  assert.equal(preview.provider,'Example source')
  assert.equal(store.library.db.prepare('SELECT 1 FROM import_mappings').get(),undefined)
  api.apply(preview.stamp,true)
  const saved=String(store.library.db.prepare('SELECT data FROM import_mappings').get()!.data)
  assert.doesNotMatch(saved,/Question|Reply/)
  assert.equal(JSON.parse(saved).confirmOrder,false)
  const chat=store.list().conversations.find(c=>c.title==='Example')!
  const rows=store.read(chat.id).messages
  assert.deepEqual(rows.map(m=>[m.role,m.text,m.sourceSpeaker,m.sourceProvider]),[
    ['user','Question','Human','Example source'],['assistant','Reply','Bot','Example source']
  ])
  assert.equal(rows[1]!.parentId,rows[0]!.id)
  assert.equal(rows[1]!.generation?.provider,'archive')
  assert.equal((await api.preview([file],options)).mapping?.saved,true)
  writeFileSync(file,JSON.stringify({threads:[{...doc.threads[0],entries:[{from:'Unknown',newText:'Different'}]}]}))
  assert.equal((await api.preview([file],options)).mapping?.saved,false)
  writeFileSync(file,JSON.stringify(universal))
  const same=await api.preview([file],options)
  assert.equal(same.duplicate,2)
  assert.equal(same.fresh,0)
  api.apply(same.stamp,true)
  await store.library.rebuildOnline()
  const result=store.library.search({query:'Reply',author:'Bot',projectId:unassigned})
  assert.equal(result.matches[0]!.provider,'Example source')
  const separate=await api.preview([file],{...options,alias:'Account B'})
  assert.equal(separate.fresh,2)
  api.cancel()
})

test('unknown flat transcript needs explicit order and warns when it lacks stable IDs',async t=>{
  const {store,filename}=temporary(t)
  const file=filename+'.json'
  const api=new Archives(store)
  writeFileSync(file,JSON.stringify(Array.from({length:80},(_,i)=>({role:i%2?'Bot':'Human',body:'Row '+i}))))
  const guide=await api.preview([file],options)
  const mapping={...guide.mapping!.suggested,provider:'Local log'}
  assert.equal(mapping.messages,'')
  const review=await api.revise(guide.stamp,{...options,mapping})
  assert.equal(review.ready,false)
  const ok=await api.revise(review.stamp,{...options,mapping:{...mapping,confirmOrder:true}})
  assert.equal(ok.fresh,80)
  assert.equal(ok.conversations,1)
  assert.match(ok.warnings.join(' '),/Missing IDs/)
  assert.equal(api.apply(ok.stamp,true).added,1)
})

test('universal validates versions and keys and links branches even when listed out of order',async t=>{
  const {store,filename}=temporary(t)
  const api=new Archives(store)
  const file=filename+'.json'
  const scan=(data:unknown)=>{
    writeFileSync(file,JSON.stringify(data))
    return api.preview([file],options)
  }
  const item=universal.conversations[0]!
  for(const invalid of [{...universal,version:2},{...universal,settings:{apiKey:'PRIVATE'}},
    {...universal,conversations:[item,item]},{...universal,conversations:[{...item,mode:'tree'}]},
    {...universal,conversations:[{...item,selected:'absent'}]},
    {...universal,conversations:[{...item,messages:[item.messages[0],item.messages[0]]}]}]) {
    const bad=await scan(invalid)
    assert.equal(bad.ready,false)
    assert.ok(bad.problems?.length)
    assert.doesNotMatch(JSON.stringify(bad),/PRIVATE/)
    assert.throws(()=>api.apply(bad.stamp,true),{issue:'staleImport'})
  }
  const [a,b]=item.messages
  const healthy=await scan({...universal,conversations:[{...item,mode:'tree',selected:'two',messages:[
    {...b,parent:'one'},{...b,parent:'one',id:'three',text:'Alternative'},{...a,parent:null}]}]})
  assert.equal(healthy.fresh,3)
  api.apply(healthy.stamp,true)
  const chat=store.list().conversations.find(c=>c.title==='Example')!
  const result=store.read(chat.id)
  const [root,first,second]=result.messages
  assert.equal(first!.parentId,root!.id)
  assert.equal(second!.parentId,root!.id)
  assert.equal(result.conversation.selectedId,first!.id)
})

test('competing message lists require a format choice, unrelated JSON never silently becomes a ChatGPT chat',async t=>{
  const {store,filename}=temporary(t)
  const file=filename+'.json'
  const api=new Archives(store)
  writeFileSync(file,JSON.stringify([{id:'chat',messages,mapping:{a:{parent:null,message:{author:{role:'user'},content:{parts:['Q']}}}}}]))
  const plan=await api.preview([file],options)
  assert.equal(plan.readerChoice,true)
  assert.equal(plan.ready,false)
  const custom=await api.revise(plan.stamp,{...options,reader:'mapping'})
  assert.equal(custom.mapping?.suggested.messages,'messages')
  const chosen=await api.revise(custom.stamp,{...options,reader:'chatgpt'})
  assert.equal(chosen.fresh,1)
  assert.equal(chosen.provider,'ChatGPT')
  writeFileSync(file,JSON.stringify({preferences:{theme:'blue'}}))
  const unknown=await api.preview([file],options)
  assert.equal(unknown.ready,false)
  assert.equal(unknown.provider,'Unrecognized JSON')
  api.cancel()
})
