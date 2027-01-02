import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { restoreWindow } from '../src/main/windowState'
import { temporaryProfile } from './harness'

const primary = { x: 0, y: 32, width: 1920, height: 1048 }

test('window preferences are optional and malformed files fall back to the usable display', t => {
  const dir = temporaryProfile(t)
  const file = join(dir, 'window-state.json')
  const read = () => restoreWindow(dir, primary, [primary])
  const defaults = { bounds: { width: 1440, height: 920, minWidth: 840, minHeight: 580 }, maximized: false }
  assert.deepEqual(read(), defaults)
  for (const data of ['{', 'null', 'x'.repeat(2048), JSON.stringify({ ...primary, width: -1, maximized: true }),
    JSON.stringify({ ...primary, height: '1000', maximized: false })]) {
    writeFileSync(file, data)
    assert.deepEqual(read(), defaults)
  }
  const small = { ...primary, width: 800, height: 550 }
  assert.deepEqual(restoreWindow(dir, small, [small]).bounds,
    { width: 800, height: 550, minWidth: 800, minHeight: 550 })
})

test('restoring a window respects monitor origins, work areas and disconnected displays', t => {
  const dir = temporaryProfile(t)
  const left = { x: -1440, y: -40, width: 1440, height: 900 }
  const file = join(dir, 'window-state.json')
  const saved = { x: -1220, y: 12, width: 1080, height: 786, maximized: true }
  writeFileSync(file, JSON.stringify(saved))
  assert.deepEqual(restoreWindow(dir, primary, [primary, left]), {
    bounds: { x: -1220, y: 12, width: 1080, height: 786, minWidth: 840, minHeight: 580 }, maximized: true
  })
  assert.deepEqual(restoreWindow(dir, primary, [primary]), {
    bounds: { width: 1080, height: 786, minWidth: 840, minHeight: 580 }, maximized: true
  })
  writeFileSync(file, JSON.stringify({ ...saved, x: -1600, y: -80, width: 1540, height: 980 }))
  assert.deepEqual(restoreWindow(dir, primary, [primary, left]).bounds, { ...left, minWidth: 840, minHeight: 580 })
  writeFileSync(file, JSON.stringify({ ...saved, x: 1400, y: 0, width: 700, height: 420 }))
  assert.deepEqual(restoreWindow(dir, primary, [primary]).bounds,
    { x: 1080, y: 32, width: 840, height: 580, minWidth: 840, minHeight: 580 })
})
