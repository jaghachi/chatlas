import { useState } from 'react'
import { unassigned } from '../../../core/library'
import { Lifetime } from './ToolAccess'
import { useToolPanel, when, type Panel } from './toolPanel'
import type { LibraryPanel } from './useLibrary'

const hour=3600000
function Clients({ data,apply,projectId }:Panel & {projectId:string}) {
  const [name,label]=useState('')
  const [key,identity]=useState('')
  const [hours,life]=useState(720)
  const [confirmed,confirm]=useState(false)
  return <div className="connection-fields">
    {data.clients.map(c=><div className="tool-row" key={c.id}>
      <strong>{c.name}</strong><span>{c.transport} · {c.enabled ? 'Expires '+when(c.expires):'Revoked'} · {c.publicKey.slice(-12)}</span>
      {c.enabled && <button onClick={()=>void apply({ op:'revoke',kind:'client',id:c.id })}>Revoke client</button>}</div>)}
    <details open={!data.clients.some(c=>c.enabled)}>
      <summary>Pair an integration with this project</summary>
      <div className="connection-fields">
        <p>Supply an independent Ed25519 private key from the client’s secure store through CHATLAS_CLIENT_KEY. Run <code>npm run --silent mcp:identity</code> and paste only its public identity here. Pairing alone shares nothing.</p>
        <label>Client name<input value={name} onChange={e=>{label(e.target.value);confirm(false)}}/></label>
        <label>Public identity<input value={key} onChange={e=>{identity(e.target.value.trim());confirm(false)}}/></label>
        <div className="connection-fields"><Lifetime hours={hours} change={n=>{life(n);confirm(false)}}/>
          <label className="check"><input type="checkbox" checked={confirmed} onChange={()=>confirm(!confirmed)}/>I verified this public identity</label>
          <button className="primary" disabled={!name.trim() || key.length!==59 || !confirmed} onClick={async ()=>{
            if (await apply({ op:'pair',name,publicKey:key,projectId,expires:Date.now()+hours*hour,confirmed:true })) {
              label('');identity('');confirm(false)
            }
          }}>Pair client</button></div>
      </div>
    </details>
    <details><summary>Codex setup · source workspace</summary><pre>{[
      '[mcp_servers.chatlas]','command = "node"','args = ["--import", "tsx", "src/bridge/index.ts"]',
      'cwd = '+JSON.stringify(data.root),'env_vars = ["CHATLAS_CLIENT_KEY"]','[mcp_servers.chatlas.env]',
      'CHATLAS_OWNER_FILE = '+JSON.stringify(data.ownerFile)
    ].join('\n')}</pre><p>Keep the owner running. Only approved tools and explicitly shared data are available. Live Codex compatibility requires separate testing.</p></details>
  </div>
}

function LocalServers({ data,apply }:Panel) {
  const [name,label]=useState('')
  const [command,executable]=useState('')
  const [args,argv]=useState('')
  const [cwd,dir]=useState('')
  const [env,permit]=useState('')
  const [trusted,trust]=useState(false)
  const servers=data.connectors.filter(c=>c.enabled)
  const target={ command,args:args.split('\n').filter(Boolean),cwd,env:env.split(/[\s,]+/).filter(Boolean) }
  return <div className="connection-fields">
    {servers.map(c=><article className="connection-fields" key={c.id}>
      <strong>{c.name} · stdio · v{c.revision}</strong>
      <pre>{JSON.stringify(c.target,null,2)}{'\n'}{c.envRefs.join(', ')}</pre>
      <button className="secondary" onClick={()=>void apply({op:'revoke',kind:'connector',id:c.id})}>Disconnect server</button>
    </article>)}
    <details open={!servers.length}>
      <summary>Add a local stdio server</summary>
      <div className="connection-fields">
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
        <label className="check"><input type="checkbox" checked={trusted} onChange={()=>trust(!trusted)}/>I trust this executable and configuration</label>
        <button className="primary" disabled={!trusted || !name || !command || !cwd} onClick={async ()=>{
          if (await apply({ op:'connect',name,target,confirmed:true })) {
            label('');executable('');argv('');dir('');permit('');trust(false)
          }
        }}>Trust server</button>
      </div>
    </details>
  </div>
}

export function McpConnections({library:l,kind}:{library:LibraryPanel;kind:'MCP servers'|'MCP clients'}){
  const [projectId,choose]=useState(l.active)
  const clients=kind==='MCP clients'
  const projects=l.info?.projects.filter(p=>p.id!==unassigned)??[]
  const {panel,status,busy,say}=useToolPanel(l,{projectId})
  return <section className="mcp-connections tools-dialog">
    <h3>{kind}</h3>
    {clients && <label>Client project<select value={projectId} disabled={busy} onChange={e=>{choose(e.target.value);say('')}}>
      <option value={unassigned} disabled>Choose a project</option>
      {projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
    </select></label>}
    {status && <p role="status" className="settings-status">{status}</p>}
    {clients && projectId===unassigned?<p>{projects.length?'Choose the project this client will connect to.':'Create a project in Data before pairing a client.'}</p>:
      panel && <fieldset disabled={busy}>{clients?<Clients {...panel} key={projectId} projectId={projectId}/>:<LocalServers {...panel}/>}</fieldset>}
  </section>
}
