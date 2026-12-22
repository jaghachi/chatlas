import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { reserve,restore } from '../../src/hub/restore'
import { snapshot } from '../../src/hub/snapshot'
import { localLease,sample,storagePlan } from '../hubFixture'
import { count,fixture,perChat } from './archiveFixture'
import { disk,Samples } from './samples'

test('repeat indexing, snapshot and restore with 100,000 imported messages alongside an active chat',{timeout:600000},async t=>{
  const data=new Samples('maintenance')
  const {store,db,root,id,lease}=await sample(t)
  const dest=await storagePlan(t)
  const plan={...dest.plan,maxBytes:512*1024*1024}
  // Time maintenance only. Use the same seeded archive data and the internal
  // import path to populate each fresh database before the measurement.
  for(const file of fixture(root)) {
    const result=store.importChats(JSON.parse(readFileSync(file,'utf8')))
    assert.equal(result.added,count/10)
  }
  const expected=count*perChat+2
  assert.equal(db.prepare('SELECT count(*) n FROM messages').get()!.n,expected)
  const bytes=Number(db.prepare('PRAGMA page_size').get()!.page_size)
  function size() {
    const total=Number(db.prepare('PRAGMA page_count').get()!.page_count)*bytes
    const free=Number(db.prepare('PRAGMA freelist_count').get()!.freelist_count)*bytes
    data.add('allocatedBytes',total)
    data.add('freeBytes',free)
    data.add('usedBytes',total-free)
    data.add('totalWithWalBytes',disk(lease.file))
    return total
  }
  size()
  async function observed<T>(label:string,run:()=>Promise<T>) {
    const finish=await data.delay(label)
    let last=performance.now(),reads=0,maxGap=0
    const timer=setInterval(()=>{
      const now=performance.now()
      maxGap=Math.max(maxGap,now-last)
      last=now
      const view=data.timed(label+'Read',()=>store.read(id))
      assert.equal(view.messages.length,2)
      ++reads
    },50)
    try {
      return await data.during(label,run)
    } finally {
      clearInterval(timer)
      data.add(label+'MaxGapMs',Math.max(maxGap,performance.now()-last))
      data.add(label+'Reads',reads)
      assert.ok(reads>0)
      await finish()
    }
  }
  const sizes:number[]=[]
  for (let i=0;i<3;i++) {
    assert.ok(await observed('rebuild',()=>store.library.rebuildOnline()))
    assert.equal(db.prepare('SELECT count(*) n FROM search_items WHERE kind=?').get('message')!.n,expected)
    sizes.push(size())
  }
  assert.ok(sizes[2]!<sizes[0]!*1.1)
  const receipt=await observed('backup',()=>snapshot(db,root,plan))
  data.add('backupBytes',receipt.bytes)
  data.node('afterBackup')
  lease.close()
  const copy=await localLease(t)
  reserve(copy)
  const report=await data.during('restore',()=>restore(copy,join(plan.destination,receipt.file),receipt.digest,dest.identity))
  assert.ok(report.quarantine && report.branch && report.fts && report.scopedMemory)
  assert.equal(report.counts.messages,expected)
  data.add('restoredBytes',report.bytes)
  data.add('osPeakRssMiB',process.resourceUsage().maxRSS/1024)
  data.finish()
})
