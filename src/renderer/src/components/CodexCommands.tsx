import { useEffect,useId,useLayoutEffect,useRef,useState,type KeyboardEvent,type RefObject } from 'react'
import type { Pick } from './RuntimePicker'

type Command={name:string;description:string;act:()=>void;available?:boolean}

// Slash commands belong to the active composer. Never send a command as an
// instruction to the model or pass arbitrary strings to the local CLI.
export function useCodexCommands(run:Pick,input:RefObject<HTMLTextAreaElement|null>,text:string,
    setText:(value:string)=>void,locked:boolean){
  const panel=useRef<HTMLElement>(null)
  const list=useRef<HTMLDivElement>(null)
  const id=useId()
  const [index,select]=useState(0)
  const [literal,dismiss]=useState(false)
  const [service,showService]=useState<'node'|'codex'>()
  const idle=!locked && !run.busy
  const connected=idle && run.status.state==='ready'
  const focus=(field:'model'|'context'|'effort')=>{
    panel.current?.querySelector<HTMLElement>('[data-setting="'+field+'"]')?.focus()
  }
  const status=()=>{
    const details=panel.current?.querySelector<HTMLDetailsElement>('.run-policy')
    if(details){
      details.open=true
      details.querySelector('summary')?.focus()
    }
  }
  const changeMode=(plan:boolean,task='')=>{
    run.setPlan(plan)
    setText(task)
    input.current?.focus()
  }
  function openService(tab:'node'|'codex'){
    run.preferences.refresh()
    showService(tab)
  }
  const commands:Command[]=[
    {name:'plan',description:'Plan a task with Codex',available:connected && run.canPlan,act:()=>run.setPlan(true)},
    {name:'default',description:'Return to normal Codex runs',available:idle,act:()=>run.setPlan(false)},
    {name:'model',description:'Choose a model',available:connected,act:()=>focus('model')},
    {name:'effort',description:'Change reasoning effort',available:connected && !!run.caps.efforts?.length,act:()=>focus('effort')},
    {name:'context',description:'Set a planning limit',available:connected && run.known,act:()=>focus('context')},
    {name:'permissions',description:'Review file access and approvals',available:connected && run.known && run.preferences.active,act:()=>openService('codex')},
    {name:'tools',description:'Configure tool services',available:idle && run.preferences.active,act:()=>openService('node')},
    {name:'status',description:'Show model and native settings',available:connected,act:status},
    {name:'mcp',description:'Show configured MCP servers',available:connected,act:status},
    {name:'project',description:'Choose a local project',available:idle,act:()=>run.action('choose')},
    {name:'recheck',description:'Refresh the Codex connection',available:idle,act:()=>run.action('recheck')},
    {name:'help',description:'List Chatlas commands for Codex',act:()=>setText('/')}
  ]
  const match=run.enabled && !literal && /^\/([a-z-]*)(?:\s+([\s\S]*))?$/i.exec(text)
  const prefix=match?match[1]!.toLowerCase():''
  const task=match && match[2]
  const options=match?commands.filter(c=>task?c.name===prefix && (prefix==='plan'||prefix==='default'):c.name.startsWith(prefix)):[]
  const current=options[index] ?? options[0]
  const active=!!match
  // Clearing an escaped draft must end literal mode before the next edit,
  // even if a paste arrives before the browser paints the empty field.
  useLayoutEffect(()=>{
    if(literal && (!run.enabled || !text.startsWith('/')))dismiss(false)
  },[literal,run.enabled,text])
  useEffect(()=>{
    const menu=list.current,option=menu?.children[index]
    if(menu && option instanceof HTMLElement){
      if(option.offsetTop<menu.scrollTop)menu.scrollTop=option.offsetTop
      if(option.offsetTop+option.offsetHeight>menu.scrollTop+menu.clientHeight)
        menu.scrollTop=option.offsetTop+option.offsetHeight-menu.clientHeight
    }
  },[index,prefix])
  function choose(command:Command){
    if(command.available===false || locked)return
    select(0)
    if(task)return changeMode(command.name==='plan',task)
    if(command.name!=='help')setText('')
    command.act()
  }
  function change(value:string){
    select(0)
    // Support pasting a complete command or typing a space after the name.
    const inline=run.enabled && !literal && idle && /^\/(plan|default)\s+([\s\S]*)$/i.exec(value)
    if(inline){
      const plan=inline[1]!.toLowerCase()==='plan'
      if(!plan || run.canPlan)return changeMode(plan,inline[2])
    }
    setText(value)
  }
  function keyDown(event:KeyboardEvent<HTMLTextAreaElement>){
    if(!active || event.nativeEvent.isComposing || event.shiftKey)return false
    if(event.key==='Escape')dismiss(true)
    else if(options.length && (event.key==='ArrowDown'||event.key==='ArrowUp'))
      select((index+(event.key==='ArrowDown'?1:-1)+options.length)%options.length)
    else if(event.key==='Enter' || event.key==='Tab' && current && current.available!==false){
      if(current)choose(current)
    }else return false
    event.preventDefault()
    event.stopPropagation()
    return true
  }
  const menu=active && <div className="codex-commands">
    <div className="codex-options" ref={list} id={id} role="listbox" aria-label="Codex commands">
      {options.map((c,i)=><button type="button" role="option" id={id+'-'+i} key={c.name} tabIndex={-1}
        aria-selected={current===c} disabled={locked || c.available===false}
        onMouseDown={e=>e.preventDefault()} onClick={()=>choose(c)}>
        <strong>/{c.name}</strong><span>{c.available===false?'Unavailable · ':''}{c.description}</span>
      </button>)}
    </div>
    <div className="codex-command-hint">{options.length?'↑ ↓ to choose · Enter to apply':'Command unavailable in Chatlas'} · Esc for literal text</div>
  </div>
  return {panel,menu,active,keyDown,change,service,showService,
    inputProps:active?{'aria-controls':id,'aria-activedescendant':current?id+'-'+index:undefined}:{}}
}
