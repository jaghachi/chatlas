import { citation,type ResultPart,type Usage,type WebSource } from '../../core/results'
import { object } from '../guards'

export function nativeResult(item:Record<string,unknown>):ResultPart|undefined{
  if(item.type==='imageGeneration' && item.status==='completed' && typeof item.result==='string' && item.result){
    const data=item.result.replace(/^data:image\/(?:png|webp|jpeg);base64,/,'')
    const mime=data.startsWith('/9j/')?'image/jpeg':data.startsWith('UklGR')?'image/webp':'image/png'
    return {files:[{data,mime,origin:'Codex',name:'Generated image'}]}
  }
  if(item.type==='webSearch'){
    const sources:WebSource[]=[]
    const add=(v:unknown)=>{
      if(!object(v))return
      const link=citation(v.url,v.title,undefined,undefined,'Codex')
      if(link)sources.push(link)
    }
    add(item.action)
    if(Array.isArray(item.results))item.results.slice(0,100).forEach(add)
    if(sources.length)return {sources}
  }
}
export function nativeUsage(raw:unknown):Usage|undefined{
  if(!object(raw)||!object(raw.last))return
  const count=(x:unknown)=>typeof x==='number' && Number.isSafeInteger(x) && x>=0?x:undefined
  const u=raw.last
  return {input:count(u.inputTokens),output:count(u.outputTokens),reasoning:count(u.reasoningOutputTokens),
    cached:count(u.cachedInputTokens),window:count(raw.modelContextWindow)||undefined}
}
