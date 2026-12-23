import { OpenDiscussion } from './Discussion'
import { AgentReadiness } from './AgentUse'
import { createContext, memo, useContext } from 'react'
import { Cable, ChevronDown, ChevronUp, Info, Scan, Ungroup } from 'lucide-react'
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react'
import { type CardRevision, type CardView, type Landmark } from '../../../core/graph'
import { Handles, MoveGrip, type CardControls } from './CardControls'
import { NodeTrash } from './NodeTrash'
import { usable, type Canvas } from './useCanvas'

export const MaterialContent = createContext<Canvas|null>(null)

export type Material = Node<CardControls & {
  card:CardRevision | {id:string;kind:'frame';title:string}; view:CardView; label?:Landmark
}, 'material'>

function FrameWindow({ card, view, reset }: Material['data']) {
  const c = useContext(MaterialContent)!
  const { id, title } = card
  const session = !!c.drafts.board.frames[id]
  const members = view.members ?? []
  const output = c.wires.find(link => link.target === id && link.kind === 'context' && members.includes(link.source))
  const source = output && c.items.get(output.source)
  const from = source && 'title' in source ? source.title : output && c.label(output.source)
  const collapse = view.collapsed ? 'Expand' : 'Collapse'
  return <article className="material-card frame-window nopan nodrag" data-kind="frame"
    data-card-id={id} data-collapsed={!!view.collapsed} aria-label={title}>
    <div className="frame-heading">
      <MoveGrip label={title}/>
      <div className="frame-name">
        <strong title={title}>{title}</strong>
        <span>{members.length} {members.length === 1 ? 'member' : 'members'}{session && ' · Session'}</span>
      </div>
      <Handle type="target" id="in" position={Position.Top} aria-label="Frame input"
        title="Connect an outside source here"/>
      <span className="frame-port-label frame-input">Input</span>
      {!view.collapsed && <>
        <Handle type="source" id="pull" position={Position.Bottom} aria-label="Pull input"
          title="Drag to a member to give it the frame’s inputs"/>
        <span className="frame-port-label frame-pull">Pull input</span>
      </>}
      <div className="frame-actions">
        {!session && <button title="Inspect" aria-label="Inspect" onClick={() => c.open(id)}><Info/></button>}
        <button title="Connect" aria-label="Connect" onClick={() => c.connect({ source:id })}><Cable/></button>
        {!view.collapsed && !!members.length && <button title="Fit frame to members" aria-label="Fit frame to members"
          onClick={() => reset(id)}><Scan/></button>}
        <button title={collapse} aria-label={collapse} aria-expanded={!view.collapsed} onClick={() => c.toggleFrame(id)}>
          {view.collapsed ? <ChevronDown/> : <ChevronUp/>}
        </button>
        <button title="Ungroup and detach frame connections" aria-label="Ungroup" disabled={c.workspace.working}
          onClick={() => void c.deleteNode(id)}><Ungroup/></button>
      </div>
    </div>
    {!view.collapsed && !session && !members.length &&
      <p className="frame-empty">Select cards, then open Inspect on this frame to add them.</p>}
    <div className="frame-footer">
      {!view.collapsed && <Handle type="target" id="publish" position={Position.Top} aria-label="Set output"
        title="Connect one member here to set the frame’s output"/>}
      <span className="frame-port-label frame-publish">
        {output ? (output.enabled ? 'From ' : 'Disabled · ') + from : view.collapsed ? 'No output' : 'Set output'}
      </span>
      <Handle type="source" id="out" position={Position.Bottom} aria-label="Frame output"
        title="Drag to an outside node to share the chosen member’s output"/>
      <span className="frame-port-label frame-output">Output</span>
    </div>
    {!view.collapsed && <Handles id={id} custom={false} reset={reset}/>}
  </article>
}

export const MaterialNode = memo(function MaterialNode({ id, data }:NodeProps<Material>) {
  const { card, view, label } = data
  const c = useContext(MaterialContent)!
  if (card.kind === 'frame') return <FrameWindow {...data}/>
  const stale = c.graph?.stale[id]
  return <article className="material-card nopan nodrag" data-kind={card.kind} data-card-id={id}>
    <Handle type="target" position={Position.Top}/>
    <div className="material-name"><MoveGrip label={card.title}/>
      <button onClick={() => c.open(id)}>{card.title}</button><span>v{card.revision}</span>
      <NodeTrash key={card.revision} label={'Delete node ' + card.title} disabled={c.workspace.working}
        description={card.kind === 'document' ? 'This detaches the document from the canvas. Your original file stays on disk. You can undo this action.' : undefined}
        onDelete={() => c.deleteNode(id)}/>
    </div>
    <div className="material-meta">{label && label + ' · '}{card.kind}{stale && ' · Out of date'}</div>
    <pre tabIndex={0} className="nowheel">{card.kind==='agent' && card.identity ? <AgentReadiness source={card.identity}/> : card.body.slice(0,4000)}</pre>
    <div className="message-actions">
      {usable(card) && <label><input type="checkbox" aria-label={'Use ' + card.title + ' in draft'} checked={c.included(id)}
        disabled={c.selection.disabled} onChange={e => c.attach(card,e.target.checked)}/>Context</label>}
      {card.recipe?.operation === 'Compress branch' && <button onClick={() => void c.editGraph({ op:'compress',
        id,collapsed:!view.collapsed }).catch(c.report)}>{view.collapsed ? 'Expand originals' : 'Fold originals'}</button>}
      {card.debate && <OpenDiscussion id={card.debate}/>}
      <button onClick={() => c.open(id)}>Inspect</button>
      <button onClick={() => c.connect({ source:id })}>Connect</button>
    </div>
    <Handle type="source" position={Position.Bottom}/>
    <Handles id={id} custom={data.custom} reset={data.reset}/>
  </article>
})
