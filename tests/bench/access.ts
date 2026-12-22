import assert from 'node:assert/strict'
import { generateKeyPairSync,randomUUID } from 'node:crypto'
import test from 'node:test'
import { publicId } from '../../src/bridge/local'
import { Connections,type Provider } from '../../src/core/connections'
import { cite } from '../../src/core/library'
import { Turns } from '../../src/core/turns'
import { ToolGateway } from '../../src/main/tools/gateway'
import { pending,request,route,temporary } from '../helpers'
import { Samples } from './samples'

test('policy cost and marker isolation across correction, scoped lookup and revocation',async t=>{
  const data=new Samples('access')
  const {store,id}=temporary(t)
  const lib=store.library
  const projectId=lib.change({op:'create',name:'Orchard'})
  const other=lib.change({op:'create',name:'Harbor'})
  lib.change({op:'move',projectId,chats:[id]})
  lib.change({op:'settings',projectId,recall:true,personal:false})
  const add=(chat:string,text:string)=>{
    const a=pending(chat)
    store.commit({attempt:a,selectionAtStart:null,newPrompt:{parentId:null,text:'FIELD inquiry'}})
    store.save({...a,status:'completed',text})
    return a.answerId
  }
  const permitted=add(id,'FIELD approved')
  const source=cite(id,permitted,'message','FIELD approved')
  add(id,'FIELD SIBLING_ONLY')
  for(let i=0;i<20;i++) add(store.create(other),'FIELD HARBOR_PRIVATE '+i)
  const archive=store.create(projectId)
  add(archive,'FIELD ERASED')
  const decision={conversationId:id,kind:'decision' as const,scope:'project' as const,sources:[source],accepted:true}
  const note=lib.memory({...decision,op:'remember',text:'FIELD RETIRED'})!
  const active=store.create(projectId)
  const gateway=new ToolGateway(store)
  const events:unknown[]=[]
  let sent='',count=0
  const provider:Provider={models:async()=>[route.model],inspect:async()=>route,
    async *stream(_,messages) {
      sent=JSON.stringify(messages)
      count++
      yield {kind:'text',text:'Received'}
      yield {kind:'end',status:'completed'}
    }}
  const turns=new Turns(store,new Connections(store,provider),change=>events.push(change))
  const clean=(value:unknown)=>assert.doesNotMatch(JSON.stringify(value),/RETIRED|ERASED|HARBOR_PRIVATE|SIBLING_ONLY/)
  try {
    const prompt=request(active,null,'FIELD inquiry')
    const stale=await turns.preview(prompt)
    const now=data.timed('correct',()=>lib.memory({...decision,op:'correct',id:note.id,revision:1,text:'FIELD CURRENT'}))!
    await assert.rejects(turns.start({...prompt,stamp:stale.stamp,operationId:randomUUID()}))
    data.timed('delete',()=>lib.remove(archive,lib.previewRemoval(archive).stamp,true))
    data.timed('index',()=>lib.rebuild())
    const subjectKey=publicId(generateKeyPairSync('ed25519').privateKey)
    const expires=Date.now()+300000
    await gateway.admin({op:'policy',projectId,enabled:true})
    await gateway.admin({op:'pair',name:'Reader',publicKey:subjectKey,projectId,expires:expires+10000,confirmed:true})
    const caller=gateway.paired(subjectKey)
    const name='chatlas_search_memory'
    const revision=gateway.bindings().find(row=>row.name===name)!.revision
    await gateway.admin({op:'grant',projectId,subject:caller.subject,expires,binding:name,revision,permission:'read',sources:[source]})
    let operation=randomUUID()
    for(let i=0;i<30;i++) {
      operation=randomUUID()
      const reader=gateway.paired(subjectKey)
      const read=await data.during('lookup',()=>gateway.invoke(reader,{name,operation,args:{query:'FIELD'}}))
      assert.ok(read.text?.includes('approved'))
      clean(read)
      const preview=await data.during('recallPreview',()=>turns.preview(prompt))
      clean(preview)
      assert.equal(preview.messages.filter(m=>m.content.includes('CURRENT')).length,1)
      turns.decline(preview.stamp)
    }
    const preview=await turns.preview(prompt)
    await turns.start({...prompt,stamp:preview.stamp,operationId:randomUUID()})
    await t.waitFor(()=>assert.ok(!store.hasOpen(active)))
    assert.equal(count,1)
    clean(sent)
    clean(events)
    assert.match(sent,/CURRENT/)
    await data.during('revoke',()=>gateway.admin({op:'revoke',kind:'client',id:caller.subject}))
    await assert.rejects(gateway.invoke(caller,{name,operation,args:{query:'FIELD'}}))
    assert.throws(()=>gateway.paired(subjectKey))
    lib.memory({op:'forget',id:now.id,revision:now.revision,conversationId:id})
    lib.rebuild()
    const result=await turns.preview(prompt)
    clean(result.messages)
    assert.doesNotMatch(JSON.stringify(result.messages),/CURRENT/)
    for(const query of ['CURRENT','HARBOR_PRIVATE','RETIRED','ERASED']) assert.equal(lib.search({query,projectId}).matches.length,0)
    data.add('unauthorizedMarkers',0)
    data.finish()
  } finally {turns.shutdown();gateway.close()}
})
