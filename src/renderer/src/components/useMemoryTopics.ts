import { useEffect,useRef,useState } from 'react'
import { check,publicIssue } from '../../../core/errors'
import { issues } from '../../../core/contracts'
import type { ExploreResult,LinkBatch,Neighbor,NeighborBatch,SourceRead,StoredLink } from '../../../core/memoryExplore'
import { unwrap } from '../workspace'
import type { Collection } from './useMemoryCollection'

interface SourceProgress {
  id:string;index?:string;checked:number;covered:number;staged:number;total:number
  status:'checking'|'reading'|'ranking'|'done'|'missing'|'failed';issue?:string
  linkStatus:'checking'|'reading'|'done'|'missing'|'failed';linkIssue?:string
  linkChecked:number;linkCount:number;limited?:boolean
}
const busy=(s:string)=>['checking','reading','ranking'].includes(s)
export function useMemoryTopics(c:Collection,checks:Record<string,SourceRead>){
  const {view,inventory,handle,checkSource}=c
  const [progress,report]=useState<SourceProgress[]>([])
  const [neighbors,draw]=useState<Neighbor[]>([])
  const [links,record]=useState<StoredLink[]>([])
  const [paused,pause]=useState(false)
  const waiting=useRef<PromiseWithResolvers<void>|undefined>(undefined)
  function toggle(){
    if(waiting.current){
      waiting.current.resolve()
      waiting.current=undefined
    }else waiting.current=Promise.withResolvers<void>()
    pause(!!waiting.current)
  }
  useEffect(()=>{
    let active=true
    draw([]);record([]);report([]);pause(false)
    if(!view||!inventory)return
    const viewKey=view
    const entries=inventory.sources.filter(s=>s.messages>0)
    const steps:SourceProgress[]=entries.map(s=>({id:s.connection,checked:0,covered:0,staged:0,total:s.messages,status:'checking',
      linkStatus:'checking',linkChecked:0,linkCount:0}))
    const graph=new Map<string,Neighbor[]>(),stored=new Map<string,StoredLink[]>()
    let lastDraw=performance.now(),lastUpdate=-Infinity,lastLinks=-Infinity,dirty=false,changed=false
    function publish(force=false){
      if(!active)return
      const now=performance.now()
      if(force||waiting.current||now-lastUpdate>=180){
        lastUpdate=now
        report(steps.map(s=>({...s})))
      }
      if(dirty&&(force||waiting.current||now-lastDraw>=4000)){
        lastDraw=now;dirty=false
        draw([...graph.values()].flat())
      }
      if(changed&&(force||waiting.current||now-lastLinks>=1500)){
        lastLinks=now;changed=false
        record([...stored.values()].flat())
      }
    }
    // Both layers share capability discovery. Each proceeds independently:
    // a slow or absent vector index must not hold up existing relationships.
    const discoveries=new Map<string,Promise<SourceRead>>()
    async function readLinks(p:SourceProgress){
      const edges:StoredLink[]=[]
      stored.set(p.id,edges)
      p.linkStatus='reading'
      let offset:number|undefined=0
      while(active&&offset!=null){
        if(waiting.current)await waiting.current.promise
        if(!active)return
        const result:ExploreResult=unwrap(await window.chatlas.memoryExplore({...viewKey,op:'mapLinks',connection:p.id,offset}))
        if(!active)return
        check(result.op==='mapLinks'&&result.batch.offset===offset,'changed')
        const b:LinkBatch=result.batch
        check(b.next==null||b.next>offset,'memoryCapability')
        offset=b.next
        p.linkChecked=b.checked
        p.limited||=b.limited
        if(b.edges.length)changed=true
        for(const edge of b.edges)edges.push(edge)
        p.linkCount=edges.length
        publish()
        if(offset!=null&&b.method==='native')await new Promise(resolve=>setTimeout(resolve,350))
      }
      p.linkStatus='done'
    }
    async function readTopics(p:SourceProgress){
      const edges:Neighbor[]=[]
      graph.set(p.id,edges)
      p.status='reading'
      let offset:number|undefined=0
      while(active&&offset!=null){
        if(waiting.current)await waiting.current.promise
        if(!active)return
        const result:ExploreResult=unwrap(await window.chatlas.memoryExplore({...viewKey,op:'neighbors',connection:p.id,offset}))
        if(!active)return
        check(result.op==='neighbors'&&result.batch.offset===offset,'changed')
        const b:NeighborBatch=result.batch
        check(b.next==null||b.next>offset,'memoryCapability')
        offset=b.next
        p.index=b.index
        if(b.phase==='stage')p.staged+=b.checked
        else{
          p.status='ranking'
          p.checked+=b.checked;p.covered+=b.covered
          if(b.edges.length)dirty=true
          for(const edge of b.edges)edges.push(edge)
        }
        publish()
      }
      p.status='done'
    }
    const cursor={graph:0,neighbors:0}
    async function work(layer:keyof typeof cursor){
      while(active&&cursor[layer]<entries.length){
        if(waiting.current)await waiting.current.promise
        if(!active||cursor[layer]>=entries.length)return
        const n=cursor[layer]++,s=entries[n]!,p=steps[n]!,id=s.connection
        try{
          let caps=checks[id]?.capabilities??s.capabilities
          if(!caps){
            const discovery=discoveries.get(id)??checkSource(viewKey,id,true)
            discoveries.set(id,discovery)
            caps=(await discovery).capabilities
          }
          if(!active)return
          if(caps[layer]!=='enabled'&&caps[layer]!=='verified'){
            if(layer==='graph')p.linkStatus='missing'
            else p.status='missing'
          }else if(layer==='graph')await readLinks(p)
          else await readTopics(p)
        }catch(e){
          if(!active)return
          const issue=publicIssue(e)
          if(issue==='changed'){
            active=false
            draw([]);record([]);report([]);handle(issue)
            return
          }
          if(layer==='graph'){
            if(stored.delete(id))changed=true
            p.linkStatus='failed';p.linkIssue=issues[issue];p.linkCount=0
          }else{
            if(graph.delete(id))dirty=true
            p.status='failed';p.issue=issues[issue];p.covered=0
          }
        }
        publish(true)
      }
    }
    publish()
    for(let n=0;n<Math.min(2,entries.length);n++){
      void work('neighbors')
      void work('graph')
    }
    return ()=>{
      active=false
      waiting.current?.resolve()
      waiting.current=undefined
    }
  },[inventory,view,checks,handle,checkSource])
  const loading=progress.some(s=>busy(s.status))
  const linking=progress.some(s=>busy(s.linkStatus))
  const pending=loading||linking
  const covered=progress.reduce((n,p)=>n+p.covered,0)
  const total=progress.reduce((n,p)=>n+p.total,0)
  const checked=progress.reduce((n,p)=>n+p.checked,0)
  const staged=progress.reduce((n,p)=>n+p.staged,0)
  const running=checked?'GBrain similarities · '+checked.toLocaleString()+' / '+total.toLocaleString()+' messages checked':
    staged?'Checking GBrain pages · '+staged.toLocaleString()+' / '+total.toLocaleString():'Checking GBrain similarities…'
  const status=!progress.length?'Checking GBrain similarities…':
    loading?running:
    progress.every(s=>s.status==='missing')?'GBrain does not expose message similarities.':
    progress.every(s=>s.status==='failed')?'GBrain similarities unavailable. Check connections.':
    covered.toLocaleString()+' / '+total.toLocaleString()+' messages with verified embeddings.'+
      (progress.some(s=>s.status!=='done')?' Some sources unavailable.':'')
  const linkStatus=!progress.length||linking?'Checking GBrain links · '+progress.reduce((n,p)=>n+p.linkChecked,0).toLocaleString()+' / '+total.toLocaleString():
    progress.every(s=>s.linkStatus!=='done')?'GBrain links unavailable':
    progress.some(s=>s.limited||s.linkStatus!=='done')?'Partial link results':
    !links.length?'No stored links in this view':''
  return {progress,neighbors,links,linkStatus,status:(paused&&pending?'Paused · ':'')+status,pending,total,covered,paused,toggle}
}
