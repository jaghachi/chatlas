import { check } from './errors'
import type { Link } from './graph'

type Frames = ReadonlyMap<string,readonly string[]>
type Connection = Pick<Link,'source'|'target'>
type Ports = { sourceHandle?:'pull'|'out'; targetHandle?:'publish'|'in' }

// The same two node IDs determine the ports for drawing, validation and
// context resolution. A nested frame is a member of its immediate parent.
export function framePorts({source,target}:Connection, frames:Frames):Ports {
  const from=frames.get(source), to=frames.get(target)
  return {
    sourceHandle:from ? (from.includes(target) ? 'pull' : 'out') : undefined,
    targetHandle:to ? (to.includes(source) ? 'publish' : 'in') : undefined
  }
}

// Input and output are independent junctions. Treating a frame as a single
// vertex would make pulling its input and publishing a result a false cycle.
function endpoints({source,target}:Connection,{sourceHandle,targetHandle}:Ports):[string,string] {
  return [
    source+(sourceHandle ? sourceHandle==='pull' ? ':in' : ':out' : ''),
    target+(targetHandle ? targetHandle==='publish' ? ':out' : ':in' : '')
  ]
}

export function dependencyEndpoints(link:Connection, frames:Frames) {
  return endpoints(link,framePorts(link,frames))
}

export function contextDependencies(links:readonly Pick<Link,'source'|'target'|'kind'|'fixed'>[], frames:Frames) {
  const published=new Set<string>()
  const edges:[string,string][]=[]
  for (const link of links) {
    if (link.kind!=='context') continue
    // Only actual content has a revision to freeze. Disabled links still
    // reserve the output, so enabling them cannot change the chosen member.
    check(link.fixed===undefined || !frames.has(link.source),'history')
    const ports=framePorts(link,frames)
    if (ports.targetHandle==='publish') {
      check(!published.has(link.target),'duplicate')
      published.add(link.target)
    }
    edges.push(endpoints(link,ports))
  }
  return edges
}
