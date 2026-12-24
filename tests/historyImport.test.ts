import assert from 'node:assert/strict'
import test from 'node:test'
import { writeFileSync } from 'node:fs'
import { unassigned } from '../src/core/library'
import { Archives } from '../src/main/storage/archives'
import { buildContext } from '../src/core/conversations'
import { temporary, request,route } from './helpers'
import { planContext } from '../src/core/contextPlan'
import { compactHistory } from '../src/renderer/src/components/importGroups'
import { protocols } from '../src/main/providers/frontier'
import { Responses } from '../src/main/providers/responses'
import { Ollama } from '../src/main/providers/ollama'

const options = { projectId:unassigned,alias:'Local',linkLegacy:false,restore:false }
function node(parent:string|null,role:string,parts:unknown[],content_type='text') {
  return { parent,message:{author:{role},content:{content_type,parts}} }
}
const long='word '.repeat(57697)+'end'
const history={id:'H',title:'Research',current_node:'tip',mapping:{
  start:node(null,'assistant',['Opening']),
  user:node('start','user',['First question']),
  voice:node('user','user',[{content_type:'audio_transcription',text:'Voice question'}],'multimodal_text'),
  hidden:node('voice','assistant',['SENSITIVE_REASONING'],'thoughts'),
  first:node('hidden','assistant',['First version']),
  blank:node('hidden','assistant',[' ']),
  other:node('blank','assistant',['Other version']),
  final:node('other','assistant',[long]),
  tip:node('final','assistant',['SENSITIVE_SUMMARY'],'reasoning_recap'),
  orphan:node('missing','user',['Lost question']),
  lost:node('orphan','assistant',['Lost answer'])
}}

test('history keeps real speakers, transcripts, long text and alternative branches across internal records',async t=>{
  const {filename,store,reopen}=temporary(t)
  const file=filename+'.json'
  writeFileSync(file,JSON.stringify([history]))
  const api=new Archives(store)
  const preview=await api.preview([file],options)
  assert.equal(preview.fresh,6)
  assert.doesNotMatch(JSON.stringify(preview),/SENSITIVE/)
  const imported=api.apply(preview.stamp,true)
  assert.equal(imported.omitted,2)
  const chat=store.list().conversations.find(c=>c.title==='Research')!
  const saved=reopen()
  const {messages,conversation}=saved.read(chat.id)
  assert.deepEqual(messages.map(m=>m.text.length),[7,14,14,13,13,long.length])
  const by=(text:string)=>messages.find(m=>m.text===text)!
  assert.equal(by('Opening').parentId,null)
  assert.equal(by('Opening').role,'assistant')
  assert.equal(by('Voice question').parentId,by('First question').id)
  for(const answer of ['First version','Other version'])assert.equal(by(answer).parentId,by('Voice question').id)
  assert.equal(conversation.selectedId,by(long).id)
  assert.deepEqual(buildContext(messages,request(chat.id,conversation.selectedId)).history.map(m=>m.id),
    ['Opening','First question','Voice question','Other version',long].map(x=>by(x).id))
  const recovery=new Archives(saved).unsupported(chat.id)
  assert.deepEqual(recovery.map(r=>r.text).sort(),['Lost answer','Lost question'])
  assert.equal(saved.library.db.prepare("SELECT count(*) n FROM search_items WHERE body LIKE 'SENSITIVE%'").get()!.n,0)
})

test('a mismatched source ID or a competing child edge isolates only the disputed replies',async t=>{
  const {store,filename}=temporary(t)
  const file=filename+'.json',api=new Archives(store)
  const mapping={root:{...node(null,'user',['Root']),children:['good','crossed','bad']},
    good:node('root','assistant',['Kept answer']),
    bad:{...node('root','assistant',['Uncertain']),id:'another-key'},
    follow:node('bad','user',['Affected follow-up']),crossed:node('good','user',['Disputed reply'])}
  writeFileSync(file,JSON.stringify([{id:'mixed',current_node:'good',title:'Mixed',mapping}]))
  const review=await api.preview([file],options)
  assert.equal(review.readable,2)
  assert.equal(review.recovery,3)
  assert.equal(api.apply(review.stamp,true).omitted,3)
  const recovered=api.recovery({offset:0,projectId:unassigned})
  assert.deepEqual(recovered.items.map(item=>item.reason).sort(),['Conflicting message identity','Conflicting parent','Unverified parent'])
  const healthy=store.read(recovered.items[0]!.chat!)
  assert.deepEqual(healthy.messages.map(m=>m.text),['Root','Kept answer'])
  assert.equal(healthy.conversation.selectedId,healthy.messages[1]!.id)
})

test('Recovery reaches the final record after 500, scopes parents, and copies a reviewed range with a link',async t=>{
  const {store,filename}=temporary(t)
  const orphan=(i:number)=>['lost'+i,node(i?'lost'+(i-1):'absent','assistant',['Excerpt '+i])]
  const mapping={...Object.fromEntries(Array.from({length:516},(_,i)=>orphan(i))),
    root:node(null,'user',['Healthy']),answer:node('root','assistant',['Valid'])}
  const file=filename+'.json'
  writeFileSync(file,JSON.stringify([{id:'history',current_node:'answer',title:'Collection',mapping}]))
  const api=new Archives(store)
  const before=await api.preview([file],options)
  assert.equal(before.recovery,516)
  assert.equal(before.fresh,2)
  api.apply(before.stamp,true)
  const q={offset:500,projectId:unassigned}
  const page=api.recovery(q)
  assert.equal(page.total,516)
  assert.equal(page.items.length,16)
  const record=page.items.at(-1)!
  assert.equal(record.text,'Excerpt 515')
  assert.equal(record.provider,'ChatGPT')
  assert.equal(record.parent,'lost514')
  assert.equal(record.batch,before.batch)
  assert.equal(api.recovery({...q,offset:0,search:'Excerpt 515'}).total,1)
  assert.equal(api.recovery({...q,offset:0,chat:record.chat,parent:'lost514'}).total,1)
  assert.throws(()=>api.recovery({...q,parent:'lost514'}))
  const saved=store.read(record.chat!)
  assert.deepEqual(buildContext(saved.messages,request(record.chat!,saved.conversation.selectedId)).inputs.map(i=>i.content),
    ['Healthy','Valid','First'])
  const copy=store.graph.transfer({conversationId:record.chat!,source:{id:record.id,revision:0},
    start:0,end:7,confirmed:true,archive:true})
  const excerpt=store.graphState(copy.conversationId).materials.find(c=>c.id===copy.source.id)!
  assert.equal(excerpt.body,'Excerpt')
  assert.equal(excerpt.origin?.source.id,record.id)
  assert.equal(api.recovery(q).total,516)
  assert.equal(store.read(record.chat!).messages.length,2)
  writeFileSync(file,JSON.stringify([{id:'history',mapping:{...mapping,absent:node(null,'user',['Found parent'])}}]))
  const repaired=await api.preview([file],options)
  assert.equal(repaired.recovery,0)
  assert.equal(repaired.fresh,517)
  assert.equal(api.apply(repaired.stamp,true).updated,1)
  assert.equal(api.recovery(q).total,0)
  assert.equal(store.graphState(copy.conversationId).materials.find(c=>c.id===copy.source.id)!.body,'Excerpt')
  assert.equal(store.library.db.prepare("SELECT count(*) n FROM search_items WHERE body='Excerpt 515'").get()!.n,1)
  assert.equal(store.library.db.prepare('SELECT count(*) n FROM dependent_sources WHERE sourceId=?').get(record.id)!.n,0)
})

test('grouping and selecting an earlier message preserve individual history and the request sent to each adapter',async t=>{
  const {store,filename}=temporary(t)
  const mapping={opening:node(null,'assistant',['Hello']),again:node('opening','assistant',['Welcome']),
    first:node('again','user',['One']),second:node('first','user',['Two']),
    hidden:node('second','assistant',['Internal'],'thoughts'),a:node('hidden','assistant',['Answer']),
    b:node('a','assistant',['Detail']),other:node('hidden','assistant',['Alternate'])}
  const file=filename+'.json'
  writeFileSync(file,JSON.stringify([{id:'thread',current_node:'b',title:'Compact',mapping}]))
  const api=new Archives(store)
  api.apply((await api.preview([file],options)).stamp,true)
  const chat=store.list().conversations.find(c=>c.title==='Compact')!
  const {messages}=store.read(chat.id)
  const layout=(expanded:string[]=[],reveal:string[]=[])=>compactHistory(messages,new Set(expanded),new Set(),new Set(reveal))
  const plan=()=>planContext(buildContext(messages,request(chat.id,chat.selectedId)),route).messages
  const raw=plan()
  const compact=layout()
  assert.equal(compact.groups.size,2)
  assert.equal(compact.cards.length,5)
  assert.deepEqual(plan(),raw)
  assert.equal(layout([...compact.groups.keys()]).cards.length,messages.length)
  assert.equal(layout([],[messages[0]!.id]).hidden.has(messages[0]!.id),false)
  assert.deepEqual(plan(),raw)
  const expected=raw.map(({role,content})=>({role,content}))
  assert.deepEqual(expected.map(m=>m.content),['Hello','Welcome','One','Two','Answer','Detail','First'])
  const config={...route,model:'fixture'}
  const signal=new AbortController().signal
  const claude=protocols.claude.payload(config,raw).body as {messages:{role:string;content:string|{text:string}[]}[]}
  assert.deepEqual(claude.messages.flatMap(({role,content})=>typeof content==='string'?[{role,content}]:
    content.map(item=>({role,content:item.text}))),expected)
  const gemini=protocols.gemini.payload(config,raw).body as {contents:{role:string;parts:{text:string}[]}[]}
  assert.deepEqual(gemini.contents.flatMap(({role,parts})=>parts.map(p=>({role:role==='model'?'assistant':role,content:p.text}))),expected)
  assert.deepEqual((protocols.grok.payload(config,raw).body as {input:unknown}).input,expected)
  const responses=new Responses(async(_,init)=>{
    assert.deepEqual(JSON.parse(String(init.body)).input,expected)
    return new Response('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n',
      {headers:{'Content-Type':'text/event-stream'}})
  })
  for(const plan of [false,true])for await(const _ of responses.stream('sample','fixture',raw,signal,plan)) { /* consume */ }
  const ollama=new Ollama(async(_path,body)=>{
    assert.deepEqual((body as {messages:unknown}).messages,expected)
    return (async function*(){yield Buffer.from('{"model":"test:1:local","done":true,"done_reason":"stop"}\n')})()
  })
  for await(const _ of ollama.stream(route,raw,signal)) { /* consume */ }
  assert.deepEqual(store.read(chat.id).messages,messages)
})
