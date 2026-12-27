import { z } from 'zod'
import type { Profile } from './contracts'

// Only public, credential-free endpoints may be sent to a provider. Signed
// URLs, auth headers and the project's private MCP transports stay separate.
const publicEndpoint=z.string().max(512).refine(value=>{
  if(!/^https:\/\/(?:[a-zA-Z0-9-]{1,63}\.)+[a-zA-Z]{2,63}(?:\/[\w./-]*)?$/.test(value) ||
     /(?:\.\.|sk-|xai-|AIza|bearer|password|access_token)/i.test(value))return false
  try{
    const {hostname}=new URL(value)
    return !/\.(?:local|internal|localhost|home|lan|arpa)$/i.test(hostname)
  }catch{return false}
})
export const resources=z.strictObject({
  skills:z.array(z.string().regex(/^(?:skill_[a-zA-Z0-9_-]{1,128}|openai-[a-z0-9-]{1,80})@(?:[1-9][0-9]{0,8}|latest)$/)).max(8).optional(),
  stores:z.array(z.string().regex(/^(?:fileSearchStores\/)?[a-zA-Z0-9_-]{1,160}$/)).max(8).optional(),
  endpoint:publicEndpoint.optional(),
  names:z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)).max(32).optional()
})
export type Resources=z.infer<typeof resources>
export const hostedKinds=['files','shell','connectors'] as const
export type HostedKind=typeof hostedKinds[number]
export const hostedId=z.string().regex(/^[a-f0-9]{64}$/)
export const hostedSelection=z.partialRecord(z.enum(hostedKinds),hostedId)
export const hostedInput=z.strictObject({
  name:z.string().trim().min(1).max(80).refine(s=>!/[\x00-\x1f\x7f]|\b(?:sk-|xai-|AIza|bearer|password|access_token)/i.test(s)),
  kind:z.enum(hostedKinds),value:resources
})
export const hostedSettings=z.strictObject({
  connections:z.array(hostedInput.extend({id:hostedId})),selected:hostedSelection
})
export type HostedSettings=z.infer<typeof hostedSettings>
export type HostedConnection=HostedSettings['connections'][number]
export type ResourceAccount=HostedSettings & {profile:Profile;scope:string;value:Resources}

export function hostedKindsFor(profile:Profile){
  return hostedKinds.filter(k=>k==='files'?profile.provider!=='claude':k==='shell'?profile.provider==='openai':profile.provider!=='gemini')
}

// A connection belongs to exactly one selector. Choosing a file store must
// never enable a public MCP destination or change a shell skill.
export function validHostedInput(profile:Profile,{kind,value}:z.infer<typeof hostedInput>){
  if(!validateResources(profile,value))return false
  const {stores,skills,endpoint}=value
  if(kind==='files')return !!stores?.length && !skills && !endpoint && !value.names
  if(kind==='shell')return !!skills?.length && !stores && !endpoint && !value.names
  return !!endpoint && !stores && !skills
}

export function selectedResources({connections,selected}:HostedSettings){
  const value:Resources={}
  for(const kind of hostedKinds){
    if(!selected[kind])continue
    const connection=connections.find(c=>c.id===selected[kind] && c.kind===kind)
    if(!connection)return
    Object.assign(value,connection.value)
  }
  return value
}

export function supportsResources(profile:Profile){
  return profile.authorization==='apiKey' && ['openai','gemini','grok','claude'].includes(profile.provider)
}
export function validateResources(profile:Profile,value:Resources){
  if(!supportsResources(profile) || !resources.safeParse(value).success)return false
  const {provider}=profile
  const {stores=[],endpoint,names=[],skills=[]}=value
  if(skills.length && (provider!=='openai' || new Set(skills.map(s=>s.split('@')[0])).size!==skills.length))return false
  if(stores.length && (provider==='claude' || new Set(stores).size!==stores.length ||
    !stores.every(id=>provider==='openai'?/^vs_[A-Za-z0-9_-]+$/.test(id):
      provider==='gemini'?id.startsWith('fileSearchStores/'):!id.includes('/'))))return false
  if(endpoint && (provider==='gemini'||provider!=='openai' && !names.length))return false
  if(names.length && (!endpoint||new Set(names).size!==names.length))return false
  return !/(sk-[a-z0-9]|xai-|AIza|bearer|password|access_token)/i.test(JSON.stringify(value))
}
