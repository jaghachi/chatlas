import { dependencyEndpoints, framePorts } from '../../../core/frameLinks'
import { refOf, type Link } from '../../../core/graph'
import type { Item, Wire } from './useCanvas'
import type { Source } from './useDraftBoard'

type Frames = ReadonlyMap<string, readonly string[]>
type Endpoints = Pick<Link,'source'|'target'>

// Resolve only across frame boundaries. A concrete node supplies its own text,
// never its input links or the other members of its frame.
export function frameRouting(frames:Frames, wires:Wire[], items:ReadonlyMap<string,Item>) {
  const incoming=new Map<string,Wire[]>()
  if (frames.size) for (const wire of wires) {
    if (!wire.enabled || wire.kind!=='context' || !frames.has(wire.target)) continue
    const [,port]=dependencyEndpoints(wire,frames)
    const list=incoming.get(port) ?? []
    list.push(wire)
    incoming.set(port,list)
  }
  function resolve(edge:Endpoints) {
    const result=new Map<string,Source>()
    const visited=new Set<string>()
    const stack:Endpoints[]=[edge]
    while (stack.length) {
      const link=stack.pop()!
      if (frames.has(link.source)) {
        const [port]=dependencyEndpoints(link,frames)
        if (visited.has(port)) continue
        visited.add(port)
        const inputs=incoming.get(port) ?? []
        for (let i=inputs.length-1;i>=0;i--) stack.push(inputs[i]!)
      } else if ('id' in link && !result.has(link.source)) {
        const wire=link as Wire
        const item=items.get(wire.source)
        // Only the concrete source revision crosses a frame. Permission to
        // treat an instruction as trusted is local to its original draft.
        const fixed='order' in wire ? wire.fixed : wire.ref?.fixed ? wire.ref.revision : undefined
        const ref=item && 'kind' in item ? fixed ? {id:item.id,revision:fixed,fixed:true as const} : refOf(item) : undefined
        result.set(wire.source,{id:wire.id,source:wire.source,kind:'context',enabled:true,ref})
      }
    }
    return [...result.values()]
  }
  return resolve
}

export function checkFrameLink(edge:Endpoints,frames:Frames,wires:Wire[],items:ReadonlyMap<string,Item>,old?:Wire) {
  const {targetHandle}=framePorts(edge,frames)
  const previous=new Map<string,string[]>()
  for (const link of wires) {
    if (link.kind==='reference' || link.id===old?.id) continue
    if (targetHandle==='publish' && link.target===edge.target && framePorts(link,frames).targetHandle==='publish')
      return 'Detach the current frame output before choosing another member.'
    const [from,to]=dependencyEndpoints(link,frames)
    const list=previous.get(to) ?? []
    list.push(from)
    previous.set(to,list)
  }
  const [from,to]=dependencyEndpoints(edge,frames)
  const ancestors=new Set([from])
  for (const key of ancestors) {
    if (key===to) return 'This link would create a cycle.'
    const item=items.get(key)
    if (item && 'parentId' in item && item.parentId) ancestors.add(item.parentId)
    if (item && 'kind' in item) for (const ref of item.sources) if (!ref.fixed) ancestors.add(ref.id)
    for (const id of previous.get(key) ?? []) ancestors.add(id)
  }
  return ''
}

export function portMismatch(edge:Endpoints,frames:Frames,source?:string|null,target?:string|null) {
  const {sourceHandle,targetHandle}=framePorts(edge,frames)
  if (source && sourceHandle && source!==sourceHandle) return source==='pull' ?
    'Pull the input to a member of this frame.' : 'Connect the output to a node outside the frame.'
  if (target && targetHandle && target!==targetHandle) return target==='publish' ?
    'Choose a member to supply this frame’s output.' : 'Connect an outside source to the frame input.'
  return ''
}
