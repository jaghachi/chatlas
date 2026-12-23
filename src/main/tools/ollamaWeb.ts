import { randomUUID } from 'node:crypto'
import { check,Fault } from '../../core/errors'
import { citation,webLink,type WebSource } from '../../core/results'
import type { SettingsAction } from '../../core/routing'
import type { Vault } from '../credentials/vault'
import { object } from '../guards'
import { readBounded } from '../providers/assets'
import { discardBody,request,type Transport } from '../providers/http'
import type { SQLiteStore } from '../storage'
import { digest,scrub } from './target'
import { query,queryTool,type ServiceSpec } from './shared'

const origin='https://ollama.com/api'
const owner='ollama-web'
export class OllamaWeb {
  constructor(readonly store:SQLiteStore,private readonly vault:Vault,private readonly transport:Transport=fetch){}
  private reference(){
    const row=this.store.library.db.prepare('SELECT choices FROM service_rules WHERE owner=?').get(owner)
    const ref:unknown=row && JSON.parse(String(row.choices))
    if(typeof ref==='string' && /^[a-f0-9-]{36}$/.test(ref))return ref
  }
  status(){
    const ref=this.reference()
    return {connected:!!ref && this.vault.has(ref),mode:this.vault.mode}
  }
  async configure(action:Extract<SettingsAction,{op:'web'}>){
    const prior=this.reference()
    const ref=randomUUID()
    if(action.key)await this.vault.put(ref,{kind:'web',profileId:owner,key:action.key})
    try{
      this.store.atomic(db=>{
        check(db.prepare('SELECT 1 FROM conversations WHERE id=?').get(action.chat),'history')
        check(db.prepare('UPDATE tool_revision SET revision=revision+1 WHERE singleton=1 AND revision=?').run(action.revision).changes,'changed')
        if(action.key)db.prepare('INSERT OR REPLACE INTO service_rules VALUES(?,?)').run(owner,JSON.stringify(ref))
        else db.prepare('DELETE FROM service_rules WHERE owner=?').run(owner)
      })
    }catch(error){
      if(action.key)this.vault.remove(ref)
      throw error
    }
    if(prior && (await this.vault.get(prior))?.kind==='web')this.vault.remove(prior)
  }
  services():ServiceSpec[]{
    const ref=this.reference()
    if(!ref || !this.vault.has(ref))return []
    const current=()=>check(this.reference()===ref && this.vault.has(ref),'changed')
    return (['search','fetch'] as const).map(family=>{
      const path=family==='search'?'/web_search':'/web_fetch'
      const stamp=digest([owner,ref,path])
      const tool=queryTool(family)
      if(family==='fetch')tool.description='Read a public page with Ollama web fetch. Supply the full HTTP or HTTPS URL as query.'
      return {service:{id:stamp,family,name:'Ollama web',account:'Ollama cloud key',destination:origin+path,
        execution:'online',usage:'Online service · Ollama account limits'},stamp,tool,check:current,invoke:async(args,ctx)=>{
        const parsed=query.safeParse(args)
        check(parsed.success,'toolSchema')
        const value=parsed.data.query
        const url=family==='fetch'?webLink(value):undefined
        check(family==='search'||url,'toolSchema')
        current()
        const secret=await this.vault.get(ref)
        current()
        check(secret?.kind==='web' && secret.profileId===owner && !value.includes(secret.key),'keyRequired')
        ctx.guard()
        const response=await request(this.transport,origin+path,{method:'POST',signal:ctx.signal,
          headers:{Authorization:'Bearer '+secret.key,'Content-Type':'application/json'},
          body:JSON.stringify(url?{url}:{query:value,max_results:5})},60_000)
        if(!response.ok){
          await discardBody(response)
          throw new Fault(response.status===401?'keyInvalid':response.status===403?'apiDenied':response.status===429?'rate':
            [404,410,502,503].includes(response.status)?'toolUnavailable':'cloudError')
        }
        const bytes=await readBounded(response,2097152,ctx.signal)
        ctx.guard()
        check(!bytes.includes(secret.key),'toolSchema')
        let data:unknown
        try{data=JSON.parse(bytes.toString('utf8'))}catch{throw new Fault('toolSchema')}
        check(object(data),'toolSchema')
        const items=url?[{...data,url}]:data.results
        check(Array.isArray(items),'toolSchema')
        const sources:WebSource[]=[],parts:string[]=[]
        for(const item of items.slice(0,5)){
          if(!object(item))continue
          const source=citation(item.url,item.title,undefined,undefined,'Ollama web')
          if(!source)continue
          sources.push(source)
          const ref=source.temporary?new URL(source.url).hostname:source.title+'\n'+source.url
          parts.push(ref+'\n'+(typeof item.content==='string'?item.content.slice(0,url?15000:2800):''))
        }
        return {text:scrub(parts.join('\n\n')) || 'No matching pages.',result:{sources,usage:{requests:1}}}
      }}
    })
  }
}
