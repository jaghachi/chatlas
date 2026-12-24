import { createHash } from 'node:crypto'
import { object, sensitiveModelText } from '../guards'
import { check, Fault } from '../../core/errors'
import { type NativeDetails, type RuntimeOverrides, type SandboxMode } from '../../core/runtime'
import { positive } from '../../core/capabilities'
import type { Stdio } from './stdio'

export function digest(value:unknown){
  return createHash('sha256').update(JSON.stringify(value,(_key,item)=>
    object(item)?Object.fromEntries(Object.keys(item).sort().map(k=>[k,item[k]])):item)).digest('hex')
}
export class ConfigurationIssue extends Fault {
  constructor(readonly detail:string){super('runtimePolicy')}
}
const flags=['shell_tool','unified_exec','hooks','plugins','apps','memories','multi_agent','multi_agent_v2','code_mode',
  'computer_use','in_app_browser','image_generation','skill_search','skill_mcp_dependency_install']
const label=(v:unknown):v is string=>typeof v==='string' && /^[a-zA-Z0-9_.:-]{1,80}$/.test(v) && !sensitiveModelText(v)
function environmentRefs(v:Record<string,unknown>){
  return [v.bearer_token_env_var,...Array.isArray(v.env_vars)?v.env_vars:[],
    ...object(v.env_http_headers)?Object.values(v.env_http_headers):[]]
    .filter((name):name is string=>typeof name==='string' && /^[a-z_][a-z_0-9]{0,127}$/i.test(name) && !!process.env[name])
}

// Older Windows CLIs can register the selected folder during thread/start.
// Track this one entry separately so we can require a one-way transition
// after checking the effective permissions. Keep every other setting bound.
function revision(c:Record<string,unknown>,cwd:string) {
  if(object(c.windows) && c.windows.sandbox==='elevated' && object(c.projects)){
    const { [cwd.toLowerCase()]:entry,...others }=c.projects
    if(object(entry) && entry.trust_level==='trusted' && Object.keys(entry).length===1)
      return {revision:digest({...c,projects:Object.keys(others).length?others:null}),registered:true}
  }
  return {revision:digest(c),registered:false}
}

export async function configuration(io:Stdio,cwd:string) {
  const {config:c,layers}=await io.call('config/read',{cwd,includeLayers:true})
  check(object(c),'runtimeProtocol')
  if(c.forced_login_method && c.forced_login_method!=='chatgpt')
    throw new ConfigurationIssue('This Codex profile requires API billing. Use a ChatGPT Codex profile or select an API connection in Direct chat.')
  // Recent App Server versions report the built-in ChatGPT endpoint even
  // when no configuration layer overrides it. Reject all other destinations.
  if((c.model_provider && c.model_provider!=='openai') ||
    (c.chatgpt_base_url!=null && c.chatgpt_base_url!=='https://chatgpt.com/backend-api/' &&
      c.chatgpt_base_url!=='https://chatgpt.com/backend-api') || c.openai_base_url ||
    c.experimental_thread_store_endpoint || (object(c.model_providers) && c.model_providers.openai))
    throw new ConfigurationIssue('This Codex profile uses a custom destination. Select a Codex profile with the built-in OpenAI service and recheck.')
  const features:Record<string,boolean>={}
  if(object(c.features))for(const flag of flags)if(typeof c.features[flag]==='boolean')features[flag]=c.features[flag]
  const native:NativeDetails={
    servers:[],features,capabilities:{dynamicTools:false},
    ...(c.sandbox_mode==='read-only'||c.sandbox_mode==='workspace-write'||c.sandbox_mode==='danger-full-access'?{sandbox:c.sandbox_mode}:{}),
    ...(label(c.default_permissions) && {profile:c.default_permissions}),
    ...(c.approval_policy==='untrusted'||c.approval_policy==='never'||c.approval_policy==='on-request'?{approval:c.approval_policy}:
      object(c.approval_policy) && object(c.approval_policy.granular)?{approval:'granular'}:{}),
    ...(c.approvals_reviewer==='user'||c.approvals_reviewer==='auto_review'||c.approvals_reviewer==='guardian_subagent'?{reviewer:c.approvals_reviewer}:{}),
    ...(c.web_search==='disabled'||c.web_search==='cached'||c.web_search==='live'?{search:c.web_search}:{})
  }
  check((!c.default_permissions||native.profile) && (!c.sandbox_mode||native.sandbox) &&
    (!c.approval_policy||native.approval) && (!c.approvals_reviewer||native.reviewer),'runtimeProtocol')
  const references=new Set<string>()
  if(object(c.mcp_servers)) for(const [name,server] of Object.entries(c.mcp_servers)) {
    if(!object(server)||server.enabled===false)continue
    native.servers.push({name:label(name)?name:'Configured server',required:server.required===true})
    // Only user/managed layers may opt into an existing environment variable.
    // A repository cannot add a new credential to the CLI environment.
    const configs=Array.isArray(layers)?layers.filter(layer=>object(layer) && !layer.disabledReason && object(layer.name)
      && object(layer.config) && object(layer.config.mcp_servers) && object(layer.config.mcp_servers[name])):[]
    if(configs.some(l=>l.name.type==='project'))continue
    for(const l of configs)if(['mdm','system','enterpriseManaged','user'].includes(l.name.type)){
      const names=environmentRefs(l.config.mcp_servers[name])
      for(const ref of environmentRefs(server))if(names.includes(ref))references.add(ref)
    }
  }
  check(native.servers.length<=512,'runtimeProtocol')
  native.servers.sort((a,b)=>a.name.localeCompare(b.name))
  return {native,references:[...references].sort(),workspace:c.forced_chatgpt_workspace_id ?? null,
    context:positive(c.model_context_window),model:c.model,effort:c.model_reasoning_effort,
    ...revision(c,cwd),approval:c.approval_policy,network:object(c.sandbox_workspace_write)&&c.sandbox_workspace_write.network_access===true}
}
export type Configuration=Awaited<ReturnType<typeof configuration>>

// These are read-only discovery calls. Never start a thread to probe a tool.
export async function discoverFeatures(io:Stdio,config:Configuration,version:string) {
  const native=config.native
  const [major,minor]=version.split('.').map(Number)
  native.capabilities.dynamicTools=!!major || (minor ?? 0)>=146
  // The legacy transcript omits client tool calls even in a "full" turn.
  native.capabilities.paginatedHistory=!!major || (minor ?? 0)>=146
  const caps=await io.call('modelProvider/capabilities/read',{}).catch(()=>null)
  if(caps)for(const key of ['webSearch','imageGeneration'] as const)
    if(typeof caps[key]==='boolean')native.capabilities[key]=caps[key]
  const modes=await io.call('collaborationMode/list',{}).catch(()=>null)
  native.capabilities.plan=Array.isArray(modes?.data) && modes.data.some(m=>object(m) && m.mode==='plan')
  let cursor:string|undefined
  for(let page=0;page<10;page++){
    const result=await io.call('experimentalFeature/list',{limit:100,...(cursor && {cursor})}).catch(()=>null)
    if(!result||!Array.isArray(result.data))break
    for(const row of result.data)if(object(row) && typeof row.name==='string' && flags.includes(row.name) &&
        typeof row.enabled==='boolean' && native.features[row.name]===undefined)native.features[row.name]=row.enabled
    if(!result.nextCursor||typeof result.nextCursor!=='string'||result.nextCursor===cursor)break
    cursor=result.nextCursor
  }
}
// A collaboration preset takes precedence over ordinary turn options. Pin the
// reviewed model and effort, and let the CLI supply its native Plan instructions.
export function planMode(model:string,effort?:string){
  return {mode:'plan',settings:{model,reasoning_effort:effort ?? null,developer_instructions:null}}
}
export function threadOptions(settings:RuntimeOverrides){
  return {...(settings.approval && {approvalPolicy:settings.approval}),
    ...(settings.reviewer && {approvalsReviewer:settings.reviewer}),
    ...(settings.sandbox && {sandbox:settings.sandbox}),
    ...(settings.search && {config:{web_search:settings.search}})}
}

export function effectivePolicy(ready:Record<string,unknown>,config:Configuration,settings:RuntimeOverrides) {
  const {approvalPolicy,approvalsReviewer,sandbox,activePermissionProfile:profile}=ready
  const approval=settings.approval ?? config.approval
  const reviewer=settings.reviewer ?? config.native.reviewer
  check((approval?digest(approval)===digest(approvalPolicy):approvalPolicy==='untrusted'||approvalPolicy==='on-request'||
    object(approvalPolicy)&&object(approvalPolicy.granular)) && (reviewer?reviewer===approvalsReviewer:
    ['user','auto_review','guardian_subagent'].includes(String(approvalsReviewer))) && object(sandbox),'runtimePolicy')
  const levels:Record<SandboxMode,number>={'read-only':0,'workspace-write':1,'danger-full-access':2}
  const actual=sandbox.type==='readOnly'?'read-only':sandbox.type==='workspaceWrite'?'workspace-write':
    sandbox.type==='dangerFullAccess'?'danger-full-access':undefined
  const expected=settings.sandbox ?? config.native.sandbox
  if(config.native.profile && !settings.sandbox){
    check(object(profile) && profile.id===config.native.profile && actual && (actual!=='danger-full-access' ||
      config.native.profile===':danger-full-access'),'runtimePolicy')
    return config.native.profile
  }
  check(actual && levels[actual]<=levels[expected ?? 'workspace-write'],'runtimePolicy')
  if(expected && actual!=='danger-full-access')
    check(sandbox.networkAccess===false || (expected!=='read-only' && (config.network||expected==='danger-full-access')),'runtimePolicy')
  return actual
}
