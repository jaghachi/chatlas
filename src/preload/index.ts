import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { Change, ChatlasBridge, Method, Requests } from '../core/contracts'

function operation<K extends Method>(method: K) {
  return (input: Requests[K]['input']) => ipcRenderer.invoke('chatlas:' + method, input)
}

const bridge: ChatlasBridge = {
  organizer: operation('organizer'),
  organize: operation('organize'),
  importChats: operation('importChats'),
  list: operation('list'),
  create: operation('create'),
  open: operation('open'),
  select: operation('select'),
  saveView: operation('saveView'),
  profiles: operation('profiles'),
  protection: operation('protection'),
  startStudio: operation('startStudio'),
  connectStudio: operation('connectStudio'),
  forgetStudio: operation('forgetStudio'),
  switchStudio: operation('switchStudio'),
  studioProgress: operation('studioProgress'),
  saveKey: operation('saveKey'),
  removeKey: operation('removeKey'),
  signIn: operation('signIn'),
  cancelSignIn: operation('cancelSignIn'),
  signOut: operation('signOut'),
  manageUsage: operation('manageUsage'),
  models: operation('models'),
  budget: operation('budget'),
  preview: operation('preview'),
  generateSummaries: operation('generateSummaries'),
  reviseSummaries: operation('reviseSummaries'),
  decline: operation('decline'),
  start: operation('start'),
  cancel: operation('cancel'),
  recover: operation('recover'),
  subscribe(listener) {
    const receive = (_event: IpcRendererEvent, data: Change) => listener(data)
    ipcRenderer.on('chatlas:change', receive)
    return () => { ipcRenderer.off('chatlas:change', receive) }
  }
}
contextBridge.exposeInMainWorld('chatlas', bridge)
