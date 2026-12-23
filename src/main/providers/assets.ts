import { check } from '../../core/errors'
import { formats,maxFile,maxAnswer,type Attachment,type ResultFile,type ResultPart,type Usage } from '../../core/results'
import { discardBody,request,type Transport } from './http'
import { object } from '../guards'

export function imageFile(data:unknown,origin:string,name='Generated image'):ResultFile{
  check(typeof data==='string' && data.length<=Math.ceil(maxFile/3)*4,'cloudStream')
  const mime=data.startsWith('iVBORw0KGgo')?'image/png':data.startsWith('/9j/')?'image/jpeg':
    data.startsWith('UklGR')?'image/webp':data.startsWith('R0lGOD')?'image/gif':undefined
  check(mime,'cloudStream')
  return {data,mime,name,origin}
}
export function addFile(result:ResultPart,file:ResultFile){
  const files=result.files ??= []
  check(files.length<12 && files.reduce((n,f)=>n+f.data.length,file.data.length)<=Math.ceil(maxAnswer/3)*4+32,'budget')
  files.push(file)
}

// Content is fetched only through a provider adapter's fixed API route.
// Never attach a bearer header to a model-written URL, including redirects.
export async function readBounded(response:Response,max:number,signal:AbortSignal){
  if(!response.ok || response.redirected || !response.body || Number(response.headers.get('content-length'))>max){
    await discardBody(response)
    check(false,'cloudStream')
  }
  const chunks:Uint8Array[]=[]
  let size=0
  const reader=response.body.getReader()
  try{
    for(;;){
      signal.throwIfAborted()
      const {done,value}=await reader.read()
      if(done)break
      check((size+=value.byteLength)<=max,'budget')
      chunks.push(value)
    }
  }finally{
    await reader.cancel().catch(()=>{})
    reader.releaseLock()
  }
  signal.throwIfAborted()
  check(size>0,'cloudStream')
  return Buffer.concat(chunks)
}
export async function download(transport:Transport,url:string,headers:Record<string,string>,signal:AbortSignal,
    name:string,origin:string):Promise<ResultFile>{
  const response=await request(transport,url,{method:'GET',headers,signal},60_000)
  const data=(await readBounded(response,maxFile,signal)).toString('base64')
  const type=response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  let mime=type && Object.hasOwn(formats,type)?type as Attachment['mime']:'application/octet-stream'
  if(mime==='application/octet-stream'){
    const ext=name.split('.').at(-1)?.toLowerCase()
    mime=(Object.keys(formats) as Attachment['mime'][]).find(k=>formats[k]===ext) ?? mime
  }
  return {name,origin,mime,data}
}
export function tokens(n:unknown){
  return typeof n==='number' && Number.isSafeInteger(n) && n>=0?n:undefined
}
export function responseUsage(usage:unknown):Usage|undefined{
  if(!object(usage))return
  const input=tokens(usage.input_tokens),output=tokens(usage.output_tokens)
  const cached=object(usage.input_tokens_details)?tokens(usage.input_tokens_details.cached_tokens):undefined
  const reasoning=object(usage.output_tokens_details)?tokens(usage.output_tokens_details.reasoning_tokens):undefined
  if([input,output,cached,reasoning].some(n=>n!==undefined))
    return {requests:1,input,output,cached,reasoning}
}
