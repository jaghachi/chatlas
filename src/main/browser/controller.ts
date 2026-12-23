import { randomUUID } from 'node:crypto'
import type { BrowserWindow,Session } from 'electron'
import { branchAnchor,browserInput,profileName,type BrowserAction,type BrowserControl,type BrowserEvent,
  type BrowserProfile,type BrowserState,type Target } from '../../core/browser'
import type { AttemptRef,Message,TurnRequest } from '../../core/contracts'
import { check,Fault } from '../../core/errors'
import { webLink } from '../../core/results'
import type { Ask } from '../../core/reviews'
import type { SQLiteStore } from '../storage'
import { type Dispatch,type ServiceSpec,untrusted } from '../tools/shared'
import { digest,scrub } from '../tools/target'
import { pageOperation } from './content'
import { describeTab,makeTab,originOf,partition,Surface,type Tab } from './views'

interface Branch extends Target{
  session:string
  tabs:Tab[]
  selected?:string
  mode:BrowserControl
  actor?:AttemptRef
  profile?:string
  isolated?:Session
  notice?:string
  captured?:string
  pending?:AbortController
  generation:number
  granted:false|string
  handback?:()=>void
  disposed?:boolean
}
const id=digest(['chatlas','interactive-browser',1])
const key=({chat,anchor}:Target)=>chat+'/'+(anchor ?? 'draft')
const activeTab=(b:Branch)=>b.tabs.find(t=>t.id===b.selected)

export class BrowserController {
  private readonly surface:Surface
  private readonly branches=new Map<string,Branch>()
  private readonly erasing=new Set<string>()
  private readonly updates=new Map<Branch,ReturnType<typeof setTimeout>>()
  constructor(readonly store:SQLiteStore,window:()=>BrowserWindow|null,
      readonly publish:(event:BrowserEvent)=>void,readonly ask:Ask,readonly stop:(ref:AttemptRef)=>void){
    this.surface=new Surface(window)
  }
  private get db(){return this.store.library.db}
  private profiles(){
    return (this.db.prepare('SELECT id,name FROM browser_profiles ORDER BY name COLLATE NOCASE').all() as unknown as BrowserProfile[])
      .filter(p=>!this.erasing.has(p.id) && profileName.safeParse(p.name).success)
  }
  private validate(target:Target){
    const {chat,anchor}=target
    check(this.db.prepare('SELECT id FROM conversations WHERE id=?').get(chat) &&
      this.store.canRetry(chat,anchor ?? chat),'restricted')
    if(anchor){
      const rows=this.db.prepare('SELECT id,parentId,ordinal FROM messages WHERE conversationId=?').all(chat) as unknown as Message[]
      check(branchAnchor(rows,anchor)===anchor,'browserChanged')
    }
  }
  private change(b:Branch,focus=false){
    if(b.disposed)return
    const event={chat:b.chat,anchor:b.anchor}
    if(focus)this.publish({...event,focus:true})
    else if(!this.updates.has(b))this.updates.set(b,setTimeout(()=>{
      this.updates.delete(b)
      if(!b.disposed)this.publish({chat:b.chat,anchor:b.anchor})
    },60))
  }
  private branch(target:Target){
    let b=this.branches.get(key(target))
    if(!b){
      b={chat:target.chat,anchor:target.anchor,session:randomUUID(),mode:'agent',tabs:[],generation:0,granted:false}
      this.branches.set(key(target),b)
    }
    return b
  }
  private state(b:Branch):BrowserState{
    return {chat:b.chat,anchor:b.anchor,session:b.session,profile:b.profile,profiles:this.profiles(),selected:b.selected,
      tabs:b.tabs.map(describeTab),mode:b.mode,active:!!b.actor,notice:b.notice,captured:b.captured,service:id}
  }
  private invalidate(b:Branch){
    b.generation++
    b.pending?.abort(new Fault('browserChanged'))
    b.granted=false
    b.captured=undefined
    for(const tab of b.tabs)tab.snapshot=''
  }
  private halt(b:Branch){
    const actor=b.actor
    this.invalidate(b)
    b.actor=undefined
    if(actor)this.stop(actor)
  }
  private select(b:Branch,tab?:Tab){
    const current=activeTab(b)
    if(current)this.surface.hide(current)
    this.invalidate(b)
    b.selected=tab?.id
    b.notice=undefined
    this.change(b)
  }
  private open(b:Branch){
    check(b.tabs.length<12 && Array.from(this.branches.values()).reduce((n,s)=>n+s.tabs.length,0)<36,'browserLimit')
    check(!b.profile || !this.erasing.has(b.profile),'browserProfile')
    b.isolated??=partition(b.profile)
    const tab:Tab=makeTab(b.isolated,()=>this.change(b),message=>{
      if(activeTab(b)===tab){b.notice=message;this.change(b)}
    },()=>b.mode==='manual' && activeTab(b)===tab && this.surface.visible(tab))
    b.tabs.push(tab)
    b.selected=tab.id
    b.notice=undefined
    this.change(b)
    return tab
  }
  private reset(b:Branch,profile?:string){
    this.halt(b)
    for(const tab of b.tabs)this.surface.destroy(tab)
    b.tabs=[]
    b.selected=undefined
    b.session=randomUUID()
    b.notice=undefined
    b.isolated=undefined
    b.profile=profile
    b.mode='agent'
    this.change(b)
  }
  private async erase(id:string,remove:boolean){
    check(this.profiles().some(p=>p.id===id),'browserProfile')
    this.erasing.add(id)
    try{
      const isolated=partition(id)
      for(const branch of this.branches.values())if(branch.profile===id)this.reset(branch,remove?undefined:id)
      await isolated.closeAllConnections()
      await isolated.clearData()
      await isolated.clearAuthCache()
      await isolated.clearCache()
      await isolated.clearStorageData()
      if(remove)this.db.prepare('DELETE FROM browser_profiles WHERE id=?').run(id)
    }finally{
      this.erasing.delete(id)
      for(const branch of this.branches.values())this.change(branch)
    }
  }
  private async capture(b:Branch,tab:Tab,guard:()=>void){
    const epoch=tab.epoch
    const wc=tab.view.webContents
    check(originOf(tab) && !wc.isLoadingMainFrame(),'browserChanged')
    const image=await wc.capturePage(undefined,{stayHidden:true})
    guard()
    check(epoch===tab.epoch && activeTab(b)===tab && !image.isEmpty(),'browserChanged')
    const scaled=image.getSize().width>1280?image.resize({width:1280}):image
    b.captured='data:image/jpeg;base64,'+scaled.toJPEG(82).toString('base64')
    this.change(b)
  }
  async act(action:BrowserAction){
    this.validate(action)
    const b=this.branch(action)
    if(action.op==='status')return this.state(b)
    check(action.session===b.session,'browserChanged')
    if(action.op==='show'){
      const tab=activeTab(b)
      if(tab){
        if(!action.bounds)this.surface.hide(tab)
        else{
          check(tab.id===action.tab,'browserChanged')
          this.surface.show(tab,action.bounds)
        }
      }
    }else if(action.op==='control'){
      this.invalidate(b)
      b.notice=undefined
      if(action.action==='stop'){
        b.mode='stopped'
        for(const tab of b.tabs)tab.view.webContents.stop()
        this.halt(b)
      }else{
        b.mode=action.action==='take'?'manual':'agent'
        const tab=activeTab(b)
        if(b.mode==='manual' && tab)this.change(b,true)
        if(b.mode==='agent'){
          this.surface.window()?.webContents.focus()
          b.handback?.()
        }
      }
    }else if(action.op==='erase'){
      await this.erase(action.id,action.remove)
    }else if(action.op==='create'){
      const profiles=this.profiles()
      check(profiles.length<32 && !profiles.some(p=>p.name.toLowerCase()===action.name.toLowerCase()),'browserProfile')
      const profile=randomUUID()
      this.db.prepare('INSERT INTO browser_profiles(id,name) VALUES (?,?)').run(profile,action.name)
      this.reset(b,profile)
      for(const other of this.branches.values())this.change(other)
    }else if(action.op==='profile'){
      check(!action.id || this.profiles().some(p=>p.id===action.id),'browserProfile')
      this.reset(b,action.id ?? undefined)
    }else if(action.op==='newTab'){
      this.select(b)
      this.open(b)
      b.mode='manual'
    }else{
      const tab=b.tabs.find(t=>t.id===action.tab)
      check(tab,'browserChanged')
      const wc=tab.view.webContents
      if(action.op==='tab' && action.action==='select'){
        this.select(b,tab)
        b.mode='manual'
      }else if(action.op==='tab' && action.action==='close'){
        this.invalidate(b)
        b.tabs=b.tabs.filter(t=>t!==tab)
        if(b.selected===tab.id)b.selected=b.tabs.at(-1)?.id
        this.surface.destroy(tab)
        b.mode='manual'
      }else{
        check(activeTab(b)===tab,'browserChanged')
        if(action.op==='tab' && action.action==='capture'){
          const generation=b.generation
          await this.capture(b,tab,()=>check(generation===b.generation,'browserChanged'))
        }else{
          this.invalidate(b)
          b.mode='manual'
          b.notice=undefined
          if(action.op==='visit'){
            const url=webLink(action.url)
            check(url,'invalid')
            void wc.loadURL(url).catch(()=>{})
          }else if(action.action==='back' && wc.navigationHistory.canGoBack())wc.navigationHistory.goBack()
          else if(action.action==='forward' && wc.navigationHistory.canGoForward())wc.navigationHistory.goForward()
          else if(action.action==='reload')wc.reload()
          else if(action.action==='stop')wc.stop()
        }
      }
    }
    if(action.op!=='show')this.change(b)
    return this.state(b)
  }

  service():ServiceSpec{
    return {service:{id,family:'browser',name:'Chatlas browser',account:'Branch tab',destination:'Built-in browser · Selected site',
      execution:'desktop',usage:'Confirm tab control for each run. Clicks, typing and snapshots require a separate decision.'},
      stamp:id,tool:{name:'chatlas_browser',
        description:'Control a branch tab. Open a full HTTP(S) URL, read numbered controls, scroll, click or fill one numbered element from the last read. Screenshots are local to the user. Never enter credentials. Ask for manual sign-in.',
        inputSchema:{type:'object',properties:{
          action:{type:'string',enum:['open','read','scroll','click','fill','screenshot']},
          url:{type:'string'},direction:{type:'string',enum:['up','down']},element:{type:'integer',minimum:1,maximum:100},text:{type:'string'}
        },required:['action'],additionalProperties:false}},
      invoke:(args,context)=>this.invoke(args,context)}
  }
  plan(request:TurnRequest,parent:string|null,messages:Message[]){
    const chat=request.conversationId
    const target=request.action==='answer'?request.targetId:parent
    const fork=target!==null && messages.some(m=>m.parentId===target) || request.action==='edit'
    const anchor=fork?undefined:branchAnchor(messages,target)
    const source=()=>anchor===undefined?undefined:this.branches.get(key({chat,anchor}))
    const selected=request.nodeSettings?.browserProfile
    if(selected)check(this.profiles().some(p=>p.id===selected),'browserProfile')
    const scope=()=>{
      const b=source()
      const tab=b && activeTab(b)
      return digest([chat,anchor ?? (fork?'fork':'draft'),selected,b?.profile,tab?.id,tab?.epoch,b?.generation ?? 0])
    }
    const stamp=scope()
    return {stamp,profile:selected ?? source()?.profile,bind:(attempt:AttemptRef & {promptId:string},signal:AbortSignal)=>{
      check(scope()===stamp,'browserChanged')
      const actual=anchor ?? (request.action==='answer'?attempt.answerId:attempt.promptId)
      const target={chat,anchor:actual}
      this.validate(target)
      const prior=source()
      if(prior && anchor===null){
        this.branches.delete(key(prior))
        prior.anchor=actual
        this.branches.set(key(prior),prior)
      }
      const b=this.branch(target)
      check(!b.actor && !b.disposed,'browserChanged')
      if(selected && b.profile!==selected){
        check(this.profiles().some(p=>p.id===selected),'browserProfile')
        this.reset(b,selected)
      }
      b.actor=attempt
      b.granted=false
      this.change(b)
      const release=()=>{
        signal.removeEventListener('abort',release)
        if(b.actor?.attemptId!==attempt.attemptId)return
        b.pending?.abort(new Fault('browserChanged'))
        if(signal.aborted){
          b.mode='stopped'
          this.invalidate(b)
          for(const tab of b.tabs)tab.view.webContents.stop()
        }
        b.actor=undefined
        b.granted=false
        this.change(b)
      }
      signal.addEventListener('abort',release,{once:true})
      return release
    }}
  }
  private owner(attempt:AttemptRef){
    const b=Array.from(this.branches.values()).find(v=>v.actor?.attemptId===attempt.attemptId)
    check(b && b.chat===attempt.conversationId && !b.disposed,'browserChanged')
    return b
  }
  epochFor(attempt:AttemptRef){
    return Array.from(this.branches.values()).find(b=>b.actor?.attemptId===attempt.attemptId)?.generation ?? -1
  }
  async protect(attempt:AttemptRef,signal:AbortSignal,run:(signal:AbortSignal,checkTab:()=>void)=>ReturnType<ServiceSpec['invoke']>,epochRequested?:number):ReturnType<ServiceSpec['invoke']>{
    const b=this.owner(attempt)
    const tab=activeTab(b),epoch=tab?.epoch
    check(!b.pending && b.mode!=='stopped','browserChanged')
    const pending=new AbortController()
    b.pending=pending
    const combined=AbortSignal.any([signal,pending.signal])
    const checkTab=()=>{
      combined.throwIfAborted()
      check(this.owner(attempt)===b && b.mode==='agent','browserChanged')
    }
    const discard=async()=>{
      signal.throwIfAborted()
      if(b.mode==='manual'){
        this.change(b,true)
        await new Promise<void>((resolve,reject)=>{
          const done=()=>{
            b.handback=undefined
            signal.removeEventListener('abort',done)
            if(signal.aborted)reject(signal.reason)
            else resolve()
          }
          b.handback=done
          signal.addEventListener('abort',done,{once:true})
        })
      }
      signal.throwIfAborted()
      check(b.mode==='agent' && this.owner(attempt)===b,'browserChanged')
      return {text:'The user changed browser control. The queued action was discarded. Read the current page before continuing.'}
    }
    try{
      if(b.mode==='manual'||(epochRequested!==undefined && epochRequested!==b.generation))return await discard()
      const verifyStart=()=>{
        checkTab()
        check(tab===activeTab(b) && epoch===tab?.epoch,'browserChanged')
      }
      return await run(combined,verifyStart)
    }catch(error){
      if(error instanceof Fault && error.issue==='toolUncertain')throw error
      if(pending.signal.aborted && !signal.aborted)return await discard()
      throw error
    }finally{
      if(b.pending===pending)b.pending=undefined
    }
  }
  private async invoke(args:unknown,{attempt,signal,guard,askEach}:Dispatch){
    const parsed=browserInput.safeParse(args)
    check(parsed.success && scrub(JSON.stringify(args))===JSON.stringify(args),'toolSchema')
    const input=parsed.data
    const b=this.owner(attempt)
    guard()
    const tab=activeTab(b) ?? this.open(b)
    const authorize=guard
    guard=()=>{
      authorize()
      signal.throwIfAborted()
      check(b.mode==='agent' && this.owner(attempt)===b && activeTab(b)===tab,'browserChanged')
    }
    const wc=tab.view.webContents
    const epoch=tab.epoch
    const current=()=>{
      guard()
      check(activeTab(b)===tab && !wc.isDestroyed() && tab.epoch===epoch,'browserChanged')
    }
    const origin=originOf(tab)
    const destination=input.action==='open'?new URL(input.url).origin:origin
    check(destination,'browserChanged')
    const site=(this.profiles().find(p=>p.id===b.profile)?.name ?? 'Guest')+' · '+destination
    this.change(b,true)
    if(askEach || !b.granted || b.granted!==destination){
      const reply=await this.ask({title:'Allow control of this tab?',origin:site,allow:askEach?'Allow once':'Allow this run',
        detail:'Let '+attempt.route.profile.label+' · '+attempt.route.model+
          ' navigate and inspect this site in the current branch. Visible text may be sent to this model. Take control for private input. Clicks, typing and screenshots require another decision.\n\n'+JSON.stringify(input,null,2)},signal)
      current()
      check(reply.allow,'toolDenied')
      b.granted=destination
    }
    if(input.action==='open'){
      tab.snapshot=''
      const stop=()=>{if(!wc.isDestroyed())wc.stop()}
      signal.addEventListener('abort',stop,{once:true})
      try{await wc.loadURL(webLink(input.url)!)}
      catch{throw new Fault('toolUnavailable')}
      finally{signal.removeEventListener('abort',stop)}
      guard()
      check(activeTab(b)===tab && originOf(tab),'browserChanged')
      return {text:'Opened '+originOf(tab)+'. Use read to inspect the page.'}
    }
    check(!wc.isLoadingMainFrame(),'browserChanged')
    if(input.action==='screenshot'){
      const reply=await this.ask({title:'Take a local screenshot?',origin:site,
        detail:'Show a snapshot of the visible page in the browser panel. It stays in memory and the model receives no image.',allow:'Take screenshot'},signal)
      current()
      check(reply.allow,'toolDenied')
      await this.capture(b,tab,current)
      return {text:'Screenshot displayed locally. No image returned to the model.'}
    }
    if(input.action==='click'||input.action==='fill'){
      check(tab.snapshot,'browserChanged')
      const metadata=await pageOperation(wc,input,'describe',tab.snapshot)
      current()
      const reply=await this.ask({title:input.action==='click'?'Click this control?':'Enter this text?',origin:site,
        detail:metadata.text+(input.action==='fill'?'\n\n'+input.text:'')+'\n\nThis may submit data or change the site. Use manual control for private input.',
        allow:input.action==='click'?'Click once':'Enter once'},signal)
      current()
      check(reply.allow,'toolDenied')
      const token=tab.snapshot
      tab.snapshot=''
      try{
        const result=await pageOperation(wc,input,'act',token)
        guard()
        return result
      }catch(error){
        if(!signal.aborted && error instanceof Fault && error.issue==='browserChanged')throw error
        throw new Fault('toolUncertain')
      }
    }
    tab.snapshot=randomUUID()
    const result=await pageOperation(wc,input,'act',tab.snapshot)
    current()
    return {text:untrusted(result.text)}
  }
  disconnect(){
    for(const b of this.branches.values()){
      if(b.actor){this.halt(b);b.mode='stopped'}
      b.granted=false
      this.change(b)
    }
  }
  dispose(chat?:string){
    for(const [key,b] of this.branches){
      if(chat && b.chat!==chat)continue
      b.disposed=true
      clearTimeout(this.updates.get(b))
      this.updates.delete(b)
      this.reset(b)
      this.branches.delete(key)
    }
  }
  close(){this.dispose()}
}
