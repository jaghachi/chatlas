import { useContext, useLayoutEffect, useRef, useState } from 'react'
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react'
import { ListChecks, MessageSquarePlus, X } from 'lucide-react'
import { isLocal, type TurnRequest } from '../../../core/contracts'
import { inputBudget, minimumInput, modelBudget, validTuning } from '../../../core/capabilities'
import type { Organization } from '../organization'
import type { Workspace } from '../workspace'
import { AgentContext } from './AgentUse'
import { FloatingEnvironment, MaterialContent } from './canvasContexts'
import { Attachments } from './CanvasDialog'
import { Handles, type CardControls } from './CardControls'
import { NodeEditor } from './NodeEditor'
import { ContextPicker } from './ContextPicker'
import { useBudget } from './useDraftPlan'
import Composer from './Composer'

export type FloatingNode = Node<CardControls & { fixed:boolean },'prompt'>

export function FloatingPrompt(props:NodeProps<FloatingNode>) {
  // React Flow may hold the previous node for one commit during undo.
  return useContext(MaterialContent)?.drafts.prompt(props.id)?<Editor {...props}/>:null
}
function Editor({id,data}:NodeProps<FloatingNode>) {
  const c=useContext(MaterialContent)!
  const {org,send,openSettings}=useContext(FloatingEnvironment)!
  const w=c.workspace
  const p=c.drafts.prompt(id)!
  const {model,profileId}=p
  const draft=c.drafts.inputs(id)
  const input=useRef<HTMLTextAreaElement>(null)
  const card=useRef<HTMLElement>(null)
  const [expanded,expand]=useState(false)
  const catalog=w.catalogs[profileId]
  const caps=catalog?.capabilities?.[model] ?? {}
  const tuning=validTuning(caps,p.tuning)
  const budget=modelBudget(caps,isLocal(catalog?.profile),tuning.context,tuning.limit)
  const inspection=useBudget(p.kind==='chat'?catalog:undefined,model,w.snapshot?.live?-1:w.snapshot?.sequence,tuning)
  const changed=!!p.binding && p.binding!==catalog?.scope
  const budgetIssue=changed ? 'changed':!budget.context?'unknownBudget':inputBudget(budget)<minimumInput?'tuning':null
  function choose(provider:string,name:string) {
    c.drafts.update(id,{profileId:provider,model:name,tuning:org.promptTuning(provider,name),binding:w.catalogs[provider]?.scope})
  }
  // A prompt can be placed while its connection is still being checked.
  // Fill only an empty selection and keep existing model and key bindings.
  useLayoutEffect(()=>{
    if (p.kind==='chat' && !model && !changed && catalog?.models.length)
      choose(profileId,org.preferred(c.chat,profileId) ?? org.initial(profileId))
  },[p.kind,profileId,model,changed,catalog])
  const local:Workspace={...w,profileId,catalog,profile:w.profiles.find(p=>p.id===profileId),override:undefined,
    refreshing:w.refreshingIds.has(profileId),chooseConnection:provider=>{
      const name=org.preferred(c.chat,provider) ?? org.initial(provider)
      choose(provider,name)
      if(w.catalogs[provider]?.issue) void w.fetchModels(provider)
    }}
  const controls:Organization={...org,model,tuning,pickerScope:id,settingsScope:id,scopes:[id],
    ready:!!catalog?.profile.available && !!local.profile?.available && !!catalog.models.includes(model) &&
      !local.refreshing && !budgetIssue && (catalog.profile.provider!=='unsloth'||(!w.switching && !catalog.studio?.loading && catalog.studio?.active===model)),
    budgetIssue:changed?null:budgetIssue as Organization['budgetIssue'],preferred:()=>model,modelFor:()=>model,inherited:()=>({}),inheritedEffort:()=>undefined,
    get:()=>p.tuning,update:(_,value)=>{
      if(typeof value==='string') choose(profileId,value)
      else if(value) c.drafts.update(id,{tuning:value})
    }}
  const request:TurnRequest={
    ...draft.context(),conversationId:c.chat,action:'continue',targetId:p.targetId,text:p.text,model,profileId,tuning,recall:{disabled:true},
    placement:{id,...p.position,width:p.size?.width ?? 500,height:card.current?.offsetHeight ?? 260}
  }
  const parent=p.targetId && w.snapshot?.messages.find(m=>m.id===p.targetId)
  return <section className="draft-node floating-prompt nopan nowheel nodrag" ref={card} data-fixed={data.fixed}
    data-active={c.drafts.active===id} aria-label={p.kind==='chat'?'Unsent prompt':'New card'} onFocusCapture={()=>c.drafts.focus(id)}>
    <Handle type="target" position={Position.Top} isConnectableStart={false}/>
    <NodeEditor id={id}>
      <div className="draft-heading">
        <span className="draft-symbol"><MessageSquarePlus/></span><h2>Prompt</h2>
        <span className="draft-parent">{parent?'from #'+parent.ordinal:'Root'}</span>
        <button className="context-toggle" aria-expanded={expanded} onClick={()=>expand(!expanded)}>
          {expanded?<X/>:<ListChecks/>} Context {draft.selection.ids.size+draft.refs.length+draft.pending.length}
        </button>
      </div>
      <AgentContext value={undefined}><Composer org={controls} workspace={local} input={input} request={request}
        unresolved={draft.unresolved} retry={false} budget={inspection?.ok?inspection.value:undefined}
        budgetIssue={budgetIssue ?? (inspection && !inspection.ok?inspection.issue:undefined)} openSettings={openSettings}
        setText={text=>c.drafts.update(id,{text})} cancelEdit={()=>expand(false)}
        submit={(mode,turn)=>void send(turn,mode)}>
        {expanded && <ContextPicker messages={w.snapshot?.messages ?? []} selection={draft.selection}/>}
        <Attachments canvas={c} draft={draft}/>
      </Composer></AgentContext>
    </NodeEditor>
    <Handle type="source" position={Position.Bottom}/>
    <Handles id={id} {...data}/>
  </section>
}
