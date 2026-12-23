import { session,WebContentsView,type BrowserWindow,type Session } from 'electron'
import { randomUUID } from 'node:crypto'
import { check } from '../../core/errors'
import { webLink } from '../../core/results'
import { publicText } from './content'

export interface Tab {
  id:string
  view:WebContentsView
  snapshot:string
  epoch:number
}
export function originOf(tab:Tab){
  const raw=tab.view.webContents.getURL()
  const url=webLink(raw)
  return url?new URL(url).origin:''
}
export function describeTab(tab:Tab){
  const wc=tab.view.webContents
  return {id:tab.id,title:publicText(wc.getTitle()).slice(0,100)||'New tab',origin:originOf(tab),
    back:wc.navigationHistory.canGoBack(),forward:wc.navigationHistory.canGoForward(),loading:wc.isLoading()}
}

const secured=new WeakSet<Session>()
export function partition(profile?:string){
  const isolated=session.fromPartition((profile?'persist:chatlas-browser-'+profile:'chatlas-guest-'+randomUUID()),{cache:!!profile})
  if(!secured.has(isolated)){
    secured.add(isolated)
    isolated.setPermissionCheckHandler(()=>false)
    isolated.setPermissionRequestHandler((_wc,_p,reply)=>reply(false))
    isolated.setDisplayMediaRequestHandler((_request,reply)=>reply({}))
    isolated.setDevicePermissionHandler(()=>false)
    isolated.setSpellCheckerEnabled(false)
    isolated.on('will-download',e=>e.preventDefault())
    isolated.webRequest.onBeforeRequest((req,reply)=>{
      try{
        const url=new URL(req.url)
        const frame=req.resourceType==='mainFrame'||req.resourceType==='subFrame'
        const ok=frame?!!webLink(req.url):['http:','https:','ws:','wss:','data:','blob:'].includes(url.protocol)
        reply({cancel:!ok || !!url.username || !!url.password})
      }catch{reply({cancel:true})}
    })
  }
  return isolated
}
export function makeTab(isolated:Session,changed:()=>void,notice:(message:string)=>void,interactive:()=>boolean){
  const view=new WebContentsView({webPreferences:{session:isolated,sandbox:true,nodeIntegration:false,
    nodeIntegrationInSubFrames:false,nodeIntegrationInWorker:false,contextIsolation:true,webSecurity:true,
    allowRunningInsecureContent:false,webviewTag:false,plugins:false,devTools:false,spellcheck:false,
    disableDialogs:true,navigateOnDragDrop:false,safeDialogs:true,autoplayPolicy:'document-user-activation-required'}})
  const tab:Tab={view,id:randomUUID(),epoch:0,snapshot:''}
  const wc=view.webContents
  wc.setWindowOpenHandler(()=>{notice('Pop-up blocked. Open a new tab to continue.');return {action:'deny'}})
  wc.on('will-attach-webview',e=>e.preventDefault())
  wc.on('will-prevent-unload',e=>e.preventDefault())
  wc.on('will-frame-navigate',e=>{if(!webLink(e.url))e.preventDefault()})
  wc.on('will-redirect',e=>{if(!webLink(e.url))e.preventDefault()})
  wc.on('before-input-event',e=>{if(!interactive())e.preventDefault()})
  wc.on('before-mouse-event',e=>{if(!interactive())e.preventDefault()})
  wc.on('did-start-navigation',event=>{
    if(event.isMainFrame){tab.epoch++;tab.snapshot=''}
    changed()
  })
  wc.on('page-title-updated',changed)
  wc.on('did-start-loading',changed)
  wc.on('did-stop-loading',changed)
  wc.on('render-process-gone',()=>notice('Tab disconnected. Close it and open a new tab.'))
  wc.on('did-fail-load',(_e,code,_reason,_url,main)=>{
    if(main && code!==-3)notice('The page could not be loaded. Check the address or connection.')
  })
  return tab
}
export class Surface {
  private attached?:Tab
  constructor(readonly window:()=>BrowserWindow|null){}
  show(tab:Tab,bounds:Electron.Rectangle){
    const window=this.window()
    check(window && !window.isDestroyed() && !tab.view.webContents.isDestroyed(),'browserChanged')
    const {width,height}=window.getContentBounds()
    check(bounds.x+bounds.width<=width+2 && bounds.y+bounds.height<=height+2 && bounds.y>=64,'browserChanged')
    if(tab!==this.attached){
      this.hide()
      window.contentView.addChildView(tab.view)
      this.attached=tab
    }
    tab.view.setBounds(bounds)
    tab.view.setVisible(true)
  }
  visible(tab:Tab){return this.attached===tab}
  hide(tab?:Tab){
    if(!this.attached || tab && this.attached!==tab)return
    const window=this.window()
    if(window && !window.isDestroyed()){
      this.attached.view.setVisible(false)
      window.contentView.removeChildView(this.attached.view)
    }
    this.attached=undefined
  }
  destroy(tab:Tab){
    this.hide(tab)
    const wc=tab.view.webContents
    if(!wc.isDestroyed())wc.close({waitForBeforeUnload:false})
  }
}
