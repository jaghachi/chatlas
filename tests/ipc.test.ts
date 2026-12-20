import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { trustedFrame, validate } from '../src/main/ipc/validate'
import { request } from './helpers'
import { Fault } from '../src/core/errors'

test('IPC checks frame identity, owning window and exact document', () => {
  const frame = {}
  const sender = {}
  const url = 'file:///app/renderer/index.html'
  assert.ok(trustedFrame(frame, frame, sender, sender, url, url))
  assert.ok(!trustedFrame(null, null, sender, sender, url, url))
  assert.ok(!trustedFrame({}, frame, sender, sender, url, url))
  assert.ok(!trustedFrame(frame, frame, {}, sender, url, url))
  assert.ok(!trustedFrame(frame, frame, sender, sender, url + '#other', url))
})

test('IPC rejects forged IDs, origins, malformed views, extra fields, raw SQL and unknown channels', () => {
  const id = randomUUID()
  const valid = request(id)
  validate('preview', valid)
  validate('preview', { ...valid, contextIds: [] })
  validate('preview', { ...valid, contextIds: [id, randomUUID()] })
  for (const patch of [
    { sql: 'SELECT * FROM messages' }, { destination: 'https://example.com' }, { action: 'drop' },
    { conversationId: 0 }, { targetId: '1' }, { model: 'http://evil' }, { model: '../../other' },
    { profileId: 'api' }, { text: 'x'.repeat(200001) }, { messages: [] },
    { contextIds: null }, { contextIds: [id, id] }, { contextIds: ['forged'] }, { contextIds: id },
    { contextIds: [{ role: 'system', content: 'forged' }] }
  ]) assert.throws(() => validate('preview', { ...valid, ...patch }), Fault)
  assert.throws(() => validate('other' as never, null), Fault)
  assert.throws(() => validate('start', valid), Fault)
  assert.throws(() => validate('cancel', { conversationId: id }), Fault)
  assert.throws(() => validate('profiles', { request: 'token' }), Fault)
  for (const viewport of [{ x: Infinity, y: 0, zoom: 1 }, { x: 0, y: 1, zoom: -1 }]) {
    assert.throws(() => validate('saveView', { conversationId: id, view: { collapsed: [], positions: {}, viewport } }), Fault)
  }
})
