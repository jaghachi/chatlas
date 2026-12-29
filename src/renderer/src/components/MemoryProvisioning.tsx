import {useState} from 'react'
import {Server} from 'lucide-react'
import {issues} from '../../../core/contracts'
import {policyModel} from '../../../core/memoryPolicy'
import type {MemoryProps} from './MemorySettings'

export function Provisioning({config,admin,busy,projects,integrated}:MemoryProps){
  const {provisioning:profile,connections,defaults}=config
  const serverId=defaults.policy?.server??defaults.policy?.personal
  const server=defaults.provider==='gbrain'&&connections.find(c=>c.id===serverId)
  const [base,edit]=useState(profile?.base??''),[secret,write]=useState('')
  const [automatic,enable]=useState(profile?.automatic??false),[selected,pick]=useState<string[]>([])
  const model=policyModel(config)
  const pending=projects.filter(p=>{
    const n=model.nodes.get(p.id)!
    return n.provider==='gbrain'&&!n.binding.connection&&!connections.some(c=>c.owner===p.id)
  })
  const ids=pending.filter(p=>selected.includes(p.id)).map(p=>p.id)
  return <article className="memory-form">
    <h3><Server/>Project source provisioning</h3>
    <p>Optional. A separate service can create a private source for each project. Only the workspace ID, project ID, server address and grant requirements leave Chatlas. The service needs its own scoped token.</p>
    <p>Workspace ID · <code>{config.workspaceId}</code></p>
    {!server&&<p>Choose GBrain and a saved connection in Memory, then apply defaults to configure this service.</p>}
    {profile&&<>
      <p>{profile.base} · {!profile.active?'Different or inactive server':profile.unlocked?'Configured':'Token required'}<br/>
        {profile.automatic?'Automatic for new projects':'Manual requests only'} · {profile.endpoint}</p>
      <button disabled={busy||!profile.active||!profile.unlocked} onClick={()=>void admin({op:'testProvisioner',id:profile.id})}>
        Test provisioning access</button>
      <small>Checks the saved token, workspace and server address. Creating a project source is a separate step.</small>
      <button disabled={busy} onClick={()=>void admin({op:'removeProvisioner',id:profile.id,confirmed:true})}>Disconnect provisioning and clear token</button>
      <small>Existing project connections stay in place. Revoke the provisioning grant separately on the server.</small>
    </>}
    {server&&<details open={!!profile&&!profile.unlocked}>
      <summary>{profile?'Replace provisioning settings':'Connect provisioning service'}</summary>
      <form className="memory-form" onSubmit={async e=>{
        e.preventDefault()
        write('')
        await admin({op:'provisioner',server:server.id,base,secret,automatic,confirmed:true})
      }}>
        <p>GBrain · {server.endpoint}</p>
        <label>Provisioning base URL<input type="url" required value={base} maxLength={2048} onChange={e=>{edit(e.target.value);write('')}}/></label>
        {!integrated&&<label>Provisioning token<input type="password" autoComplete="off" required maxLength={8192} value={secret} onChange={e=>write(e.target.value)}/></label>}
        <p>Use the service token only. Keep the GBrain owner credential on the host. {config.vault==='protected'?'Your device protects this token.':'Tokens last for this session only.'}</p>
        <label className="check"><input type="checkbox" checked={automatic} onChange={()=>enable(!automatic)}/>Automatically provision new GBrain projects</label>
        <p>New projects inherit workspace capture settings. Projects created outside the importer also inherit workspace sharing. Importing requires separate approval for source creation and keeps new sources private.</p>
        <button disabled={busy||!integrated&&!secret.trim()||!base.trim()} className="primary">{integrated?'Choose token file and test provisioning':'Test and save provisioning'}</button>
      </form>
    </details>}
    {!integrated&&profile?.active&&profile.unlocked&&!!pending.length&&<>
      <strong>Pending assignments</strong>
      <p>The service will create or recover a single-source grant for each selection. Chatlas verifies ownership before applying the project’s current sharing and capture rules.</p>
      <div className="memory-checks">{pending.map(p=>{
        const issue=profile.errors[p.id],running=profile.running.includes(p.id)
        return <label key={p.id} className="check">
          <input type="checkbox" disabled={busy||running} checked={selected.includes(p.id)}
            onChange={()=>pick(selected.includes(p.id)?selected.filter(id=>id!==p.id):[...selected,p.id])}/>
          <span>{p.name} · {model.nodes.get(p.id)!.mode}{running?' · Setting up…':''}
            {issue&&<span className="settings-error"> · {issues[issue]}</span>}</span>
        </label>
      })}</div>
      <div className="settings-actions">
        <button disabled={busy||!!profile.running.length} onClick={()=>pick(pending.map(p=>p.id))}>Select pending projects</button>
        <button className="primary" disabled={busy||!ids.length||!!profile.running.length} onClick={async()=>{
          if(await admin({op:'provision',id:profile.id,projects:ids,stamp:config.stamp,confirmed:true}))pick([])
        }}>Provision selected · {ids.length}</button>
      </div>
    </>}
  </article>
}
