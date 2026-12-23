import { z } from 'zod'
import type { Review,ReviewField } from '../../core/reviews'
import { realpathSync,statSync } from 'node:fs'
import { isAbsolute,relative,sep } from 'node:path'
import { object } from '../guards'
import { type Options,within } from './launch'
import { type Notification, type Stdio,untilStopped } from './stdio'

export function decline(io:Stdio,row:Notification) {
  if(row.id===undefined)return
  switch(row.method){
    case 'item/permissions/requestApproval':io.reply(row.id,{scope:'turn',permissions:{}});return
    case 'item/fileChange/requestApproval':
    case 'item/commandExecution/requestApproval':{
      const choices=row.params.availableDecisions
      const decision=Array.isArray(choices)&&!choices.includes('decline')?'cancel':'decline'
      io.reply(row.id,{decision})
      return
    }
    case 'mcpServer/elicitation/request':io.reply(row.id,{action:'decline',content:null,_meta:null});return
    case 'item/tool/requestUserInput':io.reply(row.id,{answers:{}});return
    case 'item/tool/call':io.reply(row.id,{success:false,contentItems:[]});return
    default:io.reply(row.id)
  }
}
function ordinaryFile(request:unknown,cwd:string) {
  if(!object(request) || request.network || !object(request.fileSystem))return
  const fs=request.fileSystem
  if(fs.write!=null && (!Array.isArray(fs.write) || fs.write.length))return
  let file:unknown
  if(fs.entries!=null) {
    if(!Array.isArray(fs.entries) || fs.entries.length!==1 || fs.entries[0]?.access!=='read' ||
      fs.entries[0]?.path?.type!=='path') return
    file=fs.entries[0].path.path
    if(fs.read!=null && (!Array.isArray(fs.read) || fs.read.length!==1 || fs.read[0]!==file))return
  } else if(Array.isArray(fs.read) && fs.read.length===1)file=fs.read[0]
  if(typeof file!=='string' || !isAbsolute(file) || !within(cwd,file) || /[\p{C}]/u.test(file) ||
    relative(cwd,file).split(sep).some(p=>p.startsWith('.') || p.includes(':')))return
  try {
    const path=realpathSync.native(file)
    const stat=statSync(path)
    return path===file && within(cwd,path) && stat.isFile() && stat.nlink===1 ? path:undefined
  } catch {return}
}

// An approval is for exactly one ordinary project file in the current turn.
// Do not echo a server-supplied permission object, command, reason or policy.
export async function approveRead(io:Stdio,row:Notification,cwd:string,model:string,signal:AbortSignal,
                                  approve:Options['approve'],guard:()=>void) {
  const p=row.params
  if(!approve || row.method!=='item/permissions/requestApproval' || row.id===undefined || p.cwd!==cwd ||
     p.environmentId!=null || typeof p.itemId!=='string') {decline(io,row);return false}
  const path=ordinaryFile(p.permissions,cwd)
  if(!path){decline(io,row);return false}
  guard()
  const yes=await untilStopped(approve({workspace:cwd,path,model,signal}),signal)
  guard()
  if(!yes || ordinaryFile(p.permissions,cwd)!==path){decline(io,row);return false}
  io.reply(row.id,{scope:'turn',permissions:{fileSystem:{read:[path],write:null}}})
  return true
}

type Question=Review & {result:(answers:string[])=>Record<string,unknown>}
const safe=z.string().min(1).max(8192).refine(s=>!/[\0\u202a-\u202e\u2066-\u2069]/u.test(s))
const permission=z.strictObject({
  network:z.strictObject({enabled:z.boolean().nullable()}).nullish(),
  fileSystem:z.strictObject({
    read:z.array(safe).max(200).nullish(),write:z.array(safe).max(200).nullish(),
    globScanMaxDepth:z.number().int().nonnegative().optional(),
    entries:z.array(z.strictObject({access:z.enum(['read','write','deny']),path:z.union([
      z.strictObject({type:z.literal('path'),path:safe}),z.strictObject({type:z.literal('glob_pattern'),pattern:safe}),
      z.strictObject({type:z.literal('special'),value:z.strictObject({
        kind:z.enum(['root','minimal','project_roots','tmpdir','slash_tmp','unknown']),
        path:safe.optional(),subpath:safe.nullish()})})
    ])})).max(200).optional()
  }).nullish()
})
const pretty=(v:unknown)=>JSON.stringify(v,null,2)
const key=z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/).refine(s=>!['__proto__','constructor','prototype'].includes(s))
function fields(schema:unknown){
  const spec=z.object({type:z.literal('object'),required:z.array(key).optional(),
    properties:z.record(key,z.object({title:safe.optional(),description:safe.optional(),type:z.enum(['string','number','integer','boolean']),
    enum:z.array(safe).min(1).max(100).optional(),oneOf:z.array(z.object({const:safe})).min(1).max(100).optional()}))}).safeParse(schema)
  if(!spec.success)return
  const entries=Object.entries(spec.data.properties)
  if(entries.length>24 || spec.data.required?.some(k=>!Object.hasOwn(spec.data.properties,k)))return
  const fields:ReviewField[]=entries.map(([name,f])=>({
    prompt:[name,f.title,f.description].filter(Boolean).join(' · '),type:f.type==='string'?'text':f.type,
    required:!!spec.data.required?.includes(name),choices:f.enum ?? f.oneOf?.map(x=>x.const)
  }))
  return {fields,result:(values:string[])=>({action:'accept',_meta:null,
    content:Object.fromEntries(entries.flatMap(([k,f],i)=>{
      const value=values[i]
      return value?[[k,f.type==='string'?value:f.type==='boolean'?value==='true':Number(value)]]:[]
    }))})}
}
function question(row:Notification,origin:string,edits:unknown):Question|undefined {
  const p=row.params
  const reason=typeof p.reason==='string'?p.reason:''
  const environment=typeof p.environmentId==='string'?'Environment · '+p.environmentId:''
  const details=(...items:unknown[])=>[...items,environment,reason].filter(Boolean).join('\n\n')
  const accept=()=>({decision:'accept'})
  switch(row.method){
    case 'item/commandExecution/requestApproval':{
      if(p.availableDecisions!=null && (!Array.isArray(p.availableDecisions)||!p.availableDecisions.includes('accept')))return
      const network=p.networkApprovalContext
      if(network!=null && (!object(network)||!safe.safeParse(network.host).success||typeof network.protocol!=='string'))return
      if(!network && (!safe.safeParse(p.command).success||!safe.safeParse(p.cwd).success))return
      const extra=p.additionalPermissions
      if(extra && !permission.safeParse(extra).success)return
      return {origin,title:network?'Allow network access?':'Run this command?',allow:'Allow once',
        detail:details(network && pretty(network),p.cwd && 'Folder · '+p.cwd,p.command,extra && pretty(extra)),result:accept}
    }
    case 'item/fileChange/requestApproval':{
      const changes=z.array(z.object({path:safe,kind:z.object({type:z.enum(['add','delete','update']),move_path:safe.nullish()}),
        diff:z.string().max(400_000)})).min(1).max(200).safeParse(edits)
      if(!changes.success)return
      return {origin,title:'Apply these file changes?',allow:'Apply once',result:accept,
        detail:details(p.grantRoot && 'Requested root · '+p.grantRoot,...changes.data.map(({path,kind,diff})=>
          kind.type+' · '+path+(kind.move_path?' → '+kind.move_path:'')+'\n'+diff))}
    }
    case 'item/permissions/requestApproval':{
      const grant=permission.safeParse(p.permissions)
      if(!grant.success || (!grant.data.fileSystem && !grant.data.network?.enabled) || !safe.safeParse(p.cwd).success)return
      return {origin,title:'Grant Codex access for this turn?',allow:'Allow this turn',
        detail:details('Folder · '+p.cwd,pretty(grant.data)),result:()=>({scope:'turn',permissions:grant.data})}
    }
    case 'item/tool/requestUserInput':{
      const questions=z.array(z.object({id:key,header:z.string(),question:safe,isOther:z.boolean(),isSecret:z.boolean(),
        options:z.array(z.object({label:safe,description:z.string().optional()})).max(100).nullish()})).min(1).max(24).safeParse(p.questions)
      if(!questions.success || new Set(questions.data.map(q=>q.id)).size!==questions.data.length)return
      return {origin,title:'Codex has a question',allow:'Send answers',detail:'These answers go to the active Codex turn.',
        fields:questions.data.map(q=>({prompt:[q.header,q.question].filter(Boolean).join(' · '),required:true,
          type:q.isSecret?'password':'text',choices:q.options?.map(v=>v.label),other:q.isOther})),
        result:values=>({answers:Object.fromEntries(questions.data.map((q,i)=>[q.id,{answers:[values[i]]}]))})}
    }
    case 'mcpServer/elicitation/request':{
      if(!safe.safeParse(p.serverName).success || !safe.safeParse(p.message).success)return
      const base={origin:origin+'\nMCP · '+p.serverName,title:'Request from a Codex connector'}
      if(p.mode==='url' && typeof p.url==='string' && p.url.length<8192){
        if(!URL.canParse(p.url))return
        const url=new URL(p.url)
        if(url.protocol!=='https:'||url.username||url.password)return
        return {...base,link:url.href,detail:details(p.message,url.origin),allow:'I finished',result:()=>({action:'accept',content:null,_meta:null})}
      }
      if(p.mode!=='form' && p.mode!=='openai/form')return
      const form=fields(p.requestedSchema)
      if(form)return {...base,...form,detail:details(p.message,'Only send information you trust this connector to receive.'),allow:'Send to connector'}
    }
  }
}

export async function respond(io:Stdio,row:Notification,cwd:string,model:string,signal:AbortSignal,
    options:Options,guard:()=>void,changes:unknown){
  if(!options.review)return approveRead(io,row,cwd,model,signal,options.approve,guard)
  const request=question(row,'Codex · '+model+'\nProject · '+cwd,changes)
  if(!request || row.id===undefined || request.detail.length>440_000 ||
     /[\0\u202a-\u202e\u2066-\u2069]/u.test(JSON.stringify(request))){
    decline(io,row)
    return false
  }
  guard()
  const {result,...view}=request
  const answer=await untilStopped(options.review(view,signal),signal)
  guard()
  if(!answer.allow){decline(io,row);return false}
  io.reply(row.id,result(answer.values ?? []))
  return true
}
