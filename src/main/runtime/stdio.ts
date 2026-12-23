import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { check, Fault } from '../../core/errors'
import type { Issue } from '../../core/contracts'
import { object } from '../guards'

type Fields=Record<string,unknown>
export type Notification={method:string;params:Fields;id?:string|number;browserEpoch?:number}
type Pending={resolve:(result:Fields)=>void;reject:(reason:Fault)=>void;timer:NodeJS.Timeout}
const maxLine=16*1024*1024

// One stdio connection, one handshake. Never forward stderr or remote error
// strings. A broken pipe rejects all calls, without reconnecting or replaying.
export class Stdio {
  private id=0
  private readonly pending=new Map<number,Pending>()
  private buffer=''
  private fault?:Fault
  private readonly abort=new AbortController()
  get signal(){return this.abort.signal}
  get closed(){return !!this.fault}
  constructor(private readonly child:ChildProcessWithoutNullStreams,private readonly timeout:number,
              private readonly notify:(row:Notification)=>void,private readonly stopped:(error:Fault)=>void) {
    const failed=()=>this.close('disconnected')
    child.on('error',failed)
    child.on('close',failed)
    child.stdin.on('error',failed)
    child.stdout.on('error',failed)
    child.stderr.on('error',failed)
    child.stderr.resume()
    child.stdout.setEncoding('utf8')
    child.stdout.on('data',(data:string)=>{
      if(this.closed)return
      this.buffer+=data
      try {
        for(let end=this.buffer.indexOf('\n');end>=0;end=this.buffer.indexOf('\n')){
          check(end<=maxLine,'runtimeProtocol')
          const line=this.buffer.slice(0,end)
          this.buffer=this.buffer.slice(end+1)
          if(line.trim())this.message(JSON.parse(line))
          if(this.closed)return
        }
        check(this.buffer.length<=maxLine,'runtimeProtocol')
      }catch{this.close('runtimeProtocol')}
    })
    child.stdout.once('end',failed)
  }
  private message(row:unknown) {
    check(object(row),'runtimeProtocol')
    const {id,method,params}=row
    if(typeof method==='string'){
      check(id===undefined || typeof id==='string' && id.length<=256 || Number.isSafeInteger(id),'runtimeProtocol')
      check(params===undefined || params===null || object(params),'runtimeProtocol')
      this.notify({id:id as Notification['id'],method,params:params ?? {}})
      return
    }
    check(typeof id==='number','runtimeProtocol')
    const pending=this.pending.get(id)
    check(pending,'runtimeProtocol')
    this.pending.delete(id)
    clearTimeout(pending.timer)
    if(row.error || !object(row.result)) pending.reject(new Fault('runtimeProtocol'))
    else pending.resolve(row.result)
  }
  private write(row:Fields) {
    if(this.fault)throw this.fault
    const json=JSON.stringify(row)
    check(json.length<=maxLine,'budget')
    this.child.stdin.write(json+'\n')
  }
  call(method:string,params:Fields,ms=this.timeout) {
    if(this.fault)return Promise.reject(this.fault)
    return new Promise<Fields>((resolve,reject)=>{
      const id=++this.id
      const timer=setTimeout(()=>this.close('runtimeTimeout'),ms)
      this.pending.set(id,{resolve,reject,timer})
      try { this.write({id,method,params}) }
      catch {this.close('runtimeProtocol')}
    })
  }
  initialized(){ this.write({method:'initialized',params:{}}) }
  reply(id:string|number,result?:Fields) {
    if(!this.closed)this.write(result?{id,result}:{id,error:{code:-32601,message:'Unsupported request'}})
  }
  close(issue:Issue='disconnected'){
    if(this.closed)return
    this.fault=new Fault(issue)
    this.buffer=''
    for (const task of this.pending.values()){
      clearTimeout(task.timer)
      task.reject(this.fault)
    }
    this.pending.clear()
    this.abort.abort(this.fault)
    this.stopped(this.fault)
    const child=this.child
    child.stdin.end()
    if(child.exitCode===null && !child.signalCode) {
      const kill=setTimeout(()=>{
        if(child.exitCode===null && !child.signalCode)child.kill('SIGKILL')
      },450)
      kill.unref()
      child.once('close',()=>clearTimeout(kill))
    }
  }
}

export function untilStopped<T>(task:Promise<T>,signal:AbortSignal) {
  return new Promise<T>((resolve,reject)=>{
    const abort=()=>reject(signal.reason)
    if(signal.aborted)abort()
    else signal.addEventListener('abort',abort,{once:true})
    task.then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort))
  })
}

// Capture events that may arrive in the same packet as the turn/start result.
export class Notifications {
  private queue:Notification[]=[]
  private waiting=Promise.withResolvers<void>()
  private size=0
  push(event:Notification) {
    this.size+=JSON.stringify(event).length
    check(this.queue.length<8192 && this.size<maxLine,'runtimeProtocol')
    this.queue.push(event)
    this.waiting.resolve()
  }
  async read(signal:AbortSignal) {
    if(!this.queue.length)await untilStopped(this.waiting.promise,signal)
    signal.throwIfAborted()
    const value=this.queue.shift()!
    this.size-=JSON.stringify(value).length
    if(!this.queue.length)this.waiting=Promise.withResolvers<void>()
    return value
  }
}
