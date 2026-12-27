import { useState } from 'react'
import { familyNames } from '../../../core/routing'
import { mappedFamilies,type Binding,type Candidate,type Connector,type Effect } from '../../../core/tools'
import type { Panel } from './toolPanel'

function Publish({ id,tool,apply }:{ id:string;tool:Candidate;apply:Panel['apply'] }) {
  const [name,label]=useState(tool.name)
  const [family,map]=useState<Binding['family']>()
  const [effect,choose]=useState<Effect>('write')
  const [resource,target]=useState('')
  const [limit,cap]=useState(4096)
  const [fields,setFields]=useState<Record<string,string>>({})
  const [reviewed,confirm]=useState(false)
  const properties=tool.inputSchema.properties as Record<string,{ type:string }>
  return <details><summary>{tool.name} · {tool.description}</summary>
    <pre>{JSON.stringify(tool.inputSchema,null,2)}</pre>
    <div className="tool-fields" onChangeCapture={()=>confirm(false)}>
      <label>Public name<input value={name} onChange={e=>label(e.target.value)}/></label>
      <label>Effect<select value={effect} onChange={e=>choose(e.target.value as Effect)}>
        <option value="write">Change · ask every time</option><option value="read">Read only</option></select></label>
      <label>Tool service<select value={family ?? ''} onChange={e=>map(e.target.value as Binding['family']||undefined)}>
        <option value="">Project tool only</option>
        {mappedFamilies.map(f=><option key={f} value={f}>{familyNames[f]}</option>)}
      </select></label>
      <label>Resource label<input value={resource} onChange={e=>target(e.target.value)}/></label>
      <label>Output bytes<input type="number" min={128} max={16384} value={limit} onChange={e=>cap(+e.target.value)}/></label>
      {Object.entries(properties).filter(([,p])=>p.type==='string').map(([k])=><label key={k}>Lock {k} to
        <input value={fields[k] ?? ''} onChange={e=>setFields({ ...fields,[k]:e.target.value })}/></label>)}
    </div>
    {family==='browser' && <p>Browser actions from this server share one connection per branch. Sign-in, tab isolation and takeover are controlled by the external browser. Publish navigation, typing and clicks as changes. Grant only the actions you want available to the model.</p>}
    <p>Lock resource selectors to exact values. Leave only bounded text or query fields open. A server’s description cannot establish its effect.</p>
    <label><input type="checkbox" checked={reviewed} onChange={()=>confirm(!reviewed)}/>I reviewed this schema, destination and effect</label>
    <button disabled={!reviewed || !resource || !name} onClick={async ()=>{
      if (await apply({ op:'publish',id,...(family && {family}),original:tool.name,digest:tool.digest,name,effect,resource,
        constraints:Object.fromEntries(Object.entries(fields).filter(([,v])=>v)),limit,confirmed:true })) confirm(false)
    }}>Publish binding</button>
  </details>
}

export function Servers({ data,apply,manage }:Panel & {manage:()=>void}) {
  const [server,select]=useState('')
  const servers=data.connectors.filter(c=>c.enabled)
  const selected=servers.find(c=>c.id===server)
  return <>
    <div className="time-buttons">
      <label>MCP server<select aria-label="MCP server" value={selected?.id??''} onChange={e=>select(e.target.value)}>
        <option value="">{servers.length?'Choose a saved server':'No saved servers'}</option>
        {servers.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}
      </select></label>
      <button className="secondary" onClick={manage}>Manage MCP servers</button>
    </div>
    <p>Review tools starts the selected program. Publish individual tools here, then grant access to callers in Access.</p>
    {selected && <Review key={selected.id} data={data} apply={apply} server={selected}/>}
  </>
}

function Review({data,apply,server:c}:Pick<Panel,'data'|'apply'> & {server:Connector}){
  const [listed,show]=useState<Candidate[]>()
  return <section className="tool-server">
      <strong>{c.name}</strong> · stdio · v{c.revision}
      <pre>{JSON.stringify(c.target,null,2)}{'\n'}{c.envRefs.join(', ')}</pre>
      <div className="time-buttons">
        <button onClick={async ()=>{
          show(undefined)
          const rows=await apply({ op:'inspect',id:c.id })
          if (rows) show(rows)
        }}>Review tools</button>
      </div>
      {listed && <><p>{listed.length} supported tool definitions</p>
        {listed.map(t=><Publish key={t.digest} apply={apply} id={c.id} tool={t}/>)}</>}
      {data.bindings.filter(b=>b.connector===c.id).map(b=><div key={b.name} className="tool-row">
        <strong>{b.name}</strong><span>{b.resource} · {b.effect} · {b.enabled?'Reviewed':'Suspended'}</span>
        {b.enabled && <button onClick={()=>void apply({ op:'revoke',kind:'binding',id:b.name })}>Unpublish</button>}</div>)}
    </section>
}
