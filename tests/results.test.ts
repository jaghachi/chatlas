import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Connections } from '../src/core/connections'
import { Turns } from '../src/core/turns'
import { ResultBuffer,decode } from '../src/core/resultBuffer'
import { citation,offsetSources,webLink,type ResultPart } from '../src/core/results'
import { resultResource } from '../src/main/storage/results'
import { Archives } from '../src/main/storage/archives'
import { unassigned } from '../src/core/library'
import { validate } from '../src/main/ipc/validate'
import { request,route,temporary } from './helpers'
import { nativeResult } from '../src/main/runtime/results'
import { applyChange } from '../src/renderer/src/workspace'
import type { Change } from '../src/core/contracts'

const data='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg=='
const image=nativeResult({type:'imageGeneration',status:'completed',result:data})!
const link=citation('https://example.org/report','Report',0,4)!
test('Validated source ranges use the streamed answer offset, discard unsafe links and de-duplicate events',()=>{
  const results=new ResultBuffer()
  const sources=offsetSources([link],3)
  results.push({sources:[...sources,...sources,{...link,url:'file:///C:/hidden'},{...link,start:0,end:1}]})
  results.push({sources,usage:{input:15,output:7}})
  const meta=results.finish('🌱 text')!
  assert.deepEqual(meta.sources,[{...link,start:3,end:7},{url:link.url,title:link.title}])
  for(const v of ['javascript:alert(1)','data:text/html,a','file:///source','http://x@example.org','https://x\\@example.org',
    'https://example.org/ bad'])assert.equal(webLink(v),undefined)
  assert.throws(()=>decode('PHNjcmlwdD4=','image/jpeg'))
  assert.throws(()=>validate('resultResource',{op:'source',url:'https://example.org'}))
})

test('Signed provider URLs use their earliest expiry and stay temporary when a lifetime is unknown',()=>{
  const expires=Date.UTC(2026,10,1,0,2,0)
  const signed=citation('https://assets.example.net/key?X-Amz-Date=20261101T000000Z&X-Amz-Expires=120&X-Amz-Signature=123')!
  assert.equal(signed.expires,expires)
  assert.equal(signed.temporary,true)
  assert.equal(citation('https://assets.example.net/file?sig=abc&se=2026-11-01T00%3A02%3A00Z')?.expires,expires)
  assert.equal(citation('https://assets.example.net/file?signature=abc&Expires='+expires/1000)?.expires,expires)
  assert.equal(citation('https://assets.example.net/file?token=abc')?.temporary,true)
  assert.equal(citation('https://assets.example.net/file?q=a')?.temporary,undefined)
  const buffer=new ResultBuffer()
  buffer.push({sources:[{...signed,expires:12}]})
  assert.equal(buffer.finish('')!.sources[0]?.expires,12)
})

test('File-only answers survive renderer update, restart, plaintext opt-in, ID remapping and deletion without replay',async t=>{
  const env=temporary(t)
  let {store}=env
  const {id,filename}=env
  const projectId=store.library.change({op:'create',name:'Research'})
  store.library.change({op:'move',chats:[id],projectId})
  let runs=0
  const signed=citation('https://example.org/temp?signature=abc','Signed')!
  const item:ResultPart={...image,sources:[link,{...link,url:'https://example.org/temp?signature=expired',temporary:true,expires:1},signed],
    activity:['Image generation · Finished'],attribution:['File source · sk-syntheticsecret']}
  const changes:Change[]=[]
  const turns=new Turns(store,new Connections(store,{async inspect(){return route},async models(){return [route.model]},
    async *stream(){runs++;yield {kind:'text',text:'',result:item};yield {kind:'end',status:'completed',result:item}}}),
    change=>changes.push(change))
  const body=request(id)
  const preview=await turns.preview(body)
  const answer=await turns.start({...body,operationId:randomUUID(),stamp:preview.stamp})
  await t.waitFor(()=>assert.equal(turns.busy,false))
  turns.shutdown()
  const last=changes.at(-1)!
  assert.equal(last.status,'completed')
  assert.equal(last.results?.files.length,1)
  assert.doesNotMatch(JSON.stringify(last),/iVBOR|fileBytes/)
  assert.match(last.text,/contents omitted/)
  const live=store.read(id)
  live.messages[1]!.status='pending'
  assert.deepEqual(applyChange({...live,live:null,sequence:0},last).messages[1]?.results,last.results)
  const target={op:'source' as const,answerId:answer.answerId,conversationId:id,index:2}
  assert.equal(resultResource(store.library.db,target,store.displaySources(answer.answerId)).url,signed.url)
  assert.doesNotMatch(JSON.stringify(store.read(id)),/signature=/)
  const view=store.read(id)
  store.displayAnswers(id,view)
  assert.equal(view.messages[1]?.results?.sources[2]?.url,signed.url)
  store=env.reopen()
  assert.throws(()=>resultResource(store.library.db,target,store.displaySources(answer.answerId)))
  const file=store.read(id).messages[1]!.results!.files[0]!
  const action={id:file.id,answerId:answer.answerId,conversationId:id,op:'image' as const}
  assert.equal(resultResource(store.library.db,action).bytes!.toString('base64'),data)
  assert.throws(()=>resultResource(store.library.db,{...action,answerId:randomUUID()}))
  assert.throws(()=>resultResource(store.library.db,{op:'source',answerId:answer.answerId,conversationId:id,index:1}))
  assert.equal(resultResource(store.library.db,{op:'source',answerId:answer.answerId,conversationId:id,index:0}).url,link.url)
  const writer=new Archives(store)
  const options={projectId,chats:[id],materials:true,memory:false}
  const out=filename+'.json'
  const hidden=writer.planExport({...options,materials:false})
  await writer.save(filename+'-meta.json',hidden.stamp,true)
  assert.doesNotMatch(readFileSync(filename+'-meta.json','utf8'),/iVBOR|signature=abc/)
  const plan=writer.planExport(options)
  await writer.save(out,plan.stamp,true)
  assert.doesNotMatch(readFileSync(out,'utf8'),/signature=|sk-syntheticsecret/)
  const fresh=temporary(t)
  const reader=new Archives(fresh.store)
  const imported=await reader.preview([out],{projectId:unassigned,alias:'Copy',linkLegacy:false,restore:false})
  reader.apply(imported.stamp,true)
  const chat=fresh.store.list().conversations.find(c=>c.id!==fresh.id)!
  const restored=fresh.store.read(chat.id).messages[1]!
  const attachment=restored.results!.files[0]!
  assert.notEqual(attachment.id,file.id)
  assert.equal(resultResource(fresh.store.library.db,{...action,id:attachment.id,answerId:restored.id,
    conversationId:chat.id}).bytes!.toString('base64'),data)
  store.library.remove(id,store.library.previewRemoval(id).stamp,true)
  assert.throws(()=>resultResource(store.library.db,action))
  assert.equal(store.library.db.prepare('SELECT count(*) AS n FROM answer_files').get()!.n,0)
  assert.equal(runs,1)
})

test('Google grounding stays in the desktop display and leaves model context, export and deleted chats clean',async t=>{
  const env=temporary(t)
  let {store}=env
  const {id,filename}=env
  const projectId=store.library.change({op:'create',name:'Private'})
  store.library.change({op:'move',chats:[id],projectId})
  const answer='Only the submitting reader sees this'
  const turns=new Turns(store,new Connections(store,{async inspect(){return route},async models(){return [route.model]},
    async *stream(){
      yield {kind:'text',text:answer}
      yield {kind:'end',status:'completed',result:{grounded:true,sources:[link],attribution:['Google Search']}}
    }}),()=>{})
  const body=request(id)
  const stamp=(await turns.preview(body)).stamp
  const ref=await turns.start({...body,operationId:randomUUID(),stamp})
  await t.waitFor(()=>assert.equal(turns.busy,false))
  const archive=store.read(id)
  assert.doesNotMatch(JSON.stringify(archive),/submitting reader|example.org/)
  store.displayAnswers(id,archive)
  assert.equal(archive.messages.at(-1)?.text,answer)
  assert.equal(archive.messages.at(-1)?.results?.sources[0]?.url,link.url)
  const action={op:'source' as const,conversationId:id,answerId:ref.answerId,index:0}
  assert.equal(resultResource(store.library.db,action,store.displaySources(ref.answerId)).url,link.url)
  assert.doesNotMatch(JSON.stringify((await turns.preview(request(id,ref.answerId))).messages),/submitting reader|example.org/)
  const writer=new Archives(store)
  const options={projectId,chats:[id],materials:true,memory:false}
  await writer.save(filename+'.json',writer.planExport(options).stamp,true)
  assert.doesNotMatch(readFileSync(filename+'.json','utf8'),/submitting reader|example.org/)
  turns.shutdown()
  store=env.reopen()
  const opened=store.read(id)
  store.displayAnswers(id,opened)
  assert.equal(opened.messages.at(-1)?.text,answer)
  assert.deepEqual(opened.messages.at(-1)?.results?.sources,[])
  assert.throws(()=>resultResource(store.library.db,action,store.displaySources(ref.answerId)))
  store.library.remove(id,store.library.previewRemoval(id).stamp,true)
  assert.equal(store.library.db.prepare('SELECT count(*) AS n FROM display_answers').get()!.n,0)
})
