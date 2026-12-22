import type { Point } from '../../../core/contracts'

type Line = { id:string; points:Point[] }

function cross(a:Point,b:Point,c:Point) {
  return (b.x-a.x)*(c.y-a.y) - (b.y-a.y)*(c.x-a.x)
}
function separated(a:number,b:number,c:number,d:number) {
  return Math.max(a,b) < Math.min(c,d) || Math.max(c,d) < Math.min(a,b)
}
export function crosses(a:Point,b:Point,c:Point,d:Point) {
  if (separated(a.x,b.x,c.x,d.x) || separated(a.y,b.y,c.y,d.y)) return false
  return cross(a,b,c)*cross(a,b,d) <= 0 && cross(c,d,a)*cross(c,d,b) <= 0
}

export function scan(lines:Line[], a:Point, b:Point, hits:Set<string>) {
  for (const line of lines) {
    if (hits.has(line.id)) continue
    for (let i = 1; i < line.points.length; i++) {
      if (crosses(a,b,line.points[i-1]!,line.points[i]!)) { hits.add(line.id); break }
    }
  }
}

// Sample the actual rendered curve once per stroke. Both the pointer and the
// edge are mapped to canvas coordinates, including zoom and viewport offset.
export function curves(root:Element, local:(point:Point) => Point) {
  const lines:Line[] = []
  for (const edge of root.querySelectorAll<SVGGElement>('.react-flow__edge[data-id]')) {
    const path = edge.querySelector<SVGPathElement>('path.react-flow__edge-path')
    const transform = path?.getScreenCTM()
    if (!path || !transform || !edge.dataset.id || getComputedStyle(edge).visibility !== 'visible') continue
    const length = path.getTotalLength()
    const samples = Math.min(512,Math.max(8,Math.ceil(length / 8)))
    const points:Point[] = []
    for (let i = 0; i <= samples; i++) points.push(local(path.getPointAtLength(i * length / samples).matrixTransform(transform)))
    lines.push({ id:edge.dataset.id,points })
  }
  return lines
}
