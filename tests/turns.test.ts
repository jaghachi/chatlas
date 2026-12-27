import { randomUUID } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { Connections, type Provider, type StreamEvent } from '../src/core/connections'
import { isOpen, type Change, type Input, type Route, type TurnRequest } from '../src/core/contracts'
import { Fault } from '../src/core/errors'
import { Turns } from '../src/core/turns'
import { pending, request, route, temporary } from './helpers'
import { measureContext, titleFromPrompt } from '../src/core/conversations'

const text = (value: string): StreamEvent => ({ kind: 'text', text: value })
const complete: StreamEvent = { kind: 'end', status: 'completed', reportedModel: 'actually-used' }

test('prompt titles collapse whitespace and keep the first 64 Unicode code points', () => {
  assert.equal(titleFromPrompt(), '')
  assert.equal(titleFromPrompt('  Plan\n\tmy  trip  '), 'Plan my trip')
  assert.equal(titleFromPrompt('🌍'.repeat(65)), '🌍'.repeat(64))
})

function fixture(t: TestContext) {
  const temp = temporary(t)
  const changes: Change[] = []
  const calls: { route: Route; input: readonly Input[]; signal: AbortSignal }[] = []
  const plans: (() => AsyncIterable<StreamEvent>)[] = []
  const provider: Provider = {
    async models() { return [route.model] },
    async inspect() { return { context: route.context, reserve: route.reserve, overhead: 0, digest: route.digest } },
    stream(route, input, signal) {
      calls.push({ route, input, signal })
      return plans.shift()!()
    }
  }
  const connections = new Connections(temp.store, provider)
  const turns = new Turns(temp.store, connections, e => changes.push(e))
  t.after(() => turns.shutdown())
  async function prepare(r: TurnRequest) {
    return { ...r, stamp: (await turns.preview(r)).stamp, operationId: randomUUID() }
  }
  function events(...items: StreamEvent[]) {
    plans.push(async function* () { yield* items })
  }
  function pause(first = 'before') {
    const gate = Promise.withResolvers<void>()
    plans.push(async function* () {
      yield text(first)
      await gate.promise
      yield text('late')
      yield complete
    })
    return () => gate.resolve()
  }
  return { ...temp, changes, calls, plans, events, pause, provider, connections, turns, prepare }
}

async function eventually(fn: () => boolean) {
  const before = performance.now()
  while (!fn()) {
    assert.ok(performance.now() - before < 2500, 'timed out waiting for lifecycle event')
    await wait(5)
  }
}

test('budget uses UTF-8 bytes and reserves a reply, rejects unknown/oversize contexts', async t => {
  const { id, turns, provider, calls } = fixture(t)
  const input = request(id, null, '☀️')
  let context = route.context
  provider.inspect = async () => ({ ...route, context })
  assert.equal((await turns.preview(input)).estimate, 426)
  context = 1450
  const preview = await turns.preview(input)
  assert.equal(preview.estimate, 426)
  context--
  await assert.rejects(turns.preview(input), { issue: 'budget' })
  await assert.rejects(turns.start({ ...input, stamp: preview.stamp, operationId: randomUUID() }), { issue: 'budget' })
  context = NaN
  await assert.rejects(turns.preview(input), { issue: 'unknownBudget' })
  assert.equal(calls.length, 0)
})

test('reported input usage applies only to the immutable prefix for the same model and version', async t => {
  const { id, turns, store, events, provider, prepare } = fixture(t)
  const first = request(id, null, 'Some words. '.repeat(80))
  const next = await prepare(first)
  events(text('OK'), { kind: 'end', status: 'completed', inputTokens: 250 })
  const ref = await turns.start(next)
  await eventually(() => !store.hasOpen(id))
  const follow = request(id, ref.answerId, 'more')
  const preview = await turns.preview(follow)
  assert.equal(preview.estimate, 250 + 256 + 64 + 2 + 64 + 4)
  assert.equal(preview.estimate, measureContext(preview.messages, turns.budget(preview.route)))
  assert.ok(preview.estimate < measureContext(preview.messages, preview.route))
  for (const different of [{ ...follow, tuning: { instructions: 'new' } }, { ...follow, model: 'other' },
      { ...follow, contextIds: [] }]) {
    const changed = await turns.preview(different)
    assert.equal(changed.estimate, measureContext(changed.messages, changed.route))
  }
  provider.inspect = async () => ({ ...route, digest: 'replacement' })
  const replacement = await turns.preview(follow)
  assert.equal(replacement.estimate, measureContext(replacement.messages, replacement.route))
})

test('entire branching fixture: preview = stored path = provider input, with unique sibling markers', async t => {
  const { id, store, calls, turns, events, changes, filename } = fixture(t)
  const ids: Record<string, string> = {}
  const content: Record<string, string> = {}
  // Windows requires every handle to close before the temporary archive is removed.
  using db = new DatabaseSync(filename)
  async function step(label: string, target: string | null, prompt: string, answer: string,
                      action: TurnRequest['action'], expected: string[]) {
    db.prepare('UPDATE profiles SET label=?').run(label)
    content[answer] = randomUUID()
    content[prompt] ??= randomUUID()
    const req = request(id, target && ids[target]!, action === 'answer' ? '' : content[prompt]!, action)
    req.model = label + '-simulated'
    const preview = await turns.preview(req)
    const before = calls.length
    const operationId = randomUUID()
    events(text(content[answer]!), complete)
    const ref = await turns.start({ ...req, operationId, stamp: preview.stamp })
    await eventually(() => !store.hasOpen(id))
    const attempt = store.byOperation(operationId)!
    ids[prompt] = attempt.promptId
    ids[answer] = ref.answerId
    assert.equal(calls.length, before + 1)
    const { input } = calls.at(-1)!
    assert.deepEqual(input, preview.messages.map(({ role, content }) => ({ role, content })))
    assert.deepEqual(input.map(i => i.content), expected.map(key => content[key]))
    assert.deepEqual(attempt.inputIds, expected.map(key => ids[key]))
    assert.deepEqual(attempt.inputIds, preview.messages.map(m => m.id ?? attempt.promptId))
    assert.equal(attempt.status, 'completed')
    assert.equal(attempt.reportedModel, 'actually-used')
    assert.equal(attempt.route.profile.label, label)
    assert.ok(!JSON.stringify(input).includes(id))
    return ref
  }
  await step('Local', null, 'U1', 'A1', 'continue', ['U1'])
  await step('Simulated API', 'U1', 'U1', 'A2', 'answer', ['U1'])
  await step('Simulated plan', 'A1', 'U2', 'A3', 'continue', ['U1','A1','U2'])
  await step('Simulated API', 'U2', 'U2', 'A4', 'answer', ['U1','A1','U2'])
  await step('Local', 'A2', 'U3', 'A5', 'continue', ['U1','A2','U3'])
  await step('Local', 'U2', 'U2prime', 'A6', 'edit', ['U1','A1','U2prime'])
  await step('Local', 'U1', 'U1prime', 'A7', 'edit', ['U1prime'])
  store.select(id, ids.A3!)
  store.saveView(id, { positions: { [ids.U1!]: { x: 1, y: 2 } }, collapsed: [ids.A2!], viewport: { x: 1, y: 1, zoom: 2 } })
  const { messages, conversation } = turns.open(id)
  assert.equal(calls.length, 7)
  assert.equal(conversation.selectedId, ids.A3)
  assert.equal(messages.filter(m => m.id === ids.U1).length, 1)
  assert.equal(messages.length, 12)
  assert.deepEqual(messages.filter(m => m.parentId === ids.U2).map(m => m.id), [ids.A3, ids.A4])
  assert.equal(messages.find(m => m.id === ids.A3)!.generation?.label, 'Simulated plan')
  assert.equal(messages.find(m => m.id === ids.U2prime)!.parentId, ids.A1)
  assert.equal(messages.find(m => m.id === ids.U1prime)!.parentId, null)
  assert.deepEqual(changes.map(c => c.sequence), changes.map((_,i) => i + 1))
})

test('custom context is a frozen subset of the tree, independent of its insertion point', async t => {
  const { id, store, calls, turns, prepare, events, changes } = fixture(t)
  const run = async (req: TurnRequest, result: string) => {
    events(text(result), complete)
    const payload = await prepare(req)
    await turns.start(payload)
    await eventually(() => !store.hasOpen(id))
    return store.byOperation(payload.operationId)!
  }
  const first = await run(request(id, null, 'original'), 'answer one')
  const sibling = await run(request(id, first.promptId, '', 'answer'), 'answer two')
  const child = await run(request(id, sibling.answerId, 'private prompt'), 'private answer')
  const foreign = await run(request(store.create()), 'other conversation')
  const req = { ...request(id, first.answerId, 'combine'), tuning: { instructions: 'Be concise' },
    contextIds: [sibling.answerId, first.answerId, first.promptId] }
  const preview = await turns.preview(req)
  assert.equal(preview.messages[0]!.role, 'system')
  assert.match(preview.messages[0]!.content, /^Be concise\n\nConversation tree/)
  assert.match(preview.messages[0]!.content, /1 → root, 2 → 1, 3 → 1, 4 → 2/)
  assert.deepEqual(preview.messages.slice(1).map(m => m.content), ['original','answer one','answer two','combine'])
  const payload = { ...req, stamp: preview.stamp, operationId: randomUUID() }
  await assert.rejects(turns.start({ ...payload, contextIds: [first.promptId] }), { issue: 'changed' })
  await assert.rejects(turns.start({ ...payload, fullTextIds: [first.answerId] }), { issue: 'changed' })
  assert.equal(calls.length, 4)
  events(text('combined'), complete)
  await turns.start(payload)
  await eventually(() => !store.hasOpen(id))
  const attempt = store.byOperation(payload.operationId)!
  assert.deepEqual(attempt.inputIds, [first.promptId, first.answerId, sibling.answerId, attempt.promptId])
  assert.equal(store.read(id).messages.find(m => m.id === attempt.promptId)!.parentId, first.answerId)
  assert.deepEqual(calls.at(-1)!.input, preview.messages.map(({ role, content }) => ({ role, content })))
  assert.doesNotMatch(JSON.stringify(calls.at(-1)!.input), /private|[a-f0-9]{8}-[a-f0-9]{4}/)
  await assert.rejects(turns.start({ ...payload, contextIds: [] }), { issue: 'conflict' })
  await assert.rejects(turns.start({ ...payload, fullTextIds: [first.answerId] }), { issue: 'conflict' })
  const empty = { ...request(id, child.answerId, 'just this'), contextIds: [] }
  assert.deepEqual((await turns.preview(empty)).messages.map(m => m.content), ['just this'])
  const edit = { ...request(id, child.promptId, 'replacement', 'edit'), contextIds: [sibling.answerId] }
  assert.deepEqual((await turns.preview(edit)).messages.map(m => m.content), ['answer two','replacement'])
  const retry = { ...request(id, first.promptId, '', 'answer'), contextIds: [sibling.answerId] }
  assert.deepEqual((await turns.preview(retry)).messages.slice(1).map(m => m.content), ['answer two','original'])
  for (const ids of [[foreign.answerId], [randomUUID()], [first.promptId], [sibling.answerId, sibling.answerId]]) {
    await assert.rejects(turns.preview({ ...retry, contextIds: ids }), { issue: 'history' })
  }
  events(text('partial'), { kind: 'end', status: 'failed', failure: 'provider' })
  const failed = await turns.start(await prepare(empty))
  await eventually(() => changes.at(-1)?.status === 'failed')
  await assert.rejects(turns.preview({ ...empty, contextIds: [failed.answerId] }), { issue: 'unfinished' })
})

test('automatic excerpts keep pins, instructions and recent turns, with no extra provider calls', async t => {
  const { id, store, calls, turns, events, prepare } = fixture(t)
  const run = async (req: TurnRequest, reply: string) => {
    const payload = await prepare(req)
    events(text(reply), complete)
    await turns.start(payload)
    await eventually(() => !store.hasOpen(id))
    return store.byOperation(payload.operationId)!
  }
  const pinned = 'Keep this entire specification. ' + '📝'.repeat(100)
  const long = 'Intro. ' + 'Background. '.repeat(700) + 'Decision: keep the red door. ' + 'More. '.repeat(500)
  const first = await run(request(id, null, pinned), long)
  const view = { ...store.read(id).view, pinned: [first.promptId] }
  store.saveView(id, view)
  const second = await run(request(id, first.answerId, 'Recent goal'), 'Recent answer')
  const req = { ...request(id, second.answerId, 'Next step?'), tuning: { instructions: 'Use plain text.', limit: 2200 } }
  const preview = await turns.preview(req)
  assert.equal(calls.length, 2)
  assert.equal(preview.route.reserve, 2200)
  assert.ok(preview.estimate < preview.route.context - 2200)
  assert.match(preview.messages[0]!.content, /^Use plain text\.\n\nConversation tree/)
  assert.match(preview.messages[0]!.content, /Message 1 in the numbered conversation tree is pinned/)
  assert.deepEqual(preview.messages.slice(1).filter(m => !m.summaryOf).map(m => m.content),
    [pinned, 'Recent goal', 'Recent answer', 'Next step?'])
  const summary = preview.messages.find(m => m.summaryOf)!
  assert.equal(summary.role, 'assistant')
  assert.deepEqual(summary.summaryOf, [first.answerId])
  assert.match(summary.content, /Decision: keep the red door/)
  assert.ok(summary.content.length < long.length / 5)
  await assert.rejects(turns.preview({ ...req, fullTextIds: [first.answerId] }), { issue: 'budget' })
  const short = await run(req, 'Done')
  assert.deepEqual(short.inputIds, [first.promptId, first.answerId, second.promptId, second.answerId, short.promptId])
  assert.deepEqual(calls[2]!.input, preview.messages.map(({ role, content }) => ({ role, content })))
  assert.equal(store.read(id).messages[1]!.text, long)
  store.saveView(id, { ...view, autoSummary: false })
  await assert.rejects(turns.preview(req), { issue: 'budget' })
  store.saveView(id, { ...view, pinned: [first.answerId] })
  await assert.rejects(turns.preview({ ...req, contextIds: [] }), { issue: 'budget' })
  assert.equal(calls.length, 3)
})

test('model summaries use whole branch sources on approval, isolate forks, and reuse reviewed edits for send', async t => {
  const { id, store, turns, calls, events } = fixture(t)
  const first = pending(id)
  store.commit({ attempt: first, newPrompt: { text: 'Pinned instruction', parentId: null }, selectionAtStart: null })
  store.save({ ...first, text: 'Start. Only sync on Wi-Fi. End.', status: 'completed' })
  const alt = { ...pending(id), promptId: first.promptId, inputIds: [first.promptId] }
  store.commit({ attempt: alt, newPrompt: null, selectionAtStart: first.answerId })
  store.save({ ...alt, text: 'Other branch', status: 'completed' })
  const skip = pending(id)
  store.commit({ attempt: skip, newPrompt: { text: 'Excluded question', parentId: null }, selectionAtStart: null })
  store.save({ ...skip, text: 'Excluded answer', status: 'completed' })
  store.saveView(id, { ...store.read(id).view, summaryMode: 'model', autoSummary: false, pinned: [first.promptId] })
  const ids = [first.answerId, alt.answerId]
  const req = { ...request(id, first.answerId, 'Private draft'), contextIds: ids, summaryIds: ids,
    tuning: { limit: 40, instructions: 'Private folder notes' } }
  const sources = await turns.preview(req)
  assert.equal(sources.summaryRequests, 2)
  await assert.rejects(turns.start({ ...req, stamp: sources.stamp, operationId: randomUUID() }), { issue: 'changed' })
  await assert.rejects(turns.reviseSummaries(sources.stamp, ['fake', 'fake']), { issue: 'changed' })
  assert.equal(calls.length, 0)
  events(text('Option '), text('one'), complete)
  events(text('Option two'), complete)
  const ready = await turns.generateSummaries(sources.stamp, true)
  assert.equal(ready.summaryRequests, undefined)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls.map(c => c.input[1]!.content), ['Assistant\nStart. Only sync on Wi-Fi. End.', 'Assistant\nOther branch'])
  for (const c of calls) {
    assert.deepEqual(c.input.map(m => m.role), ['system', 'user'])
    assert.doesNotMatch(JSON.stringify(c.input), /Pinned instruction|Private|Excluded|[a-f0-9]{8}-[a-f0-9]{4}/)
    assert.equal(c.route.reserve, route.reserve)
    assert.equal(c.route.tuning, undefined)
  }
  assert.deepEqual(ready.messages.filter(m => m.modelSummary).map(m => m.content),
    ['Branch summary\nOption one', 'Branch summary\nOption two'])
  assert.equal(store.read(id).messages.length, 5)
  await assert.rejects(turns.generateSummaries(sources.stamp, true), { issue: 'consent' })
  await assert.rejects(turns.reviseSummaries(ready.stamp, ['Missing a group']), { issue: 'changed' })
  const fixed = await turns.reviseSummaries(ready.stamp, ['Wi-Fi only', 'Option two'])
  assert.equal(fixed.estimate, measureContext(fixed.messages, fixed.route))
  assert.deepEqual(fixed.messages.slice(1).map(m => m.content),
    ['Pinned instruction', 'Branch summary\nWi-Fi only', 'Branch summary\nOption two', 'Private draft'])
  const changedModel = await turns.preview({ ...req, model: 'other:local' })
  assert.equal(changedModel.summaryRequests, undefined)
  assert.deepEqual(changedModel.messages, fixed.messages)
  await assert.rejects(turns.start({ ...req, model:'other:local', stamp:fixed.stamp, operationId:randomUUID() }), { issue:'changed' })
  const changedSources = await turns.preview({ ...req, summaryIds: [alt.answerId] })
  assert.equal(changedSources.summaryRequests, undefined)
  assert.deepEqual(changedSources.messages.filter(m => m.modelSummary).map(m => m.content), ['Branch summary\nOption two'])
  const final = await turns.preview({ ...req, text: 'Revised draft' })
  assert.equal(final.summaryRequests, undefined)
  assert.equal(calls.length, 2)
  const operationId = randomUUID()
  events(text('Done'), complete)
  await turns.start({ ...req, text: 'Revised draft', stamp: final.stamp, operationId })
  await eventually(() => !store.hasOpen(id))
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[2]!.input, final.messages.map(({ role, content }) => ({ role, content })))
  assert.deepEqual(store.byOperation(operationId)!.inputIds.slice(0, -1), [first.promptId, ...ids])
  assert.equal(store.read(id).messages[1]!.text, 'Start. Only sync on Wi-Fi. End.')
})

test('summary approvals expire after ten minutes while edits survive and only missing or changed nodes need generation', async t => {
  const { id, store, turns, calls, events } = fixture(t)
  const first = pending(id)
  store.commit({ attempt: first, newPrompt: { text: 'Question', parentId: null }, selectionAtStart: null })
  store.save({ ...first, text: 'Original answer', status: 'completed' })
  store.saveView(id, { ...store.read(id).view, summaryMode: 'model', autoSummary: false })
  const req = { ...request(id, first.answerId), summaryIds: [first.promptId] }
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const pendingReview = await turns.preview(req)
  t.mock.timers.tick(600_001)
  await assert.rejects(turns.generateSummaries(pendingReview.stamp, true), { issue: 'consent' })
  assert.equal(calls.length, 0)
  events(text('Prompt summary'), complete)
  const generated = await turns.generateSummaries((await turns.preview(req)).stamp, true)
  const edited = await turns.reviseSummaries(generated.stamp, ['Edited prompt'])
  t.mock.timers.tick(30 * 24 * 60 * 60_000)
  await assert.rejects(turns.start({ ...req, stamp: edited.stamp, operationId: randomUUID() }), { issue: 'changed' })
  await assert.rejects(turns.reviseSummaries(edited.stamp, ['Expired edit']), { issue: 'consent' })
  const fresh = await turns.preview(req)
  assert.equal(fresh.summaryRequests, undefined)
  assert.deepEqual(fresh.messages, edited.messages)
  const both = { ...req, summaryIds: [first.promptId, first.answerId] }
  await assert.rejects(turns.preview({ ...both, text: 'x'.repeat(route.context) }), { issue: 'budget' })
  const more = await turns.preview(both)
  assert.equal(more.summaryRequests, 1)
  assert.deepEqual(more.summarySources, [first.answerId])
  events(text('Short answer'), complete)
  const ready = await turns.generateSummaries(more.stamp, true)
  assert.deepEqual(calls.map(c => c.input[1]!.content), ['User\nQuestion', 'Assistant\nOriginal answer'])
  assert.deepEqual(ready.messages.slice(0, 2).map(m => m.content), ['Branch summary\nEdited prompt', 'Branch summary\nShort answer'])

  // Simulate a source revision that retains its original message ID.
  const read = store.read.bind(store)
  t.mock.method(store, 'read', (chat: string) => {
    const archive = read(chat)
    archive.messages.find(m => m.id === first.answerId)!.text = 'Revised answer'
    return archive
  })
  await assert.rejects(turns.start({ ...both, stamp: ready.stamp, operationId: randomUUID() }), { issue: 'changed' })
  const changed = await turns.preview(both)
  assert.deepEqual(changed.summarySources, [first.answerId])
  assert.equal(changed.messages[0]!.content, 'Branch summary\nEdited prompt')
  assert.doesNotMatch(JSON.stringify(changed), /Short answer/)
  events(text('New summary'), complete)
  await turns.generateSummaries(changed.stamp, true)
  assert.equal(calls.at(-1)!.input[1]!.content, 'Assistant\nRevised answer')
  assert.equal((await turns.preview(both)).summaryRequests, undefined)
})

test('a slow batch keeps completed nodes, stops at expiry, and requires fresh approval for the rest', async t => {
  const { id, store, turns, calls, events, pause } = fixture(t)
  const first = pending(id)
  store.commit({ attempt: first, newPrompt: { text: 'Question', parentId: null }, selectionAtStart: null })
  store.save({ ...first, text: 'Answer', status: 'completed' })
  store.saveView(id, { ...store.read(id).view, summaryMode: 'model' })
  const req = { ...request(id, first.answerId), summaryIds: [first.promptId, first.answerId] }
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const plan = await turns.preview(req)
  const release = pause('Ready ')
  const running = turns.generateSummaries(plan.stamp, true)
  await eventually(() => calls.length === 1)
  t.mock.timers.tick(600_001)
  release()
  const next = await running
  assert.equal(next.summaryIssue, 'consent')
  assert.deepEqual(next.summarySources, [first.answerId])
  assert.equal(calls.length, 1)
  assert.deepEqual((await turns.preview(req)).summarySources, [first.answerId])
  await assert.rejects(turns.generateSummaries(plan.stamp, true), { issue: 'consent' })
  await assert.rejects(turns.start({ ...req, stamp: next.stamp, operationId: randomUUID() }), { issue: 'changed' })
  events(text('Second'), complete)
  const ready = await turns.generateSummaries(next.stamp, true)
  assert.deepEqual(ready.messages.slice(0, 2).map(m => m.content), ['Branch summary\nReady late', 'Branch summary\nSecond'])
  assert.deepEqual(calls.map(c => c.input[1]!.content), ['User\nQuestion', 'Assistant\nAnswer'])
})

test('regeneration needs fresh source approval and replaces only the chosen summary after success', async t => {
  const { id, store, turns, calls, events } = fixture(t)
  const first = pending(id)
  store.commit({ attempt: first, newPrompt: { text: 'Question', parentId: null }, selectionAtStart: null })
  store.save({ ...first, text: 'Answer', status: 'completed' })
  store.saveView(id, { ...store.read(id).view, summaryMode: 'model' })
  const req = { ...request(id, first.answerId), summaryIds: [first.promptId, first.answerId] }
  const plan = await turns.preview(req)
  events(text('Question summary'), complete)
  events(text('Answer summary'), complete)
  const saved = await turns.generateSummaries(plan.stamp, true)
  const stale = await turns.preview(req)
  await assert.rejects(turns.reviewRegeneration(saved.stamp, randomUUID()), { issue: 'changed' })
  const review = await turns.reviewRegeneration(saved.stamp, first.answerId)
  assert.equal(review.regenerate, true)
  assert.deepEqual(review.summarySources, [first.answerId])
  assert.equal(calls.length, 2)
  await assert.rejects(turns.generateSummaries(saved.stamp, true), { issue: 'consent' })
  await assert.rejects(turns.start({ ...req, stamp: review.stamp, operationId: randomUUID() }), { issue: 'changed' })
  events(text('Failed'), { kind: 'end', status: 'incomplete', failure: 'length' })
  await assert.rejects(turns.generateSummaries(review.stamp, true), { issue: 'length' })
  assert.deepEqual((await turns.preview(req)).messages, saved.messages)
  events(text('Replacement'), complete)
  const ready = await turns.generateSummaries(review.stamp, true)
  assert.deepEqual(ready.messages.slice(0, 2).map(m => m.content), ['Branch summary\nQuestion summary', 'Branch summary\nReplacement'])
  assert.deepEqual(calls.slice(2).map(c => c.input[1]!.content), ['Assistant\nAnswer', 'Assistant\nAnswer'])
  await assert.rejects(turns.reviseSummaries(stale.stamp, ['old', 'old']), { issue: 'changed' })
  await assert.rejects(turns.start({ ...req, stamp: stale.stamp, operationId: randomUUID() }), { issue: 'changed' })
  assert.deepEqual((await turns.preview(req)).messages, ready.messages)
})

test('automatic model summaries split oversized Unicode sources without losing text and protect recent turns', async t => {
  const { id, store, turns, calls, events } = fixture(t)
  const first = pending(id)
  const long = 'Exact words 😃我们\n'.repeat(900)
  store.commit({ attempt: first, newPrompt: { text: 'Pin', parentId: null }, selectionAtStart: null })
  store.save({ ...first, text: long, status: 'completed' })
  const next = pending(id, [first.promptId, first.answerId])
  store.commit({ attempt: next, newPrompt: { text: 'Recent', parentId: first.answerId }, selectionAtStart: first.answerId })
  store.save({ ...next, text: 'Recent answer', status: 'completed' })
  store.saveView(id, { ...store.read(id).view, pinned: [first.promptId], summaryMode: 'model' })
  const req = request(id, next.answerId, 'Draft')
  const preview = await turns.preview(req)
  assert.ok(preview.summaryRequests! > 1)
  assert.deepEqual(preview.messages.filter(m => m.modelSummary).map(m => m.summaryOf), [[first.answerId]])
  for (let i = 0; i < preview.summaryRequests!; i++) events(text('Part ' + i), complete)
  const ready = await turns.generateSummaries(preview.stamp, true)
  assert.equal(calls.length, preview.summaryRequests)
  assert.equal(calls.map(c => c.input[1]!.content.replace(/^Assistant( \(continued\))?\n/, '')).join(''), long)
  for (const c of calls) assert.ok(measureContext(c.input, c.route) + c.route.reserve <= c.route.context)
  assert.deepEqual(ready.messages.slice(1).map(m => m.content),
    ['Pin', 'Earlier conversation summary\n' + calls.map((_, i) => 'Part ' + i).join('\n\n'), 'Recent', 'Recent answer', 'Draft'])
  const over = await turns.reviseSummaries(ready.stamp, ['long'.repeat(3000)])
  await assert.rejects(turns.start({ ...req, stamp: over.stamp, operationId: randomUUID() }), { issue: 'budget' })
  assert.equal((await turns.reviseSummaries(over.stamp, ['Fixed'])).summaryRequests, undefined)
  assert.equal(calls.length, preview.summaryRequests)
})

test('declined, changed, failed and cancelled summaries never send a draft or silently fall back', async t => {
  const { id, store, turns, calls, events, pause } = fixture(t)
  const first = pending(id)
  store.commit({ attempt: first, newPrompt: { text: 'Question', parentId: null }, selectionAtStart: null })
  store.save({ ...first, text: 'Answer', status: 'completed' })
  const view = { ...store.read(id).view, summaryMode: 'model' as const }
  store.saveView(id, view)
  const req = { ...request(id, first.answerId), summaryIds: [first.answerId] }
  const declined = await turns.preview(req)
  turns.decline(declined.stamp)
  await assert.rejects(turns.generateSummaries(declined.stamp, true), { issue: 'consent' })
  const changed = await turns.preview(req)
  store.saveView(id, { ...view, pinned: [first.promptId] })
  await assert.rejects(turns.generateSummaries(changed.stamp, true), { issue: 'changed' })
  assert.equal(calls.length, 0)
  const preview = await turns.preview(req)
  events(text('Discard me'), { kind: 'end', status: 'incomplete', failure: 'length' })
  await assert.rejects(turns.generateSummaries(preview.stamp, true), { issue: 'length' })
  events(text('  '), complete)
  await assert.rejects(turns.generateSummaries(preview.stamp, true), { issue: 'summaryIncomplete' })
  const release = pause()
  const running = turns.generateSummaries(preview.stamp, true)
  await eventually(() => calls.length === 3)
  await assert.rejects(turns.generateSummaries(preview.stamp, true), { issue: 'busy' })
  turns.decline(preview.stamp)
  assert.ok(calls[2]!.signal.aborted)
  release()
  await assert.rejects(running, { issue: 'summaryIncomplete' })
  assert.equal((await turns.preview(req)).summaryRequests, 1)
  assert.equal(store.read(id).messages.length, 2)
})

test('pinned context survives other branches and Clear, is never duplicated and invalidates stale previews', async t => {
  const { id, store, calls, turns, events, prepare } = fixture(t)
  const payload = await prepare(request(id, null, 'Original question'))
  events(text('Pinned answer'), complete)
  await turns.start(payload)
  await eventually(() => !store.hasOpen(id))
  const first = store.byOperation(payload.operationId)!
  const empty = { ...request(id, null, 'New root'), contextIds: [] }
  const stale = await prepare(empty)
  const view = store.read(id).view
  store.saveView(id, { ...view, pinned: [first.answerId], collapsed: [first.promptId] })
  await assert.rejects(turns.start(stale), { issue: 'changed' })
  const preview = await turns.preview(empty)
  assert.match(preview.messages[0]!.content, /Message 1 in the numbered conversation tree is pinned/)
  assert.deepEqual(preview.messages.slice(1).map(m => m.content), ['Pinned answer','New root'])
  assert.equal(preview.messages[1]!.pinned, true)
  await assert.rejects(turns.preview({ ...empty, summaryIds: [first.answerId] }), { issue: 'history' })
  await assert.rejects(turns.preview({ ...empty, summaryIds: [first.promptId] }), { issue: 'history' })
  store.saveView(id, { ...view, pinned: [first.promptId] })
  const retry = await turns.preview(request(id, first.promptId, '', 'answer'))
  assert.equal(retry.messages[0]!.role, 'system')
  assert.deepEqual(retry.messages.slice(1).map(m => m.content), ['Original question'])
  assert.equal(retry.messages[1]!.pinned, true)
  assert.equal((await turns.preview(request(store.create()))).messages.length, 1)
  assert.equal(calls.length, 1)
})

test('double click, operation replay and conflict, isolation across conversations and delayed events', async t => {
  const { id, store, calls, turns, prepare, pause, events, changes } = fixture(t)
  const req = await prepare(request(id))
  const release = pause()
  const [first, second] = await Promise.all([turns.start(req), turns.start(req)])
  assert.deepEqual(second, first)
  assert.equal(calls.length, 1)
  await eventually(() => changes.at(-1)?.status === 'streaming')
  const prompt = store.byOperation(req.operationId)!.promptId
  store.select(id, prompt)
  const retry = await prepare(request(id, prompt, '', 'answer'))
  await assert.rejects(turns.start(retry), { issue: 'busy' })
  await assert.rejects(turns.start({ ...req, text: 'different' }), { issue: 'conflict' })
  const other = store.create()
  events(text('other conversation'), complete)
  await turns.start(await prepare(request(other)))
  await eventually(() => !store.hasOpen(other))
  assert.throws(() => turns.cancel({ ...first, conversationId: other }), Fault)
  assert.throws(() => turns.cancel({ ...first, answerId: prompt }), Fault)
  turns.cancel(first)
  assert.ok(calls[0]!.signal.aborted)
  assert.equal(store.read(id).conversation.selectedId, prompt)
  events(text('retry'), complete)
  const next = await turns.start(retry)
  release()
  await eventually(() => !store.hasOpen(id))
  await wait(20)
  assert.deepEqual(await turns.start(req), first)
  assert.throws(() => turns.cancel(first), Fault)
  assert.notEqual(first.attemptId, next.attemptId)
  assert.equal(calls.length, 3)
  assert.deepEqual(store.read(id).messages.map(m => [m.text, m.status]),
    [['First','completed'], ['before','cancelled'], ['retry','completed']])
  assert.equal(store.read(other).messages[1]!.text, 'other conversation')
  assert.equal(store.list().currentId, other)
  assert.ok(!changes.some(e => e.text.includes('late')))
})

test('a competing operation cannot take a claimed slot, browsing during metadata or a stream is preserved', async t => {
  const { id, store, turns, prepare, pause, provider, events, calls } = fixture(t)
  events(text('A1'), complete)
  const a = await turns.start(await prepare(request(id)))
  await eventually(() => !store.hasOpen(id))
  const first = await prepare(request(id, a.answerId, 'U2'))
  const second = await prepare(request(id, a.answerId, 'U2 too'))
  const gate = Promise.withResolvers<void>()
  const inspect = provider.inspect.bind(provider)
  provider.inspect = async model => { await gate.promise; return inspect(model) }
  const release = pause()
  const pending = [turns.start(first), turns.start(second)]
  const root = store.read(id).messages[0]!.id
  store.select(id, root)
  gate.resolve()
  const result = await Promise.allSettled(pending)
  assert.equal(result.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(result.filter(r => r.status === 'rejected' && r.reason.issue === 'busy').length, 1)
  assert.equal(store.read(id).conversation.selectedId, root)
  store.select(id, a.answerId)
  release()
  await eventually(() => !store.hasOpen(id))
  assert.equal(store.read(id).conversation.selectedId, a.answerId)
  assert.equal(calls.length, 2)
})

test('changed draft, route, digest, context and profile invalidate consent. No dispatch or new message', async t => {
  const { id, calls, turns, provider, store, prepare, filename } = fixture(t)
  const req = await prepare(request(id))
  for (const patch of [{ text: 'new' }, { model: 'other' }, { stamp: 'bad' }]) {
    await assert.rejects(turns.start({ ...req, ...patch }), { issue: 'changed' })
  }
  const info = await provider.inspect(req.model)
  provider.inspect = async () => ({ ...info, digest: 'changed' })
  await assert.rejects(turns.start(req), { issue: 'changed' })
  provider.inspect = async () => ({ ...info, context: 2048 })
  await assert.rejects(turns.start(req), { issue: 'changed' })
  provider.inspect = async () => info
  const db = new DatabaseSync(filename)
  db.exec("UPDATE profiles SET label='different'")
  await assert.rejects(turns.start(req), { issue: 'changed' })
  let lookups = 0
  provider.inspect = async () => { lookups++; return info }
  db.exec("UPDATE profiles SET destination='https://invalid.example'")
  db.close()
  await assert.rejects(turns.start(req), { issue: 'profile' })
  await assert.rejects(turns.start({ ...req, profileId: 'unknown' }), { issue: 'profile' })
  assert.equal(lookups, 0)
  assert.equal(store.read(id).messages.length, 0)
  assert.equal(calls.length, 0)
})

test('an issued receipt authorizes one local operation, including after decline, expiry and a changed review', async t => {
  const { id, store, turns, calls, events, prepare } = fixture(t)
  const requestA = request(id)
  const declined = await prepare(requestA)
  turns.decline(declined.stamp)
  await assert.rejects(turns.start(declined), { issue: 'changed' })
  const accepted = await prepare(requestA)
  events(text('completed'), complete)
  const first = await turns.start(accepted)
  await eventually(() => !store.hasOpen(id))
  assert.deepEqual(await turns.start(accepted), first)
  await assert.rejects(turns.start({ ...accepted, operationId: randomUUID() }), { issue: 'changed' })
  const fresh = await prepare(requestA)
  await assert.rejects(turns.start({ ...fresh, operationId: accepted.operationId }), { issue: 'conflict' })
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  t.mock.timers.tick(610001)
  await assert.rejects(turns.start(fresh), { issue: 'changed' })
  assert.equal(calls.length, 1)
})

test('pin changes during runtime verification revoke the reviewed input before committing', async t => {
  const { id, store, calls, provider, turns, prepare } = fixture(t)
  const first = pending(id)
  store.commit({ attempt: first, newPrompt: { text: 'Question', parentId: null }, selectionAtStart: null })
  store.save({ ...first, status: 'completed', text: 'ANSWER' })
  const start = await prepare(request(id))
  const inspect = provider.inspect
  provider.inspect = async model => {
    store.saveView(id, { ...store.read(id).view, pinned: [first.answerId] })
    return inspect(model)
  }
  await assert.rejects(turns.start(start), { issue: 'changed' })
  assert.equal(calls.length, 0)
  assert.equal(store.read(id).messages.length, 2)
})

test('failed initial transaction rolls back prompt and answer before any dispatch', async t => {
  const { id, store, prepare, turns, calls, filename } = fixture(t)
  const db = new DatabaseSync(filename)
  db.exec("CREATE TRIGGER broken BEFORE INSERT ON attempts BEGIN SELECT RAISE(ABORT, 'storage error'); END")
  const req = await prepare(request(id))
  await assert.rejects(turns.start(req), { issue: 'storage' })
  db.close()
  assert.equal(calls.length, 0)
  assert.deepEqual(store.read(id).messages, [])
  assert.equal(store.byOperation(req.operationId), null)
})

test('failed final save blocks new attempts until explicit save recovery, never re-dispatches', async t => {
  const { id, store, turns, prepare, events, calls, changes, filename } = fixture(t)
  const db = new DatabaseSync(filename)
  db.exec("CREATE TRIGGER broken BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT, 'storage error'); END")
  events(text('precious'), complete)
  const req = await prepare(request(id))
  const ref = await turns.start(req)
  await eventually(() => Boolean(changes.at(-1)?.saveFailed))
  assert.equal(turns.open(id).live!.text, 'precious')
  assert.equal(store.byOperation(req.operationId)?.status, 'pending')
  assert.throws(() => turns.recover(ref), { issue: 'storage' })
  await assert.rejects(turns.start({ ...req, operationId: randomUUID() }), { issue: 'recovery' })
  db.exec('DROP TRIGGER broken')
  db.close()
  turns.recover(ref)
  assert.equal(turns.open(id).live, null)
  assert.equal(store.read(id).messages[1]!.text, 'precious')
  assert.equal(store.byOperation(req.operationId)?.status, 'completed')
  assert.equal(calls.length, 1)
})

test('stream checkpoints are batched and shutdown preserves partial output without automatic retry', async t => {
  const { id, store, turns, prepare, plans, calls, changes } = fixture(t)
  const gate = Promise.withResolvers<void>()
  plans.push(async function* () {
    for (let i = 0; i < 500; i++) yield text('x')
    await gate.promise
    yield complete
  })
  const req = await prepare(request(id))
  await turns.start(req)
  await eventually(() => store.read(id).messages[1]?.text.length === 500)
  assert.ok(changes.length < 10)
  assert.equal(store.byOperation(req.operationId)?.status, 'streaming')
  turns.shutdown()
  gate.resolve()
  await wait(10)
  assert.equal(store.read(id).messages[1]!.status, 'interrupted')
  assert.equal(store.read(id).messages[1]!.text.length, 500)
  assert.equal(calls.length, 1)
  assert.ok(calls[0]!.signal.aborted)
})

test('provider terminal, EOF, failure, refusal, empty output and late duplicate terminal cases', async t => {
  const { id, store, turns, prepare, plans, changes } = fixture(t)
  const cases: [StreamEvent[], string, string | null][] = [
    [[text('fragment')], 'interrupted', 'disconnected'],
    [[complete], 'incomplete', 'empty'],
    [[text('  '), complete], 'incomplete', 'empty'],
    [[text('visible'), complete, text('must not append'), complete], 'completed', null],
    [[text('partial'), { kind: 'end', status: 'incomplete', failure: 'length' }], 'incomplete', 'length'],
    [[{ kind: 'end', status: 'failed', failure: 'refused' }], 'failed', 'refused'],
    [[text('start'), { kind: 'end', status: 'failed', failure: 'provider' }], 'failed', 'provider']
  ]
  for (const [items, status, failure] of cases) {
    const req = await prepare(request(id, null, randomUUID()))
    plans.push(async function* () { yield* items })
    const ref = await turns.start(req)
    await eventually(() => !store.hasOpen(id))
    const message = store.read(id).messages.at(-1)!
    assert.equal(message.status, status)
    assert.equal(message.generation?.failure, failure)
    assert.ok(!message.text.includes('must not append'))
    assert.equal(changes.filter(e => e.attemptId === ref.attemptId && !isOpen(e.status)).length, 1)
    if (status !== 'completed') await assert.rejects(turns.preview(request(id, ref.answerId)), { issue: 'unfinished' })
  }
})

test('Stop retains only delivered sources and rejects a late result before the next turn starts',async t=>{
  const {turns,store,id,plans,calls,changes,prepare}=fixture(t)
  const resume=Promise.withResolvers<void>()
  t.after(()=>resume.resolve())
  plans.push(async function*(){
    yield {kind:'text',text:'Partial',result:{sources:[{title:'First',url:'https://example.org/one',start:0,end:7}],
      activity:['Search finished']}}
    await resume.promise
    yield {...complete,result:{sources:[{title:'Late',url:'https://example.org/late'}]}}
  })
  const receipt=await turns.start(await prepare(request(id)))
  await eventually(()=>changes.some(e=>e.text==='Partial'))
  turns.cancel(receipt)
  resume.resolve()
  await wait(20)
  const answer=store.read(id).messages.at(-1)!
  assert.equal(answer.status,'cancelled')
  assert.deepEqual(answer.results?.sources.map(s=>s.title),['First'])
  assert.deepEqual(changes.at(-1)?.results,answer.results)
  assert.equal(calls.length,1)
  assert.ok(calls[0]?.signal.aborted)
})
