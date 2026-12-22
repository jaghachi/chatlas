import { randomUUID,sign,type KeyObject } from 'node:crypto'
import { request } from 'node:https'
import { z } from 'zod'
import { bridgeInput,credential,toolName,type BridgeInput,type Tool } from '../core/tools'
import { publicId } from './local'

export const path='/chatlas/v1'
export const maxBody=65536
export const origin=z.string().max(260).refine(s=>{
  try {
    const u=new URL(s)
    return s===u.origin && u.protocol==='https:' && (u.hostname==='127.0.0.1' || u.hostname==='localhost' ||
      (u.hostname.endsWith('.ts.net') && !u.port))
  } catch { return false }
})
const token=z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const signature=z.string().regex(/^[A-Za-z0-9_-]{86}$/)
export const wire=z.strictObject({ payload:z.string().max(maxBody),deviceSignature:signature,clientSignature:signature })
const revision=z.hash('sha256')
const name=z.string().regex(/^[\p{L}\p{N} ._()-]{1,60}$/u)
const ops=z.discriminatedUnion('op',[
  z.strictObject({ op:z.literal('pair'),secret:token,client:name,device:name }),
  z.strictObject({ op:z.literal('attach') }),
  z.strictObject({ op:z.literal('command'),session:token,revision,input:bridgeInput }),
  z.strictObject({ op:z.literal('events'),session:token,revision,name:toolName,after:z.int().nonnegative() })
])
export const envelope=z.strictObject({ version:z.literal(1),workspace:z.uuid(),origin,nonce:z.uuid(),at:z.int().positive(),
  deviceKey:credential,key:credential,command:ops })
export type RemoteCommand=z.infer<typeof ops>
export type Envelope=z.infer<typeof envelope>
export type GrantList={ session:string;revision:string;tools:Tool[] }
export type Notices={ after:number;items:{ id:string;status:string }[];gap:boolean }
export const signingBytes=(role:'device'|'client',payload:string)=>Buffer.from('Chatlas HTTPS v1 '+role+'\n'+payload)
export const unavailable=()=>new Error('Private Chatlas operation unavailable')

export class PairedClient {
  readonly site:string
  constructor(host:string,private readonly workspace:string,private readonly device:KeyObject,private readonly client:KeyObject,
    private readonly ca?:Buffer) {
    this.site=origin.parse(host)
    if (publicId(device)===publicId(client)) throw unavailable()
  }
  packet(command:RemoteCommand) {
    const payload=JSON.stringify(envelope.parse({ version:1,workspace:this.workspace,origin:this.site,nonce:randomUUID(),at:Date.now(),
      deviceKey:publicId(this.device),key:publicId(this.client),command }))
    return JSON.stringify({ payload,deviceSignature:sign(null,signingBytes('device',payload),this.device).toString('base64url'),
      clientSignature:sign(null,signingBytes('client',payload),this.client).toString('base64url') })
  }
  async send<T>(command:RemoteCommand,signal?:AbortSignal):Promise<T> {
    const body=Buffer.from(this.packet(command))
    if (body.length>maxBody) throw unavailable()
    const deadline=AbortSignal.timeout(20000)
    return new Promise<T>((resolve,reject)=>{
      const req=request(this.site+path,{ method:'POST',rejectUnauthorized:true,minVersion:'TLSv1.2',ca:this.ca,
        signal:signal?AbortSignal.any([signal,deadline]):deadline,headers:{
          origin:this.site,'content-type':'application/json','content-length':body.length
        } },res=>{
        if (res.statusCode!==200 || res.headers['content-type']!=='application/json') {
          res.destroy()
          reject(unavailable())
          return
        }
        const pieces:Buffer[]=[]
        let size=0
        res.on('data',(part:Buffer)=>{
          size+=part.length
          if (size>512*1024) { res.destroy();reject(unavailable()) }
          else pieces.push(part)
        })
        res.on('error',()=>reject(unavailable()))
        res.on('end',()=>{
          try { resolve(JSON.parse(Buffer.concat(pieces).toString('utf8'))) }
          catch { reject(unavailable()) }
        })
      })
      req.on('error',reject)
      req.end(body)
    })
  }
  attach(signal?:AbortSignal) { return this.send<GrantList>({ op:'attach' },signal) }
  async bridge<T>(input:BridgeInput,signal:AbortSignal) {
    const { session,revision,tools }=await this.attach(signal)
    if (input.op==='list') return tools as T
    return this.send<T>({ op:'command',session,revision,input:{ ...input,operation:input.operation ?? randomUUID() } },signal)
  }
  events(grant:GrantList,name:string,after:number,signal?:AbortSignal) {
    return this.send<Notices>({ op:'events',session:grant.session,revision:grant.revision,name,after },signal)
  }
}
