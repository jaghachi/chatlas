import { useState } from 'react'
import { familyNames } from '../../../core/routing'
import { mappedFamilies,type Binding,type Candidate,type Effect } from '../../../core/tools'
import type { Panel } from './ToolAccess'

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

export function Servers({ data,apply }:Panel) {
  const [name,label]=useState('')
  const [command,executable]=useState('')
  const [args,argv]=useState('')
  const [cwd,dir]=useState('')
  const [env,permit]=useState('')
  const [trusted,trust]=useState(false)
  const [listed,show]=useState<{ id:string;rows:Candidate[] }>()
  const target={ command,args:args.split('\n').filter(Boolean),cwd,env:env.split(/[\s,]+/).filter(Boolean) }
  return <>
    <strong>Trusted local stdio servers</strong>
    <p>These programs run with your operating system privileges. Chatlas cannot limit what a program does outside the gateway. Use absolute paths to trusted programs only. No secret values in names, arguments or paths.</p>
    <div className="tool-fields" onChangeCapture={()=>trust(false)}>
      <label>Server name<input value={name} onChange={e=>label(e.target.value)}/></label>
      <label>Executable<input value={command} onChange={e=>executable(e.target.value)}/></label>
      <label>Working directory<input value={cwd} onChange={e=>dir(e.target.value)}/></label>
      <label>Environment names<input value={env} onChange={e=>permit(e.target.value)}/></label>
      <label>Arguments · one per line<textarea rows={3} value={args} onChange={e=>argv(e.target.value)}/></label>
    </div>
    <pre>{JSON.stringify(target,null,2)}</pre>
    <p>Only the system runtime root where required and the listed connector-specific variables are passed. Configure values in the owner’s secure environment. Trust saves the configuration. Review tools starts the program.</p>
    <label><input type="checkbox" checked={trusted} onChange={()=>trust(!trusted)}/>I trust this executable and configuration</label>
    <button disabled={!trusted || !name || !command || !cwd} onClick={async ()=>{
      if (await apply({ op:'connect',name,target,confirmed:true })) {
        label('');executable('');argv('');dir('');permit('');trust(false)
      }
    }}>Trust server</button>
    {data.connectors.filter(c=>c.enabled).map(c=><section className="tool-server" key={c.id}>
      <strong>{c.name}</strong> · stdio · v{c.revision}
      <pre>{JSON.stringify(c.target,null,2)}{'\n'}{c.envRefs.join(', ')}</pre>
      <div className="time-buttons">
        <button onClick={async ()=>{
          show(undefined)
          const rows=await apply({ op:'inspect',id:c.id })
          if (rows) show({ id:c.id,rows })
        }}>Review tools</button>
        <button onClick={()=>void apply({ op:'revoke',kind:'connector',id:c.id })}>Disconnect server</button>
      </div>
      {listed?.id===c.id && <><p>{listed.rows.length} supported tool definitions</p>
        {listed.rows.map(t=><Publish key={t.digest} apply={apply} id={c.id} tool={t}/>)}</>}
      {data.bindings.filter(b=>b.connector===c.id).map(b=><div key={b.name} className="tool-row">
        <strong>{b.name}</strong><span>{b.resource} · {b.effect} · {b.enabled?'Reviewed':'Suspended'}</span>
        {b.enabled && <button onClick={()=>void apply({ op:'revoke',kind:'binding',id:b.name })}>Unpublish</button>}</div>)}
    </section>)}
  </>
}
