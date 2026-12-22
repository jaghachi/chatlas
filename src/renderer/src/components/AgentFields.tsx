import { useEffect,useState } from 'react'
import { ArrowDown,ArrowUp,Plus,Trash2 } from 'lucide-react'
import { refKey,versionOf,type Agent,type Group,type Personality,type Slot,type SlotSettings,type Version,type VersionRef } from '../../../core/agents'
import { connectionName } from '../preferences'
import { unwrap,type Workspace } from '../workspace'

export function Routes({ w,settings,change,defaultId,label }: { w:Workspace;settings:SlotSettings;defaultId?:string
  change:(s:SlotSettings)=>void;label:string }) {
  const id=settings.profileId ?? defaultId ?? w.profileId
  const catalog=w.catalogs[id]
  const profile=w.profiles.find(p=>p.id===id)
  const missing=settings.model && !catalog?.models.includes(settings.model)
  return <div className="agent-route">
    <label>Connection<select aria-label={label+' connection'} value={settings.profileId ?? ''} onChange={e=>
      change({ ...settings,profileId:e.target.value || undefined,model:undefined })}>
      <option value="">Inherit</option>
      {settings.profileId && !profile && <option disabled value={settings.profileId}>Missing connection</option>}
      {w.profiles.map(p=><option key={p.id} value={p.id}>{connectionName(p)}</option>)}
    </select></label>
    <label>Model<select aria-label={label+' model'} value={settings.model ?? ''} onChange={e=>change({ ...settings,model:e.target.value||undefined })}>
      <option value="">Inherit</option>
      {missing && <option value={settings.model} disabled>{settings.model} · unresolved</option>}
      {catalog?.models.map(m=><option key={m} value={m}>{catalog.names?.[m] ?? m}</option>)}
    </select></label>
    <button disabled={!profile || w.refreshingIds.has(id)} onClick={()=>void w.fetchModels(id)}>Refresh models</button>
    <span>{profile ? connectionName(profile)+' · '+profile.usage+' · '+profile.destination:'Choose a replacement connection'}
      {missing && ' · Refresh or choose an available model'}</span>
  </div>
}

export function PersonalityFields({ data,change }:{ data:Personality;change:(p:Personality)=>void }) {
  const [tags,write]=useState(data.tags.join(', '))
  return <>
    <label>Prompt<textarea aria-label="Personality prompt" rows={7} value={data.body} maxLength={60000} onChange={e=>change({ ...data,body:e.target.value })}/></label>
    <label>Tags<input value={tags} onChange={e=>{
      write(e.target.value)
      change({ ...data,tags:e.target.value.split(',').map(s=>s.trim()).filter(Boolean) })
    }}/></label>
    <label>Language<input value={data.language} onChange={e=>change({ ...data,language:e.target.value })}/></label>
    <label>Author<input value={data.author} readOnly={data.origin!=='Local'} onChange={e=>change({ ...data,author:e.target.value })}/></label>
    <span>{data.origin} · {data.license} · {data.reviewed?'Reviewed':'Needs review'}</span>
  </>
}
function PickVersion({ kind,value,options,choose }:{ kind:'agent'|'personality';value?:VersionRef;options:Version[];choose:(r?:VersionRef)=>void }) {
  const [pinned,pin]=useState<Version>()
  const [query,filter]=useState('')
  const [offset,page]=useState(0)
  const [matches,show]=useState<Version[]>([])
  const all=query || offset ? matches:options
  useEffect(()=>{
    if (!query && !offset) return
    let live=true
    const timer=setTimeout(()=>{
      void window.chatlas.definitions({ kind,query,archived:false,offset,...(kind==='personality' && { reviewed:true }) })
        .then(r=>{ if (live) show(r.ok?r.value:[]) })
    },130)
    return ()=>{ live=false;clearTimeout(timer) }
  },[query,kind,offset])
  const key=value?refKey(value):''
  useEffect(()=>{
    if (!value || all.some(r=>refKey(r)===key)) { pin(undefined);return }
    let live=true
    void window.chatlas.definition(versionOf(value)).then(r=>{ if (live) pin(r.ok?r.value:undefined) })
    return ()=>{ live=false }
  },[key,all])
  return <>
    {(options.length===100 || query || offset>0) && <div className="time-buttons">
      <input type="search" value={query} maxLength={256} aria-label={'Filter '+kind+' revisions'} placeholder={'Filter '+kind+' revisions'}
        onChange={e=>{ filter(e.target.value);page(0) }}/>
      <button disabled={!offset} onClick={()=>page(offset-100)}>Previous</button>
      <button disabled={all.length<100} onClick={()=>page(offset+100)}>Next</button>
    </div>}
    <label>{kind==='agent'?'Agent':'Personality'}<select value={key} aria-label={kind==='agent'?'Slot agent':'Personality revision'}
    onChange={e=>choose(all.find(row=>refKey(row)===e.target.value))}>
    <option value="">Model default</option>
    {value && !all.some(r=>refKey(r)===key) && <option value={key} disabled>{pinned?.data.name ?? 'Unresolved'} · v{value.revision} {pinned?.archived?'(archived)':''}</option>}
    {all.map(row=><option key={refKey(row)} value={refKey(row)}>{row.data.name} · v{row.revision}</option>)}
  </select></label>
  </>
}

export function AgentFields({ w,data,styles,change }:{ w:Workspace;data:Agent;styles:Version[];change:(a:Agent)=>void }) {
  const [grants,show]=useState<string[]>([])
  useEffect(()=>{
    if (!w.snapshot?.conversation.projectId) return
    void window.chatlas.toolState({ projectId:w.snapshot.conversation.projectId }).then(unwrap).then(state=>
      show(state.grants.filter(g=>g.enabled && g.subject==='model' && g.expires>Date.now()).map(g=>g.binding))).catch(w.report)
  },[w.snapshot?.conversation.projectId])
  const style=styles.find(s=>data.personality && refKey(s)===refKey(data.personality))
  return <>
    <PickVersion kind="personality" options={styles} value={data.personality} choose={ref=>change({ ...data,personality:ref && versionOf(ref) })}/>
    {style?.data.kind==='personality' && <details><summary>Preview personality</summary><pre>{style.data.body}</pre></details>}
    <label>Expertise<textarea aria-label="Expertise" value={data.expertise} maxLength={8000} rows={2} onChange={e=>change({ ...data,expertise:e.target.value })}/></label>
    <Routes label="Preferred" w={w} settings={data} change={next=>change({ ...data,...next })}/>
    <label>Requested memory<select value={data.memory} onChange={e=>change({ ...data,memory:e.target.value as Agent['memory'] })}>
      <option value="off">Off</option><option value="project">Project</option><option value="personal">Project and allowed personal</option></select></label>
    <span>Requested tools · grants are checked again at send</span>
    {[...new Set([...grants,...data.tools])].map(name=><label className="check-agent" key={name}>
      <input type="checkbox" checked={data.tools.includes(name)} onChange={()=>change({ ...data,tools:data.tools.includes(name)?
        data.tools.filter(k=>k!==name):[...data.tools,name] })}/>{name}{!grants.includes(name) && ' · Missing grant'}</label>)}
    {!grants.length && <span>No model tools granted in this project.</span>}
  </>
}

export function GroupFields({ w,data,agents,change }:{ w:Workspace;data:Group;agents:Version[];change:(g:Group)=>void }) {
  function set(slots:Slot[]) { change({ ...data,slots }) }
  function update(index:number,patch:Partial<Slot>) { set(data.slots.map((s,i)=>i===index?{ ...s,...patch }:s)) }
  function move(index:number,step:number) {
    const slots=[...data.slots]
    const [slot]=slots.splice(index,1)
    slots.splice(index+step,0,slot!)
    set(slots)
  }
  return <>
    {data.slots.map((slot,i)=>{
      const agent=agents.find(a=>slot.agent && refKey(slot.agent)===refKey(a))?.data
      return <section className="group-slot" key={slot.id}>
        <div className="time-buttons"><strong>#{i+1}</strong>
          <input aria-label={'Alias '+(i+1)} value={slot.alias} onChange={e=>update(i,{ alias:e.target.value })}/>
          <button disabled={!i} aria-label="Move participant up" onClick={()=>move(i,-1)}><ArrowUp/></button>
          <button disabled={i===data.slots.length-1} aria-label="Move participant down" onClick={()=>move(i,1)}><ArrowDown/></button>
          <button aria-label="Remove participant" onClick={()=>set(data.slots.filter(s=>s!==slot))}><Trash2/></button>
        </div>
        <PickVersion kind="agent" options={agents} value={slot.agent} choose={ref=>update(i,{ agent:ref && versionOf(ref) })}/>
        <details><summary>Slot overrides</summary>
          <Routes w={w} settings={slot} label={'Slot '+(i+1)} defaultId={agent?.kind==='agent'?agent.profileId:undefined} change={patch=>update(i,patch)}/>
          <label className="check-agent"><input type="checkbox" checked={slot.memory==='off'} onChange={e=>update(i,{ memory:e.target.checked?'off':undefined })}/>Disable memory</label>
          <label className="check-agent"><input type="checkbox" checked={!!slot.tools} onChange={e=>update(i,{ tools:e.target.checked?[]:undefined })}/>Disable all tools</label>
        </details>
      </section>
    })}
    <button disabled={data.slots.length>=16} onClick={()=>set([...data.slots,{ id:crypto.randomUUID(),alias:'Participant '+(data.slots.length+1) }])}>
      <Plus/> Add participant</button>
  </>
}
