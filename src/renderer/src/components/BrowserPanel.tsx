import { useEffect,useLayoutEffect,useRef,useState } from 'react'
import { ArrowLeft,ArrowRight,ArrowUpRight,Camera,Check,Globe2,Hand,Plus,RotateCw,Square,Trash2,UserRound,X } from 'lucide-react'
import { branchAnchor,profileName,type BrowserAction,type BrowserState,type Target } from '../../../core/browser'
import { issues,type Message } from '../../../core/contracts'
import { webLink } from '../../../core/results'
import type { Pick } from './RuntimePicker'
import { Modal } from './Controls'
import './BrowserPanel.css'

type Command<T=BrowserAction>=T extends BrowserAction?Omit<T,'chat'|'anchor'|'session'>:never
const address=({chat,anchor,session}:BrowserState)=>({chat,anchor,session})

// WebContentsView is a native child. Explicitly withdraw it while a modal
// owns focus so that it can't obscure or receive clicks meant for a decision.
function PageSurface({state}:{state:BrowserState}){
  const host=useRef<HTMLDivElement>(null)
  const {chat,anchor,session,selected:tab}=state
  useLayoutEffect(()=>{
    const element=host.current!
    const target={chat,anchor,session,tab,op:'show' as const}
    let previous='',frame=0
    function display(){
      frame=0
      const blocked=document.hidden || !!document.querySelector('dialog[open]')
      const rect=element.getBoundingClientRect()
      const bounds=blocked || rect.width<80 || rect.height<64?null:
        {x:Math.ceil(rect.x),y:Math.ceil(rect.y),width:Math.floor(rect.width),height:Math.floor(rect.height)}
      const next=JSON.stringify(bounds)
      if(next===previous)return
      previous=next
      void window.chatlas.browser({...target,bounds})
    }
    const sync=()=>{if(!frame)frame=requestAnimationFrame(display)}
    const resize=new ResizeObserver(sync)
    const modal=new MutationObserver(records=>{
      if(records.some(r=>r.type==='attributes' || [...r.addedNodes,...r.removedNodes].some(n=>n instanceof HTMLDialogElement)))display()
    })
    modal.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['open']})
    resize.observe(element)
    window.addEventListener('resize',sync)
    document.addEventListener('visibilitychange',display)
    display()
    return ()=>{
      cancelAnimationFrame(frame)
      resize.disconnect()
      modal.disconnect()
      window.removeEventListener('resize',sync)
      document.removeEventListener('visibilitychange',display)
      void window.chatlas.browser({...target,bounds:null})
    }
  },[chat,anchor,session,tab])
  return <div className="browser-viewport" ref={host}/>
}

export function useBrowserPanel(chat:string,standalone:boolean){
  const [open,set]=useState(false)
  useEffect(()=>{
    if(standalone)return window.chatlas.subscribeBrowser(event=>{
      if(event.chat===chat && event.focus)set(true)
    })
  },[chat,standalone])
  return {open:open && standalone,close:()=>set(false),button:standalone &&
    <button className="icon browser-toggle" aria-label="Browser panel" title="Browser panel" aria-expanded={open}
      onClick={()=>set(!open)}><Globe2/></button>}
}

export function BrowserPanel({chat,messages,selected,run,close}:{
    chat:string;messages:Message[];selected:string|null;run:Pick;close:()=>void}){
  const anchor=branchAnchor(messages,selected)
  return <BranchPanel key={chat+'/'+anchor} target={{chat,anchor}} run={run} close={close}/>
}

function BranchPanel({target,run,close}:{target:Target;run:Pick;close:()=>void}){
  const [state,show]=useState<BrowserState>()
  const [error,report]=useState('')
  const [addressBar,setAddress]=useState('')
  const [manage,toggle]=useState(false)
  const [name,rename]=useState('')
  const [confirm,ask]=useState<'delete'|'clear'|'select'|'create'|'snapshot'>()
  const [profile,choose]=useState('')
  const ticket=useRef(0)
  const addressInput=useRef<HTMLInputElement>(null)
  async function request(action:BrowserAction){
    const n=++ticket.current
    const result=await window.chatlas.browser(action)
    if(!result.ok){
      report(issues[result.issue])
      return
    }
    if(ticket.current===n)show(result.value)
    return result.value
  }
  function send(command:Command){
    if(!state)return
    report('')
    return request({...address(state),...command})
  }
  useEffect(()=>{
    const refresh=()=>void request({...target,op:'status'})
    refresh()
    const unsubscribe=window.chatlas.subscribeBrowser(e=>{
      if(e.chat===target.chat && e.anchor===target.anchor)refresh()
    })
    return ()=>{ticket.current++;unsubscribe()}
  },[target.chat,target.anchor])
  const selected=state?.selected
  const tab=state?.tabs.find(t=>t.id===selected)
  const manual=state?.mode==='manual'
  const node=run.scoped.node
  const choice=node?.choices?.browser
  const enabled=!!state && choice?.kind==='service' && choice.id===state.service && choice.permission!=='disabled'
  function useHere(s:BrowserState){
    const choices={...node?.choices}
    if(enabled)delete choices.browser
    else choices.browser={kind:'service',id:s.service,permission:'ask'}
    run.scoped.modify({...node,browserProfile:enabled?undefined:s.profile,choices})
  }
  function tabAction(action:Extract<BrowserAction,{op:'tab'}>['action']){
    if(selected)void send({op:'tab',tab:selected,action})
  }
  async function visit(){
    if(!state)return
    const input=addressBar.trim()
    const url=webLink(input.includes('://')?input:'https://'+input)
    if(!url){report('Enter an HTTP or HTTPS address without a username or password.');return}
    const current=selected?state:await send({op:'newTab'})
    if(!current?.selected)return
    setAddress('')
    report('')
    addressInput.current?.blur()
    await request({...address(current),op:'visit',url,tab:current.selected})
  }
  async function confirmProfile(){
    if(!state)return
    const value=confirm==='create'?await send({op:'create',name:name.trim()}):
      confirm==='select'?await send({op:'profile',id:profile||null}):
      state.profile?await send({op:'erase',id:state.profile,remove:confirm==='delete',confirmed:true}):undefined
    if(value && enabled)run.scoped.modify({...node,browserProfile:value.profile})
    ask(undefined)
    if(value){toggle(false);rename('');setAddress('')}
  }
  return <aside className="browser-panel" aria-label="Branch browser">
    <header>
      <Globe2 size={18}/><h2>Browser</h2>
      {state && <button className="browser-pick" aria-pressed={enabled} disabled={!!run.target.agent || state.active}
        onClick={()=>useHere(state)}>{enabled && <Check/>}{enabled?'Selected for this node':'Use on this node'}</button>}
      <button className="icon" aria-label="Close browser panel" onClick={close}><X/></button>
    </header>
    {error && <p className="browser-alert" role="alert">{error}</p>}
    {state && <>
      <div className="browser-row browser-profile">
        <UserRound size={16}/>
        <select aria-label="Browser profile" value={state.profile ?? ''} onChange={e=>{choose(e.target.value);ask('select')}}>
          <option value="">Guest · This branch</option>
          {state.profiles.map(p=><option key={p.id} value={p.id}>{p.name} · Shared</option>)}
        </select>
        <button aria-expanded={manage} onClick={()=>toggle(!manage)}>Profiles</button>
        <button className="icon" aria-label="Take screenshot" title="Take local screenshot"
          disabled={!tab?.origin || tab.loading} onClick={()=>tabAction('capture')}><Camera/></button>
        {state.captured && <button onClick={()=>ask('snapshot')}>View snapshot</button>}
      </div>
      {manage && <div className="browser-profiles">
        <p>Named profiles share sign-ins between branches on this device. Guest data stays in this branch until Chatlas closes.</p>
        <form className="browser-row" onSubmit={e=>{e.preventDefault();ask('create')}}>
          <input aria-label="New browser profile" autoComplete="off" placeholder="Profile name" maxLength={48}
            value={name} onChange={e=>rename(e.target.value)}/>
          <button className="secondary" disabled={!profileName.safeParse(name).success}>Create profile</button>
        </form>
        {state.profile && <div className="browser-row">
          <button onClick={()=>ask('clear')}>Clear site data</button>
          <button className="browser-danger" onClick={()=>ask('delete')}><Trash2/>Delete profile</button>
        </div>}
      </div>}
      <div className="browser-row browser-tabs">
        <div>{state.tabs.map(t=><span key={t.id} data-current={t.id===selected}>
          <button title={t.title} aria-pressed={t.id===selected} onClick={()=>{setAddress('');void send({op:'tab',tab:t.id,action:'select'})}}>
            <span>{t.title}</span></button>
          <button aria-label={'Close tab '+t.title} onClick={()=>{setAddress('');void send({op:'tab',tab:t.id,action:'close'})}}><X size={12}/></button>
        </span>)}</div>
        <button className="icon" aria-label="New browser tab" onClick={()=>{
          setAddress('');void send({op:'newTab'});addressInput.current?.focus()
        }}><Plus/></button>
      </div>
      <form className="browser-row browser-navigation" onSubmit={e=>{e.preventDefault();void visit()}}>
        <button type="button" aria-label="Browser back" disabled={!tab?.back} onClick={()=>tabAction('back')}><ArrowLeft/></button>
        <button type="button" aria-label="Browser forward" disabled={!tab?.forward} onClick={()=>tabAction('forward')}><ArrowRight/></button>
        <button type="button" aria-label={tab?.loading?'Stop loading':'Reload page'} disabled={!tab?.origin && !tab?.loading}
          onClick={()=>tabAction(tab?.loading?'stop':'reload')}>{tab?.loading?<X/>:<RotateCw/>}</button>
        <input ref={addressInput} aria-label="Browser address" autoComplete="off" autoCorrect="off" spellCheck={false}
          value={addressBar} placeholder={tab?.origin || 'Enter a website address'} onChange={e=>setAddress(e.target.value)}/>
        <button aria-label="Open website" disabled={!addressBar.trim()}><ArrowUpRight/></button>
      </form>
      <div className="browser-row browser-control">
        <strong>{manual?'You have control':state.mode==='stopped'?'Stopped':state.active?'Watching':'Ready'}</strong>
        <button onClick={()=>send({op:'control',action:manual?'return':'take'})}><Hand/>{manual?'Hand back':'Take control'}</button>
        <button className="browser-danger" disabled={state.mode==='stopped'} onClick={()=>send({op:'control',action:'stop'})}>
          <Square/>Stop browser</button>
      </div>
      {state.notice && <p className="browser-alert" role="status">{state.notice}</p>}
      {tab && (tab.loading||tab.origin)?<PageSurface state={state}/>:<div className="browser-empty">
        <Globe2/><h3>Browse in this branch</h3>
        <p>Open a site above or choose this browser for your next prompt. Take control to sign in, then hand the tab back.</p>
        <p>Each new branch starts as a guest. Choose a named profile to share a sign-in.</p>
      </div>}
      <p className="browser-caption">{manual?'Agent input and capture are paused.':
        'Take control for private input. Snapshots stay on this device.'}</p>
      {confirm && <Modal className="browser-confirm" label="Browser profile and snapshots" close={()=>ask(undefined)}>
        {confirm==='snapshot'?<>
          <h2>Local snapshot</h2>
          {state.captured && <img src={state.captured} alt="Browser snapshot"/>}
          <button className="secondary" onClick={()=>ask(undefined)}>Close snapshot</button>
        </>:<>
          <h2>{confirm==='create'?'Create '+name.trim()+'?':confirm==='select'?'Switch browser profile?':
            confirm==='delete'?'Delete this profile?':'Clear site data?'}</h2>
          <p>{confirm==='select'||confirm==='create'?
            'Switching stops browser work and closes tabs in this branch. Guest sign-ins will be lost.':
            'This will stop browser work, close tabs and clear site data in every branch using this profile.'}</p>
          <div className="browser-row"><button className="secondary" onClick={()=>ask(undefined)}>Cancel</button>
            <button className="primary" onClick={confirmProfile}>{confirm==='create'?'Create and switch':
              confirm==='select'?'Switch profile':confirm==='delete'?'Delete and clear':'Clear data'}</button></div>
        </>}
      </Modal>}
    </>}
  </aside>
}
