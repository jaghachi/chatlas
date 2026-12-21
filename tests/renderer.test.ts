import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import test from 'node:test'
import type { Change, Message, Snapshot } from '../src/core/contracts'
import { applyChange } from '../src/renderer/src/workspace'
import { positionCards, topology } from '../src/renderer/src/components/layout'
import { contextRows, setChecked, type Selection } from '../src/renderer/src/components/ContextPicker'
import { pending, temporary } from './helpers'

test('renderer ignores reversed, forged, duplicate and late events without changing selection', t => {
  const { store, id } = temporary(t)
  const a = pending(id)
  store.commit({ attempt: a, newPrompt: { text: 'start', parentId: null }, selectionAtStart: null })
  store.select(id, a.promptId)
  const snapshot: Snapshot = { ...store.read(id), live: null, sequence: 12 }
  const change: Change = { conversationId: id, attemptId: a.attemptId, answerId: a.answerId, status: 'streaming',
    text: 'visible', failure: null, reportedModel: null, sequence: 13, saveFailed: false }
  for (const patch of [{ conversationId: randomUUID() }, { attemptId: randomUUID() },
    { answerId: a.promptId }, { sequence: 12 }, { sequence: 1 }]) {
    assert.equal(applyChange(snapshot, { ...change, ...patch }), snapshot)
  }
  const next = applyChange(snapshot, change)
  assert.equal(next.messages[1]!.text, 'visible')
  assert.equal(next.conversation.selectedId, a.promptId)
  assert.equal(next.messages[0], snapshot.messages[0])
  assert.equal(applyChange(next, change), next)
  const finished = applyChange(next, { ...change, sequence: 14, status: 'cancelled' })
  assert.equal(finished.live, null)
  assert.equal(applyChange(finished, { ...change, sequence: 16 }), finished)
})

test('Layout uses measured dimensions, folding excludes descendants only and preserves messages', t => {
  const { store, id } = temporary(t)
  const a = pending(id)
  store.commit({ attempt: a, newPrompt: { text: 'start', parentId: null }, selectionAtStart: null })
  const messages = store.read(id).messages
  const tree = topology(messages, [])
  const result = positionCards(tree, new Map([[a.promptId, { width: 240, height: 500 }]]))
  assert.ok(result.get(a.answerId)!.y > result.get(a.promptId)!.y + 500)
  assert.deepEqual(topology(messages, [a.promptId]).visible.map(n => n.id), [a.promptId])
  assert.deepEqual(store.read(id).messages, messages)
})

test('short branches stay at the top while later roots and siblings grow', () => {
  const messages = [null, '0', null, '2', '0', '4', '5', '3', '7'].map((parentId, i) =>
    ({ id: String(i), parentId, role: [0, 2, 5, 7].includes(i) ? 'user' : 'assistant' } as Message))
  const sizes = new Map([['4', { width: 544, height: 390 }]])
  const layout = (n: number) => positionCards(topology(messages.slice(0, n), []), sizes)
  const before = layout(4)
  const after = layout(messages.length)
  for (const id of ['0','1','2','3']) assert.equal(after.get(id)!.y, before.get(id)!.y)
  assert.equal(after.get('0')!.y, after.get('2')!.y)
  assert.equal(after.get('1')!.y, after.get('4')!.y)
  assert.ok(after.get('5')!.y > after.get('4')!.y + 390)
})

test('subtree checkboxes group interleaved children, excluding failed answers and the fixed prompt', () => {
  const messages = [null,'0','0','1','2','3','4'].map((parentId, i) =>
    ({ id: String(i), parentId, status: i === 6 ? 'failed' : 'completed' } as Message))
  const selection: Selection = { ids: new Set(['1','3']), promptId: '0', disabled: false,
    pinned: new Set(), summaries: new Set(), auto: true, pin() {}, setAuto() {},
    change: (ids, summaries) => { selection.ids = ids!; selection.summaries = summaries ?? new Set() } }
  const rows = contextRows(messages, selection)
  assert.deepEqual(rows.map(r => r.message.id), ['0','1','3','5','2','4','6'])
  assert.deepEqual(rows.slice(0, 2).map(r => [r.size, r.checked, r.total]), [[7,2,5],[3,2,3]])
  setChecked(selection, messages, true)
  assert.deepEqual([...selection.ids].sort(), ['1','2','3','4','5'])
  setChecked(selection, rows.slice(1, 1 + rows[1]!.size).map(r => r.message), false)
  assert.deepEqual([...selection.ids], ['2','4'])
  selection.pinned = new Set(['2'])
  setChecked(selection, messages, true, true)
  assert.deepEqual([...selection.summaries].sort(), ['1','3','4','5'])
  assert.equal(contextRows(messages, selection)[0]!.summarized, 4)
  setChecked(selection, [messages[3]!], false)
  assert.equal(selection.summaries.has('3'), false)
  setChecked(selection, messages, false)
  assert.deepEqual([...selection.ids], ['2'])
  assert.equal(selection.summaries.size, 0)
})
