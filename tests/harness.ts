import { isolatedHome } from './home'
import { pointFixtureAtStub,stubPort } from './stub'
import { _electron, type Page } from 'playwright-core'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'

// Keep previously documented test commands usable. Explicit new values take priority.
export function testEnvironment(env: NodeJS.ProcessEnv = process.env) {
  return {
    exe: env.CHATLAS_EXE ?? env.CHATVAS_EXE,
    model: env.CHATLAS_TEST_MODEL ?? env.CHATVAS_TEST_MODEL,
    secondModel: env.CHATLAS_TEST_SECOND_MODEL ?? env.CHATVAS_TEST_SECOND_MODEL
  }
}

export function temporaryProfile(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'chatlas-desktop-'))
  t.after(() => rmSync(dir, { force: true, recursive: true, maxRetries: 5, retryDelay: 200 }))
  return dir
}

export async function desktop(dir: string, options: { startupNetLog?: string; firstRun?: boolean; stressOpen?: boolean } = {}) {
  const { exe } = testEnvironment()
  // A preseeded test chat can already reference the default Ollama profile.
  // Point that disposable profile at the same fixture as first-run setup.
  if(process.env.CHATLAS_TEST_EPHEMERAL_PORT==='1'&&stubPort&&stubPort!==11434&&
    resolve(dir).startsWith(join(tmpdir(),'chatlas-desktop-'))&&existsSync(join(dir,'chatvas.sqlite'))){
    const seed=new DatabaseSync(join(dir,'chatvas.sqlite'))
    try{pointFixtureAtStub(seed)}finally{seed.close()}
  }
  const args = exe ? [] : [resolve('.')]
  // Keep normal window geometry on narrow Linux CI displays.
  if (process.env.CHATLAS_TEST_HEADLESS==='1' && process.platform==='linux')
    args.push('--ozone-platform=headless','--ozone-override-screen-size=1680,1050')
  if (options.startupNetLog) args.push('--log-net-log=' + options.startupNetLog)
  const errors: string[] = []
  const external: string[] = []
  const app = await _electron.launch({
    executablePath: exe || undefined,
    env: isolatedHome(dir),
    args: [...args, '--user-data-dir=' + dir, '--disable-gpu'],
    chromiumSandbox: true,
    timeout: 20000
  })
  try {
    const page = await app.firstWindow()
    page.setDefaultTimeout(9000)
    page.on('pageerror', e => {
      errors.push(e.name)
      if (options.stressOpen) console.error(e.name,e.stack?.split('\n').slice(1,5).join('\n'))
    })
    page.on('request', r => {
      const url = new URL(r.url())
      if (!['file:', 'data:'].includes(url.protocol) && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
        external.push(url.protocol)
      }
    })
    if (options.stressOpen) {
      // Observe peak materialization as well as the settled DOM. Avoid
      // measuring only the much smaller subset left after virtualization.
      const countCards=()=>{
        const record=window as Window & { peakCards?:number }
        if (record.peakCards!==undefined) return
        record.peakCards=document.querySelectorAll('.tree-card').length
        new MutationObserver(()=>{
          record.peakCards=Math.max(record.peakCards!,document.querySelectorAll('.tree-card').length)
        }).observe(document,{childList:true,subtree:true})
      }
      await page.addInitScript(countCards)
      await page.evaluate(countCards).catch(()=>{}) // Navigation may still replace about:blank.
      await page.locator('main').waitFor({timeout:60000}).catch(async error=>{
        console.error('Opening stress profile',errors,await page.locator('.startup').count())
        throw error
      })
    } else await page.locator('main').waitFor()
    if (!options.firstRun && await page.locator('.first-provider').count()) {
      const ollama = page.getByRole('radio', { name: 'Local · Ollama' })
      if (stubPort || testEnvironment().model) {
        if (!await ollama.count()) {
          await page.getByLabel('Add local provider').selectOption('ollama')
          if (stubPort && stubPort !== 11434) await page.getByLabel('Local port').fill(String(stubPort))
          await button(page, 'Test and save').click()
        }
        await ollama.check()
      }
      await button(page, 'Set default').click()
      await page.locator('.first-provider').waitFor({ state: 'detached' })
    }
    const protections = await app.evaluate(({ app }) => [app.commandLine.hasSwitch('no-sandbox'), app.isPackaged])
    assert.deepEqual(protections, [false, Boolean(exe)])
    assert.ok(await page.evaluate(() => typeof window.chatlas === 'object' && !('chatvas' in window)
      && !['require','process','ipcRenderer'].some(key => key in window)
      && !customElements.get('webview') && Object.isFrozen(window.chatlas)))
    const db = new DatabaseSync(join(dir, 'chatvas.sqlite'), { readOnly: true })
    const counts = () => Number(db.prepare('SELECT count(*) AS n FROM attempts').get()!.n)
    const rows = () => db.prepare('SELECT * FROM messages ORDER BY rowid').all()
    const close = async () => {
      db.close()
      await app.close()
      assert.deepEqual(errors, [])
      assert.deepEqual(external, [])
    }
    return { app, page, db, counts, rows, close }
  } catch (error) {
    await app.close()
    throw error
  }
}

export const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
export const card = (page: Page, index: number) => page.locator('.card-target').nth(index)
export async function settled(page: Page, total: number, status = 'completed', timeout = 15000) {
  await page.waitForFunction(({ total, status }) => {
    const cards = document.querySelectorAll('.tree-card')
    return cards.length === total && cards[total - 1]?.getAttribute('data-status') === status
  }, { total, status }, { timeout })
}
export async function send(page: Page, text: string) {
  await page.locator('textarea').fill(text)
  await button(page, 'Send').click()
}
