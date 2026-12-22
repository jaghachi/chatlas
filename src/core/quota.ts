// FIFO per independently limited group. A cooldown delays new requests
// and never retries a generation which has already crossed the boundary.
export class Quotas {
  private readonly running=new Set<string>()
  private readonly queues=new Map<string,Array<()=>void>>()
  private readonly until=new Map<string,number>()
  private readonly timers=new Map<string,ReturnType<typeof setTimeout>>()
  waiting(key:string) {
    return this.running.has(key) || !!this.queues.get(key)?.length || (this.until.get(key) ?? 0)>Date.now()
  }
  cool(key:string,header:string|null) {
    const seconds=Number(header)
    const deadline=header && Number.isFinite(seconds) && seconds>=0 ? Date.now()+seconds*1000 :
      (header && Date.parse(header)) || Date.now()+60000
    this.until.set(key,Math.max(this.until.get(key) ?? 0,deadline))
  }
  private start(key:string) {
    if (this.running.has(key)) return
    const items=this.queues.get(key)
    if (!items?.length) { this.queues.delete(key);return }
    const delay=(this.until.get(key) ?? 0)-Date.now()
    if (delay>0) {
      clearTimeout(this.timers.get(key))
      this.timers.set(key,setTimeout(()=>this.start(key),Math.min(delay,2147483646)))
      return
    }
    this.timers.delete(key)
    this.until.delete(key)
    this.running.add(key)
    items.shift()!()
  }
  acquire(key:string,signal:AbortSignal) {
    signal.throwIfAborted()
    return new Promise<()=>void>((resolve,reject)=>{
      const items=this.queues.get(key) ?? []
      const run=()=>{
        signal.removeEventListener('abort',cancel)
        resolve(()=>{ this.running.delete(key);this.start(key) })
      }
      const cancel=()=>{
        const index=items.indexOf(run)
        if (index>=0) items.splice(index,1)
        if (!items.length) {
          this.queues.delete(key)
          clearTimeout(this.timers.get(key))
          this.timers.delete(key)
        }
        reject(signal.reason)
      }
      signal.addEventListener('abort',cancel,{ once:true })
      items.push(run)
      this.queues.set(key,items)
      this.start(key)
    })
  }
}
