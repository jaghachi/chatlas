import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'
import type { CardSize, Message, Point, TurnRequest, Tuning, View } from '../../../core/contracts'
import { isOpen } from '../../../core/contracts'
import { refOf, type CardRevision, type Graph, type GraphEdit, type Link, type MaterialRef,type PositionPatch } from '../../../core/graph'
import type { Workspace } from '../workspace'
import { draftId } from './layout'
import type { Selection } from './ContextPicker'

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
  id:string; source:string; ref?:MaterialRef; summary?:boolean; kind:'context'|'reference'; enabled:boolean
  inherited?:boolean
}
export type LocalLink = Source & {target:string}
type Board = {
  prompts:Prompt[]; inputs:Record<string,Source[]>; groups:string[][]
  primary:Record<string,Entry & {closed?:boolean}>
}
type Step = { before:Board; after:Board; cursor:number; saved:boolean; moved?:{before:PositionPatch;after:PositionPatch} }
type Session = {
  board:Board; undo:Step[]; redo:Step[]; revision?:number; redoThrough?:number
  scope?:string; promptOrder:number; mainThrough:number
}
const emptySession=():Session=>({
  board:{prompts:[],inputs:{},groups:[],primary:{}},undo:[],redo:[],promptOrder:0,mainThrough:0
})
export const isPrompt=(key:string)=>key.startsWith('prompt-')
const current=(s:Source)=>s.enabled && s.kind==='context'
const makeInput=(source:string,target:string,ref?:MaterialRef):Source=>({
  id:target===draftId ? 'context-'+source : 'wire-'+crypto.randomUUID(),source,kind:'context',enabled:true,ref
})
const keyFor=(target:string,scope:string)=>target===draftId ? scope : target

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
    write({...data,prompts:data.prompts.map(p=>patch.positions?.[p.id]?
      {...p,position:patch.positions[p.id]!,size:patch.sizes?.[p.id]?{...p.size,...patch.sizes[p.id]}:p.size}:p)},true,saved,moved)
  }
  function inputs(target:string) {
    const chosenInputs=board.inputs[keyFor(target,scope)]
    const implicit=target===draftId && !chosenInputs
    const on=chosenInputs?.filter(current) ?? []
    const refs=on.flatMap(s=>s.ref?[s.ref]:[])
    const promptId=target===draftId?question:null
    const messages=on.filter(s=>!s.ref && !isPrompt(s.source) && s.source!==promptId)
    const summaries=new Set(messages.filter(s=>s.summary && !pinned.has(s.source)).map(s=>s.source))
    const ids=new Set(implicit?path:messages.map(s=>s.source))
    for (const id of pinned) if (id!==promptId) ids.add(id)
    const selection:Selection={
      ids,summaries,pinned,promptId,disabled:working,auto:view?.autoSummary!==false,summaryMode:view?.summaryMode ?? 'extract',
      setAuto:autoSummary=>{ if(view) w.saveView(chat,{...view,autoSummary}) },
      setSummaryMode:summaryMode=>{ if(view) w.saveView(chat,{...view,summaryMode}) },
      pin:key=>{
        const next=new Set(pinned)
        if(next.has(key)) next.delete(key)
        else next.add(key)
        if(view) w.saveView(chat,{...view,pinned:[...next]})
      },
      change:(chosen,short)=>{
        const data=session.board
        const list=sources(target,data)
        const rest=list.filter(s=>s.ref || isPrompt(s.source) || !current(s))
        const previous=new Map(list.map(s=>[s.source,s]))
        const next=chosen ? [...chosen].flatMap(id=>{
          const prev=previous.get(id)
          if(id===promptId || (pinned.has(id) && (!prev || !current(prev)))) return []
          return [{...prev ?? makeInput(id,target),kind:'context' as const,enabled:true,summary:!!short?.has(id)}]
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
      const p=prompt(s.source)
      return {id:s.source,text:p?.kind==='chat'?p.text:''}
    })
    const unresolved=draftSources.some(s=>!s.text.trim()) || refs.some(ref=>{
      const card=snapshot?.graph?.materials.find(m=>m.id===ref.id)
      return !card || card.unavailable || (!ref.fixed && ref.revision!==card.revision)
    }) || (implicit ? path.some(unavailable) : messages.some(s=>unavailable(s.source)))
    function context(exclude:string|null=promptId) {
      // The owner already resolves the default branch and pins. Do not
      // materialize another copy of the path when there are no manual inputs.
      if(implicit)return {}
      const contextIds=messages.map(s=>s.source).filter(k=>k!==exclude)
      const summaryIds=[...summaries].filter(k=>k!==exclude)
      const sourceOrder=on.map(s=>s.source).filter(k=>k!==exclude)
      return {
        ...(refs.length && {materials:refs}),...(draftSources.length && {draftSources}),
        ...(chosenInputs && {contextIds}),
        ...(summaryIds.length && {summaryIds}),
        ...((target!==draftId || draftSources.length || on.some(s=>!s.inherited)) && sourceOrder.length && {sourceOrder})
      } satisfies Partial<TurnRequest>
    }
    function change(next:MaterialRef[],key=keyFor(target,scope)) {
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
    return {selection,refs,change,context,unresolved,pending}
  }
  function source(id:string,target:string) {
    const card=snapshot?.graph?.materials.find(m=>m.id===id)
    return makeInput(id,target,card?refOf(card):undefined)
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
    for (const target of [draftId,...data.prompts.map(p=>p.id)]) {
      const list=sources(target,data)
      const next=list.filter(s=>!keys.has(s.id))
      if(next.length!==list.length) inputs[keyFor(target,scope)]=next
    }
    return {...data,inputs}
  }
  function connect(from:string,to:string,old?:LocalLink,patch?:Partial<Source>,saved?:Graph) {
    let data=session.board
    if(old) data=unlink(data,new Set([old.id]))
    const list=[...sources(to,data)]
    const entry=source(from,to)
    const next={...entry,...(old && {id:old.id,kind:old.kind,enabled:old.enabled}),
      ...(old?.source===from && {ref:old.ref,summary:old.summary}),...patch}
    const existing=list.findIndex(s=>s.source===from)
    if(existing>=0) list.splice(existing,1,next)
    else if(old?.target===to) list.splice(sources(to,session.board).findIndex(s=>s.id===old.id),0,next)
    else list.push(next)
    write(withInputs(data,to,list),true,saved)
    focus(to)
  }
  function cut(ids:Set<string>,saved?:Graph) { write(unlink(session.board,ids),true,saved) }
  function reset(key=scope,consume=false) {
    const inputs={...session.board.inputs}
    const primary={...session.board.primary}
    delete inputs[key]
    if(consume) delete primary[key]
    session.undo=[];session.redo=[]
    write({...session.board,inputs,primary},false)
  }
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
      if (!answer || isOpen(answer.status) || snapshot?.live?.saveFailed) continue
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
        for (const [key,list] of Object.entries(inputs)) inputs[key]=list.map(s=>s.source===p.id?{...s,source:answer.parentId!}:s)
        data={...data,inputs,prompts:data.prompts.filter(q=>q.id!==p.id)}
      }
    }
    if(data!==session.board) {
      session.undo=[];session.redo=[]
      write(data,false)
    }
  },[snapshot?.messages,board.prompts,snapshot?.live?.saveFailed])
  function batch(ids:string[],action:'archive'|'restore'|'delete'|'duplicate'|'group',saved?:Graph) {
    const data=session.board
    if(action==='group') {
      write({...data,groups:[...data.groups.filter(g=>!g.some(id=>ids.includes(id))),ids]},true,saved)
      return
    }
    const keys=new Set(ids)
    const inputs={...data.inputs}
    const copies:Prompt[]=[]
    const prompts=data.prompts.flatMap(p=>{
      if(!keys.has(p.id)) return [p]
      if(action==='delete') { delete inputs[p.id];return [] }
      if(action==='duplicate') {
        const id='prompt-'+crypto.randomUUID()
        inputs[id]=sources(p.id,data).map(s=>({...s,id:'wire-'+crypto.randomUUID()}))
        copies.push({...p,id,order:++session.promptOrder,position:{x:p.position.x+46,y:p.position.y+46}})
        return [p]
      }
      return [{...p,archived:action==='archive'}]
    })
    if (action==='delete') for(const [key,list] of Object.entries(inputs)) inputs[key]=list.filter(s=>!keys.has(s.source))
    // Placements stay in creation order, including copies of older prompts.
    const groups=action==='delete' ? data.groups.map(g=>g.filter(id=>!keys.has(id))).filter(g=>g.length>1) : data.groups
    write({...data,inputs,groups,prompts:prompts.concat(copies)},true,saved)
  }
  // Pair saving the card with consuming its temporary editor. Undo recovers
  // the unsent text, geometry and local links in the same step.
  function discard(id:string,saved?:Graph) {
    if(id!==draftId) return batch([id],'delete',saved)
    const data=session.board
    const inputs={...data.inputs}
    delete inputs[scope]
    write({...data,inputs,primary:{...data.primary,[scope]:{...emptyEntry,closed:true}}},true,saved)
  }
  // Only explicit inputs become manual wires. Streaming and main-editor
  // keystrokes must not replace React Flow's edge list for the whole tree.
  const links=useMemo<LocalLink[]>(()=>[draftId,...placements.map(p=>p.id)]
    .flatMap(target=>(board.inputs[keyFor(target,scope)] ?? []).filter(s=>!s.inherited).map(s=>({...s,target}))),
    [board.inputs,placements,scope])
  // An empty editor may feed a different branch or an archived draft whose
  // wires aren't currently drawn. Confirm before detaching those inputs too.
  const linked=useMemo(()=>{
    const ids=new Set<string>()
    for(const [target,list] of Object.entries(board.inputs)) {
      for(const source of list) if(!source.inherited) {
        ids.add(source.source)
        ids.add(target===scope?draftId:target)
      }
    }
    return ids
  },[board.inputs,scope])
  function valid(source:string,target:string,old?:LocalLink|Link,kind=old?.kind ?? 'context') {
    if (source===target) return 'A card cannot link to itself.'
    if(board.inputs[keyFor(target,scope)]?.some(s=>s.source===source && !s.inherited && s.id!==old?.id)) return 'This input is already connected.'
    if (target===draftId && source===question) return 'That prompt is already sent last.'
    if (isPrompt(source) && isPrompt(target) && kind!=='reference') {
      const visited=new Set([source])
      for(const key of visited) for(const s of sources(key)) if(s.kind==='context' && s.id!==old?.id) visited.add(s.source)
      if(visited.has(target)) return 'This input would create a cycle.'
    }
    return ''
  }
  const main=useMemo(()=>inputs(draftId),[session,scope,board.inputs,board.prompts,view,question,working,graph,items,path,w.saveView])
  return {active,focus,arrival,arrive,board,placements,inputId,activateBranch,main,primary,closed,changeEntry,discard,inputs,create,update,prompt,move,links,linked,valid,connect,cut,reset,started,batch,
    history,undo:!!step(true) || !!graph?.undo,redo}
}
