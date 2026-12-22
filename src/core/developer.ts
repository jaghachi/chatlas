import { z } from 'zod'
import { uid } from './graph'

export const vendors={ claude:'Claude',gemini:'Gemini',grok:'Grok' }
export type Vendor=keyof typeof vendors
export const isVendor=(s:string):s is Vendor=>Object.hasOwn(vendors,s)
const label=z.string().min(1).max(64).refine(value=>value.trim()===value &&
  value.isWellFormed() && !/[\x00-\x1f\x7f]|sk-|AIza|xai-|Bearer\s/i.test(value))
export const developerKey=z.strictObject({
  profileId:uid.nullable(),provider:z.enum(['claude','gemini','grok']),label,
  key:z.string().regex(/^[\x21-\x7e]{10,1024}$/),quota:label.optional(),
  workspace:z.string().regex(/^wrkspc_[A-Za-z\d]{8,80}$/).optional()
}).refine(i=>(!i.workspace || i.provider==='claude') &&
  ![i.label,i.quota,i.workspace].some(s=>s?.includes(i.key)) && !/^sk-unsloth-/i.test(i.key))
export type DeveloperKey=z.infer<typeof developerKey>
