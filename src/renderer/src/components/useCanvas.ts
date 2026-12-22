import { useEffect, useMemo, useRef, useState } from 'react'
import type { Message, Point } from '../../../core/contracts'
import { refOf, type CardRevision, type Graph, type Link, type MaterialRef, type SynthesisInput } from '../../../core/graph'
import type { Workspace } from '../workspace'
import type { Selection } from './ContextPicker'
import { draftId, type Size } from './layout'

export type Panel = 'Cards' | 'Create' | 'Inspect' | 'Connect' | 'Synthesize' | 'Refresh'
type Mode = 'cut' | 'connect' | 'box'
export type Item = Message | CardRevision
type Draft = { ids: string[]; summaries: string[]; refs: MaterialRef[] }
type Cut = { before: Draft; after: Draft; scope: string; cursor: number; local: boolean; undone: boolean }
export type Cable = { source?: string; target?: string; old?: Link }
export function nameOf(item?: Item) {
  return !item ? 'Unavailable' : 'title' in item ? item.title + ' · v' + item.revision :
    '#' + item.ordinal + ' · ' + item.role + ' · ' + item.text.slice(0,62)
}
export function usable(item: Item) {
  return 'kind' in item ? !item.unavailable && !['frame','reviewer','agent','debate'].includes(item.kind) : !item.restricted && item.status === 'completed'
}

export function useCanvas(workspace: Workspace, scope: string, selection: Selection, show: () => void) {
  const { snapshot, editGraph, report } = workspace
  const chat = snapshot?.conversation.id ?? ''
  const graph = snapshot?.graph
  const [materialSets,setMaterialSets] = useState<Record<string,MaterialRef[]>>({})
  const refs = materialSets[scope] ?? []
  const change = (refs: MaterialRef[], key = scope) => setMaterialSets(prev => ({ ...prev, [key]:refs }))
  const [mode,setMode] = useState<Mode>()
  const [panel,setPanel] = useState<Panel>()
  const [inspect,setInspect] = useState<string>()
  const [picked,pick] = useState<string[]>([])
  const [cable,setCable] = useState<Cable>({})
  const [operation,setOperation] = useState<SynthesisInput['operation']>('Summarize into new node')
  const [notice,say] = useState('')
  const [point,setPoint] = useState<Point>()
  const viewpoint = useRef<(size: Size) => Point>(() => ({ x:0,y:0 }))
  const [jump,setJump] = useState<{ id:string }>()
  const [cuts,setCuts] = useState<Cut[]>([])
  const items = useMemo(() => new Map<string, Item>([...(snapshot?.messages ?? []), ...(graph?.materials ?? [])]
    .map(m => [m.id,m])), [snapshot?.messages,graph?.materials])
  useEffect(() => {
    setPanel(undefined); pick([]); setMode(undefined); setInspect(undefined); setCuts([]); say(''); setJump(undefined)
  },[chat])
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (document.querySelector('dialog[open]')) return
      if (e.key === 'Escape') { setMode(undefined); say(''); return }
      if (e.key.toLowerCase() === 'm' && (e.metaKey || e.ctrlKey) && e.shiftKey) {
        e.preventDefault()
        setPoint(undefined); setMode(undefined); setPanel('Create')
      }
    }
    window.addEventListener('keydown',key)
    return () => window.removeEventListener('keydown',key)
  },[])
  function box() {
    const size = { width:364, height:244 }
    return { ...(panel === 'Create' && point ? point : viewpoint.current(size)), ...size }
  }
  function close() { setPanel(undefined); setPoint(undefined) }
  function start(mode: Mode) { close(); setMode(mode); say(''); show() }
  function open(id: string) { setInspect(id); setPanel('Inspect') }
  function locate(id: string) { close(); show(); setJump({ id }) }
  function create(at?: Point) { setPoint(at); setPanel('Create') }
  function connect(link: Cable = {}) { setMode(undefined); setCable(link); setPanel('Connect') }
  function toggle(id: string) { pick(set => set.includes(id) ? set.filter(k => k !== id) : [...set,id]) }
  function synthesize(ids: string[], op: SynthesisInput['operation'] = 'Summarize into new node') {
    const list = [...new Set(ids)].filter(id => items.has(id) && usable(items.get(id)!))
    pick(list)
    say(list.length < ids.length ? (ids.length - list.length) + ' duplicate or ineligible items excluded.' : '')
    setOperation(op)
    setPanel('Synthesize')
  }
  function attach(item: Item, enabled: boolean, fixed?: number, instruction?: boolean) {
    if (!usable(item) || selection.disabled) return
    if ('kind' in item) {
      const next: MaterialRef = { ...refOf(item), ...(fixed ? { revision:fixed, fixed:true } : {}),
        ...(instruction && { instruction:true }) }
      const at = refs.findIndex(ref => ref.id === item.id)
      const list = refs.filter(ref => ref.id !== item.id)
      if (enabled) list.splice(at < 0 ? list.length : at,0,next)
      change(list)
    } else {
      if (item.id === selection.promptId || selection.pinned.has(item.id)) return
      const ids = new Set(selection.ids), summaries = new Set(selection.summaries)
      if (enabled) ids.add(item.id)
      else { ids.delete(item.id); summaries.delete(item.id) }
      selection.change(ids,summaries)
    }
  }
  function included(id: string) {
    return refs.some(ref => ref.id === id) || selection.ids.has(id) || id === selection.promptId
  }
  function draft(): Draft { return { ids:[...selection.ids], summaries:[...selection.summaries], refs } }
  function apply(next: Draft) {
    change(next.refs)
    selection.change(new Set(next.ids),new Set(next.summaries))
  }
  function editable(id: string) {
    if (!id.startsWith('context-')) return !!graph?.links.some(l => l.id === id)
    const key = id.slice(8)
    return !selection.disabled && included(key) && !selection.pinned.has(key) && key !== selection.promptId
  }
  async function cut(all: string[], skipped = 0) {
    const targets = [...new Set(all)].filter(editable)
    const remove = new Set(targets.filter(k => k.startsWith('context-')).map(id => id.slice(8)))
    const ids = targets.filter(k => !k.startsWith('context-'))
    const before = draft()
    const next = ids.length ? await editGraph({ op:'cut',ids }) : graph
    if (remove.size && next) {
      const after = { ids:before.ids.filter(id => !remove.has(id)), summaries:before.summaries.filter(id => !remove.has(id)),
        refs:before.refs.filter(r => !remove.has(r.id)) }
      apply(after)
      setCuts(old => [...old.filter(c => !c.undone && c.cursor <= next.cursor).slice(-49),
        { before,after,scope,cursor:next.cursor,local:!ids.length,undone:false }])
    }
    say('Cut ' + targets.length + ' · Skipped ' + (skipped + all.length - targets.length) + ' protected')
  }
  function matching(undo: boolean) {
    const list = undo ? cuts.slice().reverse() : cuts
    return list.find(c => c.undone !== undo && scope === c.scope && graph?.cursor === c.cursor - (!undo && !c.local ? 1 : 0) &&
      JSON.stringify(draft()) === JSON.stringify(undo ? c.after : c.before))
  }
  async function history(undo: boolean) {
    const step = matching(undo)
    if (!step?.local) await editGraph({ op:undo ? 'undo' : 'redo' })
    if (step) {
      apply(undo ? step.before : step.after)
      setCuts(cuts.map(c => c === step ? { ...c,undone:undo } : c))
    }
    say(undo ? 'Undone' : 'Redone')
  }
  function created(next: Graph) {
    workspace.applyGraph(chat,next)
    const id = next.activity[0]?.affected[0]
    if (id) { show(); open(id) }
  }
  function editEdge(id: string) {
    const old = graph?.links.find(l => l.id === id)
    if (old) connect({ old, source:old.source, target:old.target })
    else if (id.startsWith('context-')) connect({ source:id.slice(8),target:draftId })
  }
  return { graph, items, chat, inspect, open, close, box, create, locate, jump, viewpoint, start, panel, setPanel, mode, setMode,
    picked, pick, toggle, synthesize, operation, cable, connect, editEdge, attach, included, refs, change, notice, say, editable,
    undo:graph?.undo || !!matching(true), redo:graph?.redo || !!matching(false), history, cut, selection, created, editGraph, report }
}

export type Canvas = ReturnType<typeof useCanvas>
