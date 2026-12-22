import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { SQLiteStore } from '../src/main/storage'
import type { Attempt } from '../src/core/repository'
import { pending } from './helpers'
import { button, desktop, send, temporaryProfile } from './harness'
import { stub } from './stub'

function populate(dir: string) {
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

test('1,000 messages: branch selection, typing, streaming, panning and layout count', { timeout: 90000 }, async t => {
  const dir = temporaryProfile(t)
  const turns = populate(dir)
  const service = await stub(t)
  const { page, counts, rows, close } = await desktop(dir)
  try {
    const metrics = () => page.evaluate(() => performance.getEntriesByName('chatlas:layout').map(e => Math.round(e.duration)))
    const camera = () => page.locator('.react-flow__viewport').evaluate(e => e.getAttribute('style'))
    await page.locator('.tree-card.current').waitFor({ timeout: 15000 })
    await page.waitForTimeout(550)
    assert.equal(await page.locator('.count').textContent(), '1000')
    const visible = await page.locator('.tree-card').count()
    const initial = await metrics()
    assert.ok(initial.length > 0, 'Missing chatlas:layout measurements')
    t.diagnostic('Initial visible cards: ' + visible + '. Tree layout timings in ms: ' + initial.join(', '))
    assert.ok(visible > 1 && visible < 1000)
    const marker = button(page, 'Center message input')
    const selected = button(page, 'Selected node #12')
    assert.ok((await marker.boundingBox())!.width >= 20)
    const centerOf = async (selector: string) => {
      const graph = await page.locator('.graph').boundingBox()
      const card = await page.locator(selector).boundingBox()
      assert.ok(graph && card)
      assert.ok(Math.abs(card.x + card.width / 2 - graph.x - graph.width / 2) < 2)
      assert.ok(Math.abs(card.y + card.height / 2 - graph.y - graph.height / 2) < 2)
    }
    // Pan well away from the composer so the virtualized draft must remount.
    await page.fill('textarea', 'Keep this draft')
    const map = await page.locator('.canvas-map svg').boundingBox()
    assert.ok(map)
    await page.mouse.click(map.x + map.width - 7, map.y + map.height - 7)
    await page.locator('.draft-node').waitFor({ state: 'detached' })
    await marker.click()
    await t.waitFor(() => centerOf('.draft-node'))
    await page.locator('textarea:focus').waitFor()
    assert.equal(await page.inputValue('textarea'), 'Keep this draft')
    await selected.press('Enter')
    await t.waitFor(() => centerOf('.tree-card.current'))
    assert.equal(await page.locator('.tree-card.current').getAttribute('data-message-id'), turns[5]!.answerId)
    await page.locator('textarea').waitFor()
    await page.waitForTimeout(250)
    const switches = []
    for (const index of [6,5,6,5,6,5]) {
      const id = turns[index]!.answerId
      // Include the adjacent branch and its draft before timing the click.
      await button(page, 'Zoom out').click()
      await button(page, 'Zoom out').click()
      await page.locator(`.react-flow__node[data-id="${id}"] .card-target`).waitFor()
      const duration = await page.evaluate(async id => {
        const start = performance.now()
        document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"] .card-target`)!.click()
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        return performance.now() - start
      }, id)
      assert.equal(await page.locator('.tree-card.current').getAttribute('data-message-id'), id)
      switches.push(Math.round(duration))
    }
    t.diagnostic('Branch click to second animation frame in ms: ' + switches.join(', '))
    assert.equal(service.requests.length, 0)
    await send(page, '[slow] stream')
    await button(page, 'Stop').waitFor()
    await button(page, 'Zoom out').click()
    await button(page, 'Zoom out').click()
    await page.locator('.tree-card.ancestor:not(.current)').getByRole('button', { name: 'Branch here' }).last().click()
    await page.locator('textarea').waitFor()
    await page.waitForTimeout(800)
    const before = await metrics()
    const transform = await camera()
    const typed = 'A draft stays here while the other branch is streaming.'
    const started = performance.now()
    await page.locator('textarea').pressSequentially(typed)
    const duration = Math.round(performance.now() - started)
    await page.waitForTimeout(850)
    assert.equal(await page.inputValue('textarea'), typed)
    assert.equal(await camera(), transform)
    const after = await metrics()
    assert.equal(after.length, before.length, 'streaming text must not cause a new layout')
    const pane = await page.locator('.graph').boundingBox()
    assert.ok(pane)
    await page.mouse.move(pane.x + 12, pane.y + 14)
    await page.mouse.down()
    await page.mouse.move(pane.x + 84, pane.y + 61, { steps: 8 })
    await page.mouse.up()
    assert.notEqual(await camera(), transform)
    await button(page, 'Stop').click()
    await page.waitForFunction(() => !document.querySelector('button[aria-label="Stop"]'))
    assert.equal(await page.inputValue('textarea'), typed)
    assert.equal(counts(), 501)
    const answer = rows().at(-1)!
    assert.equal(answer.status, 'cancelled')
    assert.ok(String(answer.text).length > 64)
    t.diagnostic('Stream layout count: ' + (after.length - before.length) + '. Typed ' + typed.length +
      ' characters in ' + duration + ' ms. Pan persisted. Total layouts: ' + (await metrics()).length)
  } finally { await close() }
})
