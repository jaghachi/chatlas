import { createHash,randomUUID } from 'node:crypto'
import { check } from './errors'
import { attachment,formats,maxAnswer,maxFile,resultSchema,source,usage,type Attachment,
  type ResultFile,type ResultMeta,type ResultPart,type Usage } from './results'

export type ResultBytes={id:string;data:Uint8Array}
export function decode(data:string,mime:Attachment['mime']){
  check(typeof data==='string' && data.length<=Math.ceil(maxFile/3)*4 && data.length%4===0,'toolSchema')
  const bytes=Buffer.from(data,'base64')
  check(bytes.length>0 && bytes.length<=maxFile && bytes.toString('base64')===data,'toolSchema')
  const signature=bytes.subarray(0,12).toString('hex')
  if(mime==='image/png')check(signature.startsWith('89504e470d0a1a0a'),'toolSchema')
  if(mime==='image/jpeg')check(signature.startsWith('ffd8ff'),'toolSchema')
  if(mime==='image/webp')check(signature.startsWith('52494646') && signature.endsWith('57454250'),'toolSchema')
  if(mime==='image/gif')check(/^47494638(37|39)61/.test(signature),'toolSchema')
  if(mime==='application/pdf')check(signature.startsWith('25504446'),'toolSchema')
  return bytes
}
export function filename(name:string,mime:Attachment['mime']){
  const base=name.split(/[\\/]/).at(-1)?.replace(/\.[^.]+$/,'').replace(/[^\p{L}\p{N} _-]/gu,'_').trim().slice(0,100)
  return (base && !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(base)?base:'attachment')+'.'+formats[mime]
}
export function addUsage(old:Usage|undefined,next:Usage):Usage{
  const updated={...old}
  for(const [k,v] of Object.entries(next)){
    const key=k as keyof Usage
    if(v!==undefined)updated[key]=key==='window'?v:(old?.[key] ?? 0)+v
  }
  return updated
}

export class ResultBuffer {
  readonly meta:ResultMeta={sources:[],files:[],activity:[]}
  readonly bytes:ResultBytes[]=[]
  private readonly seen=new Set<string>()
  private size=0
  activity(value:string){
    const label=value.replace(/[\p{C}]/gu,' ').trim().slice(0,500)
    if(!label || label===this.meta.activity.at(-1) || !label.isWellFormed())return
    if(this.meta.activity.length>=96)this.meta.activity.shift()
    this.meta.activity.push(label)
  }
  private file(file:ResultFile){
    check(Object.hasOwn(formats,file.mime),'toolSchema')
    const data=decode(file.data,file.mime)
    const key=createHash('sha256').update(data).digest('hex')
    if(this.seen.has(key))return
    check(this.size+data.length<=maxAnswer && this.bytes.length<12,'budget')
    const id=randomUUID()
    const meta=attachment.safeParse({id,size:data.length,mime:file.mime,origin:file.origin,name:filename(file.name,file.mime)})
    check(meta.success,'toolSchema')
    this.meta.files.push(meta.data)
    this.bytes.push({id,data})
    this.size+=data.length
    this.seen.add(key)
  }
  push(part:ResultPart){
    for(const label of part.activity ?? [])this.activity(label)
    for(const item of part.sources ?? []){
      if(this.meta.sources.length===100)break
      const parsed=source.safeParse(item)
      if(!parsed.success)continue
      const key=JSON.stringify([item.url,item.start,item.end])
      if(!this.seen.has(key)){this.seen.add(key);this.meta.sources.push(parsed.data)}
    }
    for(const file of part.files ?? [])this.file(file)
    const measured=usage.safeParse(part.usage)
    if(measured.success)this.meta.usage=addUsage(this.meta.usage,measured.data)
    for(const label of part.attribution ?? []){
      const list=this.meta.attribution ??= []
      if(!list.includes(label) && list.length<24 && label.length>0 && label.length<=512 &&
        label.isWellFormed() && !/[\p{C}]/u.test(label))list.push(label)
    }
  }
  finish(text:string){
    const {sources,files,activity,usage,attribution}=this.meta
    if(!sources.length && !files.length && !activity.length && !usage && !attribution?.length)return
    for(const s of sources){
      if(s.start===undefined || s.end===undefined || s.start>=s.end || s.end>text.length ||
        !text.slice(s.start,s.end).isWellFormed()){delete s.start;delete s.end}
    }
    return resultSchema.parse(this.meta)
  }
}
