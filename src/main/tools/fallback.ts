import type { Connections } from '../../core/connections'
import type { Route } from '../../core/contracts'
import { check,Fault } from '../../core/errors'
import { familyNames,googleConflict,type NativeSearch,type Selection } from '../../core/routing'
import type { Ask } from '../../core/reviews'
import { hostedRequest,type Dispatch,type ServiceSpec } from './shared'
import { scrub } from './target'

// A failed read can change destinations only with a new decision. Never retry
// a mutation, an untrusted result, a refused call or an uncertain delivery.
export async function nativeRead(error:unknown,selection:Selection,route:Route,args:Record<string,unknown>,
    ctx:Dispatch,ask:Ask|undefined,connections:Connections,search?:NativeSearch):ReturnType<ServiceSpec['invoke']>{
  const {family,service}=selection
  if(!ask || !service || !selection.native || selection.state!=='service' ||
    !['search','fetch','social','maps'].includes(family) || !(error instanceof Fault) ||
    !['toolUnavailable','cloudOffline','cloudBusy'].includes(error.issue))throw error
  const codex=route.profile.provider==='codex'
  if(codex && (family!=='search'||!search))throw error
  // A server binding may also carry fixed resource selectors. Only a single
  // bounded query may cross over to the native service, never the full object.
  const values=[args.query,args.text,args.url].filter((s):s is string=>typeof s==='string' && !!s.trim())
  const input=values[0]
  if(!input || input.length>4096 || values.length!==1 || !input.isWellFormed() || scrub(input)!==input)throw error
  const writer=route.profile
  const grounded=writer.provider==='gemini' && (family==='search'||family==='maps')
  if(grounded && googleConflict(route.model,[...route.routing?.native ?? [],family],true))throw error
  const {guard,signal}=ctx
  guard()
  const reply=await ask({title:'Use native '+familyNames[family].toLowerCase()+' once?',
    origin:writer.label+' · '+route.model+' · '+(writer.account ?? writer.destination)+'\n'+writer.usage,
    detail:service.name+' is unavailable. '+(grounded?
      'Allow this Gemini reply to use its own grounding tool when it continues.':
      'Send this input in a separate request to the same model. This can use additional '+(codex?'Codex plan usage in a read-only session.':'provider quota and incur charges.'))+
      '\n\n'+input+'\n\nThe saved service choice will stay unchanged.',allow:'Use native once'},signal)
  guard()
  check(reply.allow,'toolDenied')
  if(grounded){
    // Grounding results are display-only. They must never be copied into
    // function output or relayed to another model.
    check(route.routing && !route.routing.native.includes('files'),'toolUnavailable')
    route.routing.native.push(family)
    return {text:'The selected service is unavailable. Native '+familyNames[family]+' is now authorized for this query. Use it to finish your answer.'}
  }
  return codex?search!(input,signal,guard):hostedRequest(connections,route,family,input,ctx)
}
