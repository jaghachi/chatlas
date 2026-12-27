import test from 'node:test'
import assert from 'node:assert/strict'
import { buildContext, measureContext } from '../src/core/conversations'
import { planContext } from '../src/core/contextPlan'
import type { Message } from '../src/core/contracts'
import { contextWires } from '../src/renderer/src/components/contextWires'
import { planDraft } from '../src/renderer/src/components/useDraftPlan'
import { request } from './helpers'

function line(texts: string[]) {
  return texts.map((text, i): Message => ({
    conversationId: 'chat', id: String(i), ordinal: i + 1, parentId: i ? String(i - 1) : null,
    text, role: i % 2 ? 'assistant' : 'user', status: 'completed', generation: null, createdAt: i, updatedAt: i
  }))
}

test('the live estimate and checked preview share an 85% threshold after reserving the reply', () => {
  const history = line(['Old request', 'Long. '.repeat(600), 'Recent question', 'Recent answer'])
  const turn = request('chat', '3', 'Continue')
  const context = buildContext(history, turn)
  const base = { context: 6000, reserve: 1000, overhead: 0 }
  const cost = measureContext(context.inputs, base)
  const budget = { ...base, overhead: 4250 - cost }
  assert.deepEqual(planContext(context, budget).messages, context.inputs)
  const smaller = { ...budget, reserve: 1001 }
  const result = planContext(context, smaller)
  assert.deepEqual(result.messages[0]!.summaryOf, ['0','1'])
  assert.deepEqual(result.messages.slice(1), context.inputs.slice(2))
  assert.equal(measureContext(result.messages, smaller), result.estimate)
  assert.ok(result.estimate < 4250)
  const full = planContext(buildContext(history, turn, { autoSummary: false }), smaller)
  assert.equal(full.estimate, 4250)
})

test('the draft counts saved AI text, tracks pending sources and restores full text when summarization is off', () => {
  const history = line(['Plan. '.repeat(300), 'Details. '.repeat(250), 'Next step?', 'Follow up'])
  const turn = request('chat', '3', 'Continue')
  const budget = { context: 4800, reserve: 800, overhead: 50 }
  const context = buildContext(history, turn, { summaryMode: 'model' })
  const saved = new Map([['1', 'Short answer'], ['3', 'Unused summary']])
  const partial = planDraft(context, budget, saved)
  assert.deepEqual([...partial.pending], ['0'])
  assert.deepEqual(partial.messages.map(m => m.content), [
    'Earlier conversation summary\n', 'Earlier conversation summary\nShort answer', 'Next step?', 'Follow up', turn.text
  ])
  assert.equal(partial.estimate, measureContext(partial.messages, budget))
  saved.set('0', 'Plan 📚')
  const ready = planDraft(context, budget, saved)
  assert.equal(ready.pending.size, 0)
  assert.equal(ready.estimate, partial.estimate + Buffer.byteLength('Plan 📚'))
  saved.set('0', 'Updated plan')
  const manual = planDraft(buildContext(history, { ...turn, summaryIds: ['0'] },
    { summaryMode: 'model', autoSummary: false }), budget, saved)
  assert.equal(manual.messages[0]!.content, 'Branch summary\nUpdated plan')
  assert.equal(manual.messages[1]!.content, history[1]!.text)
  assert.equal(manual.estimate, measureContext(manual.messages, budget))
  const full = planDraft(buildContext(history, turn, { summaryMode: 'model', autoSummary: false }), budget, saved)
  assert.equal(full.estimate, measureContext(context.inputs, budget))
  assert.ok(ready.estimate < manual.estimate && manual.estimate < full.estimate)
})

test('manually restored messages stay verbatim through automatic shortening, including the last fallback', () => {
  const history = line(['First. ', 'Restored. ', 'Manual. ', 'Older. ', 'Recent. ', 'Keep. '].map(s => s.repeat(500)))
  const turn = { ...request('chat', '5'), fullTextIds: ['1','5'], summaryIds: ['2'] }
  const budget = { context: 4096, reserve: 512, overhead: 0 }
  for (const summaryMode of ['extract','model'] as const) {
    const plan = planContext(buildContext(history, turn, { summaryMode }), budget)
    const older = summaryMode === 'model' ? [['3'],['4']] : [['3','4']]
    assert.deepEqual(plan.messages.map(m => m.summaryOf ?? m.id), [['0'], '1', ['2'], ...older, '5', null])
    for (const id of turn.fullTextIds) {
      const item = plan.messages.find(m => m.id === id)!
      assert.equal(item.content, history[Number(id)]!.text)
      assert.equal(item.pinned, undefined)
    }
    assert.ok(plan.estimate > budget.context - budget.reserve)
  }
  for (const fullTextIds of [['1','1'], ['2'], ['nonexistent']]) {
    assert.throws(() => buildContext(history, { ...turn, fullTextIds }), { issue: 'history' })
  }
})

test('branch excerpts condense short answers, keep Unicode intact and respect excluded gaps', () => {
  const history = line(['Goal: choose a layout.', 'Use side-by-side pages. This is helpful when comparing longer documents.',
    'Excluded private note', '結果。' + '🔬'.repeat(5000) + '。次の課題は？'])
  const turn = { ...request('chat', '3'), contextIds: ['1','3'], summaryIds: ['3','1'] }
  const budget = { context: 4096, reserve: 512, overhead: 10 }
  const plan = planContext(buildContext(history, turn), budget)
  assert.deepEqual(plan.messages.map(m => m.summaryOf), [['1'], ['3'], undefined])
  assert.match(plan.messages[0]!.content, /side-by-side/)
  assert.ok(plan.messages[0]!.content.length < history[1]!.text.length)
  assert.ok(plan.messages[1]!.content.isWellFormed())
  assert.match(plan.messages[1]!.content, /次の課題/)
  assert.doesNotMatch(JSON.stringify(plan), /Excluded private note|Goal: choose/)
  assert.deepEqual(plan, planContext(buildContext(history, turn), budget))
})

test('a reply from another branch is shared by its preview number, even without its parent', () => {
  const history = line(['Start', 'Ready', 'Excluded prompt', 'Parcel label CANYON-VIOLIN-583204', 'New thread', 'OK'])
  history[4]!.parentId = '1'
  const turn = request('chat', '5', 'What was the parcel label?')
  const budget = { context: 8192, reserve: 1024, overhead: 0 }
  const pinned = planContext(buildContext(history, turn, { pinned: ['3'] }), budget)
  const checked = planContext(buildContext(history, { ...turn, contextIds: ['0','1','4','5','3'] }), budget)
  for (const plan of [pinned, checked]) {
    const [guide, ...messages] = plan.messages
    assert.equal(guide!.role, 'system')
    assert.match(guide!.content, /3 → omitted/)
    assert.match(guide!.content, /Use it when relevant even if its parent is omitted/)
    assert.doesNotMatch(guide!.content, /Siblings are alternatives|CANYON|Excluded prompt/)
    assert.deepEqual(messages.map(m => m.content), ['Start', 'Ready', history[3]!.text, 'New thread', 'OK', turn.text])
    assert.equal(messages[2]!.role, 'assistant')
    assert.equal(plan.estimate, measureContext(plan.messages, budget))
  }
  assert.match(pinned.messages[0]!.content, /Message 3 in the numbered conversation tree is pinned\. It is shared context for every branch/)
  assert.match(checked.messages[0]!.content, /Message 3 in the numbered conversation tree is selected.*shared context for this request/)
  assert.doesNotMatch(checked.messages[0]!.content, /pinned/)
  const plain = planContext(buildContext(history, turn), budget)
  assert.deepEqual(plain.messages.map(m => m.content), ['Start', 'Ready', 'New thread', 'OK', turn.text])
})

test('the visual overlay reports pins, summaries and off-path selections without changing the serialized request', () => {
  const history = line(['A', 'selected', 'B', 'second answer', 'C', 'active'])
  history[4]!.parentId = '1'
  const turn = { ...request('chat', '5'), contextIds: ['0','1','3','4','5'], summaryIds: ['1'] }
  const view = { collapsed: ['1'], positions: {}, viewport: null, pinned: ['0'] }
  const budget = { context: 8192, reserve: 2048, overhead: 0 }
  const bytes = () => JSON.stringify(planContext(buildContext(history, turn, view), budget).messages)
  const before = bytes()
  assert.deepEqual([...contextWires(history, turn, view, budget)], [['0','Pinned'],['1','Summary source'],['3','Selected']])
  assert.equal(bytes(), before)
})

test('whole-tree summaries separate interleaved alternatives and keep their links to the shared segment', () => {
  const history = line(['Goal', 'Shared', 'Option A', 'Answer A', 'Option B', 'Answer B', 'Follow up A', 'Conclusion A'])
  history[4]!.parentId = '1'
  history[6]!.parentId = '3'
  const ids = history.map(m => m.id)
  const turn = { ...request('chat', '7'), contextIds: ids, summaryIds: ids }
  const plan = planContext(buildContext(history, turn), { context: 8192, reserve: 2048, overhead: 0 })
  assert.deepEqual(plan.messages.map(m => m.summaryOf),
    [undefined, ['0','1'], ['2','3','6','7'], ['4','5'], undefined])
  assert.match(plan.messages[0]!.content, /1 → root, 2 → 1, 3 → 1, 4 → 2/)
  assert.match(plan.messages[0]!.content, /Message 3 in the numbered conversation tree is selected/)
  assert.doesNotMatch(plan.messages[2]!.content, /Option B|Answer B/)
  assert.equal(plan.messages.at(-1)!.content, turn.text)
})

test('Context selection and pins keep tool metadata, stored filenames, credentials and node permissions out of the next prompt',()=>{
  const history=line(['First','A text answer','Other branch','Answer two'])
  history[2]!.parentId=null
  const body=request('chat','3','Next question')
  const before=buildContext(history,body,{pinned:['1']})
  history[1]!.results={sources:[{title:'Private label',url:'https://example.org/private?signature=private-token'}],
    files:[{id:'726e8bd7-53b9-4fe0-a81c-e431b0855691',name:'private.png',mime:'image/png',origin:'Private',size:1800}],
    activity:['Private action'],usage:{requests:1}}
  body.nodeSettings={choices:{search:{kind:'disabled'}}}
  const after=buildContext(history,body,{pinned:['1']})
  assert.deepEqual(after.inputs,before.inputs)
  const planned=planContext(after,{context:32000,reserve:1024,overhead:0})
  assert.match(JSON.stringify(planned.messages),/A text answer/)
  assert.doesNotMatch(JSON.stringify(planned.messages),/private|nodeSettings|disabled|\.png|signature|requests/i)
})
