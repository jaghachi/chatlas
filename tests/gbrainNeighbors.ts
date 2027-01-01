// Launched only by deploy/gbrain-neighbors/chatlas-neighbors-http.ts.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { GBrainTransport } from '../src/main/memory/gbrainTransport'
import { brainCapabilities } from '../src/main/memory/gbrain'
import type { InventorySource,VisiblePage } from '../src/main/memory/inventory'
import { NeighborReader } from '../src/main/memory/neighbors'
import { StoredLinkReader } from '../src/main/memory/links'

async function loopback(){
  const {clientId,clientSecret,token,endpoint,sourceId,pages}=JSON.parse(readFileSync(0,'utf8')) as {
    clientId:string;clientSecret:string;token:string;endpoint:string;sourceId:string;pages:VisiblePage[]
  }
  assert.match(endpoint,/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
  assert.equal(sourceId,'orchard')
  for(const auth of ['oauth','bearer'] as const){
    await checkSource(auth,sourceId,endpoint,pages,auth==='oauth'?clientId:'',auth==='oauth'?clientSecret:token)
  }
}

async function checkSource(auth:'oauth'|'bearer',sourceId:string,endpoint:string,pages:VisiblePage[],clientId:string,secret:string){
  const connection={id:randomUUID(),name:'Disposable',sourceId,endpoint,clientId,auth,owner:randomUUID()}
  const source={pages,bySlug:new Map(pages.map(p=>[p.slug,p]))} as InventorySource
  const reader=new NeighborReader()
  async function batch(offset:number){
    const session=new GBrainTransport(connection),signal=AbortSignal.timeout(15000)
    try{
      await session.open(secret,signal)
      assert.equal(brainCapabilities(session).neighbors,'enabled')
      return await reader.read(session,source,offset,signal)
    }finally{session.close()}
  }
  const stage=await batch(0)
  assert.equal(stage.next,4)
  const rank=await batch(stage.next)
  assert.equal(rank.covered,3)
  assert.equal(rank.next,undefined)
  const best=rank.edges.find(edge=>edge.from===pages[0]!.id)!
  assert.equal(best.to,pages[1]!.id)
  assert.ok(Math.abs(best.score-.8)<.00001)
  for(const bulk of [true,false]){
    const session=new GBrainTransport(connection),signal=AbortSignal.timeout(15000)
    try{
      await session.open(secret,signal)
      if(!bulk){
        const has=session.has.bind(session)
        session.has=(name,...args)=>name!=='chatlas_neighbors'&&has(name,...args)
      }
      const graph=new StoredLinkReader()
      const links=[]
      let offset:number|undefined=0
      while(offset!=null){
        const result=await graph.read(session,source,offset,signal)
        assert.equal(result.method,bulk?'bulk':'native')
        links.push(...result.edges)
        offset=result.next
      }
      assert.deepEqual(links,[{from:pages[0]!.id,fromChat:pages[0]!.chat,to:pages[3]!.id,toChat:pages[3]!.chat,
        kind:'mentions',fromOrdinal:1,toOrdinal:1}])
    }finally{session.close()}
  }
  // Exercise the largest request bodies over MCP, including a real
  // second stage. Unknown revisions must not supply candidates.
  const many=pages.slice()
  while(many.length<513){
    const id=randomUUID(),chat=randomUUID()
    many.push({...pages[0]!,id,chat,slug:'chatlas/'+randomUUID()+'/conversations/'+chat+'/messages/'+id,revision:randomUUID()})
  }
  const larger={...source,pages:many,bySlug:new Map(many.map(p=>[p.slug,p]))}
  const session=new GBrainTransport(connection),signal=AbortSignal.timeout(30000)
  try{
    await session.open(secret,signal)
    const graph=new StoredLinkReader()
    const staged=await graph.read(session,larger,0,signal)
    assert.equal(staged.checked,512)
    const ready=await graph.read(session,larger,staged.next!,signal)
    assert.equal(ready.checked,513)
    const linked=await graph.read(session,larger,ready.next!,signal)
    assert.equal(linked.edges.length,1)
    assert.equal(linked.next,undefined)
    const vectors=new NeighborReader()
    let offset=0
    while(offset<many.length)offset=(await vectors.read(session,larger,offset,signal)).next!
    const first=await vectors.read(session,larger,offset,signal)
    assert.equal(first.checked,64)
    assert.equal(first.covered,3)
    assert.equal(first.edges.find(e=>e.from===pages[0]!.id)?.to,pages[1]!.id)
  }finally{session.close()}
  console.log('Verified GBrain',auth,'discovery, grant, renewal, coverage, vector scores, bulk and native graph reads.')
}
void loopback().catch(error=>{console.error(error instanceof Error?error.name+' '+error.message:'Loopback test failed');process.exitCode=1})
