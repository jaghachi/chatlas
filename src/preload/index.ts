import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { Change, ChatlasBridge, Method, Requests } from '../core/contracts'

function operation<K extends Method>(method: K) {
  return (input: Requests[K]['input']) => ipcRenderer.invoke('chatlas:' + method, input)
}

const bridge: ChatlasBridge = {
  execution:operation('execution'),
  runtime:operation('runtime'),
  resultResource:operation('resultResource'),
  browser:operation('browser'),
  subscribeBrowser(listener) {
    const receive=(_event:IpcRendererEvent,value:import('../core/browser').BrowserEvent)=>listener(value)
    ipcRenderer.on('chatlas:browser',receive)
    return ()=>{ipcRenderer.off('chatlas:browser',receive)}
  },
  toolSettings:operation('toolSettings'),
  review:operation('review'),
  subscribeReviews(listener) {
    const receive=()=>listener()
    ipcRenderer.on('chatlas:reviews',receive)
    return ()=>{ ipcRenderer.off('chatlas:reviews',receive) }
  },
  authorizeDesktop:operation('authorizeDesktop'),
  planRefresh: operation('planRefresh'),
  runRefresh: operation('runRefresh'),
  cancelRefresh: operation('cancelRefresh'),
  recoverRefresh: operation('recoverRefresh'),
  transfer: operation('transfer'),
  applyImport: operation('applyImport'),
  reviseImport:operation('reviseImport'),
  importTitles:operation('importTitles'),
  importActivity:operation('importActivity'),
  recovery:operation('recovery'),
  importResource:operation('importResource'),
  discardArchive: operation('discardArchive'),
  unsupported: operation('unsupported'),
  planExport: operation('planExport'),
  writeExport: operation('writeExport'),
  library: operation('library'),
  memoryMap: operation('memoryMap'),
  project: operation('project'),
  memory: operation('memory'),
  memoryAdmin:operation('memoryAdmin'),
  transferSearch:operation('transferSearch'),
  transferStatus:operation('transferStatus'),
  importMemory:operation('importMemory'),
  memoryCredential:operation('memoryCredential'),
  memoryBrowse:operation('memoryBrowse'),
  memoryExplore:operation('memoryExplore'),
  memoryAnalysis:operation('memoryAnalysis'),
  memoryAction:operation('memoryAction'),
  memoryPaths:operation('memoryPaths'),
  memoryRecords:operation('memoryRecords'),
  search: operation('search'),
  rebuild: operation('rebuild'),
  previewRemoval: operation('previewRemoval'),
  removeChat: operation('removeChat'),
  previewTrash: operation('previewTrash'),
  emptyTrash: operation('emptyTrash'),
  projectChat: operation('projectChat'),
  estimateRecall: operation('estimateRecall'),
  openSource: operation('openSource'),
  toolAdmin: operation('toolAdmin'),
  toolState: operation('toolState'),
  toolCall: operation('toolCall'),
  toolCard: operation('toolCard'),
  activityGraph: operation('activityGraph'),
  definitions: operation('definitions'),
  definition: operation('definition'),
  revise: operation('revise'),
  groupReview: operation('groupReview'),
  agentCard: operation('agentCard'),
  planComparison: operation('planComparison'),
  compare: operation('compare'),
  stopComparison: operation('stopComparison'),
  promptFile: operation('promptFile'),
  importStyles: operation('importStyles'),
  exportSelection: operation('exportSelection'),
  exportStyles: operation('exportStyles'),
  saveDeveloper: operation('saveDeveloper'),
  resolveIdentity: operation('resolveIdentity'),
  reviewDebate: operation('reviewDebate'),
  launchDebate: operation('launchDebate'),
  declineDebate: operation('declineDebate'),
  debates: operation('debates'),
  debate: operation('debate'),
  controlDebate: operation('controlDebate'),
  debateExcerpt: operation('debateExcerpt'),
  saveDebateExcerpt: operation('saveDebateExcerpt'),
  proposeDebateAction: operation('proposeDebateAction'),
  synthesis: operation('synthesis'),
  generateCard: operation('generateCard'),
  cardProgress: operation('cardProgress'),
  saveCard: operation('saveCard'),
  cancelCard: operation('cancelCard'),
  readDocument: operation('readDocument'),
  graph: operation('graph'),
  revision: operation('revision'),
  sent: operation('sent'),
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
  saveLocal: operation('saveLocal'),
  removeLocal: operation('removeLocal'),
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
  savedSummaries: operation('savedSummaries'),
  generateSummaries: operation('generateSummaries'),
  reviewRegeneration: operation('reviewRegeneration'),
  reviseSummaries: operation('reviseSummaries'),
  decline: operation('decline'),
  start: operation('start'),
  cancel: operation('cancel'),
  recover: operation('recover'),
  subscribeHost(listener) {
    const receive=(_event:IpcRendererEvent,online:boolean)=>listener(online)
    ipcRenderer.on('chatlas:host',receive)
    return ()=>{ ipcRenderer.off('chatlas:host',receive) }
  },
  subscribeDebates(listener) {
    const receive=(_event:IpcRendererEvent,chat:string)=>listener(chat)
    ipcRenderer.on('chatlas:discussion',receive)
    return ()=>{ ipcRenderer.off('chatlas:discussion',receive) }
  },
  subscribeTools(listener) {
    const receive=()=>listener()
    ipcRenderer.on('chatlas:tools',receive)
    return ()=>{ ipcRenderer.off('chatlas:tools',receive) }
  },
  subscribe(listener) {
    const receive = (_event: IpcRendererEvent, data: Change) => listener(data)
    ipcRenderer.on('chatlas:change', receive)
    return () => { ipcRenderer.off('chatlas:change', receive) }
  }
}
contextBridge.exposeInMainWorld('chatlas', bridge)
