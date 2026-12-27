import type { RefObject } from 'react'
import { Bot,FolderOpen,ListChecks,RefreshCw,Unplug } from 'lucide-react'
import { contextCeiling,inputBudget,minimumInput } from '../../../core/capabilities'
import { describePolicy,type RuntimeStatus } from '../../../core/runtime'
import type { Pick } from './useRunPicker'
import './RuntimePicker.css'

const help:Record<RuntimeStatus['state'],string>={
  idle:'Choose a local project to check the Codex CLI. Runs can send input to OpenAI.',
  missing:'Codex was not found. Install the official CLI locally, then recheck.',
  incompatible:'This CLI does not support the required App Server protocol. Update Codex and recheck.',
  signin:'Sign in to the Codex CLI with ChatGPT, then recheck. API keys are not used.',
  empty:'Codex reported no visible text models. Check your account access, then recheck.',
  blocked:'Codex could not verify this project or service. Choose another folder or recheck the local installation.',
  offline:'Codex disconnected. Check the local installation and recheck to start a fresh session.',
  hub:'Codex runs are available only on the standalone desktop. This workspace uses a hub.',
  project:'Choose an accessible local project directory.',
  ready:''
}

export function RuntimePicker({run,locked,panel}:{run:Pick;locked:boolean;panel:RefObject<HTMLElement|null>}) {
  const {status,caps,model,budget,context,known,effort,invalidEffort}=run
  const {catalog,workspace,state}=status
  const busy=run.busy || locked
  const description=state!=='ready'?status.detail ?? help[state]:run.changed?'The account or project changed. Select a model again.':
    model && !known?'Model removed. Select another Codex model.':
    run.plan && !run.canPlan?'Plan mode is unavailable. Recheck Codex or turn off Plan mode.':
    invalidEffort?'Reasoning effort unavailable. Review the current runtime options.':status.detail ?? help[state]
  const ceiling=contextCeiling(caps)
  const maximum=caps.maxContext && caps.maxContext>budget.context ? caps.maxContext : undefined
  return <section ref={panel} className="runtime-picker" aria-label="Codex runtime">
    <div className="run-top"><Bot/><strong>Codex</strong>{status.version && <span>{status.version}</span>}
      {(run.canPlan || run.plan) && <button type="button" className="run-mode" aria-label="Plan mode" aria-pressed={run.plan}
        title={run.plan?'Return to default mode (/default)':'Use Codex Plan mode (/plan)'} disabled={busy}
        onClick={()=>run.setPlan(!run.plan)}><ListChecks/>{run.plan?'Plan on':'Plan'}</button>}
      <span className="run-spacer"/>
      {state!=='hub' && <>
        <button aria-label={workspace?'Change project':'Choose project'} disabled={busy} onClick={()=>run.action('choose')}>
          <FolderOpen/>{workspace?'Change project':'Choose project'}</button>
        <button aria-label="Recheck Codex" disabled={busy} onClick={()=>run.action('recheck')}><RefreshCw className={run.busy?'spin':''}/>Recheck</button>
        {catalog && <button aria-label="Disconnect Codex" title="End the local Codex session" disabled={busy}
          onClick={()=>run.action('disconnect')}><Unplug/></button>}
      </>}
    </div>
    {workspace && <details className="run-path" title={workspace}><summary>{workspace.split(/[\\/]/).at(-1)}</summary>{workspace}</details>}
    {(run.busy || description) && <p role="status">{run.busy?'Checking local Codex…':description}</p>}
    {known && invalidEffort && !caps.efforts?.length && <button disabled={busy}
      onClick={()=>run.tune({effort:caps.defaultEffort})}>Use runtime default</button>}
    {status.native && <details className="run-policy">
      <summary title="Native Codex settings">{describePolicy(status.native,run.scoped.levels.effective,run.searchLabel)}</summary>
      {known && <div>{model} · {run.plan?'Plan mode':'Default mode'} · {effort ?? 'Default effort'}</div>}
      {!!maximum && <div>Catalog maximum · {maximum.toLocaleString()} tokens. Codex controls the active window.</div>}
      <div>Codex enforces the effective permissions for this folder. A stricter system policy can limit these settings.</div>
      {status.native.servers.map((s,i)=><div key={i}>MCP · {s.name} · {s.status ?? 'Configured'}{s.required?' · Required':''}</div>)}
      {Object.entries(status.native.features).map(([name,active])=><div key={name}>{name.replaceAll('_',' ')} · {active?'Enabled':'Off in Codex'}</div>)}
      {status.native.capabilities.webSearch===false && <div>Web search unavailable from this Codex provider</div>}
      {status.native.capabilities.imageGeneration===false && <div>Image generation unavailable from this Codex provider</div>}
    </details>}
    {status.native?.servers.filter(s=>s.status==='failed').map((s,i)=><p role="status" key={i}>{s.name} failed to start. Check this MCP connection and recheck Codex.</p>)}
    {catalog && <div className="run-fields">
      <label>Codex model<select data-setting="model" aria-label="Codex model" disabled={busy} value={model} onChange={e=>run.select(e.target.value)}>
        {!known && <option value={model} disabled>{model?model+' (unavailable)':'Select a model'}</option>}
        {catalog.models.map(id=><option key={id} value={id}>{catalog.names?.[id] || id}</option>)}
      </select></label>
      <label>Reasoning effort<select data-setting="effort" aria-label="Reasoning effort" disabled={busy || !caps.efforts?.length} value={effort ?? ''} onChange={e=>run.tune({effort:e.target.value})}>
        {(!effort || invalidEffort || !caps.efforts?.length) && <option disabled value={effort ?? ''}>{invalidEffort?'Unavailable':effort ?? (caps.efforts?.length?'Select effort':'Runtime default')}</option>}
        {caps.efforts?.map(e=><option key={e} value={e}>{e}{e===caps.defaultEffort?' · Default':''}</option>)}
      </select></label>
      <label>Context window<input data-setting="context" aria-label="Context window" type="number" min={minimumInput+1} max={ceiling} disabled={!known || busy} placeholder={caps.runtimeContext?.toLocaleString() ?? 'Codex managed'}
        value={context ?? ''} onChange={e=>run.tune({context:e.target.value?Number(e.target.value):undefined})}/></label>
    </div>}
    {catalog && known && <p>{!budget.context ? ceiling?'Clear the manual limit or enter up to '+ceiling.toLocaleString()+' tokens.':'Set a verified window in tokens for this account, project and model.' :
      (context?'Manual window':caps.runtimeContext?'Codex window':'Codex managed · Chatlas planning cap')+' · '+budget.context.toLocaleString()+' tokens'+
      (budget.maxInput?' · '+inputBudget(budget).toLocaleString()+' for input':'')}</p>}
  </section>
}
