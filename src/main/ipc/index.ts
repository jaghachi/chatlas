import { resultResource } from '../storage/results'
import { pathTips } from '../memory/migration'
import { GBrainCheckError } from '../memory/gbrainCheck'
import type { MemoryAdmin } from '../../core/memory'
import { MapAnalysis } from '../memory/analysis'
import { fileAccess,readChunks,saveImportedFile } from '../storage/importFiles'
import { canPreviewFile } from '../../core/archives'
import { open,writeFile } from 'node:fs/promises'
import { DebateCoordinator } from '../debate'
import { PromptFiles } from '../storage/prompts'
import { Participants } from '../participants'
import type { ToolGateway } from '../tools/gateway'
import type { PairedBridge } from '../tools/bridge'
import { Archives } from '../storage/archives'
import { readLocalDocument } from '../storage/document'
import { app, dialog, ipcMain, shell, type BrowserWindow } from 'electron'
import type { Method, Result } from '../../core/contracts'
import type { SQLiteStore } from '../storage'
import { project } from '../runtime/launch'
import type { Connections } from '../../core/connections'
import type { Turns } from '../../core/turns'
import type { CloudRoutes } from '../providers/developer'
import type { LocalProfiles } from '../providers/localProfiles'
import { startStudio } from '../providers/studioLauncher'
import { check, Fault, publicIssue } from '../../core/errors'
import { trustedFrame, validate } from './validate'

import { editorOperations } from '../operations'
import type { Vault } from '../credentials/vault'
import { approve,desktopExecution } from '../approvals'
import { modelName } from '../guards'
import { lmIdentifier } from '../providers/localMetadata'

export interface Endpoint {
  keys():Iterable<Method>
  call(method:Method,input:unknown):Promise<unknown>
  close():void
}
export function installBridge(window:BrowserWindow,trustedURL:string,endpoint:Endpoint) {
  const sender=window.webContents
  const channels:string[]=[]
  window.once('closed',()=>{
    endpoint.close()
    for (const channel of channels) ipcMain.removeHandler(channel)
  })
  for (const method of endpoint.keys()) {
    const channel='chatlas:'+method
    ipcMain.handle(channel,async(event,input:unknown,...extra:unknown[]):Promise<Result<unknown>>=>{
      try {
        check(!sender.isDestroyed() && extra.length===0 && trustedFrame(event.senderFrame,sender.mainFrame,
          event.sender,sender,event.senderFrame?.url,trustedURL))
        validate(method,input)
        return { ok:true,value:await endpoint.call(method,input) }
      } catch (error) { return { ok:false,issue:publicIssue(error) } }
    })
    channels.push(channel)
  }
}

export function standalone(window: BrowserWindow, trustedURL: string, store: SQLiteStore,
                              connections: Connections, cloud: CloudRoutes, turns: Turns, locals: LocalProfiles,gateway:ToolGateway,bridge:PairedBridge,desktopVault:Vault,
                              codex:import('../runtime/codex').CodexRuntime,reviews:import('../reviews').Reviews,
                              router:import('../tools/router').ToolRouter) {
  const archives = new Archives(store)
  const participants=new Participants(store,connections,gateway)
  const analysis=new MapAnalysis(store,connections)
  const promptFiles=new PromptFiles(store)
  const debates=new DebateCoordinator(participants,chat=>{
    if (!window.isDestroyed() && !window.webContents.isDestroyed() && window.webContents.getURL()===trustedURL)
      window.webContents.send('chatlas:discussion',chat)
  })
  const { registry,clear }=editorOperations(store,connections,turns,gateway,debates)
  const handle=registry.handle
  const info=()=>desktopExecution(store.library.db,desktopVault)
  handle('execution',info)
  handle('browser',action=>{check(router.browser,'toolUnavailable');return router.browser.act(action)})
  handle('toolSettings',action=>router.act(action))
  handle('review',action=>reviews.act(action))
  function disconnectCodex(){
    const profile=codex.status.catalog?.profile.id
    router.disconnect()
    if(profile)turns.cancelProfile(profile)
    codex.close()
  }
  handle('runtime',async ({action,conversationId:chat})=>{
    const saved=store.codexProject(chat)
    const current=codex.statusFor(chat)
    const status=current ?? {state:'idle' as const,workspace:saved}
    // Looking at a conversation only reads local state. Selecting Codex can
    // reconnect its saved folder, but never opens the chooser on its own.
    if(action==='status')return status
    if(action==='restore'){
      if(!saved || current?.state==='ready')return status
      if(codex.active)return {...status,detail:'Another Codex run is active. Recheck when it finishes.'}
    }
    if(action==='disconnect'){
      store.setCodexProject(chat,null)
      if(current)disconnectCodex()
      return {state:'idle'}
    }
    check(!codex.active,'runtimeBusy')
    let cwd=saved
    if(action==='choose'||!cwd) {
      const result=await dialog.showOpenDialog(window,{title:'Choose Codex project',properties:['openDirectory']})
      if(result.canceled || !result.filePaths[0])return status
      check(!window.isDestroyed() && window.webContents.getURL()===trustedURL && !codex.active,'runtimeBusy')
      try{cwd=project(result.filePaths[0])}catch{return {state:'project',workspace:saved}}
      store.setCodexProject(chat,cwd)
    }
    disconnectCodex()
    return codex.connect(cwd,chat)
  })
  let authorizing=false
  handle('authorizeDesktop',async({ confirmed,profileId,model })=>{
    const profile = profileId && connections.profiles().find(p => p.id === profileId)
    check(!profileId || (profile && profile.authorization === 'none' &&
      (profile.provider === 'ollama' || profile.provider === 'lmstudio')), 'profile')
    check(confirmed && (!model || (profile && (profile.provider === 'ollama' ? modelName(model) : lmIdentifier(model)))))
    check(!authorizing,'changed')
    authorizing=true
    try {
      const answer=await dialog.showMessageBox(window,{ type:'question',buttons:['Cancel','Authorize this desktop'],
        defaultId:0,cancelId:0,message:'Authorize this desktop as a hub editor for 30 days?',
        detail:'This device can read and edit the whole workspace and use host inference. Owner settings, keys and approvals stay local. '+
          (profile ? 'Save the default '+profile.label+' '+(model ?? '')+'.' : 'No provider defaults will transfer.') })
      check(!window.isDestroyed() && window.webContents.getURL()===trustedURL,'changed')
      if (answer.response===1) await approve(store,desktopVault,profileId ? { profileId,model }:undefined)
      return await info()
    } finally { authorizing=false }
  })
  handle('applyImport', ({ stamp,confirmed,memory,provision }) => archives.apply(stamp,confirmed,8,memory,provision))
  handle('reviseImport',({stamp,options})=>archives.revise(stamp,options))
  handle('importTitles',query=>archives.titles(query))
  handle('importActivity',stamp=>archives.activity(stamp))
  handle('recovery',query=>archives.recovery(query))
  handle('importResource',async action=>{
    const db=store.library.db
    const file=fileAccess(db,action)
    if(action.op==='view') {
      check(canPreviewFile(file.size,file.mime),'unavailable')
      return 'data:'+file.mime+';base64,'+Buffer.concat([...readChunks(db,file)]).toString('base64')
    }
    const {canceled,filePath}=await dialog.showSaveDialog(window,{title:'Save imported attachment',defaultPath:file.name})
    if(canceled||!filePath)return null
    check(!window.isDestroyed()&&window.webContents.getURL()===trustedURL,'denied')
    await saveImportedFile(db,action,filePath)
    return 'saved'
  })
  handle('discardArchive', () => archives.cancel())
  handle('unsupported', chat => archives.unsupported(chat))
  handle('planExport', input => archives.planExport(input))
  handle('writeExport', async ({ stamp,confirmed }) => {
    const { canceled,filePath } = await dialog.showSaveDialog(window,{ title:'Save plaintext Chatlas data',
      defaultPath:'chatlas-project.json',filters:[{ name:'Chatlas data',extensions:['json'] }] })
    if (canceled || !filePath) return false
    await archives.save(filePath,stamp,confirmed)
    return true
  })
  handle('project', input => store.memory!.changeProject(input))
  handle('memory', input => store.memory!.native(input))
  const manageMemory=async(input:MemoryAdmin)=>{
    try{return await store.memory!.admin(input)}
    catch(error){
      if(error instanceof GBrainCheckError && ['connect','test','unlock'].includes(input.op))
        throw new Fault(error.diagnostic)
      throw error
    }
  }
  handle('memoryAdmin', manageMemory)
  handle('transferSearch', input=>store.memory!.searchTransfer(input))
  handle('transferStatus', ({details})=>store.memory!.transfers(details))
  handle('importMemory', input=>store.memory!.imports.handle(input))
  store.memory!.imports.onAssignment=()=>{gateway.revalidate();turns.revalidateSources()}
  handle('memoryCredential',async action=>{
    const memory=store.memory!
    const endpoint=action.op==='connect'?action.connection.endpoint:action.op==='provisioner'?action.base:
      memory.settings.connection(action.id).endpoint
    const url=new URL(endpoint)
    check(!url.username&&!url.password&&!url.search&&!url.hash,'memoryEndpoint')
    const kind=action.op==='provisioner'?'provisioning token':'scoped GBrain secret'
    const selected=await dialog.showOpenDialog(window,{properties:['openFile'],
      title:'Choose a single-line '+kind+' for '+url.origin,buttonLabel:'Use scoped credential'})
    if(selected.canceled||selected.filePaths.length!==1)return null
    check(!window.isDestroyed()&&window.webContents.getURL()===trustedURL,'changed')
    const file=await open(selected.filePaths[0]!,'r')
    let secret:string
    try{
      const stat=await file.stat()
      check(stat.isFile()&&stat.size>0&&stat.size<=8194,'memoryLocked')
      const data=Buffer.alloc(8195)
      const {bytesRead}=await file.read(data)
      check(bytesRead===stat.size,'memoryLocked')
      secret=data.toString('utf8',0,bytesRead).replace(/\r?\n$/,'')
      check(/^[!-~]{1,8192}$/.test(secret),'memoryLocked')
    }finally{await file.close()}
    return manageMemory({...action,secret})
  })
  handle('memoryPaths', input=>pathTips(store.library.db,input.project,input.chat,input.offset))
  handle('memoryRecords', input=>store.memory!.history.records(input))
  handle('memoryBrowse', input=>store.memory!.browse(input))
  handle('memoryExplore', input=>store.memory!.explorer.explore(input))
  handle('memoryAnalysis', input=>analysis.handle(input))
  handle('memoryAction', input=>store.memory!.action(input))
  handle('rebuild', () => store.library.rebuildOnline())
  function afterRemoval(ids:string[]) {
    if(ids.some(id=>codex.statusFor(id)))disconnectCodex()
    for (const id of ids) router.browser?.dispose(id)
    clear()
    archives.cancel()
  }
  handle('previewRemoval', id => store.library.previewRemoval(id))
  handle('removeChat', ({ id,stamp,confirmed }) => {
    store.library.remove(id,stamp,confirmed)
    afterRemoval([id])
  })
  handle('previewTrash', projectId => store.library.previewTrash(projectId))
  handle('emptyTrash', ({ projectId,stamp,confirmed }) => {
    afterRemoval(store.library.emptyTrash(projectId,stamp,confirmed))
  })
  handle('resultResource',async action=>{
    const resource=()=>resultResource(store.library.db,action,store.displaySources(action.answerId))
    const result=resource()
    if(result.url){await shell.openExternal(result.url);return null}
    check(result.file && result.bytes,'denied')
    if(action.op==='image')return 'data:'+result.file.mime+';base64,'+result.bytes.toString('base64')
    const {canceled,filePath}=await dialog.showSaveDialog(window,{title:'Save generated file',defaultPath:result.file.name})
    if(canceled || !filePath)return null
    check(!window.isDestroyed() && window.webContents.getURL()===trustedURL,'denied')
    const checked=resource()
    check(checked.bytes && checked.file && filePath.toLowerCase().endsWith('.'+checked.file.name.split('.').at(-1)),'denied')
    await writeFile(filePath,checked.bytes,{flag:'wx',mode:0o600})
    return 'saved'
  })
  handle('openSource', ({ conversationId,id }) => shell.openExternal(archives.providerLink(conversationId,id)))
  handle('toolAdmin', async input => {
    const result=await gateway.admin(input)
    await bridge.sync()
    return result
  })
  handle('toolState', query => ({ ...gateway.state(query),ownerFile:bridge.filename,root:app.getAppPath() }))
  handle('toolCall', ({ conversationId,...call }) => gateway.invoke(gateway.owner(conversationId),call))
  handle('toolCard', input => gateway.card(input))
  handle('promptFile', async ()=>{
    const { filePaths }=await dialog.showOpenDialog(window,{ title:'Review local personalities',properties:['openFile'],
      filters:[{ name:'prompts.chat CSV or Chatlas personalities',extensions:['csv','json'] }] })
    return filePaths[0] ? promptFiles.preview(filePaths[0]) : null
  })
  handle('importStyles', input=>promptFiles.apply(input))
  handle('exportSelection',async({conversationId,entries})=>{
    const {filePath,canceled}=await dialog.showSaveDialog(window,{title:'Export selected cards as plaintext Markdown',
      defaultPath:'selection.md',filters:[{name:'Markdown',extensions:['md']}]})
    if(canceled || !filePath) return false
    check(/\.md$/i.test(filePath))
    const seen=new Set<string>()
    let length=0
    const content=entries.map((ref,i)=>{
      check(!seen.has(ref.id),'duplicate')
      seen.add(ref.id)
      const {label,text}='text' in ref ? {label:'Unsent prompt '+(i+1),text:ref.text}:store.graph.source(conversationId,ref)
      length+=text.length
      check(length<=8_000_000,'budget')
      return '## '+label.replace(/[\r\n]+/g,' ')+'\n\n'+text+'\n'
    }).join('\n')
    await writeFile(filePath,content,{flag:'wx',mode:0o600})
    return true
  })
  handle('exportStyles', async refs=>{
    const { filePath }=await dialog.showSaveDialog(window,{ title:'Export shareable personalities',defaultPath:'personalities.json',
      filters:[{ name:'Chatlas personality data',extensions:['json'] }] })
    if (!filePath) return false
    await promptFiles.save(refs,filePath)
    return true
  })
  handle('saveDeveloper', async input=>{
    router.disconnect()
    const profile=await cloud.developer.save(input)
    turns.cancelProfile(profile.id)
    return profile
  })
  handle('proposeDebateAction', input=>debates.propose(input))
  handle('readDocument', async ({ conversationId,expected,box,replace }) => {
    const { filePaths } = await dialog.showOpenDialog(window,{
      title:'Read a local document',properties:['openFile'],filters:[{ name:'Text and PDF',extensions:['txt','md','markdown','pdf'] }]
    })
    if (!filePaths[0]) return null
    const doc = await readLocalDocument(filePaths[0],app.getAppPath())
    if (replace && store.graph.revision(conversationId,replace).digest === doc.digest) return store.graphState(conversationId)
    return store.graph.insert(conversationId,expected,doc,box,replace)
  })
  handle('organize', data => store.organize(data))
  handle('importChats', async input => {
    const { filePaths } = await dialog.showOpenDialog(window, {
      title:input.folder?'Choose an extracted export folder':'Choose conversation files or an archive',
      properties:input.folder?['openDirectory']:['openFile','multiSelections'],
      filters:input.folder?undefined:[{ name:'Local archives', extensions:['zip','json'] }]
    })
    return filePaths.length ? archives.preview(filePaths,input,app.getAppPath()) : null
  })
  handle('protection', () => cloud.openai.vault.mode)
  const changedLocal = (id: string) => {
    router.disconnect()
    turns.cancelProfile(id)
  }
  handle('saveLocal', async input => {
    const catalog = await locals.save(input)
    if (input.id) changedLocal(input.id)
    return catalog
  })
  handle('removeLocal', id => {
    locals.remove(id)
    changedLocal(id)
  })
  handle('startStudio', startStudio)
  handle('connectStudio', async input => {
    const old = connections.profiles().find(p => p.id === 'unsloth')
    const result = await locals.save({ ...input, id: old?.id, label: old?.label ?? 'Unsloth Studio', provider: 'unsloth' }, true)
    if (old) changedLocal(old.id)
    return result
  })
  handle('forgetStudio', () => {locals.remove('unsloth');changedLocal('unsloth')})
  handle('switchStudio', async ({ id, model, active }) => store.recordCatalog(await locals.studio(id).switchModel(model, active)))
  handle('studioProgress', id => locals.studio(id).progress())
  handle('saveKey', async input => {
    router.disconnect()
    const profile = await cloud.saveKey(input)
    turns.cancelProfile(profile.id)
    return profile
  })
  handle('removeKey', id => {
    router.disconnect()
    cloud.removeKey(id)
    turns.cancelProfile(id)
  })
  handle('signIn', async ({ profileId, enablePlan }) => {
    router.disconnect()
    const result = await cloud.openai.signIn(profileId, enablePlan)
    turns.cancelProfile(result.profile.id)
    return result
  })
  handle('cancelSignIn', () => cloud.openai.cancelSignIn())
  handle('signOut', id => {
    router.disconnect()
    const signingOut = cloud.openai.signOut(id)
    turns.cancelProfile(id)
    return signingOut
  })
  handle('manageUsage', () => cloud.openai.usage())
  return { keys:()=>registry.keys(),call:(method:Method,input:unknown)=>registry.call(method,input),close(){
    codex.close()
    router.disconnect()
    router.browser?.close()
    reviews.close()
    analysis.close()
    archives.cancel()
    clear()
    promptFiles.clear()
    debates.close()
  } }
}
