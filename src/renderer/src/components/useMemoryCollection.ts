import { useCallback,useEffect,useMemo,useRef,useState } from 'react'
import { issues,type Issue } from '../../../core/contracts'
import { check,publicIssue } from '../../../core/errors'
import type { MemoryExplore,MemoryInventory,MemorySelection,MessageMatch,SourceRead } from '../../../core/memoryExplore'
import { unwrap } from '../workspace'

type Mode=Extract<MemoryExplore,{op:'source'}>['mode']
type Search={mode:Mode;query?:string;connection?:string;highlightOnly?:boolean}
type Status={result?:SourceRead;issue?:Issue;pending?:boolean}
export type ViewScope=MemorySelection&{stamp:string}
export async function readSource(view:ViewScope,connection:string,mode:Mode,query?:string){
  const response=unwrap(await window.chatlas.memoryExplore({...view,op:'source',connection,mode,query}))
  check(response.op==='source')
  return response.result
}

export function useMemoryCollection(scope:MemorySelection,map:boolean,initial?:string){
  const {project,folder}=scope
  const [inventory,set]=useState<MemoryInventory>()
  const [revision,bump]=useState(0)
  const [search,submit]=useState<Search>({mode:'everything',query:initial,highlightOnly:!!initial})
  const [local,match]=useState<MessageMatch[]>()
  const [sources,update]=useState<Record<string,Status>>({})
  const [discovery,publish]=useState<Record<string,Status>>({})
  const generation=useRef(0)
  const checkSource=useCallback(async(target:ViewScope,connection:string,prepareMap=false)=>{
    const start=generation.current
    try{
      const result=await readSource(target,connection,prepareMap?'map':'check')
      if(start===generation.current)publish(old=>({...old,[connection]:{result}}))
      return result
    }catch(e){
      if(start===generation.current)publish(old=>({...old,[connection]:{issue:publicIssue(e)}}))
      throw e
    }
  },[])
  const [error,fail]=useState('')
  const [searching,working]=useState(false)
  const refresh=useCallback(()=>{
    generation.current++
    submit({mode:'everything'})
    set(undefined);fail('');match(undefined);update({});publish({});bump(n=>n+1)
  },[])
  const handle=useCallback((issue:Issue)=>{
    if(issue==='changed'){
      generation.current++
      submit({mode:'everything'});working(false)
      set(undefined);update({});publish({});match(undefined)
      fail('The archive changed. Refresh to check the current permissions and messages.')
    }else fail(issues[issue])
  },[])
  useEffect(()=>{
    let active=true
    void window.chatlas.memoryExplore({op:'inventory',project,folder}).then(unwrap).then(r=>{
      if(!active||r.op!=='inventory')return
      set(r.inventory)
    }).catch(e=>{if(active)handle(publicIssue(e))})
    return ()=>{active=false;generation.current++}
  },[project,folder,revision,handle])
  const view=useMemo(()=>inventory?{project,folder,stamp:inventory.stamp}:undefined,[project,folder,inventory])
  useEffect(()=>{
    if(!inventory||!view)return
    let active=true
    const token=generation.current
    const valid=()=>active&&token===generation.current
    const {query,mode,connection,highlightOnly}=search
    const localQuery=mode==='everything'&&query
    fail('');match(undefined);working(!!localQuery)
    if(localQuery)void window.chatlas.memoryExplore({...view,op:'search',query:localQuery}).then(unwrap).then(r=>{
      if(valid()&&r.op==='search')match(r.matches)
    }).catch(e=>{if(valid())handle(publicIssue(e))}).finally(()=>{if(valid())working(false)})
    const remote=inventory.sources.filter(s=>!connection||s.connection===connection)
    // A map navigation replays only the local highlight. Never re-send
    // the previous question to the server on behalf of a map link.
    const request=highlightOnly||!query&&(folder||map)&&mode==='everything'?undefined:mode
    const queue=request?remote:[]
    update(Object.fromEntries(queue.map(s=>[s.connection,{pending:true}])))
    let cursor=0
    async function worker(){
      while(valid()&&cursor<queue.length){
        const id=queue[cursor++]!.connection
        try{
          const result=await readSource(view!,id,request!,query)
          if(valid())update(old=>({...old,[id]:{result}}))
        }catch(e){
          const issue=publicIssue(e)
          if(valid()&&issue==='changed'){handle(issue);return}
          if(valid())update(old=>({...old,[id]:{issue}}))
        }
      }
    }
    for(let i=0;i<Math.min(3,queue.length);i++)void worker()
    return ()=>{active=false}
  },[view,inventory,folder,map,search,handle])
  const combined=useMemo(()=>{
    const byChat=new Map<string,Set<string>>()
    const add=(m:MessageMatch)=>{
      const found=byChat.get(m.chat)??new Set<string>()
      for(const id of m.messages)found.add(id)
      byChat.set(m.chat,found)
    }
    local?.forEach(add)
    const items=new Map<string,SourceRead['items'][number]>()
    for(const {result} of Object.values(sources)){
      result?.matches.forEach(add)
      result?.items.forEach(item=>items.set(item.source.id,item))
    }
    const chats=inventory?.chats??[]
    const filtered=search.query?chats.filter(c=>byChat.has(c.id)):chats
    const facts=[...items.values()].filter(i=>i.source.object==='fact')
    const other=[...items.values()].filter(i=>i.source.object!=='fact')
    const native=inventory?.nativeFacts.filter(m=>!search.query||m.text.toLowerCase().includes(search.query.toLowerCase()))??[]
    const requested=Object.values(sources)
    const partial=requested.some(s=>s.issue||s.result?.factsIssue||s.result?.pagesIssue||s.result?.degraded)
    const pending=requested.filter(s=>s.pending).length
    const known=!!native.length||!!inventory&&!inventory.sources.length||requested.some(s=>s.result&&!s.result.factsIssue&&
      ['everything','facts'].includes(search.mode)&&!folder)
    const limited=requested.some(s=>s.result?.factsLimited)
    return {chats,filtered,byChat,facts,other,native,partial,pending,limited,known}
  },[inventory,local,sources,search,folder])
  return {inventory,view,refresh,search,submit,searching,error,handle,sources,checkSource,discovery,...combined}
}
export type Collection=ReturnType<typeof useMemoryCollection>

export function useMessages(view:ViewScope|undefined,chat?:string,focus?:string,offset=0,query?:string){
  const [page,set]=useState<{view:ViewScope;chat:string;focus?:string;query?:string
    data:Extract<import('../../../core/memoryExplore').ExploreResult,{op:'messages'}>}>()
  const [error,fail]=useState('')
  const cached=page&&page.view===view&&page.chat===chat&&page.query===query?page:undefined
  const selected=focus&&cached?cached.data.messages.find(m=>m.id===focus):undefined
  const included=!!(focus?selected:cached?.data.offset===offset)
  const complete=included&&(!selected?.clipped||cached?.focus===focus)
  useEffect(()=>{
    let active=true
    fail('')
    if(complete)return
    if(chat&&view)void window.chatlas.memoryExplore({...view,op:'messages',chat,focus,offset,query}).then(unwrap).then(r=>{
      if(active&&r.op==='messages')set({view,chat,focus,query,data:r})
    }).catch(e=>{if(active){set(undefined);fail(issues[publicIssue(e)])}})
    return ()=>{active=false}
  },[view,chat,focus,offset,query,complete])
  return {data:included?cached?.data:undefined,error}
}
