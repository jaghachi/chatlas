import { app, BrowserWindow, dialog, Menu, safeStorage, screen, shell } from 'electron'
import { mkdirSync } from 'node:fs'
import { join,sep } from 'node:path'
import { fileURLToPath,pathToFileURL } from 'node:url'
import icon from '../../build/icon.png?asset'
import type { Provider } from '../core/connections'
import { Turns } from '../core/turns'
import { AttachedDesktop,HubClient } from '../hub/client'
import { desktopKey } from './approvals'
import { OllamaWeb } from './tools/ollamaWeb'
import { ToolRouter } from './tools/router'
import { BrowserController } from './browser/controller'
import { Reviews } from './reviews'
import { CodexRuntime } from './runtime/codex'
import { installBridge,standalone } from './ipc'
import { Vault } from './credentials/vault'
import { services } from './services'
import { Lease,loadState } from './workspace'
import { rememberWindow, restoreWindow } from './windowState'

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
  contents.on('context-menu',(_event,params)=>{
    if (!params.isEditable && !params.selectionText) return
    const menu=Menu.buildFromTemplate(params.isEditable ? [
      {role:'undo'},{role:'redo'},{type:'separator'},{role:'cut'},{role:'copy'},{role:'paste'},
      {type:'separator'},{role:'selectAll'}
    ] : [{role:'copy'},{role:'selectAll'}])
    menu.popup({window})
  })
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', event => event.preventDefault())
  contents.on('will-redirect', event => event.preventDefault())
  contents.on('will-attach-webview', event => event.preventDefault())
}

function startupFailed() {
  let issue='Check access to the local directory and close any competing owner.'
  try {
    const state=loadState(app.getPath('userData'))
    if (state && state.phase!=='active') issue='The workspace is '+state.phase+'. Complete or recover the transition locally before opening it.'
    else if (state?.mode==='hub') issue='Local hub mode is selected. Start the approved hub and check authorization on this device.'
  } catch { issue='Verify the workspace ownership record before opening it.' }
  dialog.showErrorBox('Chatlas could not open',issue+' Your archive has not been reset.')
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
  let lease:Lease|undefined
  let servicesHere:ReturnType<typeof services>|undefined
  let turns:Turns|undefined
  let codex:CodexRuntime|undefined
  let router:ToolRouter|undefined
  let attached:AttachedDesktop|undefined

  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore()
    window?.focus()
  })
  app.whenReady().then(async () => {
    const dev = localDevURL()
    const url = dev?.href ?? pathToFileURL(join(renderer, 'index.html')).href
    const root=app.getPath('userData')
    const desktopVault=await Vault.open(join(root,'client-credentials'),safeStorage)
    const state=loadState(root)
    const publish=(channel:string,value?:unknown)=>{
      if (!window || window.isDestroyed()) return
      const contents=window.webContents
      if (!contents.isDestroyed() && contents.getURL()===url) contents.send('chatlas:'+channel,value)
    }
    const reviews=new Reviews(()=>publish('reviews'),target=>shell.openExternal(target))
    if (state?.phase==='active' && state.mode==='hub') {
      const client=new HubClient(root,state,await desktopKey(desktopVault,state.workspace))
      attached=new AttachedDesktop(client,event=>{
        if (typeof event==='boolean') publish('host',event)
        else if (event.kind==='change') publish('change',event.change)
        else if (event.kind==='discussion') publish('discussion',event.chat)
        else if (event.kind==='tools') publish('tools')
      })
      await attached.start()
    } else {
      lease=await Lease.acquire(root)
      const store=lease.open('standalone')
      const vault=await Vault.open(join(root,'credentials'),safeStorage)
      servicesHere=services(root,store,provider,vault,target=>shell.openExternal(target),()=>{
        turns?.revalidateSources()
        publish('tools')
      },reviews.ask)
      await servicesHere.bridge.sync().catch(()=>{}) // Local chat stays available during bridge recovery.
      codex=new CodexRuntime({review:reviews.ask})
      const browser=new BrowserController(store,()=>window,event=>publish('browser',event),reviews.ask,ref=>turns?.cancel(ref))
      router=new ToolRouter(store,servicesHere.connections,servicesHere.gateway,()=>codex!.status,reviews.ask,
        undefined,new OllamaWeb(store,vault),browser)
      turns=new Turns(store,servicesHere.connections,change=>publish('change',change),servicesHere.gateway,codex,router)
    }
    const { bounds, maximized } = restoreWindow(root, screen.getPrimaryDisplay().workArea, screen.getAllDisplays().map(d => d.workArea))
    window = new BrowserWindow({
      ...bounds, show: !maximized,
      title: 'Chatlas', backgroundColor: '#f7f8f8', autoHideMenuBar: true,
      ...(process.platform === 'linux' && { icon }),
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        partition: 'persist:chatvas-local', contextIsolation: true, sandbox: true,
        webviewTag: false, nodeIntegration: false, spellcheck: false,
        webSecurity: true, allowRunningInsecureContent: false
      }
    })
    rememberWindow(window, root)
    if (maximized) {
      window.maximize()
      window.show()
    }
    window.on('closed', () => { window = null })
    protectWindow(window, dev)
    if (attached) installBridge(window,url,attached)
    else {
      const { store,connections,cloud,locals,gateway,bridge }=servicesHere!
      installBridge(window,url,standalone(window,url,store,connections,cloud,turns!,locals,gateway,bridge,desktopVault,codex!,reviews,router!))
    }
    await window.loadURL(url)
  }).catch(startupFailed)
  app.on('window-all-closed', () => app.quit())
  app.once('will-quit', () => {
    turns?.shutdown()
    attached?.close()
    servicesHere?.close()
    lease?.close()
  })
}
