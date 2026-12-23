import type { Profile } from '../../core/contracts'
import { check,Fault } from '../../core/errors'
import { type ResultPart,maxAnswer } from '../../core/results'
import { cloudModelName,object } from '../guards'
import { addFile,imageFile,readBounded,responseUsage,tokens } from './assets'
import { request,type Transport } from './http'

type Row=Record<string,unknown>
export function imageModel(provider:string,model:string,row:Row){
  if(!cloudModelName(model)||row.hidden===true||row.available===false||row.disabled===true||row.eligible===false||
    row.is_eligible===false||row.has_access===false||row.supported_in_api===false||row.visible===false||
    row.enabled===false||['disabled','retired','unavailable'].includes(String(row.status))||
    row.shutdown_date!=null && !(Date.parse(String(row.shutdown_date))>Date.now()))return false
  if(provider==='gemini'){
    const methods=row.supportedGenerationMethods
    if(!Array.isArray(methods))return false
    return methods.includes('generateContent') && /^gemini-(?:\d(?:\.\d)?-(?:flash(?:-lite)?|pro)-image|nano-banana-[\d.]+)(?:-preview)?$/.test(model)
      || methods.includes('predict') && /^imagen-[\d.]+-(?:(?:fast|ultra)-)?generate-\d+$/.test(model)
  }
  if(row.object && row.object!=='model')return false
  if(provider==='openai')return /^gpt-image-(?:1(?:\.5|-mini)?|2(?:\.[56](?:-sunburst|-flare)?)?)(?:-\d{4}-\d{2}-\d{2})?$/.test(model) ||
    Array.isArray(row.supported_endpoints) && row.supported_endpoints.some(s=>s==='/v1/images/generations'||s==='/images/generations')
  if(provider==='grok')return /^grok-imagine-image(?:-pro|-[\d.]+)?$/.test(model)
  return false
}

// Media adapters accept one prompt on an account-listed model. They are never
// a text completion, a transcript upload, or a retry of another request.
export async function generateImage(transport:Transport,profile:Profile,model:string,prompt:string,headers:Record<string,string>,
    secret:string,signal:AbortSignal,guard:()=>void,accept:(response:Response)=>Promise<void>){
  check(profile.authorization==='apiKey' && prompt.trim() && prompt.length<=4096 && !prompt.includes(secret),'toolAccess')
  const gemini=profile.provider==='gemini',imagen=gemini && model.startsWith('imagen-')
  const path=gemini?'/models/'+encodeURIComponent(model)+(imagen?':predict':':generateContent'):'/images/generations'
  const body=imagen?{instances:[{prompt}],parameters:{sampleCount:1}}:gemini?
    {contents:[{role:'user',parts:[{text:prompt}]}],generationConfig:{responseModalities:['TEXT','IMAGE'],candidateCount:1}}:
    {model,prompt,n:1,...(profile.provider==='grok' && {response_format:'b64_json'})}
  guard()
  const response=await request(transport,profile.destination+path,{method:'POST',signal,
    headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(body)},600000)
  await accept(response)
  const data=await readBounded(response,Math.ceil(maxAnswer/3)*4+1048576,signal)
  guard()
  let value:unknown
  try{value=JSON.parse(data.toString('utf8'))}catch{throw new Fault('cloudStream')}
  check(object(value) && !data.includes(secret),'cloudStream')
  const origin=profile.label.slice(0,100)
  const result:ResultPart={usage:responseUsage(value.usage) ?? {requests:1}}
  if(imagen){
    check(Array.isArray(value.predictions),'cloudStream')
    for(const item of value.predictions)if(object(item))addFile(result,imageFile(item.bytesBase64Encoded,origin))
  }else if(gemini){
    check(Array.isArray(value.candidates) && value.candidates.length===1,'cloudStream')
    const candidate=value.candidates[0]
    check(object(candidate) && candidate.finishReason==='STOP' && object(candidate.content) && Array.isArray(candidate.content.parts),'toolUnavailable')
    for(const item of candidate.content.parts)
      if(object(item) && item.thought!==true && object(item.inlineData))addFile(result,imageFile(item.inlineData.data,origin))
    const usage=value.usageMetadata
    if(object(usage))result.usage={requests:1,input:tokens(usage.promptTokenCount),output:tokens(usage.candidatesTokenCount)}
  }else{
    check(Array.isArray(value.data),'cloudStream')
    for(const item of value.data)if(object(item))addFile(result,imageFile(item.b64_json,origin))
  }
  check(result.files?.length,'toolUnavailable')
  return result
}
