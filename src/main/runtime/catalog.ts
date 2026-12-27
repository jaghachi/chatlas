import type { Catalog, Capabilities } from '../../core/contracts'
import { largestWindow,positive,reasoningLevels } from '../../core/capabilities'
import { check } from '../../core/errors'
import { cloudModelName,object,sensitiveModelText } from '../guards'
import { configuration,digest,type Configuration } from './policy'
export { digest } from './policy'
import type { Stdio } from './stdio'
import { modelMetadata,type Launch } from './launch'

type ModelWindows=Map<string,Pick<Capabilities,'defaultContext'|'maxContext'|'effectivePercent'>>
type Source={file:string;cwd:string;launch?:Launch}

// model/list owns account access, visibility, and model selection. The raw
// catalog has the window sizes missing from that RPC. Keep only numeric facts
// for the lifetime of this connection so review and dispatch agree.
async function readWindows(source:Source):Promise<ModelWindows>{
  const windows:ModelWindows=new Map()
  const data=await modelMetadata(source.file,source.cwd,source.launch).catch(()=>null)
  if(!object(data) || !Array.isArray(data.models))return windows
  const seen=new Set<string>()
  for(const row of data.models){
    if(!object(row)||row.visibility!=='list'||!cloudModelName(row.slug))continue
    if(seen.has(row.slug)){windows.delete(row.slug);continue}
    seen.add(row.slug)
    const defaultContext=largestWindow(row.default_context_window,row.context_window,row.context_length)
    const maxContext=largestWindow(row.max_context_window,row.max_context_length)
    const percent=positive(row.effective_context_window_percent)
    if(!defaultContext && !maxContext)continue
    windows.set(row.slug,{defaultContext,maxContext,
      ...(percent && percent<=100 && {effectivePercent:percent})})
  }
  return windows
}

export async function scopeFor(io:Stdio,cwd:string,file:string) {
  const config=await configuration(io,cwd)
  const {account}=await io.call('account/read',{refreshToken:false})
  check(object(account) && account.type==='chatgpt' && typeof account.email==='string' && account.email.trim(),'runtimeSignin')
  // No account email or credentials cross the process boundary to the UI.
  return {scope:digest(['codex',file,cwd,account.email,account.accountId,account.workspaceId ?? account.workspaceName,
    account.planType,config.workspace]),config}
}
export type Discovery={catalog:Catalog;primary?:string;bindings:Map<string,string>;windows:ModelWindows}
export async function list(io:Stdio,scope:string,config:Configuration,source?:Source|ModelWindows):Promise<Discovery> {
  const windows:ModelWindows=source instanceof Map?source:source?await readWindows(source):new Map()
  const bindings=new Map<string,string>()
  const names:Record<string,string>=Object.create(null)
  const capabilities:Record<string,Capabilities>=Object.create(null)
  const cursors=new Set<string>()
  let primary:string|undefined,cursor:string|undefined
  do {
    const page=await io.call('model/list',{limit:100,includeHidden:false,...(cursor && {cursor})})
    check(Array.isArray(page.data) && page.data.length<=1000 && cursors.size<100,'runtimeProtocol')
    for(const raw of page.data) {
      if(!object(raw) || raw.hidden!==false || !cloudModelName(raw.model) || !cloudModelName(raw.id) ||
        [raw.model,raw.id].some(s=>/(^|\/)codex-auto-review($|[.-])/i.test(s)) ||
        !Array.isArray(raw.inputModalities) || !raw.inputModalities.includes('text'))continue
      const model=raw.model
      check(!bindings.has(model),'runtimeProtocol')
      const levels=reasoningLevels(Array.isArray(raw.supportedReasoningEfforts)?
        raw.supportedReasoningEfforts.flatMap(v=>object(v) && typeof v.reasoningEffort==='string'?[v.reasoningEffort]:[]):[])
      const preferred=reasoningLevels([raw.defaultReasoningEffort])?.[0]
      const defaultEffort=typeof config.effort==='string' && levels?.includes(config.effort)?config.effort:
        preferred && (!levels?.length || levels.includes(preferred))?preferred:undefined
      const capacity=windows.get(model)
      const defaultContext=largestWindow(raw.defaultContextWindow,raw.contextWindow,raw.contextLength,capacity?.defaultContext)
      const maxContext=largestWindow(raw.maxContextWindow,raw.maxContextLength,capacity?.maxContext)
      // Codex accepts a per-thread window. The configured value is only a
      // candidate when neither catalog reports an explicit model maximum.
      const runtimeContext=maxContext ?? largestWindow(config.context,defaultContext)
      const reportedPercent=positive(raw.effectiveContextWindowPercent)
      const percent=reportedPercent && reportedPercent<=100 ? reportedPercent : capacity?.effectivePercent
      const cap:Capabilities={
        reasoning:levels?.length?'configurable':defaultEffort?'fixed':'unknown',reasoningSource:'catalog',
        ...(levels?.length && {efforts:levels}),...(defaultEffort && {defaultEffort}),
        ...(defaultContext && {defaultContext}),...(runtimeContext && {runtimeContext}),...(maxContext && {maxContext}),
        ...(percent && {effectivePercent:percent}),
        ...(positive(raw.maxOutputTokens) && {maxOutput:positive(raw.maxOutputTokens)}),
        streaming:true,inputs:['text'],outputs:['text'],routeVersion:'codex-app-server'
      }
      names[model]=typeof raw.displayName==='string' && raw.displayName.length<=128 &&
        !/[\p{C}]/u.test(raw.displayName) && !sensitiveModelText(raw.displayName)?raw.displayName:model
      capabilities[model]=cap
      bindings.set(model,digest([raw.id,model,cap,config.revision]))
      if(raw.isDefault===true && !primary)primary=model
    }
    if(page.nextCursor==null)break
    check(typeof page.nextCursor==='string' && page.nextCursor.length>0 && page.nextCursor.length<=4096 &&
      !cursors.has(page.nextCursor),'runtimeProtocol')
    cursor=page.nextCursor
    cursors.add(cursor)
  }while(cursor)
  // The profile-shaped route key is separate from all saved direct profiles.
  const id=[scope.slice(0,8),scope.slice(8,12),'4'+scope.slice(13,16),'8'+scope.slice(17,20),scope.slice(20,32)].join('-')
  const catalog:Catalog={scope,profile:{id,label:'Codex',provider:'codex',destination:'OpenAI via local Codex',
    authorization:'oauth',account:'Codex account · '+scope.slice(0,8),usage:'Signed-in Codex plan usage',available:true},
    models:[...bindings.keys()],names,capabilities,issue:null,refreshedAt:Date.now()}
  if(typeof config.model==='string' && bindings.has(config.model))primary=config.model
  return {catalog,primary,bindings,windows}
}
