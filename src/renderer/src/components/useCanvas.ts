import { useEffect, useMemo, useRef, useState } from 'react'
import type { Message, Point } from '../../../core/contracts'
import { refOf, type CardRevision, type Graph, type Link, type MaterialRef, type SynthesisInput } from '../../../core/graph'
import type { Workspace } from '../workspace'
import { isPrompt, useDraftBoard, type LocalLink, type PromptDefaults } from './useDraftBoard'
import { issues } from '../../../core/contracts'
import { publicIssue } from '../../../core/errors'
import { draftId, type Size } from './layout'
import { checkFrameLink } from './frameRouting'
import { framePorts } from '../../../core/frameLinks'

export type Panel = 'Cards' | 'Inspect' | 'Connect' | 'Synthesize' | 'Refresh'
type Mode = 'cut' | 'connect' | 'box'
export type Item = Message | CardRevision
export type Wire = Link | LocalLink
export type Cable = { source?: string; target?: string; old?: Wire }
type WireChange = Partial<Pick<Link,'kind'|'enabled'|'order'|'fixed'>> & {instruction?:boolean}
export function nameOf(item?: Item) {
  return !item ? 'Unavailable' : 'title' in item ? item.title + ' · v' + item.revision :
    '#' + item.ordinal + ' · ' + item.role + ' · ' + item.text.slice(0,62)
}
export function usable(item: Item) {
  return 'kind' in item ? !item.unavailable && !['frame','reviewer','agent','debate'].includes(item.kind) : !item.restricted && item.status === 'completed'
}

// A fixed historical card is resolved by the same owner as Preview. Keep it
// only for the selected link and active draft inputs, never in the live graph.
function useMaterialVersions(chat:string,graph:Graph|undefined,wires:Wire[],frames:ReadonlyMap<string,readonly string[]>,edge?:string,inspected?:string) {
  const [loaded,setLoaded]=useState<{key:string;cards:CardRevision[]}>()
  const refs=new Map<string,MaterialRef>()
  for(const wire of wires) {
    if('order' in wire && edge!==wire.id && inspected!==wire.id && !(wire.enabled && frames.has(wire.target))) continue
    const revision='order' in wire ? wire.fixed : wire.ref?.fixed ? wire.ref.revision : undefined
    if(!revision || !graph?.cards[wire.source] || graph.cards[wire.source]!.revision===revision) continue
    refs.set(wire.source+'/'+revision,{id:wire.source,revision,fixed:true})
  }
  const key=refs.size?JSON.stringify([chat,graph?.revision,[...refs.keys()]]):''
  useEffect(()=>{
    if(!key) { setLoaded(undefined);return }
    let active=true
    void Promise.all([...refs.values()].map(async source=>{
      const result=await window.chatlas.revision({conversationId:chat,source})
      return result.ok ? [result.value] : []
    })).then(rows=>{if(active)setLoaded({key,cards:rows.flat()})},()=>{})
    return ()=>{active=false}
  },[key])
  const materials=graph?.materials
  return useMemo(()=>loaded?.key===key ? [...materials ?? [],...loaded.cards] : materials ?? [],[materials,key,loaded])
}

export function useCanvas(workspace:Workspace,scope:string,path:string[],question:string|null,defaults:PromptDefaults,show:()=>void) {
  const { snapshot, editGraph, report }=workspace
  const chat=snapshot?.conversation.id ?? ''
  const graph=snapshot?.graph
  const items = useMemo(() => new Map<string, Item>([...(snapshot?.messages ?? []), ...(graph?.materials ?? [])]
    .map(m => [m.id,m])), [snapshot?.messages,graph?.materials])
  const drafts=useDraftBoard(workspace,scope,path,question,defaults,reveal,items)
  const {main,frames,wires}=drafts
  const current=drafts.active===draftId?main:drafts.inputs(drafts.active)
  const {selection,refs,change}=current
  const [edge,selectEdge]=useState<string>()
  const [reviewOnly,review]=useState(false)
  const [destructive,confirmMerge]=useState<number>()
  const [mode,setMode] = useState<Mode>()
  const [panel,setPanel] = useState<Panel>()
  const [inspect,setInspect] = useState<string>()
  const [picked,pick] = useState<string[]>([])
  const [synthesisIds,setSynthesisIds] = useState<string[]>([])
  const [cable,setCable] = useState<Cable>({})
  const [operation,setOperation] = useState<SynthesisInput['operation']>('Summarize into new node')
  const [notice,say] = useState('')
  const viewpoint = useRef<(size: Size) => Point>(() => ({ x:0,y:0 }))
  const [jump,setJump] = useState<{ id:string;reveal?:boolean }>()
  const versions=useMaterialVersions(chat,graph,wires,frames,edge,panel==='Connect'?cable.old?.id:undefined)
  function endMode() { selectEdge(undefined);say('');setMode(undefined) }
  function clear() { pick(ids=>ids.length ? [] : ids);endMode() }
  useEffect(() => {
    setPanel(undefined);clear();setInspect(undefined);setJump(undefined);drafts.focus(draftId)
  },[chat,scope])
  // Sending a floating prompt consumes its card without changing the branch.
  useEffect(() => {
    pick(ids => {
      if (!ids.some(isPrompt)) return ids
      const visible = new Set(drafts.placements.map(p => p.id))
      const remaining = ids.filter(id => !isPrompt(id) || visible.has(id))
      return remaining.length === ids.length ? ids : remaining
    })
  }, [drafts.placements])
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (document.querySelector('dialog[open]')) return
      if (e.key === 'Escape') { clear(); return }
      if (e.key.toLowerCase() === 'm' && (e.metaKey || e.ctrlKey) && e.shiftKey) {
        e.preventDefault()
        create()
      }
      if (e.defaultPrevented || e.target instanceof Element && e.target.closest('input,textarea,select,[contenteditable=true]')) return
      if ((e.metaKey || e.ctrlKey) && ['z','y'].includes(e.key.toLowerCase())) {
        const back=e.key.toLowerCase()==='z' && !e.shiftKey
        if(back ? drafts.undo : drafts.redo) {
          e.preventDefault()
          void history(back).catch(failed)
        }
      }
    }
    window.addEventListener('keydown',key)
    return () => window.removeEventListener('keydown',key)
  })
  function failed(error:unknown) { say(issues[publicIssue(error)]) }
  function box() {
    const size = { width:364, height:244 }
    return { ...viewpoint.current(size), ...size }
  }
  function close() { setPanel(undefined) }
  function start(mode: Mode) { close(); selectEdge(undefined); setMode(mode); say(''); show() }
  function open(id: string) { setInspect(id); setPanel('Inspect') }
  function locate(id: string) {
    close(); show()
    const branch=drafts.sourceBranch(id)
    if (branch!==undefined && id!==drafts.primaryId) workspace.select(branch)
    setJump({ id:branch===undefined?id:draftId })
  }
  function create() {
    close();endMode()
    reveal(drafts.create(viewpoint.current({width:500,height:300}),[],null,'note'))
  }
  function connect(link: Cable = {}) { setMode(undefined); setCable(link); setPanel('Connect') }
  function toggle(id: string) { pick(set => set.includes(id) ? set.filter(k => k !== id) : [...set,id]) }
  function eligible(id:string) {
    const item=items.get(id)
    const p=drafts.promptSource(id)
    return item ? usable(item) : p?.kind==='chat' && !!p.text.trim()
  }
  function label(id:string) {
    if(id===draftId || id===drafts.primaryId) return 'Current draft'
    const branch=drafts.sourceBranch(id)
    if(branch!==undefined) {
      const parent=branch && items.get(branch)
      return parent && 'ordinal' in parent ? 'Draft from #'+parent.ordinal : 'Starting draft'
    }
    if(drafts.board.frames[id]) return 'Session frame '+(Object.keys(drafts.board.frames).indexOf(id)+1)
    const p=drafts.prompt(id)
    if(p && p.kind!=='chat') return 'New '+p.kind+' · '+(p.title.trim() || 'Untitled')
    return p ? 'Unsent prompt · '+(p.text.trim().slice(0,60) || 'Empty') : nameOf(items.get(id))
  }
  function synthesize(ids: string[], op: SynthesisInput['operation'] = 'Summarize into new node',remove=false) {
    const list=[...new Set(ids)].filter(eligible)
    // A branch or timeline can supply sources without selecting those cards.
    setSynthesisIds(list)
    review(!panel && picked.length>=2)
    confirmMerge(remove ? graph?.revision ?? 0:undefined)
    say(list.length < ids.length ? (ids.length - list.length) + ' empty, unavailable or ineligible items excluded.' : '')
    setOperation(op)
    setPanel('Synthesize')
  }
  function attach(item: Item, enabled: boolean, fixed?: number, instruction?: boolean) {
    if (!usable(item) || selection.disabled) return
    const route=current.via.get(item.id)
    if (!enabled && route) { void cut([route]).catch(failed);return }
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
  function follow(link:Wire) {
    const item=items.get(link.target)
    const parent=item && 'role' in item ? (item.role==='assistant'?item.id:item.parentId):null
    const inputs=drafts.resolve(link)
    if (!inputs.length) {say('Connect a source to the frame first.');return}
    newPrompt([link.target,...inputs.map(s=>s.ref ?? s.source)],parent)
  }
  function reveal(id:string) {show();setJump({id,reveal:true})}
  function newPrompt(from:(string|MaterialRef)[]=[],parent:string|null=null) {
    reveal(spawn(viewpoint.current({width:500,height:300}),from,parent))
  }
  function spawn(at:Point,from:(string|MaterialRef)[]=[],parent:string|null=null) {
    endMode();show()
    return drafts.create(at,from,parent)
  }
  function invalid(from:string,to:string,old?:Wire,kind:Wire['kind']=old?.kind ?? 'context'):string {
    if(workspace.working) return 'Wait for the current request to finish.'
    if(from===to) return 'A card cannot link to itself.'
    if([from,to].some(id=>id===draftId ? drafts.closed || drafts.primary.kind!=='chat' :
      isPrompt(id) && drafts.promptSource(id)?.kind!=='chat')) return 'Save the card or switch to Chatbox before connecting.'
    const source=items.get(from),target=items.get(to)
    if(!source && !drafts.promptSource(from) && !frames.has(from)) return 'Choose a valid source.'
    if(source && !usable(source) && !frames.has(from) && kind!=='reference') return 'This card cannot supply context.'
    if(to===draftId || drafts.prompt(to)) {
      if(kind==='reviewer') return 'A watch needs a reviewer.'
      const reason=drafts.valid(from,to,old)
      if(reason || kind==='reference' || !frames.size && from!==draftId && !isPrompt(from)) return reason
      return checkFrameLink({source:from,target:to},frames,drafts.dependencies,items,old)
    }
    if(!target && !frames.has(to) || target && 'role' in target && (target.status!=='completed'||target.restricted)) return 'Choose an available target.'
    if(!source && !frames.has(from) && !frames.has(to)) return 'An unsent prompt can only feed a draft or frame.'
    if(wires.some(l=>l.source===from && l.target===to && (l.kind===kind || !('order' in l)) && l.id!==old?.id)) return 'This link already exists.'
    if(kind==='reference') return ''
    if(kind==='reviewer') return source && 'role' in source && target && 'kind' in target && target.kind==='reviewer' ? '' : 'Choose a message and reviewer.'
    if(target && !usable(target) && !frames.has(to)) return 'This target cannot receive context.'
    return checkFrameLink({source:from,target:to},frames,drafts.dependencies,items,old)
  }
  async function wire(source:string,target:string,old?:Wire,patch?:WireChange) {
    const previous=old && 'order' in old ? old:undefined
    const local=old && !('order' in old) ? old:undefined
    const kind=patch?.kind ?? old?.kind ?? 'context'
    const reason=invalid(source,target,old,kind)
    if(reason) { say(reason);return false }
    const enabled=patch?.enabled ?? old?.enabled ?? true
    const fixed=patch && 'fixed' in patch ? patch.fixed : source===old?.source?
      previous?.fixed ?? (local?.ref?.fixed?local.ref.revision:undefined):undefined
    const {sourceHandle,targetHandle}=framePorts({source,target},frames)
    if(!items.has(target) || !items.has(source)) {
      if(kind==='reviewer') return false
      const card=items.get(source)
      const ref=card && 'kind' in card && !sourceHandle && (previous || fixed!==undefined && local?.target!==target || patch && 'fixed' in patch) ?
        {...refOf(card),...(fixed!==undefined && {fixed:true as const,revision:fixed}),
          ...(patch?.instruction && !targetHandle && card.kind==='instruction' && card.trusted && {instruction:true as const})}:undefined
      const next=previous && await editGraph({op:'cut',ids:[previous.id]})
      drafts.connect(source,target,local,{kind,enabled,...(ref && {ref})},next)
      say(!sourceHandle && !eligible(source) ? 'Pending input · Fill the linked prompt before sending.' :
        selection.pinned.has(source) ? 'Pinned · Detaching the wire keeps the pin.' : '')
    } else {
      const next=await editGraph({op:'wire',id:previous?.id,link:{source,target,kind,enabled,
        order:patch?.order ?? previous?.order ?? graph?.links.length ?? 0,
        ...(kind==='context' && fixed!==undefined && {fixed})}})
      if(local) drafts.cut(new Set([local.id]),next)
      const id=next.links.find(l=>l.source===source && l.target===target && l.kind===kind)?.id
      selectEdge(id)
      say(kind==='context'?'Use Follow-up to apply this input. Recorded answers stay unchanged.':'')
    }
    if (kind==='context' && enabled) {
      if (targetHandle==='in') say('Drag Pull input to a member to share this input.')
      else if (targetHandle==='publish') say('Output set. Drag Output to a node outside the frame.')
      else if (sourceHandle && !drafts.resolve({source,target}).length) say(sourceHandle==='pull' ?
        'Connect an outside source to Input.' : 'Connect a member to Set output.')
    }
    setMode(undefined)
    return true
  }
  function editable(id:string) {
    return !selection.disabled && wires.some(l=>l.id===id)
  }
  async function cut(all:string[],skipped=0) {
    const unique=[...new Set(all)]
    const hits=wires.filter(l=>unique.includes(l.id) && editable(l.id))
    const saved=hits.filter(l=>'order' in l).map(l=>l.id)
    const local=new Set(hits.filter(l=>!('order' in l)).map(l=>l.id))
    const next=saved.length?await editGraph({op:'cut',ids:saved}):undefined
    if(local.size) drafts.cut(local,next)
    selectEdge(undefined)
    const pinned=hits.some(l=>selection.pinned.has(l.source))
    say('Cut '+hits.length+' · Skipped '+(skipped+unique.length-hits.length)+' protected'+(pinned?' · Pinned input remains':''))
  }
  async function history(back:boolean) {
    await drafts.history(back)
    selectEdge(undefined);pick([]);say(back?'Undone':'Redone')
  }
  function toggleFrame(id:string) {
    const frame=graph?.cards[id]
    if(frame) void editGraph({op:'frame',id,members:frame.members ?? [],collapsed:!frame.collapsed}).catch(failed)
    else drafts.toggleFrame(id)
    pick([])
  }
  async function deleteNode(id:string) {
    try {
      const item=items.get(id)
      if(item && 'role' in item) await editGraph({op:'messageVisibility',id,hidden:true})
      else if(item) {
        const saved=await editGraph({op:'batch',action:'delete',ids:[id],confirmed:true})
        drafts.batch([id],'delete',saved)
      } else if(id===draftId || drafts.prompt(id) || drafts.board.frames[id]) drafts.discard(id)
      else return
      clear()
      say(frames.has(id) ? 'Frame removed. Its members stay on the canvas.' : item && 'role' in item ? 'Message removed from canvas' : 'Node deleted')
    } catch(error) {failed(error)}
  }
  function created(next: Graph) {
    workspace.applyGraph(chat,next)
    const id = next.activity[0]?.affected[0]
    if (id) {
      show()
      if(reviewOnly && panel==='Synthesize') {
        close();pick([]);say('Saved reviewed summary');reveal(id);review(false)
      } else open(id)
    }
  }
  function editEdge(id: string) {
    const old = wires.find(l => l.id === id)
    if (old) connect({ old, source:old.source, target:old.target })
    else if (id.startsWith('context-')) connect({ source:id.slice(8),target:draftId })
  }
  return { graph, items, chat, scope, inspect, open, close, box, create, locate, jump, viewpoint, start, panel, setPanel, mode, setMode,
    picked,pick,toggle,synthesize,synthesisIds,operation,cable,connect,editEdge,attach,included,refs,change,notice,say,editable,
    undo:drafts.undo,redo:drafts.redo,history,cut,selection,created,editGraph,report,deleteNode,
    drafts,main,frames,toggleFrame,spawn,newPrompt,reveal,wire,invalid,wires,versions,edge,selectEdge,clear,failed,eligible,label,follow,destructive,reviewOnly,workspace }
}

export type Canvas = ReturnType<typeof useCanvas>
