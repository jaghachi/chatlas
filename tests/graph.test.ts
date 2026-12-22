import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { copyFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { Connections, type Provider } from '../src/core/connections'
import { type Input } from '../src/core/contracts'
import { type GraphEdit, refOf } from '../src/core/graph'
import { chronology, localDay, tickLabel, ticks } from '../src/core/timeline'
import { readLocalDocument } from '../src/main/storage/document'
import { scan } from '../src/renderer/src/components/stroke'
import { Replay } from '../src/core/replay'
import { check } from '../src/core/errors'
import { Synthesis } from '../src/core/synthesis'
import { Turns } from '../src/core/turns'
import { SQLiteStore } from '../src/main/storage'
import { migrate } from '../src/main/storage/schema'
import { verifyDatabase } from '../src/main/storage/migrations'
import { request, route, temporary } from './helpers'

const box = { x: 555, y: -40, width: 368, height: 204 }
function fixture(t: TestContext) {
  const env = temporary(t)
  const { store, id } = env
  const calls: Input[][] = []
  const provider: Provider = {
    async models() { return [route.model] },
    async inspect() { return route },
    async *stream(_,input) {
      calls.push([...input])
      yield { kind: 'text', text: 'Answer ' + calls.length }
      yield { kind: 'end', status: 'completed' }
    }
  }
  const connections = new Connections(store,provider)
  const turns = new Turns(store,connections,() => {})
  t.after(() => turns.shutdown())
  function edit(edit: GraphEdit, expected = store.graph.head(id).revision) {
    return store.graph.edit({ conversationId: id, edit, expected })
  }
  function note(title: string) {
    return edit({ op: 'create', kind: 'note', title, body: title + ' content', box }).materials.at(-1)!
  }
  return { ...env, connections, turns, calls, edit, note, provider }
}

test('VG-01 rollback preserves the old database and a separately usable migration snapshot', t => {
  const { filename } = temporary(t)
  const copy = join(dirname(filename), 'legacy.sqlite')
  {
    using db = new DatabaseSync(copy)
    migrate(db,4)
    db.exec("INSERT INTO conversations(id,title,createdAt,updatedAt) VALUES ('old','before',1,1); CREATE TABLE graph_history(dummy TEXT)")
  }
  assert.throws(() => new SQLiteStore(copy), { issue: 'storage' })
  const dir = join(dirname(copy),'migration-recovery')
  const backup = join(dir,readdirSync(dir)[0]!)
  const restore = join(dirname(copy),'restored.sqlite')
  copyFileSync(backup,restore)
  for (const file of [copy,restore]) {
    using db = new DatabaseSync(file,{ readOnly: true })
    verifyDatabase(db,4)
    assert.equal(db.prepare("SELECT title FROM conversations WHERE id='old'").get()?.title,'before')
    assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='graph_states'").get(), undefined)
  }
})

test('VG-02 local day grouping and stable ordering with ties, missing timestamps and 10,000 messages', () => {
  const today = new Date(2026,5,1,0,0,1).getTime()
  const rows = Array.from({ length:10000 },(_,i) => ({
    id:String(i), ordinal:i + 1, createdAt:i < 2 ? today - 2000 : today, updatedAt:today,
    role:'user' as const, status:'completed' as const, parentId:null, generation:null, text:'m' + i,
    conversationId:'x', ...(i === 10 && { unknownTime:true as const })
  }))
  const entries = chronology(rows)
  assert.equal(entries[0]!.day,'2026-05-31')
  assert.equal(entries[2]!.day,localDay(today))
  assert.equal(entries.at(-1)?.id,'10')
  assert.equal(entries.at(-1)?.day,'')
  assert.ok(ticks(entries,48).length <= 48)
  assert.deepEqual(ticks(entries,48).flat(),entries)
  assert.ok(ticks(entries,48).every(group=>group.every(entry=>entry.day===group[0]!.day)))
  assert.equal(tickLabel(ticks(entries,3)[0]!),'2 items · 2026-05-31')
  const days=entries.slice(0,12).map((row,i)=>({...row,day:'2026-06-'+String(i+1).padStart(2,'0')}))
  assert.deepEqual(ticks(days,4).flat(),days)
  assert.equal(tickLabel(ticks(days,4)[3]!),'3 items · 2026-06-10 to 2026-06-12')
})

test('local reader preserves text and page boundaries and rejects unsupported files without exposing paths', async t => {
  const { filename } = temporary(t)
  writeFileSync(filename + '.md','First page\fSecond page')
  const doc = await readLocalDocument(filename + '.md')
  assert.equal(doc.body,'First page\fSecond page')
  assert.equal(doc.title,'tree.sqlite.md')
  assert.ok(!JSON.stringify(doc).includes(dirname(filename)))
  await assert.rejects(readLocalDocument(filename),{ issue:'document' })
  writeFileSync(filename + '.pdf','no document')
  await assert.rejects(readLocalDocument(filename + '.pdf'),{ issue:'document' })
})

test('VG-05 a reviewed merge preserves raw sources and sends exactly the applied text from a new root', async t => {
  const { id, note, turns, connections, calls, store, edit } = fixture(t)
  const synthesis = new Synthesis(store.graph,connections)
  const a = note('RAW_A'), b = note('RAW_B'), c = note('RAW_C')
  note('PRIVATE')
  const input = { conversationId:id, profileId:route.profile.id, model:route.model, operation:'Synthesize' as const,
    method:'model' as const, sources:[a,b,c].map(refOf) }
  const review = await synthesis.preview(input)
  assert.equal(calls.length,0)
  const ready = await synthesis.generate(review.stamp,true)
  assert.equal(ready.result,'Answer 1')
  const saved = synthesis.save(review.stamp,'Summary','SUMMARY_APPROVED_V2',box)
  assert.equal(calls.length,1)
  assert.doesNotMatch(JSON.stringify(calls[0]),/PRIVATE/)
  const card = saved.materials.at(-1)!
  assert.equal(card.original,'Answer 1')
  assert.deepEqual(card.sources,input.sources)
  assert.throws(() => synthesis.save(review.stamp,'Summary','Additional',box),{ issue:'consent' })
  const req = { ...request(id),materials:[refOf(card)] }
  const preview = await turns.preview(req)
  const ref = await turns.start({ ...req,stamp:preview.stamp,operationId:randomUUID() })
  await t.waitFor(() => assert.ok(!store.hasOpen(id)))
  assert.equal(JSON.stringify(calls[1]).split('SUMMARY_APPROVED_V2').length,2)
  assert.doesNotMatch(JSON.stringify(calls[1]),/RAW_|PRIVATE/)
  const graph = edit({ op:'revise',id:a.id,title:'New version',body:'CHANGED' })
  assert.deepEqual(Object.keys(graph.stale).sort(),[card.id,ref.answerId].sort())
  assert.equal(store.graph.sent(id,ref.answerId)?.messages[0]?.content,preview.messages[0]!.content)
  assert.equal(calls.length,2)
})

test('VG-03 atomic cut, invalid reconnection, cycle prevention, ownership, undo and redo', t => {
  const { store, id, edit, note, filename, reopen } = fixture(t)
  const a = note('A'), b = note('B'), c = note('C'), d = note('D')
  const link = (source: string, target = d.id) => ({ source,target,kind: 'context' as const, order: 0, enabled: true })
  for (const source of [a,b,c]) edit({ op: 'wire', link: link(source.id) })
  const ready = store.graphState(id)
  const ids = ready.links.map(l => l.id)
  assert.throws(() => edit({ op: 'wire', link: link(d.id,a.id) }), { issue: 'cycle' })
  assert.throws(() => edit({ op: 'wire', link: link(c.id) }), { issue: 'duplicate' })
  assert.throws(() => edit({ op: 'wire', id: ids[0], link: link(randomUUID()) }), { issue: 'history' })
  assert.throws(() => edit({ op: 'cut', ids }, ready.revision - 1), { issue: 'changed' })
  assert.throws(() => store.graph.revision(store.create(),a), { issue: 'unavailable' })
  assert.throws(() => edit({ op: 'cut', ids: [...ids, randomUUID()] }), { issue: 'changed' })
  {
    using db = new DatabaseSync(filename)
    db.exec("CREATE TRIGGER broken BEFORE INSERT ON activity BEGIN SELECT RAISE(ABORT,'Fail'); END")
    assert.throws(() => edit({ op: 'cut', ids }), { issue: 'storage' })
    db.exec('DROP TRIGGER broken')
  }
  assert.deepEqual(store.graphState(id),ready)
  assert.equal(edit({ op: 'cut',ids }).links.length,0)
  assert.deepEqual(edit({ op: 'undo' }).links,ready.links)
  assert.equal(edit({ op: 'redo' }).links.length,0)
  const after = edit({ op: 'undo' })
  assert.deepEqual(reopen().graphState(id),after)
  assert.deepEqual(reopen().graphState(id),after)
})

test('VG-04 and VG-06 selected passages only, no transitive content, stale revisions and exact historical inputs', async t => {
  const { store, id, edit, note, turns, calls } = fixture(t)
  note('DO_NOT_ATTACH_N2')
  const doc = store.graph.insert(id,1,{ kind:'document',title:'Book',body:'Private\fRead only this line',sources:[] },box).materials[1]!
  const excerpt = (page: number,end: number) => edit({ op: 'excerpt',source:refOf(doc),page,start:0,end,title:'Selection',box }).materials.at(-1)!
  excerpt(1,7)
  const second = excerpt(2,14)
  const input = { ...request(id), materials: [refOf(second)] }
  const { stamp } = await turns.preview(input)
  edit({ op: 'arrange',moves:[{ id:doc.id, box:{ ...box,x:-800 } }] })
  const session = await turns.start({ ...input, stamp, operationId:randomUUID() })
  await t.waitFor(() => assert.ok(!store.hasOpen(id)))
  assert.match(JSON.stringify(calls),/Read only this/)
  assert.doesNotMatch(JSON.stringify(calls),/Private|DO_NOT_ATTACH_N2|line/)
  const before = store.graph.sent(id,session.answerId)!
  assert.deepEqual(before.messages.map(({role,content}) => ({role,content})),calls[0])
  const result = edit({ op: 'remove',id:doc.id })
  assert.deepEqual(result.stale[second.id],[doc.id])
  assert.deepEqual(result.stale[session.answerId],[second.id])
  assert.deepEqual(store.graph.sent(id,session.answerId),before)
  assert.throws(() => store.graph.revision(id,refOf(doc)),{ issue:'unavailable' })
  assert.equal(calls.length,1)
})

test('VG-03 a stroke crossing the same projected path twice has one hit under pan and zoom', () => {
  const lines = [1,2,3,4,9].map(x => ({ id:String(x),points:[{ x,y:-1 },{ x,y:2 }] }))
  const hits = new Set<string>()
  for (const zoom of [.22,1.6]) {
    const local = (x:number) => ({ x:(x-32)/zoom,y:(50-50)/zoom })
    scan(lines,local(32),local(32+5*zoom),hits)
    scan(lines,local(32+5*zoom),local(32),hits)
    assert.deepEqual([...hits],['1','2','3','4'])
  }
})

test('VG-04 local PDF text extraction preserves pages and does not execute document content', async t => {
  const { filename } = temporary(t)
  function page(content:number) {
    return '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /MediaBox [0 0 500 500] /Contents ' + content + ' 0 R >>'
  }
  function stream(text:string) {
    const line = 'BT /F1 14 Tf 40 440 Td (' + text + ') Tj ET'
    return '<< /Length ' + line.length + ' >>\nstream\n' + line + '\nendstream'
  }
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>',
    page(6),page(7),'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',stream('Page one'),stream('Page two')]
  let pdf = '%PDF-1.4\n'
  let xref = 'xref\n0 8\n0000000000 65535 f \n'
  for (const [i,body] of objects.entries()) {
    xref += String(pdf.length).padStart(10,'0') + ' 00000 n \n'
    pdf += (i+1) + ' 0 obj\n' + body + '\nendobj\n'
  }
  pdf += xref + 'trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n' + pdf.length + '\n%%EOF\n'
  writeFileSync(filename+'.pdf',pdf)
  const doc = await readLocalDocument(filename+'.pdf')
  assert.deepEqual(doc.body.split('\f').map(x => x.trim()),['Page one','Page two'])
})

test('VG-05 multi-batch synthesis resumes only failed work and cancellation discards partial results', async t => {
  const { id,store,provider,connections,edit } = fixture(t)
  const source = edit({ op:'create',kind:'text',title:'Long',body:'🌟'.repeat(5000),box }).materials[0]!
  const service = new Synthesis(store.graph,connections)
  const input = { conversationId:id, profileId:route.profile.id, model:route.model, operation:'Compare' as const,
    method:'model' as const, sources:[refOf(source)] }
  const calls:string[] = []
  let cancel = ''
  provider.stream = async function* (_,messages) {
    calls.push(messages[1]!.content)
    if (calls.length === 2) throw Error('simulated interruption')
    if (cancel) service.cancel(cancel)
    yield { kind:'text',text:'Part' + calls.length }
    yield { kind:'end',status:'completed' }
  }
  const review = await service.preview(input)
  assert.ok(review.batches.length >= 3)
  assert.equal(review.batches.join('').includes('�'),false)
  await assert.rejects(service.generate(review.stamp,true))
  assert.equal(service.progress(review.stamp),1)
  assert.throws(() => service.save(review.stamp,'Bad','Unfinished',box))
  const done = await service.generate(review.stamp,true)
  assert.ok(done.result)
  assert.deepEqual(calls.slice(0,3),[review.batches[0],review.batches[1],review.batches[1]])
  assert.match(calls.at(-1)!,/Combine the following/)
  const other = await service.preview({ ...input,operation:'Find contradictions' })
  cancel = other.stamp
  await assert.rejects(service.generate(cancel,true))
  assert.throws(() => service.save(cancel,'Bad','Unfinished',box))
  assert.equal(store.graphState(id).materials.length,1)
})

test('VG-06 exact stale DAG, frozen plan, sibling preservation, deduplication, failure recovery and revocation', async t => {
  const { id,store,connections,turns,calls,edit,filename,note } = fixture(t)
  const a = note('Source')
  const others = note('Other')
  const synthesis = new Synthesis(store.graph,connections)
  const merge = async (title:string,sources:typeof a[]) => {
    const input = { conversationId:id, profileId:route.profile.id, model:route.model, operation:'Synthesize' as const,
      method:'model' as const, sources:sources.map(refOf) }
    const review = await synthesis.preview(input)
    const result = await synthesis.generate(review.stamp,true)
    return synthesis.save(review.stamp,title,result.result!,box).materials.at(-1)!
  }
  const b = await merge('Left',[a])
  const c = await merge('Right',[a,others])
  const d = await merge('Shared',[b,c])
  const input = { ...request(id),materials:[refOf(d)] }
  const original = await turns.start({ ...input,stamp:(await turns.preview(input)).stamp,operationId:randomUUID() })
  await t.waitFor(() => assert.ok(!store.hasOpen(id)))
  const saved = store.graph.sent(id,original.answerId)!
  let allowed = true
  const replay = new Replay(store,connections,turns,() => check(allowed,'denied'))
  const revise = (body:string) => edit({ op:'revise',id:a.id,title:'Source',body })
  const now = revise('New information')
  const selected = [original.answerId,d.id,b.id,c.id,b.id]
  assert.deepEqual(Object.keys(now.stale).sort(),[b.id,c.id,d.id,original.answerId].sort())
  const plan = () => replay.plan({ conversationId:id,ids:selected })
  calls.length = 0
  const cancel = await plan()
  replay.cancel(cancel.stamp)
  await assert.rejects(replay.run(cancel.stamp,true),{ issue:'consent' })
  const old = await plan()
  revise('Later information')
  await assert.rejects(replay.run(old.stamp,true),{ issue:'changed' })
  replay.cancel(old.stamp)
  assert.equal(calls.length,0)
  const ready = await plan()
  assert.deepEqual(ready.steps.map(s => s.id),[b.id,c.id,d.id,original.answerId])
  assert.equal(ready.steps.reduce((n,s) => n+s.requests,0),4)
  edit({ op:'arrange',moves:[{ id:c.id,box:{ ...box,x:444 } }] })
  edit({ op:'undo' })
  const results = await replay.run(ready.stamp,true)
  assert.deepEqual(results.map(r => r.issue),[undefined,undefined,undefined,undefined])
  assert.equal(calls.length,4)
  assert.match(JSON.stringify(calls[0]),/Later information/)
  assert.match(JSON.stringify(calls[2]),/Answer 1.*Answer 2/)
  const sibling = results.at(-1)!.output!.id
  const chat = store.read(id)
  assert.equal(chat.conversation.selectedId,original.answerId)
  assert.equal(chat.messages.at(-1)!.parentId,chat.messages.at(-2)!.parentId)
  assert.equal(store.graph.sent(id,sibling)?.replayOf,original.answerId)
  assert.deepEqual(store.graph.sent(id,original.answerId),saved)
  assert.deepEqual(Object.keys(store.graphState(id).stale),[original.answerId])
  revise('One more edit')
  const blocked = await plan()
  allowed = false
  await assert.rejects(replay.run(blocked.stamp,true),{ issue:'denied' })
  assert.equal(calls.length,4)
  allowed = true
  replay.cancel(blocked.stamp)
  const retry = await plan()
  using db = new DatabaseSync(filename)
  db.exec("CREATE TRIGGER first_only BEFORE INSERT ON card_revisions WHEN NEW.cardId='" + b.id +
    "' BEGIN SELECT RAISE(ABORT,'Full'); END")
  const stopped = await replay.run(retry.stamp,true)
  assert.equal(stopped[0]!.issue,'storage')
  assert.ok(stopped[1]!.output)
  assert.ok(stopped[2]!.blocked && stopped[3]!.blocked)
  db.exec('DROP TRIGGER first_only')
  const count = calls.length
  const recovered = replay.recover(stopped[0]!.recovery!)
  assert.equal(recovered.cards[b.id]!.revision,3)
  assert.equal(calls.length,count)
})

test('cross-chat reviewed ranges resolve their original revision, deny nested transfers and disappear on source loss', async t => {
  const { store,filename,note,edit,id,turns,calls } = fixture(t)
  const origin = note('KEEP_THIS')
  const input = { conversationId:id,source:refOf(origin),start:0,end:4,confirmed:true as const }
  const next = store.graph.transfer(input)
  const req = { ...request(next.conversationId),materials:[next.source] }
  const preview = await turns.preview(req)
  assert.match(preview.messages[0]!.content,/KEEP$/)
  assert.doesNotMatch(preview.messages[0]!.content,/ content/)
  const current = () => store.graphState(next.conversationId).materials[0]!
  assert.equal(current().body,'KEEP')
  assert.throws(() => store.graph.transfer({ ...input,...next }),{ issue:'denied' })
  edit({ op:'revise',id:origin.id,title:'Updated',body:'REPLACEMENT' })
  assert.equal(current().body,'KEEP')
  using db = new DatabaseSync(filename)
  assert.doesNotMatch(String(db.prepare('SELECT data FROM card_revisions WHERE conversationId=?').get(next.conversationId)!.data),/KEEP_THIS/)
  edit({ op:'remove',id:origin.id })
  assert.equal(current().body,'')
  await assert.rejects(turns.start({ ...req,operationId:randomUUID(),stamp:preview.stamp }),{ issue:'unavailable' })
  assert.equal(calls.length,0)
})

test('VG-06 a reviewer is opt-in, bound to its watch and unable to consume its own critique', async t => {
  const { id,store,connections,edit,turns,calls } = fixture(t)
  const req = request(id)
  const answer = await turns.start({ ...req,stamp:(await turns.preview(req)).stamp,operationId:randomUUID() })
  await t.waitFor(() => assert.ok(!store.hasOpen(id)))
  const reviewer = edit({ op:'create',kind:'reviewer',title:'Risks',body:'Check assumptions',box }).materials[0]!
  const service = new Synthesis(store.graph,connections)
  const input = { conversationId:id,profileId:route.profile.id,model:route.model,reviewer:refOf(reviewer),
    operation:'Review now' as const,method:'model' as const,sources:store.read(id).messages.map(refOf) }
  await assert.rejects(service.preview(input),{ issue:'denied' })
  const watch = edit({ op:'wire',link:{ kind:'reviewer',source:answer.answerId,target:reviewer.id,enabled:true,order:0 } })
  const preview = await service.preview(input)
  assert.equal(calls.length,1)
  assert.match(preview.instructions,/Check assumptions/)
  const result = await service.generate(preview.stamp,true)
  const critique = service.save(preview.stamp,'Review',result.result!,box).materials.at(-1)!
  await assert.rejects(service.preview({ ...input,sources:[refOf(critique)] }),{ issue:'denied' })
  const another = await service.preview(input)
  edit({ op:'cut',ids:[watch.links[0]!.id] })
  await assert.rejects(service.generate(another.stamp,true),{ issue:'denied' })
  assert.equal(calls.length,2)
  assert.equal(store.read(id).messages.length,2)
})
