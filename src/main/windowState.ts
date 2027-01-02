import type { BrowserWindow, Rectangle } from 'electron'
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'

const fileName = 'window-state.json'
const state = z.object({
  x: z.int(), y: z.int(), width: z.int().positive(), height: z.int().positive(), maximized: z.boolean()
})

function readState(root: string) {
  try {
    const file = join(root, fileName)
    const info = lstatSync(file)
    if (info.isFile() && info.size < 1024) return state.parse(JSON.parse(readFileSync(file, 'utf8')))
  } catch { /* A missing or invalid preference should never prevent opening the workspace. */ }
}

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max))

export function restoreWindow(root: string, primary: Rectangle, areas: Rectangle[]) {
  const saved = readState(root)
  // Coordinates are in screen DIPs. If the old monitor is gone, let Electron
  // center the window on the primary display instead of restoring it offscreen.
  const previous = saved && areas.find(area => {
    const x = saved.x + saved.width / 2, y = saved.y + saved.height / 2
    return x >= area.x && x < area.x + area.width && y >= area.y && y < area.y + area.height
  })
  const area = previous ?? primary
  const minWidth = Math.min(840, area.width), minHeight = Math.min(580, area.height)
  const width = clamp(saved?.width ?? 1440, minWidth, area.width)
  const height = clamp(saved?.height ?? 920, minHeight, area.height)
  const position = saved && previous && {
    x: clamp(saved.x, area.x, area.x + area.width - width),
    y: clamp(saved.y, area.y, area.y + area.height - height)
  }
  return { bounds: { ...position, width, height, minWidth, minHeight }, maximized: saved?.maximized ?? false }
}

export function rememberWindow(window: BrowserWindow, root: string) {
  const file = join(root, fileName)
  let timer: ReturnType<typeof setTimeout> | undefined
  let maximized = window.isMaximized()
  function readMode() {
    // Electron can emit 'unmaximize' while minimizing a maximized window.
    // Restore the mode the user was working in before it was hidden.
    if (!window.isMinimized() && !window.isFullScreen()) maximized = window.isMaximized()
  }
  function save() {
    clearTimeout(timer)
    if (window.isDestroyed()) return
    readMode()
    const data = { ...window.getNormalBounds(), maximized }
    const temporary = file + '.' + process.pid
    try {
      writeFileSync(temporary, JSON.stringify(data), { mode: 0o600, flag: 'wx' })
      renameSync(temporary, file)
    } catch {
      try { rmSync(temporary, { force: true }) } catch { /* Best effort only. */ }
    }
  }
  function changed() {
    clearTimeout(timer)
    timer = setTimeout(save, 300)
  }
  window.on('move', changed)
  window.on('resize', changed)
  window.on('maximize', () => { readMode(); changed() })
  window.on('unmaximize', () => { readMode(); changed() })
  window.on('close', save)
  window.on('closed', () => clearTimeout(timer))
}
