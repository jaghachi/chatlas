import assert from 'node:assert/strict'
import { readFileSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { quantiles } from './samples'

interface Report { setup:Record<string,unknown>; series:Record<string,number[]> }
interface Environment { selected:string[]; runs:number; [key:string]:unknown }
const [before='before',after='after',save]=process.argv.slice(2)
const root=join('docs','chatlas','benchmarks')
const scenarios=['tree1000','tree10000','archive','clients','review','selection','providers','access']
const label=(name:string)=>assert.match(name,/^[a-z0-9-]{1,50}$/)
const read=(...path:string[])=>JSON.parse(readFileSync(join(root,...path)+'.json','utf8'))
function load(folder:string) {
  label(folder)
  const env=read(folder,'environment') as Environment
  assert.ok(env.runs>=3 && env.runs<=10)
  const rows=new Map<string,Report[]>()
  for(const task of env.selected) {
    assert.ok(scenarios.includes(task) || task==='maintenance' || task==='soak' || task==='locate')
    const group=Array.from({length:env.runs},(_,i)=>read(folder,String(i+1),task) as Report)
    for (const {series,setup} of group) {
      if(task.startsWith('tree')) {
        assert.deepEqual(setup,group[0]!.setup)
        assert.deepEqual(series.streamLayouts,[0])
        for(const key of ['coldLaunchMs','warmLaunchMs','coldPeakCards','warmPeakCards','idleTabWorkingMiB','stopMs','layouts']) {
          assert.equal(series[key]?.length,1,key)
        }
        for(const key of ['selectionMs','firstFrameMs','keyToFramesMs','ancestryMs','chronologyMs','groupMs']) {
          assert.equal(series[key]?.length,30,key)
        }
        assert.ok(series.visible![0]!<150 && series.mountedRows![0]!<=18 && series.scrollDriftRows![0]!<.01)
      } else if(task==='locate') {
        assert.deepEqual(setup,group[0]!.setup)
        for(const key of ['firstFrameMs','secondFrameMs','scriptMs','layouts']) assert.equal(series[key]?.length,30,key)
      } else if(task==='archive') {
        assert.equal(setup.fts5,true)
        assert.equal(series.searchMs?.length,30)
        assert.equal(series.openMs?.length,30)
      } else if(task==='clients' || task==='soak') {
        for(const key of ['openMs','attachPairMs','toFirstStreamEventMs','cancelMs','cycleRssMiB','slotMs']) {
          assert.equal(series[key]?.length,task==='soak' && key!=='slotMs'?100:20,key)
        }
        assert.ok(series.active!.every(n=>!n) && new Set(series.subscriptions).size===1)
        assert.equal(series.roundMs?.length,5)
      } else if(task==='maintenance') {
        assert.equal(series.allocatedBytes?.length,4)
        assert.equal(series.rebuildMs?.length,3)
        assert.equal(series.restoreMs?.length,1)
      } else if(task==='review') assert.deepEqual(series.uniqueRecomputations,[4])
      else if(task==='selection') assert.equal(series.previewMs?.length,30)
      else if(task==='providers') {
        assert.deepEqual(series.inferenceCalls,[0])
        assert.equal(series.refreshToMeterMs?.length,30)
      } else {
        assert.deepEqual(series.unauthorizedMarkers,[0])
        assert.equal(series.lookupMs?.length,30)
      }
      assert.deepEqual(Object.keys(series).sort(),Object.keys(group[0]!.series).sort())
      for (const [key,numbers] of Object.entries(series)) {
        assert.ok(numbers.length && numbers.every(v=>Number.isFinite(v) && (v>=0 || key.endsWith('CpuPct'))),key)
      }
    }
    rows.set(task,group)
  }
  return {env,rows}
}
const left=load(before),right=load(after)
for(const field of ['arch','os','cpu','logical','ramGiB','driver','sqlite','seed','mode','runs']) {
  assert.deepEqual(left.env[field],right.env[field],field)
}
const tasks=right.env.selected
if(save) {
  assert.equal(save,'--report')
  assert.deepEqual(tasks,scenarios)
  assert.deepEqual(left.env.selected,scenarios)
}
const report=['# Measured source workloads','','Compared '+before+' with '+after+' over '+left.env.runs+' batches per workload.',
  'Each cell lists all observations for short series. Longer series show sample count, median and nearest-rank p95. '+
  'Deltas use the pooled medians. A review flag marks an increase above 20% and at least 20 ms, or above 20% in memory. '+
  'This includes diagnostics and short samples. Consult the performance review for reproducibility and interpretation.',
  '', 'Suffixes indicate milliseconds (Ms), bytes (Bytes), binary mebibytes (MiB) or percent (Pct). '+
  'Other values are counts, except scroll drift in rows. Negative Electron CPU samples are unavailable readings. '+
  'Raw values remain in the data. CPU values are excluded from the change screen.']
const round=(x:number)=>Math.round(x*1000)/1000
function describe(series:number[]) {
  if(series.length<30) return series.join(', ')
  const {n,median,p95}=quantiles(series)
  return [n,round(median),round(p95)].join(' / ')
}
let total=0,flags=0
for (const task of tasks) {
  const a=left.rows.get(task)!,b=right.rows.get(task)!
  if(task.startsWith('tree') || task==='locate') assert.deepEqual(a[0]!.setup,b[0]!.setup)
  const keys=Object.keys(a[0]!.series)
  assert.deepEqual(Object.keys(b[0]!.series).sort(),keys.toSorted())
  report.push('','## '+task,'','| Metric | Before | After | Change | Screen |','| --- | --- | --- | --- | --- |')
  for(const key of keys) {
    const first=a.flatMap(row=>row.series[key]!)
    const last=b.flatMap(row=>row.series[key]!)
    const baseline=quantiles(first).median,latest=quantiles(last).median
    const flagged=(x:number,y:number)=>y>x*1.2 && (key.endsWith('Ms') && y-x>=20 || key.endsWith('MiB'))
    const change=baseline<=0 || key.endsWith('Pct')?'—':round((latest/baseline-1)*100)+'%'
    const review=flagged(baseline,latest)
    const pairs=b.filter((row,i)=>flagged(quantiles(a[i]!.series[key]!).median,quantiles(row.series[key]!).median)).length
    const flag=review || pairs>=2 ? 'Review · '+pairs+'/'+b.length:''
    report.push('| '+[key,describe(first),describe(last),change,flag].join(' | ')+' |')
    if(flag) {
      flags++
      console.log(task,key,round(baseline),'→',round(latest),change,flag)
    }
    total++
  }
}
console.log('Checked',total,'metrics across',tasks.length,'workloads,',flags,'to review')
if(save) writeFileSync(join(root,after,'MEASUREMENTS.md'),report.join('\n')+'\n')
