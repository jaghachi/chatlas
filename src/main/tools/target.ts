import { createHash } from 'node:crypto'
import { createReadStream, realpathSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { DEFAULT_INHERITED_ENV_VARS, StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { Ajv } from 'ajv'
import { z } from 'zod'
import { webLink } from '../../core/results'
import { check, Fault } from '../../core/errors'
import { toolName, type Binding, type Candidate, type Connector, type Data, type Target } from '../../core/tools'

export function normalized(value:unknown):string {
  return JSON.stringify(value,(_key,item) => item && typeof item==='object' && !Array.isArray(item) ?
    Object.fromEntries(Object.entries(item).sort(([a],[b]) => a<b ? -1 : a>b ? 1 : 0)) : item)
}
export const digest = (value:unknown) => createHash('sha256').update(normalized(value)).digest('hex')
const unsafe = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/
const sensitive = /(?:\b(?:sk-|Bearer\s+|ghp_|xox[baprs]-)[\w.-]{8,}|-----BEGIN [^\r\n]*PRIVATE KEY|(?:token|password|secret|api[_-]?key|[?&](?:sig|signature|x-(?:amz|goog)-(?:signature|credential)))\s*[=:]\s*\S+)/gi
export const scrub = (text:string) => text.replace(sensitive,'[redacted]').replace(new RegExp(unsafe,'g'),'')
const unsafeName = /(?:^|[_-])(?:exec(?:ute)?|shell|command|cmd|powershell|sql|url|http|fetch|proxy|forward|eval|run|script|query_database|chatlas)(?:[_-]|$)/i
const envForbidden = /^(?:PATH|PATHEXT|SHELL|COMSPEC|HOME|USERPROFILE|CHATLAS.*|NODE.*|ELECTRON.*|LD_.*|DYLD_.*|PYTHON.*|BASH.*|ENV|SYSTEMROOT|OPENSSL.*|GIT_.*)$/
const asFile = (path:string) => !/^[\\/]{2}/.test(path) && !unsafe.test(path)

async function fileDigest(path:string) {
  const file = realpathSync(path)
  const stat = statSync(file)
  check(stat.isFile() && stat.size <= 536870912,'toolTarget')
  const hash = createHash('sha256')
  for await (const part of createReadStream(file)) hash.update(part)
  return [file,hash.digest('hex')]
}

// Review both the executable and any script/configuration files named in argv.
// No PATH search, shell expansion, inherited provider keys or imported commands.
export async function fingerprint(target:Target) {
  const { command,cwd,args,env } = target
  try {
    check([command,cwd].every(s => isAbsolute(s) && asFile(s)) && statSync(cwd).isDirectory() &&
      (process.platform!=='win32' || /\.exe$/i.test(command)) && env.every(k => !envForbidden.test(k)) &&
      new Set(env).size===env.length,'toolTarget')
    const files = [await fileDigest(command)]
    for (const arg of args) {
      check(asFile(arg) && arg===scrub(arg) && !/^--?(?:token|api-key|password|secret|eval|e|c)(?:$|=)/i.test(arg) &&
        !/^(?:https?|file):/i.test(arg),'toolTarget')
      const file = resolve(cwd,arg)
      if (statSync(file,{ throwIfNoEntry:false })?.isFile()) files.push(await fileDigest(file))
    }
    return digest({ target,cwd:realpathSync(cwd),files })
  } catch { throw new Fault('toolTarget') }
}

const scalar = z.strictObject({
  type:z.enum(['string','integer','number','boolean']),description:z.string().max(512).optional(),
  enum:z.array(z.union([z.string().max(256),z.number(),z.boolean()])).min(1).max(64).optional(),
  minimum:z.number().optional(),maximum:z.number().optional(),minLength:z.int().min(0).max(8192).optional(),
  maxLength:z.int().positive().max(8192).optional()
})
const shape = z.strictObject({ type:z.literal('object'),description:z.string().max(512).optional(),
  properties:z.record(toolName,scalar).optional(),required:z.array(toolName).max(24).optional(),
  additionalProperties:z.literal(false).optional(),$schema:z.string().max(128).optional() })

// Accept a deliberately small JSON Schema subset. Never compile a server's
// arbitrary regex, format, reference graph, custom vocabulary or output schema.
function schema(raw:unknown) {
  const parsed = shape.safeParse(raw)
  check(parsed.success && JSON.stringify(raw).length<=16384,'toolSchema')
  const { properties={},required=[] } = parsed.data
  check(Object.keys(properties).length<=24 && required.every(k => Object.hasOwn(properties,k)) &&
    Object.keys(properties).every(k => !['constructor','prototype','__proto__','chatlas_operation_id'].includes(k)),'toolSchema')
  return { type:'object' as const,properties,required,additionalProperties:false }
}
export function validateArgs(binding:Binding,args:Data) {
  check(Buffer.byteLength(JSON.stringify(args))<=16384,'toolSchema')
  const safe = schema(binding.inputSchema)
  const validator = new Ajv({ strict:true,addUsedSchema:false,ownProperties:true }).compile(safe)
  check(validator(args) && Object.values(args).every(value => typeof value!=='string' ||
    (value.length<=8192 && value.isWellFormed() && !unsafe.test(value) && scrub(value)===value)),'toolSchema')
  if(binding.family==='browser'){
    for(const [name,value] of Object.entries(args)){
      if(/^(url|href)$/i.test(name))check(webLink(value),'toolSchema')
      if(/^(ref|element|key|direction)$/i.test(name))check(typeof value==='string' && value.length<=256,'toolSchema')
    }
  }
  check(Object.entries(binding.constraints).every(([key,value]) => args[key]===value),'toolAccess')
}
export function constrain(tool:Candidate,constraints:Record<string,string>,browserWrite=false) {
  const { properties } = schema(tool.inputSchema)
  for (const key of Object.keys(constraints)) check(properties[key]?.type==='string','toolSchema')
  for (const [key,value] of Object.entries(properties)) {
    // Strings that may select a resource must be locked to an exact value.
    // Only bounded text fields on a reviewed tool may vary.
    if (browserWrite && value.type==='string' && /^(?:ref|element|url|href|key|direction)$/i.test(key))continue
    if (/^(?:body|text|query|comment|message|title|value|content)$/i.test(key)) continue
    if (/^(?:count|limit|offset)$/i.test(key) && value.type==='integer' && (value.minimum ?? -1)>=0 &&
      (value.maximum ?? Infinity)<=100) continue
    check(value.type==='string' && Object.hasOwn(constraints,key),'toolSchema')
  }
}
export function bounded(text:string,limit:number) {
  const value = scrub(text)
  check(value.trim().length && value.isWellFormed() && Buffer.byteLength(value)<=limit,'toolSchema')
  return value
}

type Session = { tools:Candidate[]; dispatch:(binding:Binding,args:Data,key:string) => Promise<string> }
export interface BrowserConnection {
  key:string
  check:()=>void
  expires:number
}
interface Idle {
  client:Client
  scope:BrowserConnection
  expiry:NodeJS.Timeout
}
export class LocalServers {
  private readonly active = new Map<Client,string>()
  private readonly idle=new Map<string,Idle>()
  private readonly running=new Map<string,Client>()
  private async stop(client:Client){
    for(const [key,row] of this.idle)if(row.client===client){
      this.idle.delete(key)
      clearTimeout(row.expiry)
    }
    if(this.active.delete(client))await client.close().catch(()=>{})
  }
  release(key?:string){
    for(const [id,row] of this.idle)if(!key || key===id)void this.stop(row.client)
    for(const [id,client] of this.running)if(!key || key===id)void this.stop(client)
  }
  revalidate(){
    for(const {client,scope} of this.idle.values()){
      try{scope.check()}catch{void this.stop(client)}
    }
  }
  close(id?:string) {
    for (const [client,current] of this.active) if (!id || id===current) void this.stop(client)
  }
  async use<T>(connector:Connector,signal:AbortSignal,run:(s:Session)=>Promise<T>,scope?:BrowserConnection):Promise<T> {
    const { target } = connector
    check(connector.enabled && !signal.aborted,'toolTarget')
    check(await fingerprint(target)===connector.digest,'toolChanged')
    check(!signal.aborted,'toolTarget')
    const env:Record<string,string> = {}
    // The official transport merges defaults even when env is specified.
    for (const key of DEFAULT_INHERITED_ENV_VARS) env[key]=(key==='SYSTEMROOT' ? process.env[key] : undefined) ?? ''
    target.env.forEach((name,i) => {
      const value=process.env[connector.envRefs[i]!]
      check(value && !value.includes('\0'),'toolTarget')
      env[name]=value
    })
    scope?.check()
    check(!scope || !this.running.has(scope.key),'toolAccess')
    const kept=scope && this.idle.get(scope.key)
    if(kept){
      this.idle.delete(kept.scope.key)
      clearTimeout(kept.expiry)
    }
    const client = kept?.client ?? new Client({ name:'chatlas-host',version:'1' },{ capabilities:{},logger:{} })
    this.active.set(client,connector.id)
    if(scope)this.running.set(scope.key,client)
    let success=false
    const stop = () => { void this.stop(client) }
    client.onclose=stop
    signal.addEventListener('abort',stop,{ once:true })
    try {
      if(!kept){
        const transport = new StdioClientTransport({ ...target,env,stderr:'ignore',maxBufferSize:262144 })
        await client.connect(transport,{ signal,timeout:8000 })
      }
      const info = client.getServerVersion()
      check(info && !/chatlas/i.test(info.name),'toolTarget')
      const listing = await client.request({ method:'tools/list',params:{} },{ signal,timeout:8000 })
      check(!listing.nextCursor && listing.tools.length<=128,'toolSchema')
      const seen = new Set<string>()
      const tools:Candidate[] = []
      for (const row of listing.tools) {
        check(!seen.has(row.name),'toolSchema')
        seen.add(row.name)
        if (!toolName.safeParse(row.name).success || row.name!==scrub(row.name) || unsafeName.test(row.name) || row.outputSchema) continue
        try {
          const description = row.description || row.name
          check(description.length<=1024 && description===scrub(description),'toolSchema')
          const inputSchema = schema(row.inputSchema)
          new Ajv({ strict:true }).compile(inputSchema)
          tools.push({ name:row.name,description,inputSchema,digest:digest({ info,row,target:connector.digest }) })
        } catch { /* Unsupported definitions are never published. */ }
      }
      const value=await run({ tools,dispatch:async (binding,args,key) => {
        const result = await client.callTool({ name:binding.original,arguments:args,
          _meta:{ 'chatlas.local/operation':key } },{ signal,timeout:15000 })
        check(!result.isError && result.content.length>0 && result.content.length<=32 && !result.structuredContent,'toolSchema')
        return bounded(result.content.map(part => {
          check(part.type==='text','toolSchema')
          return part.text
        }).join('\n'),binding.limit)
      } })
      success=true
      return value
    } catch (error) { throw error instanceof Fault ? error : new Fault('toolTarget') }
    finally {
      signal.removeEventListener('abort',stop)
      if(scope)this.running.delete(scope.key)
      if(scope && this.active.has(client) && success && !signal.aborted && scope.expires>Date.now()){
        if(this.idle.size>=12)void this.stop(this.idle.values().next().value!.client)
        const expiry=setTimeout(stop,Math.min(scope.expires-Date.now(),20*60000)).unref()
        this.idle.set(scope.key,{client,scope,expiry})
      }else await this.stop(client)
    }
  }
}
