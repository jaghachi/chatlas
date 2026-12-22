import { createPublicKey,randomBytes,randomUUID,verify } from 'node:crypto'
import { createServer,type IncomingMessage,type ServerResponse } from 'node:http'
import { z } from 'zod'
import { envelope,maxBody,origin,path,signingBytes,wire,type Envelope,type Notices } from '../bridge/remote'
import { check } from '../core/errors'
import { versionRef } from '../core/agents'
import { builtins,toolName } from '../core/tools'
import { digest } from '../main/tools/target'
import type { ToolGateway } from '../main/tools/gateway'
import { ownerRow } from '../main/workspace'

const token=()=>randomBytes(32).toString('base64url')
const name=z.string().regex(/^[\p{L}\p{N} ._()-]{1,60}$/u)
const reads=z.array(toolName).min(1).max(3).refine(list=>list.every(n=>builtins.some(b=>b.name===n)))
export const invitation=z.strictObject({ projectId:z.uuid(),client:name,device:name,deviceTools:reads,clientTools:reads,
  expires:z.int().positive(),agent:versionRef.optional() })
type Scope=z.infer<typeof invitation>
type Pending={ scope:Scope;until:number }
type Confirmation=Pending & { id:string;key:string;deviceKey:string;fingerprint:string }
type Session={ key:string;revision:string;until:number }
function authentic(encoded:string,signature:string,role:'client'|'device',payload:string) {
  const key=createPublicKey({ key:Buffer.from(encoded,'base64url'),type:'spki',format:'der' })
  check(key.asymmetricKeyType==='ed25519' && key.export({ type:'spki',format:'der' }).toString('base64url')===encoded &&
    verify(null,signingBytes(role,payload),key,Buffer.from(signature,'base64url')),'restricted')
}
function prune<T extends { until:number }>(map:Map<string,T>) {
  for (const [key,value] of map) if (value.until<=Date.now()) map.delete(key)
}

// The HTTPS terminator is a separately administered proxy on this machine.
// Source IP and forwarded identity headers play no role in application access.
export class PrivateAccess {
  private readonly server=createServer({ maxHeaderSize:8192,headersTimeout:5000,requestTimeout:10000 },(req,res)=>{
    void this.receive(req,res).catch(()=>{ if (!res.headersSent) res.writeHead(403);res.end() })
  })
  private readonly workspace:string
  private readonly secrets=new Map<string,Pending>()
  private readonly claims=new Map<string,Confirmation>()
  private readonly sessions=new Map<string,Session>()
  private readonly used=new Map<string,{ until:number }>()
  private readonly limits=new Map<string,{ until:number;count:number }>()
  private readonly waiting=new Set<()=>void>()
  private readonly unsubscribe:()=>void
  private closed=false
  constructor(private readonly gateway:ToolGateway,readonly site:string,private readonly lifetime=90000) {
    origin.parse(site)
    check(lifetime>0 && lifetime<=120000)
    this.workspace=ownerRow(gateway.db).workspace
    this.unsubscribe=gateway.observe(()=>this.wake())
    this.server.maxConnections=32
    this.server.setTimeout(15000,socket=>socket.destroy())
  }
  async listen(port:number) {
    check(Number.isInteger(port) && (port===0 || port>=1024 && port<=65535))
    await new Promise<void>((resolve,reject)=>{
      this.server.once('error',reject)
      this.server.listen({ host:'127.0.0.1',port,exclusive:true },resolve)
    })
    const address=this.server.address()
    check(address && typeof address!=='string')
    return address.port
  }
  // Invite and confirm are deliberately absent from the remote command schema.
  invite(input:Scope) {
    const scope=invitation.parse(input)
    prune(this.secrets)
    check(!this.closed && this.secrets.size<16 && scope.expires>Date.now() && scope.expires<=Date.now()+90*86400000 &&
      scope.clientTools.some(n=>scope.deviceTools.includes(n)) && this.gateway.policy(scope.projectId)?.enabled,'restricted')
    const secret=token(),until=Date.now()+this.lifetime
    this.secrets.set(digest(secret),{ scope,until })
    return { secret,until }
  }
  pending() {
    prune(this.claims)
    return [...this.claims.values()].map(({ id,scope,until,fingerprint })=>({ id,scope:structuredClone(scope),until,fingerprint }))
  }
  confirm(id:string,fingerprint:string) {
    const row=this.claims.get(id)
    this.claims.delete(id)
    check(!this.closed && row && row.fingerprint===fingerprint && row.until>Date.now(),'restricted')
    const { scope,deviceKey,key }=row
    const { client,device,agent,projectId,expires }=scope
    return this.gateway.enrollPrivate({ op:'pair',publicKey:key,name:client,projectId,expires,confirmed:true },
      { device,deviceKey,origin:this.site,allowed:scope.clientTools.filter(n=>scope.deviceTools.includes(n)),agent })
  }
  private pair({ key,deviceKey,command }:Envelope) {
    check(command.op==='pair')
    const hash=digest(command.secret)
    const offer=this.secrets.get(hash)
    this.secrets.delete(hash)
    prune(this.claims)
    check(offer && offer.until>Date.now() && this.claims.size<16 && key!==deviceKey &&
      offer.scope.client===command.client && offer.scope.device===command.device,'restricted')
    const id=randomUUID(),fingerprint=digest([this.site,this.workspace,deviceKey,key,offer.scope])
    this.claims.set(id,{ ...offer,key,deviceKey,id,fingerprint })
    return { id,fingerprint,scope:offer.scope }
  }
  private rate(bucket:string,max:number) {
    prune(this.limits)
    const item=this.limits.get(bucket) ?? { until:Date.now()+60000,count:0 }
    this.limits.set(bucket,item)
    return ++item.count<=max
  }
  private async receive(req:IncomingMessage,res:ServerResponse) {
    res.setHeader('Cache-Control','no-store')
    res.setHeader('X-Content-Type-Options','nosniff')
    if (!this.rate('all',300)) { res.writeHead(429).end();return }
    check(!this.closed && req.socket.remoteAddress==='127.0.0.1' && req.method==='POST' && req.url===path &&
      req.headers.host===new URL(this.site).host && req.headers.origin===this.site &&
      req.headers['content-type']==='application/json' && !req.headers['transfer-encoding'] && !req.headers['content-encoding'])
    const length=Number(req.headers['content-length'])
    if (!Number.isSafeInteger(length) || length<1 || length>maxBody) { res.writeHead(413).end();return }
    const body:Buffer[]=[]
    let count=0
    for await (const part of req) {
      count+=part.length
      check(count<=maxBody)
      body.push(part)
    }
    check(length===count)
    const message=wire.parse(JSON.parse(Buffer.concat(body).toString('utf8')))
    const signed=envelope.parse(JSON.parse(message.payload))
    const { key,deviceKey,nonce,at,command }=signed
    check(signed.origin===this.site && signed.workspace===this.workspace && Math.abs(Date.now()-at)<30000)
    authentic(key,message.clientSignature,'client',message.payload)
    authentic(deviceKey,message.deviceSignature,'device',message.payload)
    if (!this.rate(key,100)) { res.writeHead(429).end();return }
    prune(this.used)
    check(!this.used.has(nonce) && this.used.size<1024)
    this.used.set(nonce,{ until:Date.now()+61000 })
    const cancelled=new AbortController()
    res.once('close',()=>cancelled.abort())
    const result=command.op==='pair'?this.pair(signed):await this.dispatch(signed,cancelled.signal)
    if (!cancelled.signal.aborted && !this.closed) res.writeHead(200,{ 'content-type':'application/json' }).end(JSON.stringify(result))
  }
  private access({ key,deviceKey }:Envelope) {
    check(!this.closed)
    const client=this.gateway.client(key)
    check(client.transport==='https' && client.privateAccess?.deviceKey===deviceKey &&
      client.privateAccess.origin===this.site && this.gateway.policy(client.projectId)?.enabled,'restricted')
    const caller=this.gateway.paired(key)
    const stamps=client.privateAccess.allowed.flatMap(name=>{
      try { return [this.gateway.access(caller,name).stamp] } catch { return [] }
    })
    const revision=digest([this.workspace,client.id,client.revision,client.privateAccess,stamps])
    return { client,caller,revision }
  }
  private authorized(message:Envelope) {
    const { command,key }=message
    check(command.op==='events' || command.op==='command')
    const session=this.sessions.get(command.session)
    const access=this.access(message)
    check(session && session.key===key && session.until>Date.now() && command.revision===session.revision &&
      session.revision===access.revision,'restricted')
    return { ...access,session }
  }
  private async dispatch(message:Envelope,signal:AbortSignal) {
    const { command,key }=message
    if (command.op==='attach') {
      const { revision,client }=this.access(message)
      const tools=await this.gateway.bridge(key,{ op:'list' },signal)
      check(revision===this.access(message).revision)
      prune(this.sessions)
      if (this.sessions.size>=128) this.sessions.delete(this.sessions.keys().next().value!)
      const session=token()
      this.sessions.set(session,{ key,revision,until:Math.min(client.expires,Date.now()+600000) })
      return { session,revision,tools }
    }
    const grant=this.authorized(message)
    if (command.op==='events') return this.events(message,signal)
    check(command.op==='command' && command.input.op==='call' && command.input.operation)
    const { binding }=this.gateway.access(grant.caller,command.input.name)
    check(binding.effect==='read' && !binding.connector,'restricted')
    const result=await this.gateway.bridge(key,command.input,signal)
    this.authorized(message)
    return result
  }
  // Subscriptions only expose this integration's own authorized status changes.
  // Revalidate on every wake, grant change, timeout and new connection.
  private async events(message:Envelope,signal:AbortSignal):Promise<Notices> {
    const { command }=message
    check(command.op==='events')
    const read=()=>{
      const { client,caller,session }=this.authorized(message)
      const grant=this.gateway.access(caller,command.name)
      const rows=this.gateway.db.prepare(`SELECT id,status FROM invocations WHERE subject=? AND name=? AND projectId=? AND stamp=?
        AND end IS NOT NULL ORDER BY rowid DESC LIMIT 129`).all(client.id,command.name,client.projectId,grant.stamp)
      const n=Number(this.gateway.db.prepare(`SELECT count(*) AS n FROM invocations WHERE subject=? AND name=? AND projectId=? AND stamp=?
        AND end IS NOT NULL`).get(client.id,command.name,client.projectId,grant.stamp)!.n)
      const gap=command.after>n || n-command.after>128
      const items=gap ? [] : rows.slice(0,n-command.after).reverse().map(row=>({ id:String(row.id),status:String(row.status) }))
      return { result:{ after:n,items,gap },until:Math.min(session.until,grant.grant.expires) }
    }
    const initial=read()
    if (initial.result.gap || initial.result.items.length || signal.aborted) return initial.result
    check(this.waiting.size<16)
    await new Promise<void>(resolve=>{
      const done=()=>{
        this.waiting.delete(done)
        clearTimeout(timer)
        signal.removeEventListener('abort',done)
        resolve()
      }
      const timer=setTimeout(done,Math.max(1,Math.min(8000,initial.until-Date.now()+1)))
      this.waiting.add(done)
      signal.addEventListener('abort',done,{ once:true })
    })
    return read().result
  }
  private wake() { for (const done of [...this.waiting]) done() }
  close() {
    this.closed=true
    this.unsubscribe()
    this.wake()
    this.server.close()
    this.server.closeAllConnections()
    this.secrets.clear()
    this.claims.clear()
    this.sessions.clear()
  }
}
