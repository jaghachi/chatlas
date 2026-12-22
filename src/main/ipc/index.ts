import { readExport } from '../storage/exportFile'
import { dialog, ipcMain, type BrowserWindow } from 'electron'
import type { Method, Requests, Result } from '../../core/contracts'
import type { SQLiteStore } from '../storage'
import type { Connections } from '../../core/connections'
import type { Turns } from '../../core/turns'
import type { OpenAIConnections } from '../providers/openai'
import type { Studio } from '../providers/studio'
import { check, publicIssue } from '../../core/errors'
import { trustedFrame, validate } from './validate'

export function installBridge(window: BrowserWindow, trustedURL: string, store: SQLiteStore,
                              connections: Connections, cloud: OpenAIConnections, turns: Turns, studio: Studio) {
  const sender = window.webContents
  const channels: string[] = []
  window.once('closed', () => {
    for (const channel of channels) ipcMain.removeHandler(channel)
  })
  function handle<K extends Method>(method: K,
    handler: (input: Requests[K]['input']) => Requests[K]['output'] | Promise<Requests[K]['output']>) {
    const channel = 'chatlas:' + method
    ipcMain.handle(channel, async (event, input: unknown, ...extra: unknown[]): Promise<Result<Requests[K]['output']>> => {
      try {
        check(!sender.isDestroyed() && extra.length === 0 && trustedFrame(event.senderFrame, sender.mainFrame,
          event.sender, sender, event.senderFrame?.url, trustedURL))
        validate(method, input)
        return { ok: true, value: await handler(input) }
      } catch (error) {
        return { ok: false, issue: publicIssue(error) }
      }
    })
    channels.push(channel)
  }
  handle('organizer', () => store.organizer())
  handle('organize', data => store.organize(data))
  handle('importChats', async () => {
    const { filePaths } = await dialog.showOpenDialog(window, {
      title: 'Import ChatGPT conversations', properties: ['openFile'],
      filters: [{ name: 'ChatGPT export', extensions: ['zip', 'json'] }]
    })
    if (!filePaths[0]) return null
    const report = { added: 0, updated: 0, skipped: 0, omitted: 0 }
    for await (const rows of readExport(filePaths[0])) {
      const part = store.importChats(rows)
      for (const key of Object.keys(report) as (keyof typeof report)[]) report[key] += part[key]
    }
    return report
  })
  handle('list', () => store.list())
  handle('create', () => turns.open(store.create()))
  handle('open', id => turns.open(id))
  handle('select', ({ conversationId, messageId }) => store.select(conversationId, messageId))
  handle('saveView', ({ conversationId, view }) => store.saveView(conversationId, view))
  handle('profiles', () => connections.profiles())
  handle('protection', () => cloud.vault.mode)
  handle('startStudio', port => studio.start(port))
  handle('connectStudio', async input => store.recordCatalog(await studio.connect(input)))
  handle('forgetStudio', () => studio.forget())
  handle('switchStudio', async ({ model, active }) => store.recordCatalog(await studio.switchModel(model, active)))
  handle('studioProgress', () => studio.progress())
  handle('saveKey', input => {
    const profile = cloud.saveKey(input)
    turns.cancelProfile(profile.id)
    return profile
  })
  handle('removeKey', id => {
    cloud.removeKey(id)
    turns.cancelProfile(id)
  })
  handle('signIn', async ({ profileId, enablePlan }) => {
    const result = await cloud.signIn(profileId, enablePlan)
    turns.cancelProfile(result.profile.id)
    return result
  })
  handle('cancelSignIn', () => cloud.cancelSignIn())
  handle('signOut', id => {
    const signingOut = cloud.signOut(id)
    turns.cancelProfile(id)
    return signingOut
  })
  handle('manageUsage', () => cloud.usage())
  handle('models', id => connections.catalog(id))
  handle('budget', async ({ profileId, model, ...settings }) =>
    turns.budget(await connections.resolve(profileId, model, settings)))
  handle('preview', request => turns.preview(request))
  handle('generateSummaries', ({ stamp, confirmed }) => turns.generateSummaries(stamp, confirmed))
  handle('reviseSummaries', ({ stamp, texts }) => turns.reviseSummaries(stamp, texts))
  handle('decline', stamp => turns.decline(stamp))
  handle('start', request => turns.start(request))
  handle('cancel', ref => turns.cancel(ref))
  handle('recover', ref => turns.recover(ref))
}
