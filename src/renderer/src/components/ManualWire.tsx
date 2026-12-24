import { BaseEdge, EdgeLabelRenderer, getBezierPath, getSmoothStepPath, useReactFlow, type EdgeProps } from '@xyflow/react'
import { useContext } from 'react'
import { X, ArrowUpRight, Settings2 } from 'lucide-react'
import { inputCost, quotePrompt } from '../../../core/conversations'
import { quotedMaterial, refOf } from '../../../core/graph'
import { MaterialContent } from './MaterialNode'
import { draftId } from './layout'
import type { Canvas, Wire } from './useCanvas'
import { framePorts } from '../../../core/frameLinks'

export function wireLabel(w:Canvas,l:Wire) {
  const item=w.items.get(l.source)
  if(l.kind==='reference') return 'Navigation'
  if(l.kind==='reviewer') return 'Review'
  const {sourceHandle,targetHandle}=framePorts(l,w.frames)
  if(sourceHandle) return sourceHandle==='pull'?'Pull input':'Frame output'
  if(targetHandle) return targetHandle==='publish'?'Set output':'Frame input'
  if('summary' in l && l.summary==='summary') return 'Summary input'
  if('ref' in l && l.ref?.instruction) return 'Instruction'
  if(item && 'kind' in item && ['summary','excerpt'].includes(item.kind)) return item.kind==='summary'?'Reviewed summary':'Excerpt'
  if(!item && !w.eligible(l.source)) return 'Pending'
  return 'Full text'
}

export function ManualWire(props:EdgeProps) {
  const w=useContext(MaterialContent)!
  const {getNode}=useReactFlow()
  const link=w.wires.find(l=>l.id===props.id)
  if(!link) return null
  // Route upward wires through the gap between the cards when possible.
  let bend:number|undefined
  if ((props.source===draftId || props.sourceHandleId==='out' || props.targetHandleId==='in') && props.targetY<props.sourceY) {
    const sourceHalf=(getNode(props.source)?.measured?.width ?? 0)/2
    const targetHalf=(getNode(props.target)?.measured?.width ?? 0)/2
    const {sourceX,targetX}=props
    const sign=sourceX<=targetX?1:-1
    bend=Math.abs(targetX-sourceX)>sourceHalf+targetHalf ?
      (sourceX+targetX+sign*(sourceHalf-targetHalf))/2 :
      sign*(Math.max(sign*sourceX+sourceHalf,sign*targetX+targetHalf)+32)
  }
  const [path,x,y]=bend===undefined?getBezierPath(props):getSmoothStepPath({...props,centerX:bend,offset:32,borderRadius:16})
  const ref='ref' in link?link.ref:undefined
  const fixed='order' in link?link.fixed:ref?.fixed?ref.revision:undefined
  const item=fixed?w.versions.find(m=>m.id===link.source && m.revision===fixed):w.items.get(link.source)
  const text=item?('body' in item?item.body:item.text):w.drafts.promptSource(link.source)?.text
  const cost=link.enabled && link.kind==='context' && text && w.eligible(link.source)?
    inputCost(item && 'body' in item && (!ref?.instruction || item.kind==='instruction' && item.trusted) ? quotedMaterial(item,ref ?? refOf(item)) :
      {role:'user',content:item?text:quotePrompt(text)}):0
  const routed=w.frames.has(link.source)?w.drafts.resolve(link):undefined
  const pinned=w.selection.pinned.has(link.source)
  const label=wireLabel(w,link)
  const change=(patch:Pick<Partial<Wire>,'enabled'|'kind'>)=>void w.wire(link.source,link.target,link,patch).catch(w.failed)
  return <>
    <BaseEdge path={path} style={props.style} markerEnd={props.markerEnd} interactionWidth={20}/>
    <path d="M -8 -6 L 6 0 L -8 6 L -5 0 Z" className="wire-direction" fill={props.style?.stroke}
      style={{offsetPath:'path("'+path+'")',offsetDistance:'78%',pointerEvents:'none',opacity:props.style?.opacity}}/>
    {w.edge===link.id && <EdgeLabelRenderer>
      <div className="wire-controls nodrag nopan nowheel" role="group" aria-label="Selected wire"
        style={{transform:'translate(-50%,-50%) translate('+x+'px,'+y+'px) scale(var(--wire-scale,1))'}}>
        {link.kind==='reviewer'?<span>Review</span>:<select aria-label="Context type" value={link.kind}
          onChange={e=>change({kind:e.target.value as Wire['kind']})}>
          <option value="context">{link.kind==='context'?label:'Full text'}</option>
          <option value="reference">Navigation</option>
        </select>}
        {routed && link.kind==='context' ? <span title={routed.map(s=>w.label(s.source)).join(', ')}>{routed.length} {routed.length===1?'source':'sources'}</span> :
          <span title="Estimated source tokens before shared guidance and context compression">{fixed?'v'+fixed+' · ':''}{fixed && !item && link.enabled && link.kind==='context'?'Check version':(cost?'~':'')+cost.toLocaleString()+' tokens'}</span>}
        <button onClick={()=>change({enabled:!link.enabled})}>{link.enabled?'Disable':'Enable'}</button>
        {pinned && <button title="Pinned input remains until unpinned" onClick={()=>w.selection.pin(link.source)}>Unpin</button>}
        {w.items.has(link.target) && !w.frames.has(link.target) && link.enabled && link.kind==='context' &&
          <button disabled={routed?.length===0} onClick={()=>w.follow(link)}><ArrowUpRight/>Follow-up</button>}
        <button aria-label="Inspect wire" title={w.label(link.source)+' → '+w.label(link.target)} onClick={()=>w.editEdge(link.id)}><Settings2/></button>
        <button aria-label="Detach wire" title="Detach link" onClick={()=>void w.cut([link.id]).catch(w.failed)}><X/></button>
      </div>
    </EdgeLabelRenderer>}
  </>
}
