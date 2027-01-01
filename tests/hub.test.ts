import { generateKeyPairSync,randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test,{ type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { publicId } from '../src/bridge/local'
import type { Provider,StreamEvent } from '../src/core/connections'
import type { Input } from '../src/core/contracts'
import { refOf,type GraphEdit } from '../src/core/graph'
import { versionOf } from '../src/core/agents'
import { HubClient } from '../src/hub/client'
import { accept,activate,prepare } from '../src/hub/handoff'
import { Hub } from '../src/hub/owner'
import { snapshot } from '../src/hub/snapshot'
import { restore } from '../src/hub/restore'
import { enroll } from '../src/main/approvals'
import { request,route,pending } from './helpers'
import { cleanup,localLease,sample,storagePlan } from './hubFixture'
import { peerReply,task } from './debateFixture'

const box={ x:140,y:90,width:340,height:220 }
const key=()=>generateKeyPairSync('ed25519').privateKey

async function fixture(t:TestContext) {
  const { db,store,root,lease,workspace,id,projectId,attempt,agent }=await sample(t)
  const { plan,identity }=await storagePlan(t)
  const alt=store.create(projectId)
  const other=pending(alt)
  store.commit({ attempt:other,selectionAtStart:null,newPrompt:{ parentId:null,text:'Separate branch' } })
  store.save({ ...other,text:'ONLY_SECOND_SUBJECT',status:'completed' })
  const a=key(),b=key(),c=key()
  const authorize=(k:ReturnType<typeof key>,viewer=false)=>enroll(db,publicId(k),viewer?'observer':'editor',Date.now()+3600000,
    viewer?projectId:undefined)
  const alice=authorize(a),bob=authorize(b),reader=authorize(c,true)
  const lockedId=randomUUID()
  db.prepare("INSERT INTO profiles VALUES (?,?,'openai','https://api.openai.com/v1','apiKey','OpenAI API · separately billed',NULL,?,1)")
    .run(lockedId,'Locked test',randomUUID())
  const group=versionOf(store.definitions.change({ op:'save',data:{ kind:'group',name:'Orchard agents',
    slots:['A','B','C','D'].map(alias=>({ id:randomUUID(),alias,agent:versionOf(agent) })) } }))
  lease.close()
  const source=await localLease(t,root)
  const { checkpoint }=await prepare(source,'hub',plan)
  source.close()
  const accepting=await localLease(t,root)
  const target=accept(accepting,checkpoint.digest)
  accepting.close()
  const generation=Promise.withResolvers<void>()
  const calls:(readonly Input[])[]=[]
  const config={ waiting:false,stopAt:'' }
  const provider:Provider={ models:async()=>[route.model],inspect:async()=>route,
    async *stream(_,input,signal):AsyncGenerator<StreamEvent> {
      calls.push(input)
      const job=task(input)
      if (config.waiting || job?.marker===config.stopAt) {
        yield { kind:'text',text:'Beginning ' }
        await Promise.race([generation.promise,new Promise<void>(done=>signal.addEventListener('abort',()=>done(),{ once:true }))])
        if (signal.aborted) return
      }
      yield { kind:'text',text:peerReply(input) ?? 'Generated '+calls.length }
      yield { kind:'end',status:'completed' }
    } }
  const launch=async()=>{
    const owner=new Hub(await localLease(t,root),provider)
    cleanup(t).hosts.push(()=>owner.close())
    await owner.start()
    return owner
  }
  const owner=await launch()
  const client=(secret:ReturnType<typeof key>)=>{
    const instance=new HubClient(root,target,secret)
    cleanup(t).hosts.push(()=>instance.close())
    return instance
  }
  const left=client(a),right=client(b),viewer=client(c)
  const [first,second,watch]=await Promise.all([left.attach(),right.attach(),viewer.attach()])
  const current=owner.runtime.store
  return { root,workspace,id,alt,attempt,other,projectId,owner,store:current,db:current.library.db,group,
    left,right,viewer,first,second,watch,client,a,b,c,alice,bob,reader,lockedId,config,generation,calls,target,launch,plan,identity }
}

test('hub editors cannot reopen trashed conversations or authorize permanent Trash deletion',async t=>{
  const { store,left,id,alt,projectId,owner,a,first }=await fixture(t)
  await left.invoke('open',alt)
  store.organize({folders:{},chats:{[id]:{state:'trash'}}})
  await assert.rejects(left.invoke('open',id),{issue:'restricted'})
  assert.equal((await left.invoke('list',undefined)).currentId,alt)
  const { stamp }=store.library.previewTrash(projectId)
  for (const [method,input] of [['previewTrash',projectId],['emptyTrash',{projectId,stamp,confirmed:true}]]) {
    const reply=await owner.handle(publicId(a),{...first.session,op:'command',method,operation:randomUUID(),input})
    assert.equal(reply.ok,false)
  }
  store.organize({folders:{},chats:{}})
  assert.equal((await left.invoke('open',id)).conversation.id,id)
})

test('P6-02 two independently signed clients reconnect in reverse order, operation replay, revocation, lock and cursor',async t=>{
  const f=await fixture(t)
  const { left,right,viewer,id,alt,attempt,other,store,config,lockedId,owner,calls,a,b,watch,client }=f
  await assert.rejects(client(key()).attach(),{ issue:'restricted' })
  assert.equal((await left.invoke('profiles',undefined)).find(p=>p.id===lockedId)?.available,false)
  await assert.rejects(left.invoke('models',lockedId),{ issue:'hubLocked' })
  await assert.rejects(left.invoke('preview',{ ...request(id),profileId:lockedId }))
  assert.equal(calls.length,0)
  await assert.rejects(viewer.invoke('open',id),{ issue:'restricted' })
  const injected={...request(id),nodeSettings:{choices:{browser:{kind:'service' as const,id:'a'.repeat(64),permission:'automatic' as const}}}}
  await assert.rejects(left.invoke('preview',injected),{issue:'hubLocal'})
  for(const method of ['browser','toolSettings','review','resultResource','runtime']){
    const reply=await owner.handle(publicId(a),{...f.first.session,op:'command',method,
      operation:randomUUID(),input:{op:'status',chat:id,anchor:null}})
    assert.equal(reply.ok,false)
  }
  assert.equal(calls.length,0)
  const auth=await owner.handle(publicId(a),{ ...f.first.session,version:2,op:'events',after:0 })
  assert.equal(auth.ok,false)
  const stale=await owner.handle(publicId(a),{ ...f.first.session,revision:9,op:'events',after:0 })
  assert.equal(stale.ok,false)
  await left.invoke('open',id)
  await right.invoke('open',id)
  await left.invoke('saveView',{ conversationId:id,view:{ collapsed:[],positions:{},viewport:null,pinned:[attempt.answerId] } })
  await right.invoke('saveView',{ conversationId:id,view:{ collapsed:[attempt.promptId],positions:{},viewport:null } })
  await right.invoke('select',{ conversationId:id,messageId:attempt.promptId })
  config.waiting=true
  const input=request(id,attempt.answerId,'Approved once')
  const preview=await left.invoke('preview',input)
  const operationId=randomUUID()
  const req={ ...input,operationId,stamp:preview.stamp }
  await assert.rejects(right.invoke('start',req),{ issue:'consent' })
  const ref=await left.invoke('start',req)
  assert.equal(calls.length,1)
  await assert.rejects(right.invoke('cancel',ref))
  await left.invoke('select',{ conversationId:id,messageId:attempt.answerId })
  const otherInput=request(alt,other.answerId,'Reviewed separately')
  const otherPreview=await right.invoke('preview',otherInput)
  left.close();right.close()
  f.generation.resolve()
  const notice=await viewer.events(watch.cursor)
  assert.equal(notice.events[0]?.kind,'activity')
  assert.doesNotMatch(JSON.stringify(notice),/Generated|Approved once|LOCAL_BRANCH/)
  const second=client(b),first=client(a)
  await second.attach()
  await first.attach()
  assert.equal((await second.invoke('open',id)).conversation.selectedId,attempt.promptId)
  const reopened=await first.invoke('open',id)
  assert.equal(reopened.conversation.selectedId,attempt.answerId)
  assert.equal(reopened.messages.at(-1)?.text,'Beginning Generated 1')
  assert.deepEqual(reopened.view.pinned,[attempt.answerId])
  assert.deepEqual((await second.invoke('open',id)).view.collapsed,[attempt.promptId])
  assert.equal(store.list().currentId,alt)
  assert.equal(store.read(id).view.pinned,undefined)
  assert.deepEqual(await first.invoke('start',req),ref)
  await assert.rejects(first.invoke('start',{ ...req,text:'Substitution' }),{ issue:'conflict' })
  await assert.rejects(second.invoke('start',{ ...otherInput,stamp:otherPreview.stamp,operationId }),{ issue:'consent' })
  const authorized=await second.invoke('preview',otherInput)
  const fresh={ ...otherInput,stamp:authorized.stamp,operationId }
  const result=await second.invoke('start',fresh)
  assert.notEqual(result.attemptId,ref.attemptId)
  assert.equal(calls.length,2)
  assert.equal((await first.events(100000)).gap,true)
  owner.revoke(f.bob)
  await assert.rejects(second.invoke('start',fresh),{ issue:'restricted' })
  f.owner.close()
  const restarted=await f.launch()
  const retry=client(a)
  await retry.attach()
  assert.deepEqual(await retry.invoke('start',req),ref)
  assert.equal(calls.length,2)
  assert.equal(restarted.health().active,0)
  const transfer={ conversationId:id,source:{ id:attempt.answerId,revision:0 },start:0,end:5,confirmed:true as const }
  const transferId=randomUUID()
  const copied=await retry.invoke('transfer',transfer,transferId)
  assert.deepEqual(await retry.invoke('transfer',transfer,transferId),copied)
  assert.equal((await retry.invoke('list',undefined)).currentId,copied.conversationId)
  assert.equal(restarted.runtime.store.list().currentId,alt)
})

test('P6-05 independent AI summary reviews, edits, client-bound consent, protected activity and revocation',async t=>{
  const f=await fixture(t)
  const { left,right,viewer,id,alt,attempt,other,calls }=f
  // The workspaces share an execution route but these two sources have
  // different access scopes. Leave automatic project recall enabled.
  const projectId=f.store.library.change({ op:'create',name:'Separate reviewer' })
  f.store.library.change({ op:'move',projectId,chats:[alt] })
  const refresh=await viewer.events(f.watch.cursor)
  assert.deepEqual(refresh,{cursor:f.watch.cursor+1,gap:true,events:[]})
  const prepareReview=async(client:HubClient,conversationId:string,answerId:string,edit:string)=>{
    await client.invoke('saveView',{ conversationId,view:{ summaryMode:'model',collapsed:[],positions:{},viewport:null } })
    const input={ ...request(conversationId,answerId,'Final '+edit),summaryIds:[answerId] }
    const plan=await client.invoke('preview',input)
    assert.equal(plan.summaryRequests,1)
    const op=randomUUID()
    const summary=await client.invoke('generateSummaries',{ stamp:plan.stamp,confirmed:true },op)
    assert.deepEqual(await client.invoke('generateSummaries',{ stamp:plan.stamp,confirmed:true },op),summary)
    const reviewed=await client.invoke('reviseSummaries',{ stamp:summary.stamp,texts:[edit] })
    assert.ok(reviewed.messages.some(m=>m.modelSummary && m.content.endsWith(edit)))
    return { ...input,stamp:reviewed.stamp,operationId:randomUUID() }
  }
  const [one,two]=await Promise.all([prepareReview(left,id,attempt.answerId,'ALICE_EDIT'),prepareReview(right,alt,other.answerId,'BOB_EDIT')])
  assert.equal(calls.length,2)
  assert.deepEqual(await left.invoke('savedSummaries',id),[{ messageId:attempt.answerId,text:'ALICE_EDIT' }])
  assert.deepEqual(await right.invoke('savedSummaries',id),[])
  await assert.rejects(viewer.invoke('savedSummaries',id),{ issue:'restricted' })
  await assert.rejects(viewer.invoke('reviseSummaries',{ stamp:one.stamp,texts:['Inject'] }),{ issue:'restricted' })
  await assert.rejects(right.invoke('reviewRegeneration',{ stamp:one.stamp,messageId:attempt.answerId }),{ issue:'consent' })
  const review=await left.invoke('preview',{ ...request(id,attempt.answerId,'Check summary'),summaryIds:[attempt.answerId] })
  assert.equal(review.summaryRequests,undefined)
  const replace=await left.invoke('reviewRegeneration',{ stamp:review.stamp,messageId:attempt.answerId })
  assert.deepEqual(replace.summarySources,[attempt.answerId])
  await left.invoke('decline',replace.stamp)
  assert.equal(calls.length,2)
  await assert.rejects(right.invoke('start',one),{ issue:'consent' })
  await assert.rejects(left.invoke('start',two),{ issue:'consent' })
  await right.invoke('decline',one.stamp)
  right.close()
  const bob=f.client(f.b)
  await bob.attach()
  await assert.rejects(bob.invoke('start',two),{ issue:'consent' })
  const edited=await bob.invoke('preview',{ ...request(alt,other.answerId,'Final BOB_EDIT'),summaryIds:[other.answerId] })
  assert.ok(JSON.stringify(edited).includes('BOB_EDIT'))
  await bob.invoke('start',{ ...two,stamp:edited.stamp })
  f.owner.revoke(f.alice)
  await assert.rejects(left.invoke('start',one),{ issue:'restricted' })
  assert.equal(calls.length,3)
  assert.match(JSON.stringify(calls[2]),/BOB_EDIT/)
  assert.doesNotMatch(JSON.stringify(calls[2]),/ALICE_EDIT|LOCAL_BRANCH|ONLY_SECOND_SUBJECT/)
  const feed=await f.owner.handle(publicId(f.c),{ ...f.watch.session,op:'events',after:refresh.cursor },AbortSignal.abort())
  assert.deepEqual(feed,{ ok:true,value:{ cursor:refresh.cursor,gap:false,events:[] } })
})

test('P6-05 exact restored graph, orphaned anchor, approved summary, protected sources and interrupted round three',async t=>{
  const f=await fixture(t)
  const { id,store,attempt,left,group,owner,db,root,plan,identity }=f
  const edit=(edit:GraphEdit)=>store.graph.edit({ conversationId:id,expected:store.graph.head(id).revision,edit })
  const document=store.graph.insert(id,0,{ kind:'document',title:'Source',body:'Stable anchor',sources:[] },box).materials[0]!
  const anchor=edit({ op:'excerpt',source:refOf(document),page:1,start:0,end:6,title:'Evidence',box }).materials.at(-1)!
  edit({ op:'create',kind:'frame',title:'Research',members:[anchor.id],box })
  edit({ op:'label',id:attempt.answerId,label:'Decision' })
  const props={ conversationId:id,profileId:'ollama',model:route.model }
  const preview=await left.invoke('synthesis',{ ...props,sources:[refOf(anchor)],method:'model',operation:'Synthesize' })
  await assert.rejects(f.right.invoke('generateCard',{ stamp:preview.stamp,confirmed:true }))
  const operation=randomUUID()
  const ready=await left.invoke('generateCard',{ stamp:preview.stamp,confirmed:true },operation)
  assert.deepEqual(await left.invoke('generateCard',{ stamp:preview.stamp,confirmed:true },operation),ready)
  assert.equal(f.calls.length,1)
  await left.invoke('saveCard',{ stamp:ready.stamp,title:'Reviewed',text:'APPROVED_SYNTHESIS',box })
  edit({ op:'remove',id:document.id })
  db.prepare("INSERT INTO restricted_items VALUES (?,?,'deleted')").run(f.other.answerId,f.alt)
  f.config.stopAt='C3'
  const review=await left.invoke('reviewDebate',{ ...props,ref:group,question:'Evaluate recovery',origin:attempt.answerId,
    sources:[],memory:[],branch:true })
  await assert.rejects(f.right.invoke('launchDebate',{ stamp:review.stamp,confirmed:true,expected:store.graph.head(id).revision,box }))
  const run=await left.invoke('launchDebate',{ stamp:review.stamp,confirmed:true,expected:store.graph.head(id).revision,box })
  for (let i=0;i<240 && !f.calls.some(input=>task(input)?.marker==='C3');i++) await delay(10)
  assert.equal(task(f.calls.at(-1)!)?.marker,'C3')
  const before=f.calls.length
  const current=store.graphState(id)
  assert.deepEqual(current.stale[anchor.id],[document.id])
  assert.equal(current.labels[attempt.answerId],'Decision')
  assert.ok(current.materials.some(m=>m.kind==='frame'))
  const checkpoint=await snapshot(db,root,plan)
  const copy=await localLease(t)
  const report=await restore(copy,join(plan.destination,checkpoint.file),checkpoint.digest,identity)
  assert.equal(report.pausedDebate && report.branch && report.scopedMemory,true)
  assert.equal(f.calls.length,before)
  owner.close()
  activate(copy,'standalone',f.workspace,true,{ isolated:'I isolated the missing owner '+f.workspace })
  const restored=copy.open('standalone')
  assert.deepEqual(restored.graphState(id),current)
  assert.equal(restored.read(f.alt).messages.at(-1)!.restricted,true)
  assert.equal(restored.library.search({ projectId:f.projectId,query:'APPROVED_SYNTHESIS' }).matches.length,1)
  assert.equal(restored.library.search({ projectId:f.projectId,query:'ONLY_SECOND_SUBJECT' }).matches.length,0)
  assert.equal(restored.library.db.prepare('SELECT state FROM debate_runs WHERE id=?').get(run.id)?.state,'interrupted')
  assert.equal(restored.library.db.prepare('SELECT count(*) AS n FROM debate_slots WHERE accepted IS NOT NULL').get()!.n,10)
  assert.equal(f.calls.length,before)
})

test('P6-02 resuming an event cursor cannot recover answer text after a source is restricted',async t=>{
  const { left,id,first,store,db }=await fixture(t)
  const input=request(id,null,'Check activity')
  const preview=await left.invoke('preview',input)
  const ref=await left.invoke('start',{...input,operationId:randomUUID(),stamp:preview.stamp})
  await t.waitFor(()=>assert.ok(!store.hasOpen(id)))
  const before=await left.events(first.cursor)
  assert.match(JSON.stringify(before),/Generated 1/)
  db.prepare("INSERT INTO restricted_items VALUES (?,?,'revoked')").run(ref.answerId,id)
  const after=await left.events(first.cursor)
  assert.doesNotMatch(JSON.stringify(after),/Generated 1/)
  assert.ok(after.gap)
  assert.equal((await left.invoke('open',id)).messages.at(-1)?.restricted,true)
})

test('Move · Hub invalidates pending and replayed events without sending content or delegating project controls',async t=>{
  const {store,left,viewer,owner,first,watch,alt,projectId,a}=await fixture(t)
  const before=await left.invoke('library',alt)
  const project=store.library.change({op:'create',name:'New home'})
  const move={op:'move',projectId:project,chats:[alt]} as const
  const command=await owner.handle(publicId(a),{...first.session,op:'command',method:'project',operation:randomUUID(),input:move})
  assert.equal(command.ok,false)
  assert.equal((await left.invoke('open',alt)).conversation.projectId,projectId)
  const waiting=[left.events(first.cursor),viewer.events(watch.cursor)]
  owner.runtime.memory.changeProject({...move,chats:[alt]})
  const [editor,observer]=await Promise.all(waiting)
  for(const update of [editor!,observer!,await left.events(first.cursor)]){
    assert.ok(update.gap)
    assert.deepEqual(update.events,[])
    assert.doesNotMatch(JSON.stringify(update),/ONLY_SECOND_SUBJECT|New home/)
  }
  assert.equal((await left.invoke('open',alt)).conversation.projectId,project)
  store.library.change({op:'move',projectId,chats:[alt]})
  assert.ok((await left.events(editor!.cursor)).gap)
  assert.notEqual((await left.invoke('library',alt)).version,before.version)
})
