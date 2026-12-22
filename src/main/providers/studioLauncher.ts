import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { check, Fault, publicIssue } from '../../core/errors'
import { studioHealth } from './studioHttp'

const home = join(homedir(), '.unsloth', 'studio')

// Studio maintains a single PID file even when a different port is chosen.
// Never spawn a second backend or terminate someone else's process.
function running() {
  const file = join(home, 'studio.pid')
  if (!existsSync(file)) return false
  try {
    const pid = Number(readFileSync(file, 'utf8').trim())
    if (!Number.isSafeInteger(pid) || pid <= 0) return true
    process.kill(pid, 0) // existence check only
    return true
  } catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH' }
}

export async function startStudio(port: number): Promise<'started' | 'running'> {
  try {
    await studioHealth(port)
    return 'running'
  } catch (error) {
    if (publicIssue(error) !== 'studioOffline') throw error
  }
  check(!running(), 'studioRunning')
  const exe = join(home, 'bin', process.platform === 'win32' ? 'unsloth.exe' : 'unsloth')
  check(existsSync(exe), 'studioStart')
  const server = spawn(exe, ['studio', '--host', '127.0.0.1', '--port', String(port), '--silent'], {
    cwd: home, windowsHide: true, shell: false, detached: true, stdio: 'ignore',
    env: { ...process.env, HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1', UNSLOTH_HELPER_MODEL_DISABLE: '1' }
  })
  let failed = false
  server.once('error', () => { failed = true })
  server.unref()
  const end = Date.now() + 90_000
  while (!failed && Date.now() < end) {
    await wait(750)
    try {
      await studioHealth(port)
      return 'started'
    } catch (error) {
      if (publicIssue(error) !== 'studioOffline') throw error
      if (server.exitCode !== null) break
    }
  }
  throw new Fault('studioStart')
}
