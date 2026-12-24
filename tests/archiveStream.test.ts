import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { unassigned } from '../src/core/library'
import { Archives } from '../src/main/storage/archives'
import { readExport } from '../src/main/storage/exportFile'
import { temporary } from './helpers'

const rows = Array.from({ length:67 },(_,i) => ({ id:'chat-'+i,mapping:{
  root:{ parent:null,message:{ author:{ role:'user' },content:{ parts:['Question '+i] } } }
} }))
const options = { projectId:unassigned,alias:'Local',linkLegacy:false,restore:false }

test('conversation batches preserve UTF-8, quoted delimiters and escapes across reads',async t => {
  const file = temporary(t).filename+'.json'
  let input = '\uFEFF \n[{"title":"'
  // Place the first byte of each sequence at the end of a 64 KiB read.
  for (const sequence of ['🤖','\\"','\\\\']) {
    input += 'x'.repeat(65535-Buffer.byteLength(input)%65536)+sequence+'],{'
  }
  input += '","mapping":{"nested":[[],{}]}},\r\n'+JSON.stringify(rows).slice(1)+'\t'
  writeFileSync(file,input)
  const batches:unknown[][] = []
  for await (const part of readExport(file)) {
    assert.ok('rows' in part)
    batches.push(part.rows)
  }
  assert.ok(batches.length>1)
  assert.deepEqual(batches.flat(),JSON.parse(input.slice(1)))
})

test('malformed tails or unsafe keys invalidate the whole preview after earlier batches',async t => {
  const { filename,store } = temporary(t)
  const file = filename+'.json'
  const api = new Archives(store)
  const prefix = JSON.stringify(rows).slice(0,-1)+' '.repeat(128*1024)
  for (const tail of ['',',]',',,{}]','{}]','] []',']\u00a0',',{"nested":{"__proto__":1}}]',Buffer.of(93,0xf0)]) {
    writeFileSync(file,Buffer.concat([Buffer.from(prefix),Buffer.from(tail)]))
    await assert.rejects(api.preview([file],options),{ issue:'importFailed' })
  }
  assert.equal(store.list().conversations.length,1)
  writeFileSync(file,JSON.stringify(rows))
  assert.equal((await api.preview([file],options)).fresh,rows.length)
  api.cancel()
})

test('the worker streams before EOF and can be cancelled between batches',async t => {
  const file = temporary(t).filename+'.json'
  // A whole-file parser would reject the incomplete last record before yielding anything.
  writeFileSync(file,JSON.stringify(rows).slice(0,-1)+',{"title":"'+'x'.repeat(128*1024))
  const controller = new AbortController()
  const reader = readExport(file,undefined,controller.signal)
  assert.equal((await reader.next()).done,false)
  controller.abort()
  await assert.rejects(reader.next(),{ issue:'importFailed' })
})
