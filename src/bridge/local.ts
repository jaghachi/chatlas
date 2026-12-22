import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from 'node:crypto'
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { connect,createServer,type Socket } from 'node:net'
import { z } from 'zod'

const host='127.0.0.1'
const keyText=z.string().regex(/^[A-Za-z0-9_-]{59}$/)
const nonce=z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const signature=z.string().regex(/^[A-Za-z0-9_-]{86}$/)
const descriptor=z.strictObject({ protocol:z.literal(1),port:z.int().positive().max(65535),key:keyText })
const hello=z.strictObject({ key:keyText,nonce })
const proof=z.strictObject({ nonce,signature })
const packet=z.strictObject({ payload:z.string(),signature })
export const publicId=(key:KeyObject)=>createPublicKey(key).export({ type:'spki',format:'der' }).toString('base64url')
export function identity(encoded:string) {
  const key=createPrivateKey({ format:'der',type:'pkcs8',key:Buffer.from(encoded,'base64url') })
  if (key.asymmetricKeyType!=='ed25519') throw new Error('Unsupported identity')
  return key
}
const fresh=()=>randomBytes(32).toString('base64url')
const bytes=(parts:string[])=>Buffer.from(JSON.stringify(['chatlas.local.v1',...parts]))
const seal=(key:KeyObject,...parts:string[])=>sign(null,bytes(parts),key).toString('base64url')
function authenticate(id:string,sig:string,...parts:string[]) {
  const key=createPublicKey({ key:Buffer.from(id,'base64url'),type:'spki',format:'der' })
  if (key.asymmetricKeyType!=='ed25519' || !verify(null,bytes(parts),key,Buffer.from(sig,'base64url'))) throw new Error('Unavailable')
}
function channel(socket:Socket) {
  socket.setTimeout(6000,()=>socket.destroy())
  socket.on('error',()=>socket.destroy())
  const it=socket.iterator({ destroyOnReturn:false })
  let buffer=''
  socket.setEncoding('utf8')
  return {
    send:(value:unknown)=>socket.write(JSON.stringify(value)+'\n'),
    async read(limit=2048) {
      while (!buffer.includes('\n')) {
        const chunk=await it.next()
        if (chunk.done || (buffer+=chunk.value).length>limit) throw new Error('Unavailable')
      }
      const n=buffer.indexOf('\n')
      const line=buffer.slice(0,n)
      buffer=buffer.slice(n+1)
      return JSON.parse(line) as unknown
    }
  }
}
type Handle=(key:string,input:unknown,signal:AbortSignal)=>Promise<unknown>

// One authenticated operation per connection. The descriptor contains only
// an ephemeral public identity and a loopback port, never a bearer capability.
export class LocalOwner {
  private readonly key=generateKeyPairSync('ed25519').privateKey
  private readonly sockets=new Set<Socket>()
  private readonly server=createServer(socket=>{
    this.sockets.add(socket)
    socket.once('close',()=>this.sockets.delete(socket))
    void this.accept(socket).catch(()=>socket.destroy())
  })
  constructor(readonly filename:string,private readonly handle:Handle,private readonly max=65536) {
    this.server.maxConnections=32
  }
  async start() {
    await new Promise<void>((resolve,reject)=>{
      this.server.once('error',reject)
      this.server.listen({ host,port:0,exclusive:true },resolve)
    })
    const address=this.server.address()
    if (!address || typeof address==='string') throw new Error('Unavailable')
    try {
      const path=this.filename+'.'+fresh()
      writeFileSync(path,JSON.stringify({ protocol:1,port:address.port,key:publicId(this.key) }),{ flag:'wx',mode:0o600 })
      renameSync(path,this.filename)
    } catch (error) { this.server.close(); throw error }
  }
  private async accept(socket:Socket) {
    const controller=new AbortController()
    socket.once('close',()=>controller.abort())
    const wire=channel(socket)
    const client=hello.parse(await wire.read())
    const challenge=fresh()
    wire.send({ nonce:challenge,signature:seal(this.key,'owner',client.key,client.nonce,challenge) })
    const command=packet.parse(await wire.read(this.max))
    authenticate(client.key,command.signature,'request',client.nonce,challenge,command.payload)
    socket.setTimeout(215000)
    let response:unknown
    try { response={ ok:true,result:await this.handle(client.key,JSON.parse(command.payload),controller.signal) } }
    catch { response={ ok:false } }
    const payload=JSON.stringify(response)
    wire.send({ payload,signature:seal(this.key,'response',client.nonce,challenge,payload) })
    socket.end()
  }
  close() {
    for (const socket of this.sockets) socket.destroy()
    this.server.close()
    try {
      const record=descriptor.parse(JSON.parse(readFileSync(this.filename,'utf8')))
      if (record.key===publicId(this.key)) unlinkSync(this.filename)
    } catch { /* The private runtime descriptor was already removed. */ }
  }
}
export async function localRequest<T>(filename:string,key:KeyObject,input:unknown,signal?:AbortSignal,max=1048576):Promise<T> {
  const owner=descriptor.parse(JSON.parse(readFileSync(filename,'utf8')))
  const socket=connect({ host,port:owner.port,signal })
  const wire=channel(socket)
  try {
    const client={ key:publicId(key),nonce:fresh() }
    wire.send(client)
    const server=proof.parse(await wire.read())
    authenticate(owner.key,server.signature,'owner',client.key,client.nonce,server.nonce)
    const payload=JSON.stringify(input)
    wire.send({ payload,signature:seal(key,'request',client.nonce,server.nonce,payload) })
    socket.setTimeout(215000)
    const reply=packet.parse(await wire.read(max))
    authenticate(owner.key,reply.signature,'response',client.nonce,server.nonce,reply.payload)
    const decoded=JSON.parse(reply.payload)
    if (decoded.ok!==true) throw new Error('Unavailable')
    return decoded.result as T
  } finally { socket.destroy() }
}
