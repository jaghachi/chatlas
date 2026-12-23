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
export type ResourceAccount={profile:Profile;scope:string;value:Resources}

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
