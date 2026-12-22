import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { generateKeyPairSync,randomUUID,type KeyObject } from 'node:crypto'
import { request } from 'node:http'
import { createServer,request as https } from 'node:https'
import { dirname,join,resolve } from 'node:path'
import { writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { generate } from 'selfsigned'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { maxBody,PairedClient,path,type GrantList } from '../src/bridge/remote'
import { versionOf } from '../src/core/agents'
import type { Outcome } from '../src/core/tools'
import { PrivateAccess } from '../src/hub/private'
import { ownerRow } from '../src/main/workspace'
import type { toolFixture } from './tools.test'

const key=()=>generateKeyPairSync('ed25519').privateKey
const encoded=(k:KeyObject)=>k.export({ type:'pkcs8',format:'der' }).toString('base64url')

export async function privateChecks(t:TestContext,f:Awaited<ReturnType<typeof toolFixture>>) {
  const { gateway,projectId,source,grant,store,other,expires,connect,calls,a,id }=f
  const workspace=ownerRow(gateway.db).workspace
  const pair=await generate([{ name:'commonName',value:'Chatlas synthetic localhost' }],{
    keyType:'ec',algorithm:'sha256',extensions:[{ name:'subjectAltName',altNames:[{ type:7,ip:'127.0.0.1' }] }]
  })
  const ca=Buffer.from(pair.cert)
  const trust=join(dirname(f.filename),'fixture.pem')
  writeFileSync(trust,ca)
  let port=0
  // Real TLS, then one exact loopback upstream. No changes to system trust.
  const proxy=createServer({ key:pair.private,cert:pair.cert,minVersion:'TLSv1.2' },(req,res)=>{
    const upstream=request({ hostname:'127.0.0.1',port,method:req.method,path:req.url,
      headers:{ ...req.headers,'tailscale-user-login':'ignored','x-forwarded-for':'ignored' } },reply=>{
      res.writeHead(reply.statusCode!,reply.headers)
      reply.pipe(res)
    })
    upstream.on('error',()=>res.destroy())
    res.on('close',()=>upstream.destroy())
    req.pipe(upstream)
  })
  await new Promise<void>((ok,fail)=>proxy.once('error',fail).listen(0,'127.0.0.1',ok))
  const addr=proxy.address()
  assert.ok(addr && typeof addr!=='string')
  const site='https://127.0.0.1:'+addr.port
  const api=new PrivateAccess(gateway,site)
  t.after(()=>{ api.close();proxy.closeAllConnections();proxy.close() })
  port=await api.listen(0)
  const device=key(),user=key()
  const paired=new PairedClient(site,workspace,device,user,ca)
  const post=(body:string,origin=site)=>new Promise<number>((ok,fail)=>{
    const req=https(site+path,{ ca,method:'POST',headers:{ 'content-length':Buffer.byteLength(body),
      origin,'content-type':'application/json' } },res=>{ res.resume();ok(res.statusCode!) })
    req.on('error',fail)
    req.end(body)
  })
  const search='chatlas_search_memory',read='chatlas_read_source',branch='chatlas_read_branch'
  const scope={ client:'Review editor',device:'Test device',deviceTools:[read,branch,search],clientTools:[search,read,branch],
    projectId,expires:expires+1000 }
  const claim={ op:'pair' as const,device:scope.device,client:scope.client }
  await assert.rejects(new PairedClient(site,workspace,device,user).attach(),(err:NodeJS.ErrnoException)=>
    err.code==='DEPTH_ZERO_SELF_SIGNED_CERT' || err.code==='UNABLE_TO_VERIFY_LEAF_SIGNATURE')
  assert.throws(()=>new PairedClient(site.replace('https','http'),workspace,device,user,ca))
  await assert.rejects(paired.attach())
  assert.equal(await post(paired.packet({ op:'attach' }),'https://not-authorized.invalid'),403)
  assert.equal(await post('a'.repeat(maxBody+1)),413)
  const expiring=new PrivateAccess(gateway,site,10)
  const primary=port
  port=await expiring.listen(0)
  const expired=expiring.invite(scope)
  await delay(20)
  await assert.rejects(paired.send({ ...claim,secret:expired.secret }))
  expiring.close()
  port=primary
  const offer=api.invite(scope)
  const submission={ ...claim,secret:offer.secret }
  const requested=await paired.send<{ id:string;fingerprint:string }>(submission)
  await assert.rejects(paired.send(submission))
  await assert.rejects(paired.attach())
  assert.deepEqual(api.pending().map(p=>p.fingerprint),[requested.fingerprint])
  const subject=api.confirm(requested.id,requested.fingerprint)
  assert.throws(()=>api.confirm(requested.id,requested.fingerprint))
  await assert.rejects(new PairedClient(site,workspace,key(),user,ca).attach())
  await assert.rejects(new PairedClient(site,randomUUID(),device,user,ca).attach())
  const packet=paired.packet({ op:'attach' })
  assert.equal(await post(packet),200)
  assert.equal(await post(packet),403)
  assert.deepEqual((await paired.attach()).tools,[])
  await assert.rejects(grant(search,subject,[source],other))
  const searchGrant=await grant(search,subject,[source])
  await grant(read,subject,[source])
  await grant(branch,subject,[])
  await gateway.admin({ op:'share',subject,projectId,conversationId:id,path:[a.promptId,a.answerId],expires,confirmed:true })
  const snapshot=gateway.rows('share').find(row=>row.subject===subject)!.id
  await connect()
  await grant('record',subject)
  const ready=await paired.attach()
  assert.deepEqual(ready.tools.map(tool=>tool.name),[search,read,branch])
  const command=(access:GrantList,name:string,args:Record<string,unknown>,operation=randomUUID())=>
    paired.send<Outcome>({ op:'command',session:access.session,revision:access.revision,input:{ op:'call',name,args,operation } })
  await assert.rejects(command(ready,'record',{ shelf:'orchard',text:'forbidden' }))
  await assert.rejects(paired.events(ready,'record',0))
  await assert.rejects(command(ready,search,{ query:'FIELD',projectId:other }))
  const operation=randomUUID()
  const allowed=await command(ready,search,{ query:'FIELD' },operation)
  assert.match(allowed.text!,/FIELD approved/)
  assert.doesNotMatch(allowed.text!,/sibling|other project/)
  assert.deepEqual(await command(ready,search,{ query:'FIELD' },operation),allowed)
  await assert.rejects(command(ready,search,{ query:'other' },operation))
  const notices=await paired.events(ready,search,0)
  assert.ok(notices.items.some(entry=>entry.id===allowed.id && entry.status==='success'))
  assert.doesNotMatch(JSON.stringify(notices),/FIELD|other project/)
  assert.equal(calls().length,0)
  const mcp=new Client({ name:'controlled-https',version:'1' },{ logger:{} })
  const transport=new StdioClientTransport({ command:process.execPath,args:['--import','tsx',resolve('src/bridge/index.ts')],
    env:{ CHATLAS_HUB_ORIGIN:site,CHATLAS_WORKSPACE_ID:workspace,NODE_EXTRA_CA_CERTS:trust,
      CHATLAS_DEVICE_KEY:encoded(device),CHATLAS_CLIENT_KEY:encoded(user) } })
  try {
    await mcp.connect(transport)
    assert.deepEqual((await mcp.listTools()).tools.map(tool=>tool.name),[search,read,branch])
    const shared=await mcp.callTool({ name:branch,arguments:{ snapshot } })
    assert.match(JSON.stringify(shared),/FIELD approved/)
    assert.doesNotMatch(JSON.stringify(shared),/sibling|other project/)
    const wait=assert.rejects(paired.events(ready,search,notices.after))
    await delay(120)
    const start=Date.now()
    await gateway.admin({ op:'revoke',kind:'grant',id:searchGrant.id })
    await wait
    assert.ok(Date.now()-start<2000)
    await assert.rejects(command(ready,search,{ query:'FIELD' },operation))
    assert.equal((await mcp.callTool({ name:search,arguments:{ query:'FIELD' } })).isError,true)
    await gateway.admin({ op:'revoke',kind:'client',id:subject })
    await assert.rejects(mcp.listTools())
  } finally { await mcp.close() }
  const agent=versionOf(store.definitions.change({ op:'save',data:{ kind:'agent',name:'Reviewer',expertise:'Controlled',
    memory:'project',tools:[read,branch] } }))
  const narrowed={ ...scope,clientTools:[search,read,branch],deviceTools:[search,read],agent }
  const second=new PairedClient(site,workspace,device,key(),ca)
  const next=await second.send<typeof requested>({ ...claim,secret:api.invite(narrowed).secret })
  const limited=api.confirm(next.id,next.fingerprint)
  for (const name of [search,branch,read]) await grant(name,limited,name===branch?[]:[source])
  assert.deepEqual((await second.attach()).tools.map(row=>row.name),[read])
  assert.equal(calls().length,0)
  let status=0
  for (let i=0;i<105 && status!==429;i++) status=await post(paired.packet({ op:'attach' }))
  assert.equal(status,429)
}
