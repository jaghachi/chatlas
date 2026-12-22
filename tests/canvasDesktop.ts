import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import type { Locator, Page } from 'playwright-core'
import { SQLiteStore } from '../src/main/storage'
import { pending } from './helpers'
import { button, desktop, temporaryProfile } from './harness'
import { stub } from './stub'

function branchFixture(dir: string) {
  const store = new SQLiteStore(join(dir, 'chatvas.sqlite'))
  const id = store.create()
  try {
    const add = (parentId: string | null, text: string) => {
      const turn = pending(id)
      store.commit({ attempt: turn, selectionAtStart: null, newPrompt: { parentId, text } })
      store.save({ ...turn, text: 'A reply to ' + text, status: 'completed' })
      return turn.answerId
    }
    const original = add(null, 'Start here')
    const left = add(original, 'First branch')
    add(left, 'Continue on the left')
    add(original, 'Second branch')
    store.select(id, original)
    return store.read(id).messages.map(m => m.id)
  } finally { store.close() }
}

test('timeline filters and locates a hidden card without altering the selection, folds or draft', async t => {
  const dir = temporaryProfile(t)
  const ids = branchFixture(dir)
  const service = await stub(t)
  const { page, close, db } = await desktop(dir)
  try {
    await button(page, 'Fit to view').click()
    await page.locator('.tree-card').nth(3).getByRole('button',{ name:'Collapse branch' }).click()
    await node(page,5).waitFor({ state:'detached' })
    await page.fill('textarea','Keep this text')
    await page.getByLabel('Include node 8',{ exact:true }).check()
    await button(page,'Context connections').click()
    await page.locator('.context-wire').first().waitFor()
    await page.keyboard.press('Control+Shift+t')
    await button(page,'Timeline overview').press('Enter')
    await page.getByLabel('Filter timeline').fill('Continue on the left')
    await page.getByLabel('Timeline type').selectOption('user')
    await page.getByLabel('Timeline detail').press('End')
    await button(page,'Open').press('Enter')
    await node(page,5).waitFor()
    assert.equal(await page.locator('.tree-card.current').getAttribute('data-message-id'),ids[1])
    await button(page,'Return to view').click()
    await node(page,5).waitFor({ state:'detached' })
    assert.equal(await page.inputValue('textarea'),'Keep this text')
    assert.ok(await page.getByLabel('Include node 8',{ exact:true }).isChecked())
    await button(page,'Hide tree').click()
    await button(page,'Timeline overview').waitFor({ state:'detached' })
    await page.keyboard.press('Control+Shift+t')
    await button(page,'Timeline overview').waitFor()
    assert.equal(await page.inputValue('textarea'),'Keep this text')
    assert.deepEqual(JSON.parse(String(db.prepare('SELECT data FROM views').get()!.data)).collapsed,[ids[3]])
    assert.equal(service.requests.length,0)
  } finally { await close() }
})

test('a folded summary keeps the selected reply, minimap and draft recoverable', async t => {
  const dir = temporaryProfile(t)
  const ids = branchFixture(dir)
  const service = await stub(t)
  const { page, db, close } = await desktop(dir)
  try {
    await page.fill('textarea','Keep while folded')
    await button(page,'Inspect message 2').click()
    await button(page,'Compress branch').click()
    assert.equal(await page.getByLabel('Summary method').inputValue(),'extract')
    await button(page,'Review inputs').click()
    await button(page,'Save as summary node').click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button',{name:'Fold originals'}).click()
    await dialog.getByRole('button',{name:'Expand originals'}).waitFor({ timeout:3000 })
    await page.keyboard.press('Escape')
    await node(page,2).waitFor({state:'detached'})
    await button(page,'Selected node #2').click()
    await node(page,2).waitFor()
    await button(page,'Return to view').click()
    await node(page,2).waitFor({state:'detached'})
    await button(page,'Fit to view').click()
    await button(page,'Expand originals').click()
    await node(page,2).waitFor()
    assert.equal(await page.locator('.tree-card.current').getAttribute('data-message-id'),ids[1])
    assert.equal(await page.inputValue('textarea'),'Keep while folded')
    assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get()!.n,8)
    assert.equal(service.requests.length,0)
  } finally { await close() }
})

const node = (page: Page, ordinal: number) => page.getByRole('button', { name: 'Select message ' + ordinal, exact: true })
const rect = async (locator: Locator) => {
  const result = await locator.boundingBox()
  assert.ok(result)
  return result
}
const frame = (page: Page) => page.evaluate(() => new Promise<void>(resolve =>
  requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))))
function near(actual: number, expected: number, label: string, tolerance = 2) {
  assert.ok(Math.abs(actual - expected) < tolerance, label + ' expected ' + expected + ' got ' + actual)
}
async function drag(page: Page, locator: Locator, dx: number, dy: number, branch = false) {
  const target = await rect(locator)
  const x = target.x + target.width / 2
  const y = target.y + target.height / 2
  if (branch) await page.keyboard.down('Shift')
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + dx, y + dy, { steps: branch ? 7 : 1 })
  await page.mouse.up()
  if (branch) await page.keyboard.up('Shift')
  await frame(page)
}

test('the original message, a middle reply and a leaf stay where dropped on screen and on reopen', async t => {
  await stub(t)
  const dir = temporaryProfile(t)
  branchFixture(dir)
  const { page, close } = await desktop(dir)
  const locations: { ordinal: number; x: number; y: number }[] = []
  try {
    await button(page, 'Fit to view').click()
    await frame(page)
    for (const ordinal of [1, 4, 8]) {
      const target = node(page, ordinal)
      const before = await rect(target)
      const other = await rect(node(page, 3))
      await drag(page, target, 42, 17)
      const after = await rect(target)
      t.diagnostic('Node #' + ordinal + ' moved by ' + (after.x - before.x) + ', ' + (after.y - before.y))
      near(after.x - before.x, 42, 'x displacement for #' + ordinal)
      near(after.y - before.y, 17, 'y displacement for #' + ordinal)
      near((await rect(node(page, 3))).x, other.x, 'unrelated x')
      near((await rect(node(page, 3))).y, other.y, 'unrelated y')
      locations.push({ ordinal, ...after })
    }
    assert.equal(await node(page, 2).getAttribute('aria-pressed'), 'true')
  } finally { await close() }
  const next = await desktop(dir)
  try {
    await next.page.getByLabel('Choose context').waitFor()
    await frame(next.page)
    for (const item of locations) {
      const after = await rect(node(next.page, item.ordinal))
      near(after.x, item.x, 'reopened x for #' + item.ordinal)
      near(after.y, item.y, 'reopened y for #' + item.ordinal)
    }
  } finally { await next.close() }
})

const article = (page: Page, ordinal: number) => page.locator('.tree-card').filter({ has: node(page, ordinal) })
async function centered(page: Page, ordinal: number | 'input') {
  await frame(page)
  const pane = await rect(page.locator('.graph'))
  const card = await rect(ordinal === 'input' ? page.locator('.draft-node') : article(page, ordinal))
  near(card.x + card.width / 2, pane.x + pane.width / 2, 'horizontal center of #' + ordinal, 1.5)
  near(card.y + card.height / 2, pane.y + pane.height / 2, 'vertical center of #' + ordinal, 1.5)
}

async function inputMarker(page: Page) {
  await frame(page)
  const map = page.locator('.canvas-map')
  const marker = await rect(button(page, 'Center message input'))
  const viewport = await rect(map.locator('svg rect'))
  const pane = await rect(page.locator('.graph'))
  const draft = await rect(page.locator('.draft-node'))
  const x = viewport.x + viewport.width * (draft.x + draft.width / 2 - pane.x) / pane.width
  const y = viewport.y + viewport.height * (draft.y + draft.height / 2 - pane.y) / pane.height
  near(marker.x + marker.width / 2, x, 'orange marker follows input x', 1.5)
  near(marker.y + marker.height / 2, y, 'orange marker follows input y', 1.5)
}

test('orange follows and focuses the current input while teal and Center node return to the selection', async t => {
  const service = await stub(t)
  const dir = temporaryProfile(t)
  branchFixture(dir)
  const { page, counts, close } = await desktop(dir)
  try {
    await page.fill('textarea', 'Keep this prompt on #2')
    await button(page, 'Fit to view').click()
    await frame(page)
    await page.getByLabel('Include node 3', { exact: true }).check()
    const marker = button(page, 'Center message input')
    assert.equal(await marker.evaluate(el => getComputedStyle(el, '::before').backgroundColor), 'rgb(245, 115, 26)')
    await inputMarker(page)
    await marker.click()
    await centered(page, 'input')
    assert.ok(await page.locator('textarea').evaluate(el => el === document.activeElement))
    assert.equal(await node(page, 2).getAttribute('aria-pressed'), 'true')
    await button(page, 'Zoom in').click()
    await button(page, 'Center node').click()
    await centered(page, 2)
    await button(page, 'Toggle conversations').click()
    await centered(page, 2)
    await marker.press('Enter')
    await centered(page, 'input')
    assert.ok(await page.locator('textarea').evaluate(el => el === document.activeElement))
    await button(page, 'Selected node #2').press('Space')
    await centered(page, 2)
    assert.ok(await page.getByLabel('Include node 3', { exact: true }).isChecked())
    assert.equal(await page.inputValue('textarea'), 'Keep this prompt on #2')
    assert.equal(await page.locator('.draft-parent').innerText(), 'from #2')
    assert.equal(counts(), 4)
    assert.equal(service.requests.length, 0)
    await button(page, 'Fit to view').click()
    await article(page, 7).getByRole('button', { name: 'Collapse branch' }).click()
    assert.equal(await article(page, 8).count(), 0)
    await drag(page, button(page, 'Move draft'), 36, -14)
    await inputMarker(page)
    await marker.click()
    await centered(page, 'input')
    assert.equal(await node(page, 2).getAttribute('aria-pressed'), 'true')
    assert.equal(await article(page, 8).count(), 0, 'jumping to the input leaves other branches folded')
    await button(page, 'Fit to view').click()
    await frame(page)
    await node(page, 6).click()
    await page.fill('textarea', 'Different input on #6')
    await inputMarker(page)
    await marker.press('Space')
    await centered(page, 'input')
    assert.equal(await page.locator('.draft-parent').innerText(), 'from #6')
    assert.equal(await page.inputValue('textarea'), 'Different input on #6')
    assert.equal(service.requests.length, 0)
  } finally { await close() }
})

test('Shift-drag includes folded children, draft moves independently and organization can be undone', async t => {
  await stub(t)
  const dir = temporaryProfile(t)
  const ids = branchFixture(dir)
  const { page, db, rows, close } = await desktop(dir)
  const read = () => JSON.parse(String(db.prepare('SELECT data FROM views').get()!.data))
  try {
    const original = rows()
    await button(page, 'Fit to view').click()
    await frame(page)
    const before = await rect(node(page, 6))
    const fixed = await rect(node(page, 8))
    await article(page, 4).getByRole('button', { name: 'Collapse branch' }).click()
    assert.equal(await node(page, 6).count(), 0)
    await drag(page, button(page, 'Move message 3'), -37, 23, true)
    await button(page, 'Expand all').click()
    await frame(page)
    const after = await rect(node(page, 6))
    near(after.x - before.x, -37, 'folded x')
    near(after.y - before.y, 23, 'folded y')
    near((await rect(node(page, 8))).x, fixed.x, 'untouched branch')
    const draft = page.locator('.draft-node')
    const start = await rect(draft)
    await drag(page, button(page, 'Move draft'), 15, -22)
    near((await rect(draft)).x - start.x, 15, 'draft x')
    near((await rect(draft)).y - start.y, -22, 'draft y')
    await node(page, 4).click()
    await button(page, 'Fit to view').click()
    await frame(page)
    await drag(page, node(page, 6), 47, 20)
    const unrelated = await rect(node(page, 8))
    const disorganized = read().positions
    await button(page, 'Auto-organize options').click()
    await button(page, 'Selected branch').click()
    await frame(page)
    near((await rect(node(page, 8))).x, unrelated.x, 'unrelated branch x')
    near((await rect(node(page, 8))).y, unrelated.y, 'unrelated branch y')
    assert.notDeepEqual(read().positions[ids[5]!], disorganized[ids[5]!])
    await button(page, 'Undo layout').click()
    await frame(page)
    assert.deepEqual(read().positions, disorganized)
    await article(page, 7).getByRole('button', { name: 'Collapse branch' }).click()
    await button(page, 'Auto-organize').click()
    await frame(page)
    assert.equal(await node(page, 8).count(), 0)
    assert.deepEqual(read().positions, {})
    const cards = await page.locator('.tree-card, .draft-node').evaluateAll(nodes => nodes.map(el => el.getBoundingClientRect().toJSON()))
    for (let i = 0; i < cards.length; i++) for (const b of cards.slice(i + 1)) {
      const a = cards[i]
      assert.ok(a.bottom <= b.top || b.bottom <= a.top || a.right <= b.left || b.right <= a.left, 'overlapping nodes')
    }
    await button(page, 'Undo layout').click()
    await frame(page)
    assert.deepEqual(read().positions, disorganized)
    assert.equal(await node(page, 4).getAttribute('aria-pressed'), 'true')
    assert.deepEqual(rows(), original)
  } finally { await close() }
})

test('the draft can move and resize with the tree hidden and keeps its geometry on reopen', async t => {
  const service = await stub(t)
  const dir = temporaryProfile(t)
  const ids = branchFixture(dir)
  const { page, db, close } = await desktop(dir)
  const draft = page.locator('.draft-node')
  let saved
  try {
    await page.getByLabel('Choose context').waitFor()
    await button(page, 'Hide tree').click()
    await frame(page)
    const start = await rect(draft)
    await drag(page, button(page, 'Move draft'), 34, -19)
    const moved = await rect(draft)
    near(moved.x - start.x, 34, 'hidden tree draft x')
    near(moved.y - start.y, -19, 'hidden tree draft y')
    await drag(page, draft.locator('.resize-se'), 28, 97)
    const wide = await rect(draft)
    near(wide.width - moved.width, 28, 'draft width')
    near(wide.height - moved.height, 97, 'draft height')
    await button(page, 'Move draft').press('ArrowRight')
    await button(page, 'Resize node with arrow keys').press('ArrowDown')
    await frame(page)
    const final = await rect(draft)
    near(final.x - wide.x, 12, 'keyboard move')
    near(final.height - wide.height, 12, 'keyboard resize')
    await page.fill('textarea', 'First line')
    await page.locator('textarea').press('Shift+Enter')
    assert.equal(await page.inputValue('textarea'), 'First line\n')
    assert.equal(service.requests.length, 0)
    await button(page, 'Show tree').click()
    await frame(page)
    const view = JSON.parse(String(db.prepare('SELECT data FROM views').get()!.data))
    assert.equal(view.draft.parentId, ids[1])
    assert.ok(view.draft.position.y > 0, 'draft stays below the original branch')
    saved = await rect(draft)
  } finally { await close() }
  const next = await desktop(dir)
  try {
    await next.page.getByLabel('Choose context').waitFor()
    await frame(next.page)
    const after = await rect(next.page.locator('.draft-node'))
    for (const key of ['x', 'y', 'width', 'height'] as const) near(after[key], saved[key], 'restored draft ' + key)
  } finally { await next.close() }
})

test('width follows content height, streaming respects manual height and Reset size restores automatic sizing', async t => {
  await stub(t)
  const dir = temporaryProfile(t)
  const { page, db, close } = await desktop(dir)
  const draft = page.locator('.draft-node')
  const read = () => JSON.parse(String(db.prepare('SELECT data FROM views').get()!.data))
  let savedWidth = 0, savedHeight = 0
  try {
    await page.fill('textarea', '[slow] Growing message')
    await button(page, 'Send').click()
    await button(page, 'Stop').waitFor()
    const reply = article(page, 2)
    await frame(page)
    const start = await rect(reply)
    await drag(page, reply.locator('.resize-e'), 62, 0)
    const wide = await rect(reply)
    near(wide.width - start.width, 62, 'reply width')
    assert.equal(Object.values<{ height?: number }>(read().sizes)[0]?.height, undefined)
    await drag(page, reply.locator('.resize-se'), 26, 86)
    const fixed = await rect(reply)
    savedWidth = fixed.width
    savedHeight = fixed.height
    assert.ok(savedWidth > wide.width && savedHeight > wide.height)
    await page.waitForFunction(() => document.querySelector('.message-text.streaming')!.textContent!.length > 600)
    near((await rect(reply)).height, savedHeight, 'fixed height during stream')
    assert.ok(await reply.locator('.message-text').evaluate(el => el.scrollHeight > el.clientHeight))
    await button(page, 'Stop').click()
    await button(page, 'Center node').click()
    await centered(page, 2)
    await button(page, 'Fit to view').click()
    await frame(page)
    await drag(page, draft.locator('.resize-se'), 20, 38)
    assert.ok(read().draft.size.height > 240)
    await draft.getByRole('button', { name: 'Reset size' }).click()
    assert.equal(read().draft.size, undefined)
  } finally { await close() }
  const next = await desktop(dir)
  try {
    const restored = article(next.page, 2)
    await restored.waitFor()
    await frame(next.page)
    const size = await restored.evaluate(el => [(el as HTMLElement).offsetWidth, (el as HTMLElement).offsetHeight])
    near(size[0]!, savedWidth, 'saved width')
    near(size[1]!, savedHeight, 'saved height')
    await restored.getByRole('button', { name: 'Reset size' }).click()
    await frame(next.page)
    assert.equal(await restored.evaluate(el => (el as HTMLElement).offsetWidth), 544)
    assert.ok(await restored.evaluate(el => (el as HTMLElement).offsetHeight <= 440))
  } finally { await next.close() }
})

test('canvas materials save a reviewed merge and send only that revision from a fresh root', async t => {
  const dir = temporaryProfile(t)
  branchFixture(dir)
  const service = await stub(t)
  const { page, close, db } = await desktop(dir)
  try {
    await button(page,'Canvas cards').waitFor()
    await page.keyboard.press('Control+Shift+m')
    await page.getByLabel('Card title').fill('Notebook')
    await page.getByLabel('Card body').fill('RAW_MARKER')
    await button(page,'Create card').click()
    await button(page,'Locate card').click()
    const note = page.locator('.material-card').first()
    await frame(page)
    const before = await rect(note)
    await drag(page,note.locator('.move-grip'),37,15)
    near((await rect(note)).x - before.x,37,'note moves independently')
    await button(page,'Return to view').click()
    await button(page,'Canvas cards').click()
    for (const label of ['Select Notebook','Select #1 ·','Select #2 ·']) await page.getByRole('checkbox',{ name:label }).check()
    await button(page,'Summarize into new node').click()
    await page.getByLabel('Operation',{ exact:true }).selectOption('Compare')
    await button(page,'Move source 3 up').click()
    await button(page,'Review inputs').click()
    const summary = page.getByLabel('Reviewed summary')
    assert.match(await summary.inputValue(),/RAW_MARKER/)
    await summary.fill('REVIEWED_FINAL')
    await button(page,'Save as summary node').click()
    await button(page,'Continue from summary · New root').click()
    assert.equal(service.requests.length,0)
    await page.fill('textarea','Discuss the brief')
    await button(page,'Send').click()
    await page.locator('.tree-card').nth(9).waitFor()
    await t.waitFor(() => assert.equal(service.requests.length,1))
    const payload = JSON.stringify(service.requests[0]!.messages)
    assert.equal(payload.split('REVIEWED_FINAL').length,2)
    assert.doesNotMatch(payload,/RAW_MARKER|Start here|First branch/)
    assert.equal(db.prepare('SELECT parentId FROM messages WHERE ordinal=9').get()?.parentId,null)
    await button(page,'Inspect message 10').click()
    await page.getByText('Frozen generation inputs').waitFor()
    await page.locator('.frozen-input summary').first().click()
    await page.locator('.frozen-input pre').filter({ hasText:'REVIEWED_FINAL' }).waitFor()
  } finally { await close() }
  const next = await desktop(dir)
  try {
    await button(next.page,'Canvas cards').click()
    await next.page.getByRole('button',{ name:'summary · Compare · v1' }).click()
    assert.equal(await button(next.page,'Open source').count(),3)
    assert.equal(service.requests.length,1)
  } finally { await next.close() }
})

test('graph link cutting skips ancestry and pins, cancels, and undoes a single grouped edit under zoom', async t => {
  const dir = temporaryProfile(t)
  const ids = branchFixture(dir)
  const service = await stub(t)
  const { page, db, close } = await desktop(dir)
  const links = () => JSON.parse(String(db.prepare('SELECT data FROM graph_states').get()!.data)).links as { id:string;enabled:boolean }[]
  const cards = () => button(page,'Canvas cards').click()
  async function connect(source:number, target:number) {
    await cards()
    await button(page,'Connect').click()
    await page.getByLabel('Link source').selectOption(ids[source]!)
    await page.getByLabel('Link target').selectOption(ids[target]!)
    await button(page,'Save link').press('Enter')
    await page.locator('.materials').waitFor({ state:'detached' })
  }
  try {
    await button(page,'Fit to view').click()
    await frame(page)
    for (const i of [0,2,4]) await connect(i,7)
    const ancestry = db.prepare('SELECT id,parentId FROM messages ORDER BY ordinal').all()
    const before = links()
    assert.equal(before.length,3)
    await button(page,'Pin message 4').click()
    await page.getByLabel('Include node 6',{ exact:true }).check()
    await button(page,'Context connections').click()
    await frame(page)
    const scale = await page.locator('.react-flow__viewport').evaluate(el => new DOMMatrix(getComputedStyle(el).transform).a)
    assert.notEqual(scale,1)
    async function slice(cancel:boolean) {
      await cards()
      await button(page,'Cut links').click()
      await page.locator('.selection-surface').waitFor()
      await frame(page)
      const points = await page.evaluate(ids => ids.map(id => {
        const path = document.querySelector<SVGPathElement>('.react-flow__edge[data-id="' + id + '"] .react-flow__edge-path')!
        const hit = path.getPointAtLength(.43*path.getTotalLength()).matrixTransform(path.getScreenCTM()!)
        const next = path.getPointAtLength(.43*path.getTotalLength()+1).matrixTransform(path.getScreenCTM()!)
        const angle = Math.atan2(next.y-hit.y,next.x-hit.x)
        return { x:hit.x,y:hit.y,dx:10*Math.sin(angle),dy:-10*Math.cos(angle) }
      }), [...before.map(l => l.id),'edge-'+ids[1],'context-'+ids[3],'context-'+ids[5]])
      for (const [i,p] of points.entries()) {
        await page.mouse.move(p.x-p.dx,p.y-p.dy)
        if (!i) await page.mouse.down()
        await page.mouse.move(p.x+p.dx,p.y+p.dy)
      }
      if (cancel) await page.keyboard.press('Escape')
      await page.mouse.up()
      await page.locator('.selection-surface').waitFor({ state:'detached' })
    }
    await slice(true)
    assert.deepEqual(links(),before)
    await slice(false)
    await t.waitFor(() => assert.equal(links().length,0))
    await frame(page)
    assert.equal(await page.getByLabel('Include node 6',{ exact:true }).isChecked(),false)
    assert.equal(await page.getByLabel('Include node 4',{ exact:true }).isChecked(),true)
    await page.locator('.graph-bar').getByRole('button',{ name:'Undo' }).click()
    await t.waitFor(() => assert.deepEqual(links(),before))
    await frame(page)
    assert.ok(await page.getByLabel('Include node 6',{ exact:true }).isChecked())
    await page.locator('.graph-bar').getByRole('button',{ name:'Redo' }).click()
    await t.waitFor(() => assert.equal(links().length,0))
    assert.deepEqual(db.prepare('SELECT id,parentId FROM messages ORDER BY ordinal').all(),ancestry)
    assert.equal(service.requests.length,0)
  } finally { await close() }
})
