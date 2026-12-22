import assert from 'node:assert/strict'
import { join } from 'node:path'
import { SQLiteStore } from '../src/main/storage'
import type { Attempt } from '../src/core/repository'
import { pending } from './helpers'

export function populate(dir: string) {
  const store = new SQLiteStore(join(dir, 'chatvas.sqlite'))
  const id = store.create()
  const turns: Attempt[] = []
  try {
    // Ten sibling paths with alternating short and long cards.
    for (let i = 0; i < 500; i++) {
      const parent = i ? turns[Math.max(0, i - 10)] : undefined
      const attempt = pending(id, parent ? [...parent.inputIds, parent.answerId] : [])
      const text = i % 2 ? 'A longer prompt that should wrap onto a second line · ' + i : 'Question ' + i
      store.commit({ attempt, selectionAtStart: null, newPrompt: { parentId: parent?.answerId ?? null, text } })
      store.save({ ...attempt, text: 'Response ' + i, status: 'completed' })
      turns.push(attempt)
    }
    store.select(id, turns[5]!.answerId)
    assert.equal(store.read(id).messages.length, 1000)
  } finally { store.close() }
  return turns
}
