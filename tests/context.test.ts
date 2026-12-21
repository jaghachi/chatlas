import test from 'node:test'
import assert from 'node:assert/strict'
import { buildContext, estimateContext } from '../src/core/conversations'
import { planContext } from '../src/core/contextPlan'
import type { Message } from '../src/core/contracts'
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
  const cost = estimateContext(context.inputs, base)
  const budget = { ...base, overhead: 4250 - cost }
  assert.deepEqual(planContext(context, budget).messages, context.inputs)
  const smaller = { ...budget, reserve: 1001 }
  const result = planContext(context, smaller)
  assert.deepEqual(result.messages[0]!.summaryOf, ['0','1'])
  assert.deepEqual(result.messages.slice(1), context.inputs.slice(2))
  assert.equal(estimateContext(result.messages, smaller), result.estimate)
  assert.ok(result.estimate < 4250)
  const full = planContext(buildContext(history, turn, { autoSummary: false }), smaller)
  assert.equal(full.estimate, 4250)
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
  assert.doesNotMatch(plan.messages[2]!.content, /Option B|Answer B/)
  assert.equal(plan.messages.at(-1)!.content, turn.text)
})
