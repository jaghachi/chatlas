import { generateKeyPairSync,randomUUID,type KeyObject } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join,resolve } from 'node:path'
import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { publicId,localRequest } from '../../src/bridge/local'
import { cite,type Citation } from '../../src/core/library'
import { button } from '../harness'
import { request } from '../helpers'
import { fixture } from './fixture'
import { call } from './source'
import { fit,type Branches,type LocalService } from './branches'

export function isolate(value:unknown) {
  for (const key of ['otherProject','siblingOnly','revoked','credential'] as const) {
    assert.ok(!JSON.stringify(value).includes(fixture.markers[key]),'Unexpected marker · '+key)
  }
}

export async function memory(t:TestContext,s:Branches,service:LocalService) {
  const {session:{page,db,app},sample:{root},id,orchard:projectId,harbor}=s
  const n=service.requests.length
  const file=(i:number)=>{
    const file=join(root,'conversations-'+i+'.json')
    const item=(role:string,parent:string|null,text:string)=>({parent,message:{author:{role},content:{parts:[text]}}})
    const common={q:item('user',null,'Shared seed'),a:item('assistant','q','Shared result')}
    writeFileSync(file,JSON.stringify([{id:'same',title:'Overlapping export',mapping:i===1?common:
      {...common,b:item('assistant','q','Alternative export')}}]))
    return file
  }
  const files=[file(1),file(2)]
  for(const [i,path] of [...files,...files].entries()) {
    await app.evaluate(({dialog},path)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]})},path)
    const plan=(await call(page,'importChats',{projectId,alias:'Orchard',linkLegacy:false,restore:false}))!
    assert.equal(plan.fresh,[2,1,0,0][i])
    assert.equal(plan.duplicate,[0,2,2,3][i])
    const result=await call(page,'applyImport',{stamp:plan.stamp,confirmed:true})
    assert.equal(result.omitted,0)
    assert.ok(result.done)
  }
  assert.equal(db.prepare('SELECT count(*) n FROM imported_nodes').get()!.n,3)
  assert.equal(db.prepare('SELECT count(DISTINCT conversationId) n FROM imported_nodes').get()!.n,1)
  const notes=await call(page,'projectChat',projectId)
  const harborChat=await call(page,'projectChat',harbor)
  const remember=async(conversationId:string,text:string)=>(await call(page,'memory',{
    op:'remember',kind:'decision',scope:'project',conversationId,text,accepted:true,sources:[]
  }))!
  const privateNote=await remember(harborChat,'Offline field notes local backup '+fixture.markers.otherProject)
  const decision=await remember(notes,'Offline field notes local backup '+fixture.markers.projectDecision)
  const retired=await remember(notes,'Offline field notes local backup '+fixture.markers.revoked)
  await call(page,'memory',{op:'forget',conversationId:notes,id:retired.id,revision:retired.revision})
  await call(page,'project',{op:'settings',projectId,recall:true,personal:false})
  await call(page,'rebuild',undefined)
  for(const query of [fixture.markers.revoked,fixture.markers.otherProject]) {
    assert.equal((await call(page,'search',{projectId,query})).matches.length,0)
  }
  await call(page,'open',id)
  const plan=await call(page,'preview',request(id,s.u2,'','answer'))
  assert.equal(plan.messages.filter(m=>m.content.includes(fixture.markers.projectDecision)).length,1)
  assert.equal(plan.recall?.included.filter(m=>m.source.id===decision.id).length,1)
  isolate(plan)
  await call(page,'decline',plan.stamp)
  await page.reload()
  await page.getByRole('meter').waitFor()
  await fit(page)
  assert.equal(service.requests.length,n)
  t.diagnostic('E2E-02 · overlapping archives, corrected scope, retired evidence and rebuild')
  return {notes,decision,privateNote,retired,harborChat}
}
export type Notes=Awaited<ReturnType<typeof memory>>

export async function shim(ownerFile:string,key:KeyObject) {
  const client=new Client({name:'exercise',version:'1'},{logger:{}})
  const transport=new StdioClientTransport({command:process.execPath,args:['--import','tsx',resolve('src/bridge/index.ts')],
    env:{CHATLAS_OWNER_FILE:ownerFile,CHATLAS_CLIENT_KEY:key.export({type:'pkcs8',format:'der'}).toString('base64url')}})
  try {await client.connect(transport);return client}
  catch(error) {await client.close();throw error}
}
export async function pair(s:Branches,name:string,permissions:Record<string,Citation[]>) {
  const {session:{page},orchard:projectId}=s
  const state=()=>call(page,'toolState',{projectId})
  const key=generateKeyPairSync('ed25519').privateKey
  const publicKey=publicId(key)
  const expires=Date.now()+1800000
  await call(page,'toolAdmin',{op:'policy',projectId,enabled:true})
  await call(page,'toolAdmin',{op:'pair',name,publicKey,projectId,expires:expires+10000,confirmed:true})
  const tools=await state()
  const subject=tools.clients.find(c=>c.publicKey===publicKey)!.id
  for(const [binding,sources] of Object.entries(permissions)) {
    const revision=tools.bindings.find(b=>b.name===binding)!.revision
    await call(page,'toolAdmin',{op:'grant',projectId,subject,expires,binding,revision,permission:'read',sources})
  }
  return {subject,expires,key,ownerFile:tools.ownerFile!}
}

export async function sharing(t:TestContext,s:Branches,notes:Notes) {
  const {session:{page},id,orchard:projectId}=s
  const path=[s.u1,s.a1,s.u2]
  const sources=path.map(id=>cite(s.id,id,'message',s.messages.find(m=>m.id===id)!.text))
  const {key,subject,expires,ownerFile}=await pair(s,'Read only',{chatlas_read_branch:[],chatlas_read_source:sources})
  await call(page,'toolAdmin',{op:'share',projectId,conversationId:id,path,subject,expires,confirmed:true})
  const snapshot=(await call(page,'toolState',{projectId})).shares.find(r=>r.subject===subject)!.id
  const client=await shim(ownerFile,key)
  try {
    const name='chatlas_read_branch'
    const read=()=>client.callTool({name,arguments:{snapshot}})
    assert.deepEqual((await client.listTools()).tools.map(t=>t.name).sort(),[name,'chatlas_read_source'])
    const op={op:'call',name,operation:randomUUID(),args:{snapshot}}
    const prior=await localRequest(ownerFile,key,op)
    await button(page,'Select message 5').click()
    const result=await read()
    assert.ok(!result.isError)
    assert.ok(JSON.stringify(result).includes(s.chosen))
    isolate(result)
    assert.deepEqual(await localRequest(ownerFile,key,op),prior)
    for (const [id,revision] of [[notes.privateNote.id,1],[s.a2,0]] as const) {
      const denied=await client.callTool({name:'chatlas_read_source',arguments:{id,revision}})
      assert.ok(denied.isError)
      isolate(denied)
    }
    await call(page,'toolAdmin',{op:'revoke',kind:'share',id:snapshot})
    assert.ok((await read()).isError)
    await assert.rejects(localRequest(ownerFile,key,op))
    const reconnected=await shim(ownerFile,key)
    try {assert.ok((await reconnected.callTool({name,arguments:{snapshot}})).isError)}
    finally {await reconnected.close()}
    await call(page,'toolAdmin',{op:'revoke',kind:'client',id:subject})
    await assert.rejects(client.listTools())
    await assert.rejects(localRequest(ownerFile,key,op))
    await fit(page)
    await button(page,'Select message 2').click()
  } finally {await client.close()}
  await fit(page)
  t.diagnostic('E2E-03 · signed shim, fixed path, denied IDs and revoked cached operation')
  return {subject,snapshot}
}
