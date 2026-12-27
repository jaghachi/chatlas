import { familyNames } from '../../../core/routing'
import { isVendor,vendors } from '../../../core/developer'
import { memo, useRef, useState } from 'react'
import { contextCeiling, contextSource, inputBudget, minimumInput, modelBudget,
  reasoningSource, reasoningState } from '../../../core/capabilities'
import { isLocal, issues, type Capabilities, type Catalog } from '../../../core/contracts'
import type { Organization } from '../organization'

interface Props {
  org: Organization
  catalog: Catalog
  model: string
}

const tokens = (value?: number) => value ? value.toLocaleString() : 'Unknown'

export function ContextSettings({ org, catalog, model }: Props) {
  const { id } = catalog.profile
  const local = isLocal(catalog.profile)
  const caps = catalog.capabilities?.[model] ?? {}
  const options = org.get('global', id, model)
  const manual = options.context
  const ceiling = contextCeiling(caps)
  const auto = modelBudget(caps, local)
  const current = modelBudget(caps, local, manual)
  const field = useRef<HTMLInputElement>(null)
  const previous = useRef(manual)
  const [invalid, setInvalid] = useState(false)
  function save(value?: number) {
    const next = { ...options }
    if (value === undefined) delete next.context
    else next.context = value
    org.update('global', next, id, model)
  }
  return <section className="context-settings">
    <h3>Context window <span className="source-tag">{contextSource(caps, catalog.cached, manual)}</span></h3>
    <div className="window-stats">
      <span>Automatic <strong>{tokens(auto.context)}</strong></span>
      {caps.maxContext && <span>Maximum <strong>{tokens(caps.maxContext)}</strong></span>}
      <span>Effective <strong>{tokens(current.context)}</strong></span>
    </div>
    {!auto.context && <small>{catalog.studio && catalog.studio.active !== model ?
      'Context window unknown. Load this model to check its runtime window.' :
      'Context window unknown. The provider did not supply a usable window. Enter a verified size to enable generation.'}</small>}
    <div className="window-controls">
      <label>Manual context window<input ref={field} type="number" placeholder="Automatic" defaultValue={manual ?? ''}
        min={minimumInput + 1} max={ceiling ?? Number.MAX_SAFE_INTEGER} step={1}
        onFocus={() => { previous.current = manual }}
        onChange={e => {
          const input = e.currentTarget
          const valid = input.validity.valid && (!input.value || !!modelBudget(caps, local, input.valueAsNumber).context)
          setInvalid(!valid)
          if (valid) save(input.value ? input.valueAsNumber : undefined)
        }}
        onBlur={e => {
          if (invalid) {
            e.currentTarget.value = String(previous.current ?? '')
            save(previous.current)
          }
          setInvalid(false)
        }}/></label>
      <button className="secondary" disabled={manual === undefined && !invalid} onClick={() => {
        field.current!.value = ''
        setInvalid(false)
        save()
      }}>Reset to automatic</button>
    </div>
    {(invalid || (manual !== undefined && !current.context)) && <small className="settings-error" role="alert">
      Enter a whole token count of at least {minimumInput + 1}{ceiling ? ' and at most ' + tokens(ceiling) : ''}, or reset to automatic.
    </small>}
    <small>Applies to this connection and model in every chat. {catalog.profile.provider === 'ollama'
      ? 'Larger windows can increase Ollama memory use.'
      : caps.endpoint === 'responses' ? 'Larger windows only change the Chatlas budget. Responses has no context-size switch and may reject long inputs.'
      : 'This controls the local budget. It cannot increase the server limit.'}</small>
  </section>
}

function describe(value: Capabilities[keyof Capabilities]) {
  if (value === undefined) return 'Unknown'
  if (Array.isArray(value)) return value.join(', ') || 'None'
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  return value.toLocaleString()
}

const fields: Partial<Record<keyof Capabilities, string>> = {
  architecture: 'Architecture capacity', providerContext: 'Provider window',
  connectionContext: 'Connection window', defaultContext: 'Default window',
  maxContext: 'Maximum window', runtimeContext: 'Loaded window', effectivePercent: 'Usable percentage',
  maxInput: 'Maximum input', maxOutput: 'Maximum output',
  efforts: 'Reasoning levels', defaultEffort: 'Default effort', advertisedEfforts: 'Advertised reasoning levels',
  inputs: 'Input modalities', outputs: 'Output modalities', streaming: 'Streaming', outputLimit: 'Output control',
  temperature: 'Temperature', topP: 'Top P', topK: 'Top K', tools: 'Tool calling', vision: 'Vision', structured: 'Structured output'
}

const endpointNames = { messages:'Messages',generateContent:'Stream GenerateContent',responses: 'Responses', chat: 'Chat Completions', ollama: 'Ollama chat' }
const behavior = {
  configurable: 'Configurable', fixed: 'Fixed by provider', unsupported: 'Unsupported', unknown: 'Unknown'
}
const sources = {
  catalog: 'Provider catalog', detail: 'Model details', cache: 'Cached', registry: 'Verified fallback',
  default: 'Provider default', rejected: 'Provider rejection'
}

const CatalogDetails = memo(function CatalogDetails({ catalog }: { catalog: Catalog }) {
  // Names help diagnose a missing entry. They never establish compatibility.
  const codex = /codex/i
  const matched = catalog.models.filter(id => codex.test(id) || codex.test(catalog.names?.[id] ?? ''))
  const excluded = catalog.excluded ?? []
  const codexExcluded = excluded.filter(row => codex.test(row.id))
  const otherExcluded = excluded.filter(row => !codex.test(row.id))
  const unverified = catalog.returned === undefined || catalog.issue === 'expiredCatalog' ||
    (catalog.issue === 'malformedCatalog' && !catalog.cached)
  return <>
    {(catalog.profile.provider === 'openai' || matched.length > 0 || codexExcluded.length > 0) &&
      <section className="codex-status">
        <h4>Codex names{catalog.cached && ' · Cached catalog'}</h4>
        {!matched.length && !codexExcluded.length
          ? <p>{unverified ? 'Could not verify whether any were returned. Refresh models.' :
            'The provider returned no models with Codex in their name or identifier.'}</p>
          : <>
            <p>{matched.length + codexExcluded.length} returned · {matched.length} available · {codexExcluded.length} excluded</p>
            {!!matched.length && <p>{matched.join(', ')}</p>}
            {codexExcluded.map(({ id, reason }, index) => <p key={index}><strong>{id}</strong> · {reason}</p>)}
          </>}
      </section>}
    <h4>Available models · Reasoning</h4>
    {!!catalog.images?.length && <p>Image services · {catalog.images.join(', ')}. Select them under Tool services.</p>}
    {catalog.models.length ? <ul className="reasoning-list">
      {catalog.models.map(id => {
        const caps = catalog.capabilities?.[id] ?? {}
        const state = reasoningState(caps)
        const source = reasoningSource(caps, catalog.cached)
        return <li key={id}>
          <strong>{id}</strong>
          <span>{behavior[state]} · {sources[source]}</span>
          {state === 'configurable' && !!caps.efforts?.length && <span>{caps.efforts.join(', ')}</span>}
          {state !== 'configurable' && !!caps.advertisedEfforts?.length &&
            <span>Advertised · {caps.advertisedEfforts.join(', ')}</span>}
          {caps.defaultEffort && <span>Default · {caps.defaultEffort}</span>}
          <span>Tool calls · {caps.tools===true?'Available':caps.tools===false?'Unsupported':'Unverified'}</span>
          {!!caps.hosted?.length && <span>Provider tools · {caps.hosted.map(f=>familyNames[f]).join(', ')}</span>}
        </li>
      })}
    </ul> : <p>None</p>}
    <h4>{codexExcluded.length ? 'Other excluded models' : 'Excluded models'}</h4>
    {otherExcluded.length ? <ul>
      {otherExcluded.map(({ id, reason }, index) => <li key={index}><strong>{id}</strong> · {reason}</li>)}
    </ul> : <p>None reported</p>}
  </>
})

export function DiscoveryDetails({ org, catalog, model, scope }: Props & { scope: string }) {
  const { id, authorization, label } = catalog.profile
  const caps = catalog.capabilities?.[model]
  const unavailableLevels = caps?.advertisedEfforts?.filter(level => !caps.efforts?.includes(level))
  const local = isLocal(catalog.profile)
  const type = local ? label : authorization === 'oauth' ? 'ChatGPT OAuth' : isVendor(catalog.profile.provider) ? vendors[catalog.profile.provider]+' API key':'OpenAI API key'
  const manual = org.get('global', id, model).context
  const limit = org.get(scope, id, model).limit ?? (scope !== 'global' ? org.inherited(scope, model,id).limit : undefined)
  const budget = modelBudget(caps ?? {}, local, manual, caps?.outputLimit ? limit : undefined)
  const available = catalog.models.includes(model)
  const refreshed = catalog.refreshedAt ? new Date(catalog.refreshedAt).toLocaleString() : 'No successful refresh'
  return <details className="discovery">
    <summary>Capabilities and discovery details</summary>
    <dl>
      <dt>Connection</dt><dd>{type}</dd>
      <dt>Last successful refresh</dt><dd>{refreshed}{catalog.cached && ' · Cached'}</dd>
      <dt>Last discovery error</dt><dd>{catalog.issue ? issues[catalog.issue] : 'None'}</dd>
      <dt>Catalog</dt><dd>{catalog.returned ?? 'Unknown'} returned · {catalog.models.length} compatible{catalog.images?.length ? ' · '+catalog.images.length+' image services':''} · {catalog.excluded?.length ?? 0} excluded</dd>
      {model && <><dt>Model identifier</dt><dd>{model}{!available && ' · Unavailable'}</dd></>}
      {available && caps && <>
        {caps.routeVersion && <><dt>Route version</dt><dd>{caps.routeVersion} · {caps.verification}</dd></>}
        {caps.quotaScope && <><dt>Quota</dt><dd>{catalog.profile.account ?? 'Shared provider default'}</dd></>}
        <dt>Request interface</dt><dd>{caps.endpoint ? endpointNames[caps.endpoint] : 'Unknown'}</dd>
        <dt>Reasoning</dt><dd>{behavior[reasoningState(caps)]}</dd>
        <dt>Reasoning source</dt><dd>{sources[reasoningSource(caps, catalog.cached)]}
          {caps.reasoningAt && ' · ' + new Date(caps.reasoningAt).toLocaleString()}</dd>
        <dt>Effective window</dt><dd>{tokens(budget.context)} · {contextSource(caps, catalog.cached, manual)}</dd>
        <dt>Reserved output</dt><dd>{tokens(budget.reserve)}</dd>
        <dt>Usable input</dt><dd>{tokens(inputBudget(budget))}</dd>
        {(Object.keys(fields) as (keyof Capabilities)[]).map(key =>
          key === 'advertisedEfforts' && !caps[key] ? null :
            <div className="capability" key={key}><dt>{fields[key]}</dt>
              <dd>{describe(caps[key])}{caps.fallback?.includes(key) && ' · Verified fallback'}</dd></div>)}
        {!!unavailableLevels?.length && (catalog.profile.provider === 'lmstudio' || reasoningState(caps) !== 'fixed') && <>
          <dt>Unavailable levels</dt><dd>{unavailableLevels.join(', ')} · {catalog.profile.provider === 'lmstudio'
            ? 'These native LM Studio options are unverified on Chat Completions.'
            : 'These modes cannot be sent as a fixed reasoning effort on this connection.'}</dd>
        </>}
        {caps.reference && <><dt>Verified fallback</dt><dd>{caps.reference}{caps.verifiedAt && ' · ' + caps.verifiedAt}</dd></>}
      </>}
    </dl>
    <CatalogDetails catalog={catalog}/>
  </details>
}
