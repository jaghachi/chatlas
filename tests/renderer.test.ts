import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import test from 'node:test'
import type { Change, Snapshot } from '../src/core/contracts'
import { applyChange } from '../src/renderer/src/workspace'
import { positionCards, topology } from '../src/renderer/src/components/layout'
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

test('Dagre uses measured dimensions, folding excludes descendants only and preserves messages', t => {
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
