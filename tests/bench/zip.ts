import assert from 'node:assert/strict'
import test from 'node:test'
import { createWriteStream,openSync,closeSync,statSync,writeSync,appendFileSync } from 'node:fs'
import { createDeflateRaw,crc32 } from 'node:zlib'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { unassigned } from '../../src/core/library'
import { Archives } from '../../src/main/storage/archives'
import { temporary } from '../helpers'

// Build a real deflated member without ever allocating the full JSON string.
// Each record includes a large metadata field that the JSON reader must parse.
async function fixture(file:string) {
  const name=Buffer.from('conversations-000.json')
  const header=Buffer.alloc(30)
  let checksum=0,length=0
  function* rows() {
    const value=Buffer.alloc(1024**2,0x61)
    yield Buffer.from('[')
    for(let i=0;i<2048;i++) {
      const record={id:'large-'+i,mapping:{q:{parent:null,message:{author:{role:'user'},content:{parts:['Message '+i]}}}}}
      yield Buffer.from((i?',':'')+JSON.stringify(record).slice(0,-1)+',"extra":"')
      yield value
      yield Buffer.from('"}')
    }
    yield Buffer.from(']')
  }
  function* data() {
    for(const block of rows()) {length+=block.length;checksum=crc32(block,checksum);yield block}
  }
  const start=header.length+name.length
  await pipeline(Readable.from(data()),createDeflateRaw({level:1}),createWriteStream(file,{start}))
  const offset=statSync(file).size
  header.writeUInt32LE(0x04034b50)
  header.writeUInt16LE(20,4)
  header.writeUInt16LE(8,8)
  header.writeUInt32LE(checksum,14)
  header.writeUInt32LE(offset-start,18)
  header.writeUInt32LE(length,22)
  header.writeUInt16LE(name.length,26)
  const fd=openSync(file,'r+')
  try {writeSync(fd,Buffer.concat([header,name]),0,start,0)} finally {closeSync(fd)}
  const directory=Buffer.alloc(46)
  directory.writeUInt32LE(0x02014b50)
  directory.writeUInt16LE(20,4)
  header.copy(directory,6,4)
  const end=Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(1,8)
  end.writeUInt16LE(1,10)
  end.writeUInt32LE(directory.length+name.length,12)
  end.writeUInt32LE(offset,16)
  appendFileSync(file,Buffer.concat([directory,name,end]))
  return length
}
test('a single deflated conversation part expanding beyond 2 GiB can be cancelled and restarted',async t=>{
  const {filename,store}=temporary(t)
  const path=filename+'.zip',api=new Archives(store)
  const size=await fixture(path)
  assert.ok(size>2**31)
  const options={projectId:unassigned,alias:'Large local fixture',restore:false,linkLegacy:false}
  let ticks=0,progress=0
  const started=performance.now()
  const heartbeat=setInterval(()=>{
    ticks++
    const step=api.activity()
    if(step?.phase==='scan'&&step.processed>progress)progress=step.processed
  },100)
  try {
    const cancelling=api.preview([path],options)
    const stop=setInterval(()=>{if(progress){clearInterval(stop);api.cancel()}},50)
    try {await assert.rejects(cancelling,{issue:'importFailed'})}finally{clearInterval(stop)}
    assert.equal(store.library.db.prepare('SELECT count(*) n FROM import_receipts').get()!.n,0)
    const preview=await api.preview([path],options)
    assert.ok(ticks>=10&&progress>32)
    assert.equal(preview.fresh,2048)
    let batch=api.apply(preview.stamp,true)
    while(!batch.done)batch=api.apply(preview.stamp,true)
    assert.equal(batch.added,2048)
    assert.equal(store.library.db.prepare("SELECT count(*) n FROM messages WHERE text='Message 2047'").get()!.n,1)
    t.diagnostic(JSON.stringify({expanded:size,compressed:statSync(path).size,dbBytes:statSync(filename).size,
      peakMiB:Math.ceil(process.resourceUsage().maxRSS/1024),seconds:Math.round((performance.now()-started)/1000),ticks}))
  } finally {clearInterval(heartbeat);api.cancel()}
})
