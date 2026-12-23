import { OpenDiscussion } from './Discussion'
import { AgentReadiness } from './AgentUse'
import { createContext, memo, useContext } from 'react'
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react'
import { type CardRevision, type CardView, type Landmark } from '../../../core/graph'
import { Handles, MoveGrip, type CardControls } from './CardControls'
import { NodeTrash } from './NodeTrash'
import { usable, type Canvas } from './useCanvas'

export const MaterialContent = createContext<Canvas|null>(null)

export type Material = Node<CardControls & {
  card:CardRevision; view:CardView; label?:Landmark
}, 'material'>

export const MaterialNode = memo(function MaterialNode({ id, data }:NodeProps<Material>) {
  const { card, view, label } = data
  const c = useContext(MaterialContent)!
  const stale = c.graph?.stale[id]
  return <article className="material-card nopan nodrag" data-kind={card.kind} data-card-id={id}>
    <Handle type="target" position={Position.Top}/>
    <div className="material-name"><MoveGrip label={card.title}/>
      <button onClick={() => c.open(id)}>{card.title}</button><span>v{card.revision}</span>
      <NodeTrash key={card.revision} label={'Delete node ' + card.title} disabled={c.workspace.working}
        description={card.kind === 'frame' ? 'The cards in this frame will stay on the canvas. You can undo this action.' :
          card.kind === 'document' ? 'This detaches the document from the canvas. Your original file stays on disk. You can undo this action.' : undefined}
        onDelete={() => c.deleteNode(id)}/>
    </div>
    <div className="material-meta">{label && label + ' · '}{card.kind}{stale && ' · Out of date'}
      {view.members && ' · ' + view.members.length + ' members'}</div>
    <pre tabIndex={0} className="nowheel">{card.kind==='agent' && card.identity ? <AgentReadiness source={card.identity}/> : card.body.slice(0,4000)}</pre>
    <div className="message-actions">
      {usable(card) && <label><input type="checkbox" aria-label={'Use ' + card.title + ' in draft'} checked={c.included(id)}
        disabled={c.selection.disabled} onChange={e => c.attach(card,e.target.checked)}/>Context</label>}
      {card.recipe?.operation === 'Compress branch' && <button onClick={() => void c.editGraph({ op:'compress',
        id,collapsed:!view.collapsed }).catch(c.report)}>{view.collapsed ? 'Expand originals' : 'Fold originals'}</button>}
      {card.kind === 'frame' && <button onClick={() => void c.editGraph({ op:'frame',id,members:view.members ?? [],
        collapsed:!view.collapsed }).catch(c.report)}>{view.collapsed ? 'Expand' : 'Collapse'}</button>}
      {card.debate && <OpenDiscussion id={card.debate}/>}
      <button onClick={() => c.open(id)}>Inspect</button>
      <button onClick={() => c.connect({ source:id })}>Connect</button>
    </div>
    <Handle type="source" position={Position.Bottom}/>
    <Handles id={id} custom={data.custom} reset={data.reset}/>
  </article>
})
