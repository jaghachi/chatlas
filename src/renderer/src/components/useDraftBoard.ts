import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'
import type { CardSize, Message, Point, TurnRequest, Tuning, View } from '../../../core/contracts'
import { isOpen } from '../../../core/contracts'
import { refOf, type CardRevision, type CardView, type Geometry, type Graph, type GraphEdit, type Link, type MaterialRef,type PositionPatch } from '../../../core/graph'
import { frameRouting } from './frameRouting'
import type { Workspace } from '../workspace'
import { draftId } from './layout'
import type { Selection, SummaryChoice } from './ContextPicker'

export type NodeKind = 'chat' | 'document' | Extract<GraphEdit,{op:'create'}>['kind']
type Entry = { kind:NodeKind; title:string; text:string }
const emptyEntry:Entry={kind:'chat',title:'',text:''}
export type Prompt = Entry & {
  id:string; order:number; position:Point; size?:CardSize; targetId:string|null
  profileId:string; model:string; tuning:Tuning; binding?:string; archived?:boolean
  sending?:string
}
export type PromptDefaults = Pick<Prompt,'profileId'|'model'|'tuning'|'binding'>
export type Source = {
  id:string; source:string; ref?:MaterialRef; summary?:SummaryChoice; kind:'context'|'reference'; enabled:boolean
  routedSummaries?:ReadonlyMap<string,SummaryChoice>
  inherited?:boolean
}
export type LocalLink = Source & {target:string}
type Board = {
  prompts:Prompt[]; inputs:Record<string,Source[]>; frames:Record<string,CardView>
  primary:Record<string,Entry & {closed?:boolean}>
}
type Step = { before:Board; after:Board; cursor:number; saved:boolean; moved?:{before:PositionPatch;after:PositionPatch} }
type Session = {
  board:Board; undo:Step[]; redo:Step[]; revision?:number; redoThrough?:number
  scope?:string; promptOrder:number; mainThrough:number; sent:Map<string,string>
}
const emptySession=():Session=>({
  board:{prompts:[],inputs:{},frames:{},primary:{}},undo:[],redo:[],promptOrder:0,mainThrough:0,sent:new Map()
})
export const isPrompt=(key:string)=>key.startsWith('prompt-')
const current=(s:Source)=>s.enabled && s.kind==='context'
const makeInput=(source:string,target:string,ref?:MaterialRef):Source=>({
  id:target===draftId ? 'context-'+source : 'wire-'+crypto.randomUUID(),source,kind:'context',enabled:true,ref
})
const keyFor=(target:string,scope:string)=>target===draftId ? scope : target

// The canvas reuses one "draft" node for every branch. Store its connections
// under the UUID of the conversation root or reply so changing branches can't
// silently substitute another draft's text.
const branchPrompt=(scope:string)=>scope.endsWith('/continue') ? 'prompt-'+scope.split('/')[0] : undefined

function replaceSource(inputs:Board['inputs'],from:string,to?:string|null) {
  for (const [key,list] of Object.entries(inputs)) {
    if (!list.some(s=>s.source===from)) continue
    inputs[key]=to ? list.map(s=>s.source===from?{...s,source:to}:s) : list.filter(s=>s.source!==from)
  }
}

type Placement=Pick<Prompt,'id'|'position'|'size'>
// Only send structural changes through the tree layout. Editors read current
// prompt text, settings and inputs separately from the canvas context.
function usePlacements(prompts:Prompt[]) {
  const committed=useRef<Placement[]>([])
  const placements=useMemo(()=>{
    const visible=prompts.filter(p=>!p.sending && !p.archived)
    const prior=committed.current
    if(prior.length===visible.length && visible.every(({id,position,size},i)=>
      prior[i]!.id===id && prior[i]!.position===position && prior[i]!.size===size))return prior
    return visible.map(({id,position,size})=>({id,position,size}))
  },[prompts])
  useLayoutEffect(()=>{committed.current=placements},[placements])
  return placements
}

// Drafts, including uncommitted wires and movement, are owned by this window.
// No keystroke, drag sample or unsent prompt is stored in the graph or view.
export function useDraftBoard(w:Workspace,scope:string,path:string[],question:string|null,defaults:PromptDefaults,
                              recover:(id:string)=>void,items:ReadonlyMap<string,Message|CardRevision>) {
  const {snapshot,working}=w
  const chat=snapshot?.conversation.id ?? ''
  const view=snapshot?.view
  const sessions=useRef(new Map<string,Session>())
  const [,render]=useReducer((v:number)=>v+1,0)
  const [focused,focus]=useState(draftId)
  const [arrival,arrive]=useState('')
  if (!sessions.current.has(chat)) sessions.current.set(chat,emptySession())
  const session=sessions.current.get(chat)!
  const {board}=session
  const primary=board.primary[scope] ?? emptyEntry
  const primaryId=branchPrompt(scope)
  const sourceKey=(id:string)=>id===draftId && primaryId ? primaryId : id
  const closed=!!board.primary[scope]?.closed
  const placements=usePlacements(board.prompts)
  // Branch navigation supersedes existing prompts, even across undo/redo.
  // Merely focusing an editor never changes this order.
  function activateBranch() {
    focus(draftId)
    arrive('')
    if(session.board.primary[scope]?.closed) {
      const data=session.board
      write({...data,primary:{...data.primary,[scope]:emptyEntry}})
    }
    if (session.mainThrough === session.promptOrder) return
    session.mainThrough=session.promptOrder
    render()
  }
  useLayoutEffect(()=>{
    if (session.scope!==scope && !question) activateBranch()
    session.scope=scope
  },[session,scope,question])
  const newest=board.prompts.findLast(p=>!p.archived && p.kind==='chat')
  const inputId=newest && !newest.sending && (closed || newest.order>session.mainThrough) ? newest.id : draftId
  const graph=snapshot?.graph
  const frames=useMemo(()=>{
    const result=new Map<string,readonly string[]>()
    for (const card of graph?.materials ?? []) if (card.kind==='frame') result.set(card.id,graph!.cards[card.id]!.members ?? [])
    for (const [id,frame] of Object.entries(board.frames)) result.set(id,frame.members ?? [])
    return result
  },[graph,board.frames])
  const owners=useMemo(()=>{
    const result=new Map<string,string>()
    for (const [id,members] of frames) for (const key of members) result.set(key,id)
    return result
  },[frames])
  // Wires touching drafts and session frames stay in this window. The main
  // composer has one private input list per branch and editing mode.
  const {links,wires,dependencies}=useMemo(()=>{
    const links:LocalLink[]=[],otherBranches:LocalLink[]=[]
    for (const [key,list] of Object.entries(board.inputs)) {
      // A branch can still participate in a cycle while its editor is hidden.
      const hidden=key.includes('/') && key!==scope
      const target=hidden ? branchPrompt(key) : key===scope ? draftId : key
      if (!target) continue
      const destination=hidden ? otherBranches : links
      for (const s of list) if (!s.inherited)
        destination.push({...s,source:s.source===primaryId?draftId:s.source,target})
    }
    const wires=[...graph?.links ?? [],...links]
    return {links,wires,dependencies:otherBranches.length?[...wires,...otherBranches]:wires}
  },[board.inputs,scope,primaryId,graph?.links])
  const resolve=useMemo(()=>frameRouting(frames,wires,items),[frames,wires,items])
  const cursor=graph?.cursor ?? 0
  // A saved edit and an in-memory edit both begin a new history branch.
  // Never write an empty graph edit just to discard a superseded redo.
  useLayoutEffect(()=>{
    if(!graph || graph.revision===session.revision) return
    const action=graph.activity[0]?.action
    if(session.revision!==undefined && action!=='undo' && action!=='redo') {
      const changed=session.redo.length || session.redoThrough!==undefined
      session.redo=[]
      session.redoThrough=undefined
      if(changed)render()
    }
    session.revision=graph.revision
  },[session,graph])
  const active=board.prompts.some(p=>p.id===focused && p.kind==='chat' && !p.archived && !p.sending) ? focused : draftId
  const pinned=new Set(view?.pinned)
  // A long unedited branch needs just its IDs. Expand to editable source
  // records on the first actual change, never for every streaming delta.
  const inherited=()=>path.map(source=>({...makeInput(source,draftId),inherited:true}))
  const sources=(target:string,data=board):Source[]=>data.inputs[keyFor(target,scope)] ?? (target===draftId ? inherited() : [])
  const promptIndex=useMemo(()=>new Map(board.prompts.map(p=>[p.id,p])),[board.prompts])
  const prompt=(id:string)=>promptIndex.get(id)
  function sourceBranch(id:string) {
    if(!isPrompt(id) || promptIndex.has(id)) return undefined
    const key=id.slice('prompt-'.length)
    return key===chat ? null : items.has(key) ? key : undefined
  }
  function promptSource(id:string):Entry|undefined {
    if(id===draftId || id===primaryId) return primaryId && !closed ? primary : undefined
    const branch=sourceBranch(id)
    if(branch===undefined) return prompt(id)
    return board.primary[(branch ?? chat)+'/continue'] ?? emptyEntry
  }
  const unavailable=(id:string)=>{
    const message=items.get(id)
    return !message || !('role' in message) || message.status!=='completed' || !!message.restricted
  }

  function write(next:Board,record=true,saved?:Graph,moved?:Step['moved']) {
    if(record) {
      session.undo.push({before:session.board,after:next,cursor:saved?.cursor ?? cursor,saved:!!saved,moved})
      session.undo=session.undo.slice(-50)
      session.redo=[]
      session.redoThrough=!saved && graph?.redo ? cursor : undefined
    }
    session.board=next
    render()
  }
  function step(back:boolean) {
    const last=(back?session.undo:session.redo).at(-1)
    return last && cursor===last.cursor-(!back && last.saved ? 1:0) ? last : undefined
  }
  const redo=!!step(false) || (!!graph?.redo && cursor<(session.redoThrough ?? Infinity))
  async function history(back:boolean) {
    if(!back && !redo)return
    const item=step(back)
    const positions=back?item?.moved?.before:item?.moved?.after
    if (!item || item.saved) await w.editGraph({op:back?'undo':'redo'},positions)
    else if(positions) await w.moveMessages(positions)
    if (item) {
      const from=back?session.undo:session.redo,to=back?session.redo:session.undo
      from.pop()
      // Keep edits made since the structural step. Text editors own text undo.
      const live=new Map(session.board.prompts.map(p=>[p.id,p]))
      const restore=(state:Board)=>{
        const primary={...session.board.primary}
        for(const key of Object.keys({...item.before.primary,...item.after.primary})) {
          if(item.before.primary[key]===item.after.primary[key]) continue
          const entry=state.primary[key]
          if(!!entry?.closed===!!primary[key]?.closed) continue
          if(entry) primary[key]=entry
          else delete primary[key]
        }
        return {...state,primary,prompts:state.prompts.map(p=>{
          const now=live.get(p.id)
          return now ? {...now,position:p.position,size:p.size,archived:p.archived}:p
        })}
      }
      const before=restore(item.before),after=restore(item.after)
      to.push({...item,before,after})
      write(back?before:after,false)
    }
  }
  function withInputs(data:Board,target:string,list:Source[]) {
    return {...data,inputs:{...data.inputs,[keyFor(target,scope)]:list}}
  }
  function update(id:string,patch:Partial<Prompt>,record=false) {
    const data=session.board
    write({...data,prompts:data.prompts.map(p=>p.id===id?{...p,...patch}:p)},record)
  }
  function changeEntry(id:string,patch:Partial<Entry>) {
    if(id!==draftId) return update(id,patch)
    const data=session.board
    const entry={...emptyEntry,...data.primary[scope],...patch,closed:false}
    write({...data,primary:{...data.primary,[scope]:entry}},false)
  }
  function move(patch:Partial<View>,saved?:Graph,moved?:Step['moved']) {
    const data=session.board
    let frames=data.frames
    for (const [id,view] of Object.entries(data.frames)) if (patch.positions?.[id]) {
      if (frames===data.frames) frames={...frames}
      frames[id]={...view,box:{...view.box,...patch.positions[id],...patch.sizes?.[id]}}
    }
    write({...data,frames,prompts:data.prompts.map(p=>patch.positions?.[p.id]?
      {...p,position:patch.positions[p.id]!,size:patch.sizes?.[p.id]?{...p.size,...patch.sizes[p.id]}:p.size}:p)},true,saved,moved)
  }
  function group(members:string[],box:Geometry) {
    const id='frame-'+crypto.randomUUID()
    const data=session.board
    write({...data,frames:{...data.frames,[id]:{revision:1,members,box}}})
    return id
  }
  function toggleFrame(id:string) {
    const data=session.board,frame=data.frames[id]!
    write({...data,frames:{...data.frames,[id]:{...frame,collapsed:!frame.collapsed}}})
  }
  function inputs(target:string) {
    const chosenInputs=board.inputs[keyFor(target,scope)]
    const implicit=target===draftId && !chosenInputs
    const physical=chosenInputs?.filter(current) ?? []
    const routes=new Map<string,Source[]>()
    const via=new Map<string,string>()
    const direct=new Set(physical.map(s=>s.source))
    const on=physical.flatMap(s=>{
      if (!frames.has(s.source)) return [s]
      const resolved=resolve({source:s.source,target}).map(input=>({
        ...input,source:sourceKey(input.source),summary:s.routedSummaries?.get(input.source)
      }))
      routes.set(s.id,resolved)
      return resolved.filter(input=>{
        if (direct.has(input.source) || via.has(input.source)) return false
        via.set(input.source,s.id)
        return true
      })
    })
    const refs=on.flatMap(s=>s.ref?[s.ref]:[])
    const promptId=target===draftId?question:null
    const messages=on.filter(s=>!s.ref && !isPrompt(s.source) && s.source!==promptId)
    const summaries=new Set<string>(),fullText=new Set<string>()
    for (const s of messages) if(!pinned.has(s.source)) {
      if(s.summary==='summary') summaries.add(s.source)
      if(s.summary==='full') fullText.add(s.source)
    }
    const ids=new Set(implicit?path:messages.map(s=>s.source))
    for (const id of pinned) if (id!==promptId) ids.add(id)
    // A straight conversation can have identical IDs for Current path and
    // Whole tree. Only the former inherits its choices from the draft.
    const currentPath=implicit || (messages.every(s=>s.inherited && !s.summary) &&
      (target!==draftId || path.every(id=>ids.has(id))))
    const selection:Selection={
      ids,summaries,fullText,currentPath,pinned,promptId,disabled:working,auto:view?.autoSummary!==false,summaryMode:view?.summaryMode ?? 'extract',
      setAuto:autoSummary=>{ if(view) w.saveView(chat,{...view,autoSummary}) },
      setSummaryMode:summaryMode=>{ if(view) w.saveView(chat,{...view,summaryMode}) },
      pin:key=>{
        const next=new Set(pinned)
        if(next.has(key)) next.delete(key)
        else next.add(key)
        if(view) w.saveView(chat,{...view,pinned:[...next]})
      },
      change:(chosen,short,full=fullText)=>{
        const data=session.board
        const list=sources(target,data)
        const choice=(id:string):SummaryChoice=>short?.has(id)?'summary':full.has(id)?'full':'auto'
        const rest=list.filter(s=>routes.has(s.id) ?
          !routes.get(s.id)!.some(r=>!r.ref && !isPrompt(r.source) && !chosen?.has(r.source)) :
          s.ref || isPrompt(s.source) || !current(s)).map(s=>{
            // A frame can supply several messages through a single wire.
            // Keep overrides local to this draft and leave the wire intact.
            const routed=routes.get(s.id)
            if(!routed) return s
            const routedSummaries=new Map<string,SummaryChoice>()
            for(const {source} of routed) if(via.get(source)===s.id && chosen?.has(source))
              routedSummaries.set(source,choice(source))
            return {...s,routedSummaries}
          })
        const previous=new Map(list.map(s=>[s.source,s]))
        const next=chosen ? [...chosen].flatMap(id=>{
          const prev=previous.get(id)
          if(via.has(id) || id===promptId || (pinned.has(id) && (!prev || !current(prev)))) return []
          return [{...prev ?? makeInput(id,target),kind:'context' as const,enabled:true,summary:choice(id)}]
        }) : target===draftId ? inherited() : []
        const byId=new Map([...rest,...next].map(s=>[s.source,s]))
        const ordered=list.flatMap(s=>{
          const kept=byId.get(s.source)
          byId.delete(s.source)
          return kept?[kept]:[]
        })
        write(withInputs(data,target,[...ordered,...byId.values()]))
      }
    }
    const pending=on.filter(s=>isPrompt(s.source))
    const draftSources=pending.map(s=>{
      const p=promptSource(s.source)
      return {id:s.source,text:p?.kind==='chat'?p.text:''}
    })
    const unresolved=[...routes.values()].some(r=>!r.length) || draftSources.some(s=>!s.text.trim()) || refs.some(ref=>{
      const card=snapshot?.graph?.materials.find(m=>m.id===ref.id)
      return !card || card.unavailable || (!ref.fixed && ref.revision!==card.revision)
    }) || (implicit ? path.some(unavailable) : messages.some(s=>unavailable(s.source)))
    function context(exclude:string|null=promptId) {
      // The owner already resolves the default branch and pins. Do not
      // materialize another copy of the path when there are no manual inputs.
      if(implicit)return {}
      const contextIds=messages.map(s=>s.source).filter(k=>k!==exclude)
      const summaryIds=[...summaries].filter(k=>k!==exclude)
      const fullTextIds=[...fullText].filter(k=>k!==exclude)
      const sourceOrder=on.map(s=>s.source).filter(k=>k!==exclude)
      return {
        ...(refs.length && {materials:refs}),...(draftSources.length && {draftSources}),
        ...(chosenInputs && {contextIds}),
        ...(summaryIds.length && {summaryIds}),
        ...(fullTextIds.length && {fullTextIds}),
        ...((target!==draftId || draftSources.length || on.some(s=>!s.inherited)) && sourceOrder.length && {sourceOrder})
      } satisfies Partial<TurnRequest>
    }
    function change(next:MaterialRef[],key=keyFor(target,scope)) {
      if (key===keyFor(target,scope)) next=next.filter(r=>!via.has(r.id))
      // Transfer workflows can prepare the next conversation before opening it.
      const owner=key.endsWith('/continue')?key.split('/')[0]!:chat
      const destination=key!==keyFor(target,scope) && owner!==chat && !snapshot?.messages.some(m=>m.id===owner) ? owner : chat
      if (!sessions.current.has(destination)) sessions.current.set(destination,emptySession())
      const bucket=sessions.current.get(destination)!
      const data=bucket.board
      const old=data.inputs[key] ?? (key===scope ? inherited():[])
      // Reorder only the active material slots. Unrelated checks must preserve
      // navigational/disabled links and mixed message and prompt positions.
      const byId=new Map(old.map(s=>[s.source,s]))
      const selected=new Set(next.map(r=>r.id))
      const additions=next.map(ref=>({...byId.get(ref.id) ?? makeInput(ref.id,target),ref,enabled:true,kind:'context' as const}))
      let slot=0
      const list:Source[]=[]
      for(const s of old) {
        if(!s.ref || (!current(s) && !selected.has(s.source))) list.push(s)
        else if(selected.has(s.source)) list.push(additions[slot++]!)
      }
      list.push(...additions.slice(slot))
      const combined={...data,inputs:{...data.inputs,[key]:list}}
      if(bucket===session) write(combined)
      else bucket.board=combined
    }
    return {selection,refs,change,context,unresolved,pending,via,routes}
  }
  function source(id:string,target:string) {
    const card=snapshot?.graph?.materials.find(m=>m.id===id)
    return makeInput(sourceKey(id),target,card && card.kind!=='frame'?refOf(card):undefined)
  }
  function create(position:Point,from:(string|MaterialRef)[]=[],targetId:string|null=null,kind:NodeKind='chat') {
    const id='prompt-'+crypto.randomUUID()
    const card:Prompt={id,order:++session.promptOrder,position,...emptyEntry,kind,targetId,...defaults}
    const data=session.board
    const inputs=new Map<string,Source>()
    for (const value of from) {
      const entry=typeof value==='string' ? source(value,id) : makeInput(value.id,id,value)
      inputs.set(entry.source,entry)
    }
    write(withInputs({...data,prompts:[...data.prompts,card]},id,[...inputs.values()]))
    focus(id)
    arrive(id)
    return id
  }
  function unlink(data:Board,keys:Set<string>) {
    const inputs={...data.inputs}
    for (const [key,list] of Object.entries(data.inputs)) {
      if (key.includes('/') && key!==scope) continue
      const next=list.filter(s=>!keys.has(s.id))
      if(next.length!==list.length) inputs[key]=next
    }
    return {...data,inputs}
  }
  function connect(from:string,to:string,old?:LocalLink,patch?:Partial<Source>,saved?:Graph) {
    let data=session.board
    if(old) data=unlink(data,new Set([old.id]))
    const list=[...sources(to,data)]
    const entry=source(from,to)
    const next={...entry,...(old && {id:old.id,kind:old.kind,enabled:old.enabled}),
      ...(old?.source===from && old.target===to && {ref:old.ref,summary:old.summary,routedSummaries:old.routedSummaries}),...patch}
    const existing=list.findIndex(s=>s.source===entry.source)
    if(existing>=0) list.splice(existing,1,next)
    else if(old?.target===to) list.splice(sources(to,session.board).findIndex(s=>s.id===old.id),0,next)
    else list.push(next)
    write(withInputs(data,to,list),true,saved)
    if(to===draftId || isPrompt(to)) focus(to)
  }
  function cut(ids:Set<string>,saved?:Graph) { write(unlink(session.board,ids),true,saved) }
  function reset(key=scope,consume=false,answerId?:string) {
    const inputs={...session.board.inputs}
    const primary={...session.board.primary}
    delete inputs[key]
    if(consume) {
      delete primary[key]
      const source=branchPrompt(key)
      if(source && answerId && Object.values(inputs).some(list=>list.some(s=>s.source===source)))
        session.sent.set(source,answerId)
    }
    session.undo=[];session.redo=[]
    write({...session.board,inputs,primary},false)
  }
  // A send may finish while another chat is open. Rebind outgoing wires to
  // the saved user message as soon as this chat's snapshot includes the reply.
  useLayoutEffect(()=>{
    if (!session.sent.size) return
    const inputs={...session.board.inputs}
    let changed=false
    for (const [source,id] of session.sent) {
      const answer=items.get(id)
      if (!answer || !('parentId' in answer) || !answer.parentId) continue
      replaceSource(inputs,source,answer.parentId)
      session.sent.delete(source)
      changed=true
    }
    if(changed) write({...session.board,inputs},false)
  },[session,items,board.inputs])
  // Only the initiating prompt is consumed. A failed or interrupted attempt
  // leaves the editor available alongside its immutable attempt record.
  function started(id:string,answer:string) {
    session.undo=[];session.redo=[]
    update(id,{sending:answer})
  }
  useEffect(()=>{
    if (!session.board.prompts.some(p=>p.sending)) return
    let data=session.board
    for (const p of data.prompts) {
      if (!p.sending) continue
      const answer=snapshot?.messages.find(m=>m.id===p.sending)
      if (!answer || snapshot?.live?.saveFailed) continue
      // A streaming attempt already has two real nodes. Include them in
      // layout and collapse immediately, keeping the editor until success.
      const owner=Object.keys(data.frames).find(key=>data.frames[key]!.members?.includes(p.id))
      if (owner) {
        const frame=data.frames[owner]!
        if (!frame.members!.includes(answer.id)) {
          const members=[...frame.members!,answer.parentId!,answer.id]
          data={...data,frames:{...data.frames,[owner]:{...frame,members}}}
        }
      }
      if (isOpen(answer.status)) continue
      if (answer.status!=='completed') {
        // The attempt remains at the send location. Put the recoverable
        // editor beside it and reveal it unless another editor owns focus.
        const x=p.position.x+(p.size?.width ?? 500)+42
        data={...data,prompts:data.prompts.map(q=>q.id===p.id?{...p,sending:undefined,position:{...p.position,x}}:q)}
        if(p.order>session.mainThrough && newest?.id===p.id &&
          !document.querySelector('dialog[open]') && !document.activeElement?.matches('input,textarea,[contenteditable=true]') &&
          (focused===p.id || focused===draftId)) {
          focus(p.id);arrive(p.id);recover(p.id)
        }
      } else {
        // Completing a send must neither resurrect an older prompt nor take
        // Input away from a newer prompt created while this one was streaming.
        session.mainThrough=Math.max(session.mainThrough,p.order)
        const inputs={...data.inputs}
        delete inputs[p.id]
        const frames={...data.frames}
        if (owner) {
          const frame=frames[owner]!
          frames[owner]={...frame,members:frame.members!.filter(id=>id!==p.id)}
        }
        for (const [key,list] of Object.entries(inputs)) inputs[key]=list.map(s=>s.source===p.id?
          {...s,source:key===owner?answer.id:answer.parentId!}:s)
        data={...data,frames,inputs,prompts:data.prompts.filter(q=>q.id!==p.id)}
      }
    }
    if(data!==session.board) {
      session.undo=[];session.redo=[]
      write(data,false)
    }
  },[snapshot?.messages,board.prompts,snapshot?.live?.saveFailed])
  function batch(ids:string[],action:'archive'|'restore'|'delete'|'duplicate',saved?:Graph,replacement?:string) {
    const data=session.board
    const keys=new Set(ids)
    const inputs={...data.inputs}
    const copies:Prompt[]=[]
    const prompts=data.prompts.flatMap(p=>{
      if(!keys.has(p.id)) return [p]
      if(action==='delete') { delete inputs[p.id];return [] }
      if(action==='duplicate') {
        const id='prompt-'+crypto.randomUUID()
        // An unframed copy cannot keep an internal pull wire. Reinterpreting
        // it as an output would attach different content without a new choice.
        inputs[id]=sources(p.id,data).filter(s=>!frames.get(s.source)?.includes(p.id))
          .map(s=>({...s,id:'wire-'+crypto.randomUUID()}))
        copies.push({...p,id,order:++session.promptOrder,position:{x:p.position.x+46,y:p.position.y+46}})
        return [p]
      }
      return [{...p,archived:action==='archive'}]
    })
    let localFrames=data.frames
    if (action==='delete') {
      localFrames={...localFrames}
      for (const [id,frame] of Object.entries(localFrames)) {
        if (keys.has(id)) delete localFrames[id]
        else if (frame.members?.some(key=>keys.has(key))) {
          localFrames[id]={...frame,members:frame.members.flatMap(key=>!keys.has(key)?[key]:replacement?[replacement]:[])}
        }
      }
      for (const [key,list] of Object.entries(inputs)) {
        if (keys.has(key)) delete inputs[key]
        else inputs[key]=list.filter(s=>!keys.has(s.source))
      }
    }
    // Placements stay in creation order, including copies of older prompts.
    write({...data,inputs,frames:localFrames,prompts:prompts.concat(copies)},true,saved)
  }
  // Pair saving the card with consuming its temporary editor. Undo recovers
  // the unsent text, geometry and local links in the same step.
  function discard(id:string,saved?:Graph) {
    if(id!==draftId) return batch([id],'delete',saved,saved?.activity[0]?.affected[0])
    const data=session.board
    const inputs={...data.inputs}
    delete inputs[scope]
    if(primaryId) replaceSource(inputs,primaryId)
    write({...data,inputs,primary:{...data.primary,[scope]:{...emptyEntry,closed:true}}},true,saved)
  }
  // An empty editor may feed a different branch or an archived draft whose
  // wires aren't currently drawn. Confirm before detaching those inputs too.
  const linked=useMemo(()=>{
    const ids=new Set<string>()
    for(const [target,list] of Object.entries(board.inputs)) {
      for(const source of list) if(!source.inherited) {
        ids.add(source.source===primaryId?draftId:source.source)
        ids.add(target===scope?draftId:target)
      }
    }
    return ids
  },[board.inputs,scope,primaryId])
  function valid(source:string,target:string,old?:LocalLink|Link) {
    if (source===target) return 'A card cannot link to itself.'
    if(board.inputs[keyFor(target,scope)]?.some(s=>s.source===sourceKey(source) && !s.inherited && s.id!==old?.id)) return 'This input is already connected.'
    if (target===draftId && source===question) return 'That prompt is already sent last.'
    return ''
  }
  const main=useMemo(()=>inputs(draftId),[session,scope,board.inputs,board.prompts,board.primary,view,question,working,graph,items,path,w.saveView,resolve])
  return {active,focus,arrival,arrive,board,placements,inputId,activateBranch,main,primary,primaryId,promptSource,sourceBranch,closed,changeEntry,discard,inputs,create,update,prompt,move,links,linked,valid,connect,cut,reset,started,batch,
    frames,owners,group,toggleFrame,wires,dependencies,resolve,history,undo:!!step(true) || !!graph?.undo,redo}
}
