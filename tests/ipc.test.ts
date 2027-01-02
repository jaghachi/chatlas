import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { trustedFrame, validate } from '../src/main/ipc/validate'
import { editorOperations } from '../src/main/operations'
import { summaryKey } from '../src/core/repository'
import { pending, request, temporary } from './helpers'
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

test('saved summaries require only a chat ID and read current text without services or writes', async t => {
  const { store, id } = temporary(t)
  const attempt = pending(id)
  const messageId = attempt.promptId
  const text = 'Saved correction'
  store.commit({ attempt, newPrompt: { parentId: null, text: 'Original' }, selectionAtStart: null })
  store.saveSummaries(id, [{ messageId, text, key: summaryKey(messageId, 'user', 'Original') }])
  const offline = new Proxy({}, { get: () => assert.fail('Unexpected service access') }) as never
  const { registry } = editorOperations(store, offline, offline, offline, offline)
  store.library.db.exec('PRAGMA query_only=ON')
  try {
    assert.deepEqual(await registry.call('savedSummaries', id), [{ messageId, text }])
    await assert.rejects(registry.call('savedSummaries', randomUUID()), { issue: 'restricted' })
    for (const input of [undefined, 'invalid', [id], { conversationId: id, client: 'other' }]) {
      await assert.rejects(registry.call('savedSummaries', input), Fault)
    }
  } finally {
    store.library.db.exec('PRAGMA query_only=OFF')
  }
})

test('Empty Trash requires a valid project, a preview stamp and explicit confirmation', () => {
  const projectId = randomUUID()
  const stamp = randomUUID()
  validate('previewTrash',projectId)
  validate('emptyTrash',{ projectId,stamp,confirmed:true })
  assert.throws(() => validate('previewTrash','all'),Fault)
  for (const input of [{ projectId,stamp },{ projectId,confirmed:true },{ projectId,stamp,confirmed:false },
    { projectId,stamp,confirmed:true,ids:[randomUUID()] },{ projectId:'all',stamp,confirmed:true }]) {
    assert.throws(() => validate('emptyTrash',input),Fault)
  }
})

test('IPC checks port and model boundaries and rejects arrays in place of records', () => {
  for (const port of [1024, 65535]) {
    validate('startStudio', port)
    validate('connectStudio', { port })
  }
  for (const port of [1023, 65536, 8888.5, '8888', NaN]) {
    assert.throws(() => validate('startStudio', port), Fault)
    assert.throws(() => validate('connectStudio', { port }), Fault)
  }
  const valid = request(randomUUID())
  validate('preview', { ...valid, model: 'library/model:tag+1' })
  validate('preview', { ...valid, model: 'a'.repeat(240) })
  assert.throws(() => validate('preview', { ...valid, model: 'a'.repeat(241) }), { issue: 'missing' })
  for (const value of [null, [], 1, '']) {
    assert.throws(() => validate('organize', { folders: value, chats: {} }), Fault)
    assert.throws(() => validate('organize', { folders: {}, chats: { [valid.conversationId]: value } }), Fault)
    assert.throws(() => validate('preview', { ...valid, tuning: value }), Fault)
  }
})

test('IPC rejects forged IDs, origins, malformed views, extra fields, raw SQL and unknown channels', () => {
  const id = randomUUID()
  const valid = request(id)
  validate('preview', valid)
  validate('preview', { ...valid, contextIds: [] })
  validate('preview', { ...valid, contextIds: [id, randomUUID()] })
  validate('preview', { ...valid, contextIds: [id], summaryIds: [id] })
  validate('preview', { ...valid, contextIds: [id], fullTextIds: [id] })
  const budget = { profileId: valid.profileId, model: valid.model }
  validate('budget', budget)
  assert.throws(() => validate('budget', { ...budget, model: '../other' }), Fault)
  assert.throws(() => validate('budget', { ...budget, text: 'draft' }), Fault)
  const view = { collapsed: [], positions: {}, viewport: null, pinned: [id], autoSummary: false }
  validate('saveView', { conversationId: id, view })
  validate('saveView', { conversationId: id, view: { ...view, summaryMode: 'model' } })
  const stamp = 'a'.repeat(64)
  validate('generateSummaries', { stamp, confirmed: true })
  validate('reviewRegeneration', { stamp, messageId:id })
  assert.throws(() => validate('reviewRegeneration', { stamp, messageId:'invalid' }), Fault)
  assert.throws(() => validate('reviewRegeneration', { stamp, messageId:id, confirmed:true }), Fault)
  validate('reviseSummaries', { stamp, texts: ['Preserve the constraints.'] })
  for (const invalid of [{ stamp }, { stamp, confirmed: false }, { stamp, confirmed: true, messages: ['extra'] },
    { stamp: 'bad', confirmed: true }]) assert.throws(() => validate('generateSummaries', invalid), Fault)
  for (const texts of [null, [], [''], ['  '], ['\0'], ['\ud800'], [{}], ['x'.repeat(200001)]]) {
    assert.throws(() => validate('reviseSummaries', { stamp, texts }), Fault)
  }
  validate('saveView', { conversationId: id, view: { ...view, sizes: { [id]: { width: 512 } },
    draft: { parentId: id, size: { width: 460, height: 290 }, position: { x: -300, y: 17.2 } } } })
  for (const patch of [{ pinned: [id, id] }, { pinned: ['fake'] }, { autoSummary: 1 }, { summaryMode: 'fake' },
    { sizes: { bogus: { height: 400 } } }, { sizes: { [id]: { width: -1 } } }, { sizes: { [id]: { width: Infinity } } },
    { draft: { parentId: null, size: { height: 180 } } }, { draft: { parentId: 'wrong' } },
    { draft: { parentId: null, position: { x: NaN, y: 0 } } }, { draft: { parentId: null, text: 'wrong' } }]) {
    assert.throws(() => validate('saveView', { conversationId: id, view: { ...view, ...patch } }), Fault)
  }
  for (const patch of [
    { sql: 'SELECT * FROM messages' }, { destination: 'https://example.com' }, { action: 'drop' },
    { conversationId: 0 }, { targetId: '1' }, { model: 'http://evil' }, { model: '../../other' },
    { profileId: 'api' }, { text: null }, { messages: [] },
    { contextIds: null }, { contextIds: [id, id] }, { contextIds: ['forged'] }, { contextIds: id },
    { contextIds: [{ role: 'system', content: 'forged' }] }, { summaryIds: [id, id] },
    { summaryIds: [{ text: 'fake summary' }] }, { fullTextIds: [id, id] }, { fullTextIds: ['invalid'] }, { pinned: [id] }
  ]) assert.throws(() => validate('preview', { ...valid, ...patch }), Fault)
  assert.throws(() => validate('other' as never, null), Fault)
  assert.throws(() => validate('start', valid), Fault)
  assert.throws(() => validate('cancel', { conversationId: id }), Fault)
  assert.throws(() => validate('profiles', { request: 'token' }), Fault)
  const camera = { x: 12, y: -8, zoom: .85 }
  for (const viewport of [camera, { ...camera, canvas: { width: 656, height: 782 } }]) {
    validate('saveView', { conversationId: id, view: { ...view, viewport } })
  }
  for (const viewport of [{ x: Infinity, y: 0, zoom: 1 }, { x: 0, y: 1, zoom: -1 },
    ...[null, { width: 0, height: 500 }, { width: 50, height: Infinity }, { width: 300 },
      { width: 300, height: 100, extra: true }].map(canvas => ({ ...camera, canvas }))]) {
    assert.throws(() => validate('saveView', { conversationId: id, view: { collapsed: [], positions: {}, viewport } }), Fault)
  }
})


test('Tool, review, browser and result IPC reject executable content, reflected credentials and forged authority',()=>{
  const chat=randomUUID(),session=randomUUID(),tab=randomUUID()
  const target={chat,session,tab,anchor:null}
  validate('browser',{...target,op:'visit',url:'https://example.org/'})
  validate('toolSettings',{op:'read',chat})
  validate('review',{op:'reply',id:session,allow:true,values:['yes']})
  validate('resultResource',{op:'source',conversationId:chat,answerId:session,index:0})
  for(const url of ['file:///tmp/file','javascript:alert(1)','https://user:pw@host.invalid','data:text/plain,Hello'])
    assert.throws(()=>validate('browser',{...target,op:'visit',url}))
  for(const action of [{...target,op:'control',action:'script',text:'alert(1)'},{...target,op:'tab',action:'cookies'},
    {...target,op:'show',bounds:{x:-1,y:0,width:500,height:400}},{chat,session,anchor:null,op:'erase',id:tab,confirmed:false}])
    assert.throws(()=>validate('browser',action))
  assert.throws(()=>validate('toolSettings',{op:'web',revision:0,chat,key:'sk-unrelated-api-key'}))
  assert.throws(()=>validate('toolSettings',{op:'saveResource',revision:0,chat,scope:'a'.repeat(64),
    connection:{kind:'connectors',name:'bad',value:{endpoint:'https://example.org/mcp?access_token=secret'}}}))
  assert.throws(()=>validate('toolSettings',{op:'resources',revision:0,chat,scope:'a'.repeat(64),
    selected:{connectors:'https://example.org/mcp'}}))
  assert.throws(()=>validate('preview',{...request(chat),nodeSettings:{choices:{search:{kind:'native'}},approval:'accept'}}))
  assert.throws(()=>validate('review',{op:'reply',id:session,allow:true,applyToAll:true}))
  assert.throws(()=>validate('resultResource',{op:'save',conversationId:chat,answerId:session,id:tab,path:'arbitrary.exe'}))
})
