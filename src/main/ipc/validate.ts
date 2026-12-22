import { isLocal, type Method, type Requests } from '../../core/contracts'
import { check } from '../../core/errors'

function record(value: unknown, keys: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value)
    && keys.every(k => Object.hasOwn(value, k))
    && Object.keys(value).every(k => keys.includes(k) || optional.includes(k)))
}

const uuid = (value: unknown) => typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
const coordinate = (value: unknown) => typeof value === 'number' && Math.abs(value) < 10_000_000
const receipt = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const port = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 1024 && value <= 65535
const studioModel = (value: unknown) => typeof value === 'string' && /^studio-[a-f0-9]{64}$/.test(value)

function validateSize(size: unknown, draft = false) {
  record(size, [], ['width', 'height'])
  check(Object.keys(size).length > 0)
  for (const [key, value] of Object.entries(size)) {
    const min = key === 'width' ? 400 : draft ? 240 : 164
    check(typeof value === 'number' && Number.isInteger(value) && value >= min && value <= 2400)
  }
}

function validatePoint(point: unknown) {
  record(point, ['x','y'])
  check(coordinate(point.x) && coordinate(point.y))
}

function validateModel(value: Record<string, unknown>) {
  if (value.profileId === 'unsloth') return check(studioModel(value.model), 'studioChanged')
  check(value.profileId === 'ollama' || uuid(value.profileId), 'profile')
  check(typeof value.model === 'string' && value.model.length <= 240
    && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*(\/[a-zA-Z0-9][a-zA-Z0-9_.-]*)*(:[a-zA-Z0-9][a-zA-Z0-9_.+-]*)?$/.test(value.model), 'missing')
}

function validateIds(ids: unknown) {
  check(Array.isArray(ids) && ids.length <= 50000 && ids.every(uuid) && new Set(ids).size === ids.length)
}

export function validate<K extends Method>(method: K, value: unknown): asserts value is Requests[K]['input'] {
  switch (method) {
    case 'organize': {
      record(value, ['folders','chats'])
      const { folders, chats } = value
      check(folders && typeof folders === 'object' && !Array.isArray(folders))
      check(chats && typeof chats === 'object' && !Array.isArray(chats))
      const parents = new Map<string,string>()
      for (const [id, folder] of Object.entries(folders)) {
        record(folder, ['parent','name','color','icon','instructions','notes','isolated'])
        check(uuid(id) && typeof folder.parent === 'string' && typeof folder.isolated === 'boolean')
        check(['name','color','icon','instructions','notes'].every(k => typeof folder[k] === 'string' && folder[k].length <= 32000))
        parents.set(id, folder.parent)
      }
      for (let id of parents.keys()) {
        const seen = new Set<string>()
        while (id) {
          check(parents.has(id) && !seen.has(id))
          seen.add(id)
          id = parents.get(id)!
        }
      }
      for (const [id, entry] of Object.entries(chats)) {
        check(uuid(id) && entry && typeof entry === 'object' && !Array.isArray(entry))
        for (const [k,v] of Object.entries(entry)) {
          check(k === 'folder' ? typeof v === 'string' && (!v || parents.has(v)) :
            k === 'state' ? v === '' || v === 'archive' || v === 'trash' :
            k === 'tags' ? typeof v === 'string' && v.length <= 500 :
            (k === 'pinned' || k === 'favorite') && typeof v === 'boolean')
        }
      }
      break
    }
    case 'organizer':
    case 'importChats':
    case 'list':
    case 'create':
    case 'profiles':
    case 'protection':
    case 'forgetStudio':
    case 'studioProgress':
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
    case 'generateSummaries':
      record(value, ['stamp', 'confirmed'])
      check(receipt(value.stamp) && value.confirmed === true, 'consent')
      break
    case 'reviseSummaries':
      record(value, ['stamp', 'texts'])
      check(receipt(value.stamp) && Array.isArray(value.texts) && value.texts.length > 0 && value.texts.length <= 50_000)
      check(value.texts.every(text => typeof text === 'string' && text.trim() && text.length <= 200_000 &&
        !text.includes('\0') && text.isWellFormed()))
      break
    case 'signIn':
      record(value, ['profileId', 'enablePlan'])
      check((uuid(value.profileId) || (value.profileId === null && !value.enablePlan)) && typeof value.enablePlan === 'boolean')
      break
    case 'startStudio':
      check(port(value))
      break
    case 'connectStudio':
      record(value, ['port'], ['key'])
      check(port(value.port))
      if ('key' in value) check(typeof value.key === 'string' && /^sk-unsloth-[\x21-\x7e]{1,1000}$/.test(value.key), 'studioKey')
      break
    case 'switchStudio':
      record(value, ['model', 'active'])
      check(studioModel(value.model) && (value.active === null || studioModel(value.active)))
      break
    case 'saveKey':
      record(value, ['profileId', 'label', 'key'])
      check(value.profileId === null || uuid(value.profileId))
      check(typeof value.label === 'string' && value.label.trim() === value.label &&
        /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._()-]{0,39}$/u.test(value.label) &&
        !/sk-/i.test(value.label) && typeof value.key === 'string' && !/^sk-unsloth-/i.test(value.key) &&
        /^[\x21-\x7e]{10,1024}$/.test(value.key) && !value.label.includes(value.key), 'keyFormat')
      break
    case 'budget':
      record(value, ['profileId','model'])
      validateModel(value)
      break
    case 'models':
      check(isLocal(value) || uuid(value), 'profile')
      break
    case 'select':
      record(value, ['conversationId', 'messageId'])
      check(uuid(value.conversationId) && uuid(value.messageId))
      break
    case 'saveView': {
      record(value, ['conversationId', 'view'])
      check(uuid(value.conversationId))
      record(value.view, ['collapsed', 'positions', 'viewport'], ['pinned', 'autoSummary', 'summaryMode', 'sizes', 'draft'])
      if ('pinned' in value.view) validateIds(value.view.pinned)
      if ('autoSummary' in value.view) check(typeof value.view.autoSummary === 'boolean')
      if ('summaryMode' in value.view) check(value.view.summaryMode === 'extract' || value.view.summaryMode === 'model')
      if ('draft' in value.view) {
        const draft = value.view.draft
        record(draft, ['parentId'], ['size', 'position'])
        check(draft.parentId === null || uuid(draft.parentId))
        if ('size' in draft) validateSize(draft.size, true)
        if ('position' in draft) validatePoint(draft.position)
      }
      if ('sizes' in value.view) {
        const sizes = value.view.sizes
        check(sizes && typeof sizes === 'object' && !Array.isArray(sizes) && Object.keys(sizes).length <= 50000)
        for (const [id, size] of Object.entries(sizes)) {
          check(uuid(id))
          validateSize(size)
        }
      }
      const { collapsed, positions, viewport } = value.view
      check(Array.isArray(collapsed) && collapsed.length <= 50000 && collapsed.every(uuid))
      check(positions && typeof positions === 'object' && !Array.isArray(positions))
      const entries = Object.entries(positions)
      check(entries.length <= 50000)
      for (const [id, point] of entries) {
        check(uuid(id))
        validatePoint(point)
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
      const remote = typeof value === 'object' && value && 'profileId' in value && !isLocal(value.profileId)
      record(value, ['conversationId','targetId','action','text','model','profileId',
        ...(method === 'start' ? ['operationId','stamp', ...(remote ? ['confirmed'] : [])] : [])],
        ['contextIds','summaryIds','tuning'])
      if ('contextIds' in value) validateIds(value.contextIds)
      if ('summaryIds' in value) validateIds(value.summaryIds)
      if ('tuning' in value) {
        const options = value.tuning
        check(options && typeof options === 'object' && !Array.isArray(options))
        for (const [key,v] of Object.entries(options)) {
          check(key === 'instructions' ? typeof v === 'string' && v.length <= 100000 && !v.includes('\0') && v.isWellFormed() :
            key === 'effort' ? typeof v === 'string' && /^[a-z]{1,10}$/.test(v) :
            typeof v === 'number' && (key === 'limit' ? Number.isInteger(v) && v >= 16 && v <= 128000 :
            key === 'temperature' ? v >= 0 && v <= 2 : key === 'topP' ? v > 0 && v <= 1 :
            key === 'topK' && Number.isInteger(v) && v >= 1 && v <= 1000), 'tuning')
        }
      }
      check(uuid(value.conversationId) && (value.targetId === null || uuid(value.targetId)))
      check(value.action === 'continue' || value.action === 'answer' || value.action === 'edit')
      check(typeof value.text === 'string' && value.text.length <= 200_000, 'budget')
      validateModel(value)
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
