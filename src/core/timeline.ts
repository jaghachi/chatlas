import type { Message } from './contracts'
import type { Graph, Landmark } from './graph'

export type Moment = {
  id: string; time: number; day: string; order: number; role: string; title: string; body: string
  model?: string; label?: Landmark; author: string; modified?: number; branch: string; imported?: boolean
}
const pad = (n: number) => String(n).padStart(2,'0')
export function localDay(time: number) {
  if (!time) return ''
  const d = new Date(time)
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
}

export function chronology(messages: readonly Message[], graph?: Graph) {
  const entries: Moment[] = []
  const branches = new Map<string,string>()
  const first = new Set<string>()
  for (const m of messages) {
    const fork = !m.parentId || first.has(m.parentId)
    if (m.parentId) first.add(m.parentId)
    const branch = fork ? '#' + m.ordinal : branches.get(m.parentId!)!
    branches.set(m.id,branch)
    const time = m.unknownTime ? 0 : m.createdAt
    const author = m.role === 'user' ? 'You' : m.generation?.label ?? 'Assistant'
    entries.push({ id: m.id, time, day: localDay(time), order: m.ordinal, role: m.role, label: graph?.labels[m.id],
      author, title: '#' + m.ordinal + ' · ' + author, body: m.text, branch, model: m.generation?.model,
      imported: m.imported, modified: m.imported && m.updatedAt > m.createdAt ? m.updatedAt : undefined })
  }
  for (const card of graph?.materials ?? []) if (card.kind !== 'frame') entries.push({
    id: card.id, time: card.createdAt, day: localDay(card.createdAt), role: card.kind, title: card.title, author: card.author,
    body: card.body, model: card.route?.model, label: graph?.labels[card.id],
    order: messages.length + 1, branch: 'Materials', modified: card.revision > 1 ? card.updatedAt : undefined
  })
  return entries.sort((a,b) => (a.time || Infinity) - (b.time || Infinity) || a.order - b.order ||
    (a.id < b.id ? -1 : a.id === b.id ? 0 : 1))
}

export function ticks(entries: Moment[], max: number) {
  const limit = Math.max(1,Math.floor(max))
  if (entries.length<=limit) return entries.map(entry=>[entry])
  const starts = [0]
  for (let i=1;i<entries.length;i++) if (entries[i]!.day!==entries[i-1]!.day) starts.push(i)
  const groups: Moment[][] = []
  // Keep every local day separate when possible. If even one tick per day
  // cannot fit, group whole days and show the range on hover and focus.
  if (starts.length>limit) {
    for(let i=0;i<limit;i++) {
      const first=starts[Math.floor(starts.length*i/limit)]!
      const end=starts[Math.floor(starts.length*(i+1)/limit)] ?? entries.length
      groups.push(entries.slice(first,end))
    }
    return groups
  }
  for (const [i,first] of starts.entries()) {
    const n=(starts[i+1] ?? entries.length)-first
    const slots=limit-groups.length, daysLeft=starts.length-i-1
    const share=Math.max(1,Math.round(n*slots/(entries.length-first)))
    const count=Math.min(n,slots-daysLeft,share)
    for(let j=0;j<count;j++) groups.push(entries.slice(first+Math.floor(n*j/count),first+Math.floor(n*(j+1)/count)))
  }
  return groups
}

export const momentLabel = (m: Moment) => [m.title, m.role, m.model,
  m.time ? new Date(m.time).toLocaleString() : 'Time unknown', m.label, m.body.slice(0,120)].filter(Boolean).join(' · ')

export function tickLabel(group:Moment[]) {
  const first=group[0]!,last=group.at(-1)!
  if (group.length===1) return momentLabel(first)
  const range=first.day===last.day ? first.day || 'Unknown time' : first.day+' to '+(last.day || 'Unknown time')
  return group.length+' items · '+range
}

export function detailText(body: string, detail: number) {
  const limit = [64,180,520][detail]
  return limit && body.length > limit ? body.slice(0, limit).toWellFormed().trimEnd() + '…' : body
}
