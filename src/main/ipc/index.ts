import { ipcMain, type BrowserWindow } from 'electron'
import type { Method, Requests, Result } from '../../core/contracts'
import type { Repository } from '../../core/repository'
import type { Connections } from '../../core/connections'
import type { Turns } from '../../core/turns'
import type { OpenAIConnections } from '../providers/openai'
import { check, publicIssue } from '../../core/errors'
import { trustedFrame, validate } from './validate'

export function installBridge(window: BrowserWindow, trustedURL: string, store: Repository,
                              connections: Connections, cloud: OpenAIConnections, turns: Turns) {
  const sender = window.webContents
  function handle<K extends Method>(method: K,
    handler: (input: Requests[K]['input']) => Requests[K]['output'] | Promise<Requests[K]['output']>) {
    const channel = 'chatvas:' + method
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
    window.once('closed', () => ipcMain.removeHandler(channel))
  }
  handle('list', () => store.list())
  handle('create', () => turns.open(store.create()))
  handle('open', id => turns.open(id))
  handle('select', ({ conversationId, messageId }) => store.select(conversationId, messageId))
  handle('saveView', ({ conversationId, view }) => store.saveView(conversationId, view))
  handle('profiles', () => connections.profiles())
  handle('protection', () => cloud.vault.mode)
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
  handle('preview', request => turns.preview(request))
  handle('decline', stamp => turns.decline(stamp))
  handle('start', request => turns.start(request))
  handle('cancel', ref => turns.cancel(ref))
  handle('recover', ref => turns.recover(ref))
}
