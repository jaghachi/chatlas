import assert from 'node:assert/strict'
import { existsSync,statSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { setTimeout as wait } from 'node:timers/promises'

export const seed=731903
export function generator() {
  let state=seed
  return () => (state=(Math.imul(state,1664525)+1013904223)>>>0)/2**32
}
export function disk(file:string) {
  return ['', '-wal', '-shm'].reduce((size,suffix)=>size+(existsSync(file+suffix)?statSync(file+suffix).size:0),0)
}
export function quantiles(values:number[]) {
  assert.ok(values.length)
  const ranked=values.toSorted((a,b)=>a-b)
  const middle=Math.floor(ranked.length/2)
  return { n:values.length,median:(ranked[middle]!+ranked[Math.floor((ranked.length-1)/2)]!)/2,
    p95:ranked[Math.ceil(ranked.length*0.95)-1]! }
}

// Every sample goes to the report, including slow first interactions. Only
// numbers and fixed metadata are recorded. IDs and transcript text stay local.
export class Samples {
  readonly series:Record<string,number[]>={}
  readonly setup:Record<string,unknown>={}
  constructor(private readonly name:string) {}
  add(key:string,value:number) {
    assert.ok(Number.isFinite(value),key)
    const group=this.series[key] ??= []
    group.push(Math.round(value*1000)/1000)
  }
  since(key:string,start:number) { this.add(key+'Ms',performance.now()-start) }
  timed<T>(key:string,run:()=>T) {
    const start=performance.now()
    const result=run()
    this.since(key,start)
    return result
  }
  async during<T>(key:string,run:()=>Promise<T>) {
    const start=performance.now()
    const result=await run()
    this.since(key,start)
    return result
  }
  node(label:string) {
    const {rss,heapUsed}=process.memoryUsage()
    this.add(label+'RssMiB',rss/1048576)
    this.add(label+'HeapMiB',heapUsed/1048576)
    this.add(label+'Resources',process.getActiveResourcesInfo().length)
  }
  async delay(label:string) {
    const monitor=monitorEventLoopDelay({resolution:10})
    monitor.enable()
    await wait(30)
    return async()=>{
      await wait(25)
      monitor.disable()
      this.add(label+'LoopP95Ms',monitor.percentile(95)/1e6)
      this.add(label+'LoopMaxMs',monitor.max/1e6)
    }
  }
  finish() {
    const folder=process.env.CHATLAS_BENCH_DIR
    if (folder) writeFileSync(join(folder,this.name+'.json'),JSON.stringify({setup:this.setup,series:this.series})+'\n',{flag:'wx'})
    const summary=Object.fromEntries(Object.entries(this.series).map(([key,values])=>[key,values.length>5 ? quantiles(values):values]))
    console.log(this.name,JSON.stringify(summary))
  }
}
