import type { Method, Requests } from '../../core/contracts'
import { check } from '../../core/errors'

function record(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k)))
}

const uuid = (value: unknown) => typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
const coordinate = (value: unknown) => typeof value === 'number' && Math.abs(value) < 10_000_000
const receipt = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

export function validate<K extends Method>(method: K, value: unknown): asserts value is Requests[K]['input'] {
  switch (method) {
    case 'list':
    case 'create':
    case 'profiles':
    case 'protection':
    case 'cancelSignIn':
    case 'manageUsage':
      check(value === undefined)
      break
    case 'open':
    case 'removeKey':
    case 'signOut':
      check(uuid(value))
      break
    case 'decline':
      check(receipt(value))
      break
    case 'signIn':
      record(value, ['profileId', 'enablePlan'])
      check((uuid(value.profileId) || (value.profileId === null && !value.enablePlan)) && typeof value.enablePlan === 'boolean')
      break
    case 'saveKey':
      record(value, ['profileId', 'label', 'key'])
      check(value.profileId === null || uuid(value.profileId))
      check(typeof value.label === 'string' && value.label.trim() === value.label &&
        /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._()-]{0,39}$/u.test(value.label) &&
        !/sk-/i.test(value.label) && typeof value.key === 'string' &&
        /^[\x21-\x7e]{10,1024}$/.test(value.key) && !value.label.includes(value.key), 'keyFormat')
      break
    case 'models':
      check(value === 'ollama' || uuid(value), 'profile')
      break
    case 'select':
      record(value, ['conversationId', 'messageId'])
      check(uuid(value.conversationId) && uuid(value.messageId))
      break
    case 'saveView': {
      record(value, ['conversationId', 'view'])
      check(uuid(value.conversationId))
      record(value.view, ['collapsed', 'positions', 'viewport'])
      const { collapsed, positions, viewport } = value.view
      check(Array.isArray(collapsed) && collapsed.length <= 50000 && collapsed.every(uuid))
      check(positions && typeof positions === 'object' && !Array.isArray(positions))
      const entries = Object.entries(positions)
      check(entries.length <= 50000)
      for (const [id, point] of entries) {
        check(uuid(id))
        record(point, ['x','y'])
        check(coordinate(point.x) && coordinate(point.y))
      }
      if (viewport !== null) {
        record(viewport, ['x','y','zoom'])
        check(coordinate(viewport.x) && coordinate(viewport.y)
          && typeof viewport.zoom === 'number' && viewport.zoom >= 0.01 && viewport.zoom <= 3)
      }
      break
    }
    case 'preview':
    case 'start': {
      const remote = typeof value === 'object' && value && 'profileId' in value && value.profileId !== 'ollama'
      record(value, ['conversationId','targetId','action','text','model','profileId',
        ...(method === 'start' ? ['operationId','stamp', ...(remote ? ['confirmed'] : [])] : [])])
      check(uuid(value.conversationId) && (value.targetId === null || uuid(value.targetId)))
      check(value.action === 'continue' || value.action === 'answer' || value.action === 'edit')
      check(typeof value.text === 'string' && value.text.length <= 200_000, 'budget')
      check(value.profileId === 'ollama' || uuid(value.profileId), 'profile')
      check(typeof value.model === 'string' && value.model.length <= 240
        && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*(\/[a-zA-Z0-9][a-zA-Z0-9_.-]*)*(:[a-zA-Z0-9][a-zA-Z0-9_.+-]*)?$/.test(value.model), 'missing')
      if (method === 'start') check(uuid(value.operationId) && receipt(value.stamp) && (!remote || value.confirmed === true))
      break
    }
    case 'cancel':
    case 'recover':
      record(value, ['conversationId','attemptId','answerId'])
      check(uuid(value.conversationId) && uuid(value.attemptId) && uuid(value.answerId))
      break
    default:
      check(false)
  }
}

export function trustedFrame(frame: unknown, mainFrame: unknown, sender: unknown, expectedSender: unknown,
                             url: string | undefined, trustedURL: string) {
  return Boolean(frame && frame === mainFrame && sender === expectedSender && url === trustedURL)
}
