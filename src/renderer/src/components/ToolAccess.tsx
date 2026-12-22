import { useState } from 'react'
import { ancestry } from '../../../core/conversations'
import { cite } from '../../../core/library'
import type { Candidate,ToolAdmin,ToolState } from '../../../core/tools'
import type { LibraryPanel } from './useLibrary'

export type Panel={ data:ToolState;l:LibraryPanel;apply:(input:ToolAdmin)=>Promise<Candidate[]|undefined> }
export const when=(value:number)=>new Date(value).toLocaleString()
export const caller=(data:ToolState,id:string)=>data.clients.find(c=>c.id===id)?.name ?? (id==='model'?'Model turns':id==='owner'?'Desktop owner':'Removed client')
const hour=3600000
function Lifetime({ hours,change }:{ hours:number;change:(n:number)=>void }) {
  return <label>Expires in<select aria-label="Expires in" value={hours} onChange={e=>change(Number(e.target.value))}>
    {[[1,'One hour'],[24,'One day'],[168,'One week'],[720,'30 days'],[2160,'90 days']].map(([n,label])=>
      <option key={n} value={n}>{label}</option>)}</select></label>
}
export function Clients({ data,l,apply }:Panel) {
  const [name,label]=useState('')
  const [key,identity]=useState('')
  const [hours,life]=useState(720)
  const [confirmed,confirm]=useState(false)
  return <>
    <strong>Pair an integration with this project</strong>
    <p>Supply an independent Ed25519 private key from the client’s secure store through CHATLAS_CLIENT_KEY. Run <code>npm run --silent mcp:identity</code> and paste only its public identity here. Pairing alone shares nothing.</p>
    <input placeholder="Client name" aria-label="Client name" value={name} onChange={e=>label(e.target.value)}/>
    <input placeholder="Public identity" aria-label="Public identity" value={key} onChange={e=>{ identity(e.target.value.trim());confirm(false) }}/>
    <div className="time-buttons"><Lifetime hours={hours} change={life}/>
      <label><input type="checkbox" checked={confirmed} onChange={()=>confirm(!confirmed)}/>I verified this public identity</label>
      <button disabled={!name.trim() || key.length!==59 || !confirmed} onClick={async ()=>{
        if (await apply({ op:'pair',name,publicKey:key,projectId:l.active,expires:Date.now()+hours*hour,confirmed:true })) {
          label('');identity('');confirm(false)
        }
      }}>Pair client</button></div>
    {data.clients.map(c=><div className="tool-row" key={c.id}>
      <strong>{c.name}</strong><span>{c.transport} · {c.enabled ? 'Expires '+when(c.expires):'Revoked'} · {c.publicKey.slice(-12)}</span>
      {c.enabled && <button onClick={()=>void apply({ op:'revoke',kind:'client',id:c.id })}>Revoke client</button>}</div>)}
    <details><summary>Codex setup · source workspace</summary><pre>{[
      '[mcp_servers.chatlas]','command = "node"','args = ["--import", "tsx", "src/bridge/index.ts"]',
      'cwd = '+JSON.stringify(data.root),'env_vars = ["CHATLAS_CLIENT_KEY"]','[mcp_servers.chatlas.env]',
      'CHATLAS_OWNER_FILE = '+JSON.stringify(data.ownerFile)
    ].join('\n')}</pre><p>Keep the owner running. Only approved tools and explicitly shared data are available. Live Codex compatibility requires separate testing.</p></details>
  </>
}

export function Access({ data,l,apply }:Panel) {
  const [subject,who]=useState('owner')
  const [binding,which]=useState('')
  const [hours,life]=useState(1)
  const [ids,pick]=useState<string[]>([])
  const chat=l.canvas.chat
  const tools=data.bindings.filter(b=>b.enabled && (!b.connector || data.connectors.some(c=>c.id===b.connector && c.enabled)))
  const row=tools.find(b=>b.name===binding)
  const sources=[
    ...(l.info?.memories ?? []).filter(m=>m.status==='accepted' && m.scope==='project' && m.projectId===l.active)
      .map(m=>({ ref: cite(m.conversationId,m.id,'memory',m.text,m.revision),text:m.text })),
    ...(l.canvas.graph?.materials ?? []).filter(m=>!m.unavailable && !m.origin && ['summary','note','text','excerpt'].includes(m.kind))
      .map(m=>({ ref:cite(chat,m.id,'material',m.body,m.revision),text:m.body })),
    ...(l.workspace.snapshot?.messages ?? []).filter(m=>!m.restricted && m.status==='completed')
      .map(m=>({ ref:cite(chat,m.id,'message',m.text),text:m.text }))
  ]
  const scoped=row && !row.connector && binding!=='chatlas_read_branch'
  const client=data.clients.find(c=>c.id===subject)
  return <>
    <label><input type="checkbox" checked={data.enabled} onChange={()=>void apply({ op:'policy',projectId:l.active,enabled:!data.enabled })}/>
      Enable tools for this project</label>
    <p>Turning this off revokes project grants. Other applications and connections have their own policies.</p>
    {data.enabled && <>
      <div className="time-buttons">
        <label>Caller<select aria-label="Grant caller" value={subject} onChange={e=>{ who(e.target.value);pick([]) }}>
          <option value="owner">Desktop owner</option><option value="model">Model turns</option>
          {data.clients.filter(c=>c.enabled && c.expires>Date.now()).map(c=><option key={c.id} value={c.id}>{c.name} · {c.id.slice(0,6)}</option>)}</select></label>
        <label>Tool<select aria-label="Grant tool" value={binding} onChange={e=>{ which(e.target.value);pick([]) }}>
          <option value="">Select a tool</option>{tools.map(b=><option key={b.name}>{b.name}</option>)}</select></label>
        <Lifetime hours={hours} change={life}/>
      </div>
      {row && <>
        <strong>{row.effect==='read'?'Read':'Request one-use approval'} · {row.resource} · revision {row.revision}</strong>
        <p>{row.description} {subject==='model' && 'This tool definition can be sent to supported models in this project. Cloud results need a separate confirmation.'}</p>
        {binding==='chatlas_read_branch' && <p>Grant this to a paired client, then review a specific path in Share branch.</p>}
        {scoped && <><strong>Choose exact sources · {ids.length} selected</strong>
          <p>Search covers the full text of each selected revision. Reading returns up to 2,048 characters. No linked content is included.</p>
          <div className="tool-sources">{sources.map(({ ref,text })=><label key={ref.id}>
            <input type="checkbox" checked={ids.includes(ref.id)} onChange={()=>pick(ids.includes(ref.id)?ids.filter(i=>i!==ref.id):[...ids,ref.id])}/>
            <span>{ref.kind} · {text}</span></label>)}</div></>}
        <button className="primary" disabled={!!(scoped && !ids.length) || (binding==='chatlas_read_branch' && !client)}
          onClick={async ()=>{
            if (await apply({ op:'grant',projectId:l.active,subject,binding,revision:row.revision,
              permission:row.effect==='read'?'read':'request',expires:Math.min(Date.now()+hours*hour,client?.expires ?? Infinity),
              sources:sources.filter(s=>ids.includes(s.ref.id)).map(s=>s.ref) })) { which('');pick([]) }
          }}>Grant selected access</button>
      </>}
    </>}
    <strong>Current grants</strong>
    {data.grants.filter(g=>g.enabled).map(g=><div className="tool-row" key={g.id}>
      <strong>{caller(data,g.subject)} · {g.binding}</strong>
      <span>{g.permission==='read'?'Read':'Approval required'} · {g.sources.length} sources · {g.shares.length} shares · {when(g.expires)}</span>
      <button onClick={()=>void apply({ op:'revoke',kind:'grant',id:g.id })}>Revoke grant</button>
      {!!g.sources.length && <details><summary>Source IDs</summary><pre>{g.sources.map(s=>s.id+' · revision '+s.revision).join('\n')}</pre></details>}
    </div>)}
    {!data.grants.some(g=>g.enabled) && <span>No tool access granted.</span>}
  </>
}

export function Share({ data,l,apply }:Panel) {
  const [subject,who]=useState('')
  const [hours,life]=useState(1)
  const [confirmed,confirm]=useState(false)
  const snapshot=l.workspace.snapshot!
  const path=ancestry(new Map(snapshot.messages.map(m=>[m.id,m])),snapshot.conversation.selectedId)
  const grants=data.grants.filter(g=>g.enabled && g.binding==='chatlas_read_branch' && g.expires>Date.now())
  const grant=grants.find(g=>g.subject===subject)
  const expires=Math.min(Date.now()+hours*hour,grant?.expires ?? Infinity)
  return <>
    <p>Only completed messages on the reviewed path are included. Attachments, other branches, linked cards, tools, debate records and prior request details stay private. Revocation cannot recall delivered content.</p>
    <div className="time-buttons">
      <label>Recipient<select value={subject} onChange={e=>{ who(e.target.value);confirm(false) }}>
        <option value="">Select a paired client</option>{grants.map(g=>
          <option key={g.id} value={g.subject}>{caller(data,g.subject)} · {g.subject.slice(0,6)}</option>)}</select></label>
      <Lifetime hours={hours} change={n=>{ life(n);confirm(false) }}/>
    </div>
    {!grants.length && <span>First grant chatlas_read_branch to a paired client in Access.</span>}
    {path.length ? <div className="tool-sources">{path.map(m=><pre key={m.id}>#{m.ordinal} · {m.role} · {m.text}</pre>)}</div> :
      <span>Select a completed answer or prompt to preview the path here.</span>}
    {grant && <label><input type="checkbox" checked={confirmed} onChange={()=>confirm(!confirmed)}/>
      Share {path.length} messages with {caller(data,subject)} until {when(expires)}</label>}
    <button disabled={!grant || !confirmed || !path.length || path.some(m=>m.restricted || m.status!=='completed')} onClick={async ()=>{
      if (await apply({ op:'share',projectId:l.active,conversationId:l.canvas.chat,subject,path:path.map(m=>m.id),expires,confirmed:true }))
        confirm(false)
    }}>Share reviewed path</button>
    {data.shares.filter(s=>s.enabled).map(s=><div className="tool-row" key={s.id}><strong>{caller(data,s.subject)}</strong>
      <span>{s.messages.length} messages · {when(s.expires)}</span>
      <button onClick={()=>void apply({ op:'revoke',kind:'share',id:s.id })}>Revoke share</button>
      <pre>Snapshot ID · {s.id}</pre></div>)}
  </>
}
