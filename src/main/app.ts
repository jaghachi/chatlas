import { app, BrowserWindow, dialog, safeStorage, shell } from 'electron'
import { mkdirSync } from 'node:fs'
import { join, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Connections, type Provider } from '../core/connections'
import { Turns } from '../core/turns'
import { installBridge } from './ipc'
import { SQLiteStore } from './storage'
import { Vault } from './credentials/vault'
import { OpenAIConnections } from './providers/openai'
import { Studio } from './providers/studio'
import { LMStudio } from './providers/lmstudio'
import { Responses } from './providers/responses'
import { Accounts } from './credentials/accounts'
import { OAuth } from './credentials/oauth'

const renderer = join(__dirname, '../renderer')
function localDevURL() {
  if (app.isPackaged || !process.env.ELECTRON_RENDERER_URL) return null
  const url = new URL(process.env.ELECTRON_RENDERER_URL)
  if (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return url
  return null
}

function protectWindow(window: BrowserWindow, dev: URL | null) {
  const contents = window.webContents
  const session = contents.session
  session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  session.setPermissionCheckHandler(() => false)
  session.on('will-download', event => event.preventDefault())
  session.webRequest.onBeforeRequest((request, callback) => {
    let allowed = false
    try {
      const url = new URL(request.url)
      if (dev) {
        allowed = url.host === dev.host && (url.protocol === 'http:' || url.protocol === 'ws:')
      } else if (url.protocol === 'file:' && !url.host) {
        const file = fileURLToPath(url)
        allowed = file === join(renderer, 'index.html') || file.startsWith(join(renderer, 'assets') + sep)
      }
    } catch { /* deny malformed URLs */ }
    callback({ cancel: !allowed })
  })
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', event => event.preventDefault())
  contents.on('will-redirect', event => event.preventDefault())
  contents.on('will-attach-webview', event => event.preventDefault())
}

function startupFailed() {
  dialog.showErrorBox('Chatlas could not open', 'Check the app installation and access to your local data directory. Your archive has not been reset.')
  app.quit()
}

export function runDesktop(provider: Provider) {
  // Electron derives both paths from the display name. Keep the original npm
  // workspace and its browser partition together, before taking the writer lock.
  if (!app.isPackaged && !app.commandLine.hasSwitch('user-data-dir')) {
    try {
      const profile = join(app.getPath('appData'), 'chat-nodes-canvas')
      mkdirSync(profile, { recursive: true, mode: 0o700 })
      app.setPath('userData', profile)
      app.setPath('sessionData', profile)
    } catch { return startupFailed() }
  }

  // One writer owns startup recovery for this user data directory.
  if (!app.requestSingleInstanceLock()) { app.quit(); return }
  // BrowserWindow.spellcheck controls editing only. Electron can still fetch
  // dictionaries on session startup, even before the renderer is loaded.
  app.on('session-created', session => {
    session.setSpellCheckerEnabled(false)
    session.setSpellCheckerLanguages([])
  })
  let window: BrowserWindow | null = null
  let store: SQLiteStore | undefined
  let turns: Turns | undefined
  let cloud: OpenAIConnections | undefined

  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore()
    window?.focus()
  })
  app.whenReady().then(async () => {
    const dev = localDevURL()
    const url = dev?.href ?? pathToFileURL(join(renderer, 'index.html')).href
    store = new SQLiteStore(join(app.getPath('userData'), 'chatvas.sqlite'))
    const vault = new Vault(join(app.getPath('userData'), 'credentials'), safeStorage)
    const accounts = new Accounts(store, vault, new OAuth(url => shell.openExternal(url)))
    cloud = new OpenAIConnections(store, vault, new Responses(), accounts)
    const studio = new Studio(store, vault)
    const connections = new Connections(store, provider, cloud, studio, new LMStudio())
    turns = new Turns(store, connections, change => {
      if (!window || window.isDestroyed()) return
      const contents = window.webContents
      if (!contents.isDestroyed() && contents.getURL() === url) contents.send('chatlas:change', change)
    })
    window = new BrowserWindow({
      width: 1440, height: 920, minWidth: 840, minHeight: 580,
      title: 'Chatlas', backgroundColor: '#f7f8f8', autoHideMenuBar: true,
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        partition: 'persist:chatvas-local', contextIsolation: true, sandbox: true,
        webviewTag: false, nodeIntegration: false, spellcheck: false,
        webSecurity: true, allowRunningInsecureContent: false
      }
    })
    window.on('closed', () => { window = null })
    protectWindow(window, dev)
    installBridge(window, url, store, connections, cloud, turns, studio)
    await window.loadURL(url)
  }).catch(startupFailed)
  app.on('window-all-closed', () => app.quit())
  app.once('will-quit', () => {
    turns?.shutdown()
    cloud?.close()
    store?.close()
  })
}
