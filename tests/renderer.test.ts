import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import test from 'node:test'
import type { Change, Message, Snapshot } from '../src/core/contracts'
import { applyChange } from '../src/renderer/src/workspace'
import { arrangeBranch, branchIds, draftId, placeMaterial, positionCards, selectionMarker, topology, visibleIds } from '../src/renderer/src/components/layout'
import { canvasDefaults } from '../src/renderer/src/preferences'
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
  const results={activity:['Search completed'],files:[],sources:[{url:'https://example.org/article',title:'Article'}]}
  const finished = applyChange(next, { ...change, sequence: 14, status: 'cancelled',results })
  assert.equal(finished.live, null)
  assert.deepEqual(finished.messages[1]?.results,results)
  const other={...change,sequence:15,results:{...results,activity:['Wrong attempt']},attemptId:randomUUID()}
  assert.equal(applyChange(next,other),next)
  assert.equal(applyChange(finished,{...other,attemptId:change.attemptId}),finished)
  assert.deepEqual(finished.messages[1]?.results,results)
  assert.equal(applyChange(finished, { ...change, sequence: 16 }), finished)
})

test('Layout uses measured dimensions, folding excludes descendants only and preserves messages', t => {
  const { store, id } = temporary(t)
  const a = pending(id)
  store.commit({ attempt: a, newPrompt: { text: 'start', parentId: null }, selectionAtStart: null })
  const messages = store.read(id).messages
  const tree = topology(messages, a.answerId, canvasDefaults.width)
  const result = positionCards(tree.cards, new Map([[a.promptId, { width: 240, height: 500 }]]), canvasDefaults.spacing)
  assert.ok(result.get(a.answerId)!.y > result.get(a.promptId)!.y + 500)
  assert.deepEqual([...visibleIds(tree, [a.promptId])], [a.promptId, draftId])
  assert.deepEqual([...branchIds(tree, a.promptId)], [a.promptId, a.answerId, draftId])
  assert.deepEqual([...visibleIds(tree, [])], [a.promptId, a.answerId, draftId])
  assert.equal(tree.counts.has(a.answerId), false)
  assert.deepEqual(store.read(id).messages, messages)
})

test('short branches stay at the top while later roots and siblings grow', () => {
  const messages = [null, '0', null, '2', '0', '4', '5', '3', '7'].map((parentId, i) =>
    ({ id: String(i), parentId, role: [0, 2, 5, 7].includes(i) ? 'user' : 'assistant' } as Message))
  const sizes = new Map([['4', { width: 544, height: 390 }]])
  const tree = topology(messages, '5', canvasDefaults.width)
  assert.deepEqual([...visibleIds(tree, ['0'])], ['0', '2', '3', '7', '8', draftId])
  const layout = (n: number) => positionCards(topology(messages.slice(0, n), null, canvasDefaults.width).cards,
    sizes, canvasDefaults.spacing)
  const before = layout(4)
  const after = layout(messages.length)
  for (const id of ['0','1','2','3']) assert.equal(after.get(id)!.y, before.get(id)!.y)
  assert.equal(after.get('0')!.y, after.get('2')!.y)
  assert.equal(after.get('1')!.y, after.get('4')!.y)
  assert.ok(after.get('5')!.y > after.get('4')!.y + 390)
})

test('branch organization respects measured sizes, spacing and manually positioned neighbors', () => {
  const tree = topology([null, '0', '1', '1', '0'].map((parentId, i) =>
    ({ id: String(i), parentId, role: 'user' } as Message)), '4', canvasDefaults.width)
  const sizes = new Map(tree.cards.map(({ id }) => [id, { width: id === '2' ? 920 : 500, height: 300 }]))
  const positions = positionCards(tree.cards, sizes, 40)
  const anchor = positions.get('1')!
  const fixed = { x: anchor.x, y: anchor.y + 420 }
  positions.set('4', fixed)
  const result = arrangeBranch(tree, '1', positions, sizes, 40)
  assert.deepEqual([...result.keys()], ['1', '2', '3'])
  assert.deepEqual(result.get('1'), anchor)
  assert.equal(result.get('3')!.x - result.get('2')!.x, 960)
  for (const id of ['2','3']) {
    const pos = result.get(id)!
    assert.ok(pos.y >= anchor.y + 340)
    assert.ok(pos.x >= fixed.x + 540 || pos.x + sizes.get(id)!.width + 40 <= fixed.x)
  }
})

test('automatic material placement clears a wide draft and previous cards without moving them', () => {
  const origin = Object.freeze({ x: 320, y: 50 })
  const draft = Object.freeze({ x: -100, y: -150 })
  const positions = new Map<string, { x: number; y: number }>([[draftId, draft]])
  const sizes = new Map([[draftId, { width: 600, height: 550 }]])
  const size = { width: 364, height: 244 }
  for (let i = 0; i < 25; i++) {
    const pos = placeMaterial(origin, size, positions, sizes)
    if (!i) assert.deepEqual(pos, { x: 524, y: 50 })
    for (const [id, point] of positions) {
      const box = sizes.get(id)!
      assert.ok(pos.x >= point.x + box.width + 24 || point.x >= pos.x + size.width + 24 ||
        pos.y >= point.y + box.height + 24 || point.y >= pos.y + size.height + 24)
    }
    positions.set(String(i), Object.freeze(pos))
    sizes.set(String(i), size)
  }
  const free = { x: -10000, y: -8000 }
  assert.deepEqual(placeMaterial(free, size, positions, sizes), free)
})

test('overlapping minimap markers keep the input anchored and the selection inside the map', () => {
  const input = Object.freeze({ x: 55, y: 46 })
  assert.deepEqual(selectionMarker({ x: 55, y: 34 }, input, 112, 72), { x: 55, y: 24 })
  const separate = { x: 18, y: 42 }
  assert.deepEqual(selectionMarker(separate, input, 112, 72), separate)
  for (const x of [16, 56, 96]) for (const y of [15, 36, 57]) {
    const same = Object.freeze({ x, y })
    const target = selectionMarker(same, same, 112, 72)
    assert.ok(Math.abs(target.x - x) >= 22 || Math.abs(target.y - y) >= 22)
    assert.ok(target.x >= 11 && target.x <= 101 && target.y >= 11 && target.y <= 61)
  }
})

test('subtree checkboxes group interleaved children, excluding failed answers and the fixed prompt', () => {
  const messages = [null,'0','0','1','2','3','4'].map((parentId, i) =>
    ({ id: String(i), parentId, status: i === 6 ? 'failed' : 'completed' } as Message))
  const selection: Selection = { ids: new Set(['1','3']), promptId: '0', disabled: false, currentPath: false, fullText: new Set(),
    pinned: new Set(), summaries: new Set(), auto: true, summaryMode: 'extract', pin() {}, setAuto() {}, setSummaryMode() {},
    change: (ids, summaries, fullText) => {
      selection.ids = ids!
      selection.summaries = summaries ?? new Set()
      selection.fullText = fullText ?? new Set()
    } }
  const rows = contextRows(messages, selection)
  assert.deepEqual(rows.map(r => r.message.id), ['0','1','3','5','2','4','6'])
  assert.deepEqual(rows.slice(0, 2).map(r => [r.size, r.checked, r.total]), [[7,2,5],[3,2,3]])
  setChecked(selection, messages, true)
  assert.deepEqual([...selection.ids].sort(), ['1','2','3','4','5'])
  setChecked(selection, rows.slice(1, 1 + rows[1]!.size).map(r => r.message), false)
  assert.deepEqual([...selection.ids], ['2','4'])
  selection.pinned = new Set(['2'])
  setChecked(selection, messages, true, 'summary')
  assert.deepEqual([...selection.summaries].sort(), ['1','3','4','5'])
  setChecked(selection, [messages[1]!], true, 'full')
  assert.deepEqual([...selection.fullText], ['1'])
  assert.deepEqual([...selection.summaries].sort(), ['3','4','5'])
  assert.ok(selection.ids.has('1'))
  setChecked(selection, [messages[3]!], false)
  assert.equal(selection.summaries.has('3'), false)
  assert.deepEqual([...selection.fullText], ['1'])
  setChecked(selection, messages, true, 'auto')
  assert.equal(selection.fullText.size, 0)
  assert.equal(selection.summaries.size, 0)
  setChecked(selection, messages, false)
  assert.deepEqual([...selection.ids], ['2'])
  assert.equal(selection.summaries.size, 0)
})
