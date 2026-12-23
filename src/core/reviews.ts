import { z } from 'zod'

export interface ReviewField {
  prompt:string
  required:boolean
  type:'text'|'password'|'number'|'integer'|'boolean'
  choices?:string[]
  other?:boolean
}
export interface Review {
  title:string
  origin:string
  detail:string
  allow:string
  fields?:ReviewField[]
  link?:string
}
export interface ReviewAnswer {allow:boolean;values?:string[]}
export type Ask=(question:Review,signal:AbortSignal)=>Promise<ReviewAnswer>
export type PendingReview=Review & {id:string}
export const reviewAction=z.discriminatedUnion('op',[
  z.strictObject({op:z.literal('status')}),
  z.strictObject({op:z.literal('stop'),id:z.string().uuid()}),
  z.strictObject({op:z.literal('open'),id:z.string().uuid()}),
  z.strictObject({op:z.literal('reply'),id:z.string().uuid(),allow:z.boolean(),
    values:z.array(z.string().max(4096).refine(s=>!s.includes('\0'))).max(24).optional()})
])
export type ReviewAction=z.infer<typeof reviewAction>
export function validAnswers(fields:ReviewField[]=[],values:string[]=[]){
  return fields.length===values.length && fields.every((f,i)=>{
    const v=values[i]!
    if(!v.trim())return !f.required
    if(f.choices && !f.other && !f.choices.includes(v))return false
    if(f.type==='boolean')return v==='true'||v==='false'
    if(f.type==='number'||f.type==='integer')
      return /^-?\d+(\.\d+)?$/.test(v) && Number.isFinite(Number(v)) && (f.type!=='integer'||Number.isSafeInteger(Number(v)))
    return true
  })
}
