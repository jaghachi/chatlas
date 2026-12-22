import test from 'node:test'
import assert from 'node:assert/strict'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { unassigned } from '../../src/core/library'
import { SQLiteStore } from '../../src/main/storage'
import { Archives } from '../../src/main/storage/archives'
import { temporaryProfile } from '../harness'
import { disk,generator,Samples } from './samples'

import { fixture,count,perChat } from './archiveFixture'

const options={projectId:unassigned,alias:'Seeded local benchmark',restore:false,linkLegacy:false}

test('100k messages through the owner archive worker, interrupted apply and resume',{timeout:600000},async t=>{
  const data=new Samples('archive')
  const dir=temporaryProfile(t)
  const files=fixture(dir)
  data.add('sourceBytes',files.reduce((n,f)=>n+statSync(f).size,0))
  const filename=join(dir,'chatvas.sqlite')
  const store=new SQLiteStore(filename)
  const {db}=store.library
  const api=new Archives(store)
  let peak=0
  const track=setInterval(()=>{peak=Math.max(peak,process.memoryUsage.rss())},50)
  try {
    data.node('initial')
    const endPreview=await data.delay('preview')
    const first=await data.during('preview',()=>api.preview(files,options))
    assert.equal(first.fresh,count*perChat)
    await endPreview()
    const partial=api.apply(first.stamp,true)
    assert.ok(!partial.done && partial.added>0)
    api.cancel()
    assert.throws(()=>api.apply(first.stamp,true),{issue:'staleImport'})
    const second=await data.during('replan',()=>api.preview(files,options))
    assert.equal(second.duplicate,partial.added*perChat)
    const endApply=await data.delay('apply')
    const start=performance.now()
    for (;;) {
      const batch=data.timed('batch',()=>api.apply(second.stamp,true))
      if (batch.done) {
        assert.equal(batch.added+partial.added,count)
        assert.equal(batch.omitted,0)
        break
      }
      await setImmediate()
    }
    data.since('apply',start)
    await endApply()
    data.node('applied')
    assert.equal(db.prepare('SELECT count(*) n FROM messages').get()!.n,count*perChat)
    assert.equal(db.prepare('SELECT count(DISTINCT messageId) n FROM imported_nodes').get()!.n,count*perChat)
    assert.equal(db.prepare('SELECT count(*) n FROM import_receipts').get()!.n,count)
    data.add('beforeRebuildBytes',disk(filename))
    const endRebuild=await data.delay('rebuild')
    data.setup.fts5=await data.during('rebuild',async()=>store.library.rebuildOnline())
    await endRebuild()
    assert.equal(db.prepare('SELECT count(*) n FROM search_items').get()!.n,count*perChat)
    data.add('afterRebuildBytes',disk(filename))
    const next=generator()
    for (let i=0;i<30;i++) {
      const id=Math.floor(next()*count)
      const query='RECORD'+String(id).padStart(5,'0')+'END'
      const result=data.timed('search',()=>store.library.search({query,projectId:unassigned}))
      assert.equal(result.matches.length,1)
      const hit=result.matches[0]!
      assert.equal(hit.title,'Archive '+id)
      const {messages}=data.timed('open',()=>store.read(hit.source.conversationId))
      assert.equal(messages.length,perChat)
      const message=messages.find(m=>m.id===hit.source.id)
      assert.ok(message && message.text.includes(query))
      const parent=messages.find(m=>m.id===message.parentId)
      assert.ok(parent && messages.some(m=>m.id===parent.parentId && m.text.endsWith('branch 95')))
    }
    if(data.setup.fts5) data.setup.queryPlan=db.prepare(`EXPLAIN QUERY PLAN SELECT s.id FROM search_items s
      JOIN conversations c ON s.conversationId=c.id WHERE c.projectId=? AND s.seq IN
      (SELECT rowid FROM search_fts WHERE search_fts MATCH ?) ORDER BY s.at DESC,s.id LIMIT 41`)
      .all(unassigned,'RECORD').map(r=>r.detail)
    assert.equal(db.prepare('PRAGMA quick_check').get()!.quick_check,'ok')
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(),undefined)
    assert.equal(db.prepare('SELECT count(*) n FROM attempts').get()!.n,0)
    data.node('final')
    data.add('sampledPeakRssMiB',Math.max(peak,process.memoryUsage.rss())/1048576)
    data.add('osPeakRssMiB',process.resourceUsage().maxRSS/1024)
  } finally {
    clearInterval(track)
    api.cancel()
    store.close()
  }
  data.add('checkpointBytes',disk(filename))
  data.finish()
})
