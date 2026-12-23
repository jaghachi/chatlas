import { useRef, useState } from 'react'
import { Archive, ChevronDown, Copy, FileDown, GitBranch, Group, AlignStartHorizontal, Trash2, X } from 'lucide-react'
import { inputCost } from '../../../core/conversations'
import { refOf } from '../../../core/graph'
import { unwrap } from '../workspace'
import { Modal } from './Controls'
import { Discuss } from './Discussion'
import type { Canvas } from './useCanvas'

const synthesisActions=['Compare','Synthesize','Extract decisions','Find contradictions','Custom prompt'] as const

export function SelectionToolbar({work:w,align}:{work:Canvas;align:()=>void}) {
  const [open,show]=useState(false)
  const [confirm,ask]=useState<{ids:string[];expected:number}>()
  const [busy,lock]=useState(false)
  const trigger=useRef<HTMLButtonElement>(null)
  const picked=w.picked
  if (picked.length<2) return null
  const sources=picked.filter(w.eligible)
  const explorable=picked.filter(id=>w.eligible(id) || w.drafts.prompt(id)?.kind==='chat')
  const editable=picked.filter(id=>w.graph?.cards[id] || w.drafts.prompt(id))
  const copies=editable.filter(id=>{
    const item=w.items.get(id)
    return !item || 'kind' in item && !item.origin && !item.unavailable &&
      ['note','text','link','instruction','summary','excerpt'].includes(item.kind)
  })
  const skip=picked.length-editable.length
  const tokens=sources.reduce((n,key)=>{
    const item=w.items.get(key)
    return n+inputCost({role:'user',content:item?('body' in item?item.body:item.text):w.drafts.prompt(key)!.text})
  },0)
  const hub=w.workspace.host?.mode==='hub'
  async function batch(action:'archive'|'duplicate'|'delete'|'group') {
    if(busy) return
    lock(true)
    try {
      if(action==='delete' && (!confirm || confirm.expected!==(w.graph?.revision ?? 0) ||
        confirm.ids.join()!==picked.join())) { w.say('The selection changed. Review again.');return }
      const ids=action==='duplicate'?copies:editable
      const cards=ids.filter(id=>w.graph?.cards[id])
      if(action==='group') {
        if(cards.length===picked.length) {
          await w.editGraph({op:'create',kind:'frame',title:'Group · '+cards.length,box:w.box(),members:cards})
          w.say('Frame created. Drag it to move the group.')
        } else {
          w.drafts.batch(picked,'group')
          w.say('Grouped for this session. Drag any member to move the group.')
        }
      } else {
        const graph=cards.length ? await w.editGraph({op:'batch',action,ids:cards,...(action==='delete' && {confirmed:true as const})}):undefined
        if(ids.length!==cards.length || action==='delete') w.drafts.batch(ids,action,graph)
        const count=picked.length-ids.length
        w.say(ids.length+' '+(action==='delete'?'removed':action==='archive'?'archived':'duplicated')+
          (count?' · '+count+' protected or ineligible skipped':''))
      }
      w.pick([])
    } catch(error) {w.failed(error)}
    finally {ask(undefined);lock(false);show(false)}
  }
  async function markdown() {
    const entries=sources.map(id=>{
      const item=w.items.get(id)
      return item?refOf(item):{id,text:w.drafts.prompt(id)!.text}
    })
    show(false)
    if(unwrap(await window.chatlas.exportSelection({conversationId:w.chat,entries}))) w.say('Exported '+entries.length+' selected sources.')
  }
  function merge(remove:boolean) { show(false);w.synthesize(picked,'Summarize into new node',remove) }
  return <>
    <div role="toolbar" aria-label="Selection actions" className="selection-actions" onKeyDown={e=>{
      if(e.key==='Escape' && open) {e.stopPropagation();show(false);trigger.current?.focus()}
    }} onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget)) show(false)}}>
      <div className="selection-total"><strong>{picked.length} selected</strong><span>~{tokens.toLocaleString()} tokens</span></div>
      <button className="primary" disabled={!sources.length} onClick={()=>merge(false)}>Merge Summary</button>
      <button className="wide-action" disabled={!sources.length || !sources.some(id=>editable.includes(id))}
        onClick={()=>merge(true)}>Merge &amp; Delete</button>
      <button onClick={()=>w.newPrompt(explorable)} disabled={!explorable.length}><GitBranch/>Explore</button>
      <button ref={trigger} aria-expanded={open} aria-controls="selection-menu" onClick={()=>show(!open)}>More<ChevronDown/></button>
      <button aria-label="End canvas action" onClick={w.clear}><X/></button>
      {open && <div className="selection-menu" id="selection-menu" role="group" aria-label="More selection actions">
        <p>{sources.length} usable sources · {skip} protected from removal. Empty prompts can be linked in Explore.</p>
        <button className="small-action" disabled={!sources.some(id=>editable.includes(id))} onClick={()=>merge(true)}>Merge &amp; Delete</button>
        {synthesisActions.map(op=><button key={op} disabled={!sources.length} onClick={()=>{show(false);w.synthesize(picked,op)}}>{op}</button>)}
        <Discuss ids={sources} label="Debate" disabled={!sources.length || sources.length>500} close={()=>show(false)}/>
        {sources.length>500 && <small>Choose up to 500 sources for Debate.</small>}
        <hr/>
        <button disabled={busy} onClick={()=>void batch('group')}><Group/>Group / frame</button>
        <button disabled={busy} onClick={()=>{show(false);align()}}><AlignStartHorizontal/>Align top</button>
        <button disabled={busy || !editable.length} onClick={()=>void batch('archive')}><Archive/>Archive</button>
        <button disabled={busy || !copies.length} onClick={()=>void batch('duplicate')}><Copy/>Duplicate</button>
        {copies.length!==picked.length && <small>{copies.length} can be copied. Protected messages, documents and linked or managed cards are skipped.</small>}
        <button disabled={hub || !sources.length} onClick={()=>void markdown().catch(w.failed)}><FileDown/>Export Markdown</button>
        {hub && <small>Export is available on the standalone desktop.</small>}
        <button disabled={busy || !editable.length} onClick={()=>{show(false);ask({ids:picked,expected:w.graph?.revision ?? 0})}}>
          <Trash2/>Delete All</button>
      </div>}
    </div>
    {confirm && <Modal label="Delete selected cards" className="work-dialog materials" close={()=>ask(undefined)}>
      <header><h2>Remove {editable.length} selected cards?</h2></header>
      <div className="work-body">{editable.map(id=><p key={id}>{w.label(id)}</p>)}
        <p>{skip} protected messages will stay. Connections to removed cards are detached. Undo restores this selection’s cards.</p></div>
      <footer><button autoFocus onClick={()=>ask(undefined)}>Cancel</button>
        <button disabled={busy} onClick={()=>void batch('delete')}>Delete All</button></footer>
    </Modal>}
  </>
}
