import { z } from 'zod'

const label=(max:number)=>z.string().min(1).max(max).refine(s=>s.isWellFormed() && !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(s))
export function webLink(raw:unknown){
  if(typeof raw!=='string'||raw.length>4096||!/^(?:https?):\/\/[^/]/i.test(raw)||
    /[\\\p{C}\s]/u.test(raw))return
  try {
    const url=new URL(raw)
    if(!url.username && !url.password && url.hostname && ['http:','https:'].includes(url.protocol))return url.href
  }catch{/* Invalid provider link. */}
}
// Keep ordinary query strings intact. Treat common signed links as
// session-only even when their provider does not supply an expiry field.
function lifetime(href:string){
  const u=new URL(href)
  const params=new Map([...u.searchParams].map(([k,v])=>[k.toLowerCase(),v]))
  if(u.hash.includes('='))for(const [k,v] of new URLSearchParams(u.hash.slice(1)))params.set(k.toLowerCase(),v)
  const signed=[...params.keys()].some(k=>/^(?:sig|signature|token|expires|expiry|access_token|api[-_]?key|session_token|x-(?:amz|goog)-(?:signature|credential|security-token|expires))$/.test(k))
  if(!signed)return
  const date=params.get('expires') ?? params.get('expiry') ?? params.get('se') ?? params.get('exp')
  const when=date && /^\d{1,13}$/.test(date)?Number(date)*(date.length<=10?1000:1):Date.parse(date ?? '')
  let expiry=when
  for(const prefix of ['x-amz-','x-goog-']){
    const stamp=params.get(prefix+'date')?.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/)
    const seconds=params.get(prefix+'expires')
    if(stamp && seconds && /^\d{1,7}$/.test(seconds)){
      const end=Date.UTC(+stamp[1]!,+stamp[2]!-1,+stamp[3]!,+stamp[4]!,+stamp[5]!,+stamp[6]!)+Number(seconds)*1000
      expiry=Number.isFinite(expiry)?Math.min(expiry,end):end
    }
  }
  return {temporary:true,...(Number.isSafeInteger(expiry) && {expires:Math.max(1,expiry)})}
}
export const source=z.strictObject({
  url:label(4096).refine(v=>!!webLink(v)),title:label(512),start:z.int().nonnegative().optional(),
  end:z.int().positive().optional(),temporary:z.boolean().optional(),expires:z.int().positive().optional(),
  origin:label(128).optional()
}).transform(s=>{
  const signed=lifetime(s.url)
  if(signed?.expires)s.expires=Math.min(s.expires ?? Infinity,signed.expires)
  if(signed || s.expires)s.temporary=true
  return s
})
export const formats={'image/png':'png','image/jpeg':'jpg','image/webp':'webp','image/gif':'gif','application/pdf':'pdf',
  'text/plain':'txt','text/markdown':'md','application/json':'json','text/csv':'csv','application/zip':'zip',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':'xlsx',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document':'docx','application/octet-stream':'bin'}
export const maxFile=12*1024*1024
export const maxAnswer=24*1024*1024
export const attachment=z.strictObject({
  id:z.string().uuid(),mime:z.enum(Object.keys(formats) as [keyof typeof formats,...(keyof typeof formats)[]]),
  size:z.int().positive().max(maxFile),name:label(128).refine(s=>!/[\\/<>:"|?*]/.test(s)),origin:label(128)
})
export const usage=z.strictObject({
  input:z.int().nonnegative().optional(),output:z.int().nonnegative().optional(),cached:z.int().nonnegative().optional(),
  reasoning:z.int().nonnegative().optional(),window:z.int().positive().optional(),requests:z.int().positive().optional()
})
export const resultSchema=z.strictObject({sources:z.array(source).max(100),files:z.array(attachment).max(12),
  activity:z.array(label(512)).max(96),usage:usage.optional(),attribution:z.array(label(512)).max(24).optional()})
export const portableResult=resultSchema.extend({files:z.array(attachment.omit({id:true}).extend({
  data:z.string().min(4).max(Math.ceil(maxFile/3)*4)
})).max(12)})
export type ResultMeta=z.infer<typeof resultSchema>
export type Attachment=z.infer<typeof attachment>
export type WebSource=z.infer<typeof source>
export type Usage=z.infer<typeof usage>
export type ResultFile=Omit<Attachment,'size'|'id'> & {data:string}
// Providers produce data, never a desktop file path or an executable URL.
export type ResultPart={grounded?:boolean;sources?:WebSource[];files?:ResultFile[];activity?:string[];usage?:Usage;attribution?:string[]}
const owner={conversationId:z.string().uuid(),answerId:z.string().uuid()}
export const resultAction=z.discriminatedUnion('op',[
  z.strictObject({...owner,op:z.literal('source'),index:z.int().min(0).max(99)}),
  z.strictObject({...owner,op:z.literal('image'),id:z.string().uuid()}),
  z.strictObject({...owner,op:z.literal('save'),id:z.string().uuid()})
])
export type ResultAction=z.infer<typeof resultAction>
export function citation(url:unknown,title?:unknown,start?:unknown,end?:unknown,origin?:string):WebSource|undefined{
  const href=webLink(url)
  if(!href)return
  const name=typeof title==='string'?title.replace(/[\p{C}]/gu,' ').trim().slice(0,512):''
  return {url:href,...lifetime(href),title:name||new URL(href).hostname,...(origin && {origin}),
    ...(typeof start==='number' && Number.isSafeInteger(start) && start>=0 && typeof end==='number' &&
      Number.isSafeInteger(end) && end>start && {start,end})}
}
export function offsetSources(sources:WebSource[],offset:number){
  return sources.map(v=>v.start===undefined||v.end===undefined?v:{...v,start:v.start+offset,end:v.end+offset})
}
