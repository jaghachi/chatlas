import type { DatabaseSync } from 'node:sqlite'
import { defaults, memoryBinding, memoryDefaults, type MemoryBinding } from '../../core/memory'
import { unassigned, type Project } from '../../core/library'
import { policyModel } from '../../core/memoryPolicy'
import { fingerprint } from './library'

export function grantSources(row:{readSources?:unknown;sourceId:unknown}) {
  const sources:string[]=JSON.parse(String(row.readSources??'[]'))
  return sources.length?sources:[String(row.sourceId)]
}
export function memoryConfig(db:DatabaseSync) {
  const projects:Project[]=db.prepare('SELECT * FROM projects ORDER BY rowid').all().map(r=>({
    id:String(r.id),name:String(r.name),revision:Number(r.revision),recall:!!r.recall,personal:!!r.personal}))
  const bindings:Record<string,MemoryBinding>={}
  const versions=new Map<string,{revision:number;enabledAt:number}>()
  let settings=defaults
  for(const row of db.prepare('SELECT * FROM memory_bindings').all()){
    const scope=String(row.scope),data=JSON.parse(String(row.data))
    versions.set(scope,{revision:Number(row.revision),enabledAt:Number(row.enabledAt)})
    if(scope==='workspace')settings=memoryDefaults.parse(data)
    else bindings[scope]=memoryBinding.parse(data)
  }
  const connections=db.prepare('SELECT id,owner,sourceId,readSources FROM memory_connections').all().map(r=>({
    id:String(r.id),owner:String(r.owner),sourceId:String(r.sourceId),readSources:grantSources({sourceId:r.sourceId,readSources:r.readSources})}))
  return {defaults:settings,bindings,projects,connections,versions}
}

// A connection is never inferred from a name, an edge, or a sibling grant.
export function bindings(db:DatabaseSync,project:string,projectOnly=false,editor=false) {
  const config=memoryConfig(db),model=policyModel(config)
  const node=model.nodes.get(project)!
  const allowed=model.read(project,projectOnly,editor)
  const ids=allowed.flatMap(d=>d.connection?[d.connection]:[])
  const personal=allowed.find(d=>d.to===unassigned)
  const local=config.versions.get(project),base=config.versions.get('workspace')
  const rule:MemoryBinding={...node.binding,connection:node.pending?null:node.primary,
    personal:personal?.connection??null,shared:ids.filter(id=>id!==node.primary&&id!==personal?.connection),
    capture:node.capture!=='off',captureMode:node.capture,captureSummaries:node.summaries}
  const useDefault=node.global||node.binding.provider==='inherit'||node.binding.captureMode==='inherit'
  return {settings:config.defaults,rule,node,nodes:model.nodes,provider:node.provider,ids,allowed,personal:!!personal,
    enabledAt:Math.max(node.global?0:local?.enabledAt??0,useDefault?base?.enabledAt??0:0),
    version:[base?.revision??0,local?.revision??0]}
}
export function liveBinding(db:DatabaseSync,project:string,connection:string) {
  const config=bindings(db,project)
  return config.provider==='gbrain' && (config.rule.connection===connection || config.rule.personal===connection)
}
// Historical import is authorized only for the owning source. A permitted
// Personal read, a shared project or a new default cannot substitute for it.
export function importAuthority(db:DatabaseSync,project:string,connection:string){
  const {provider,rule,version,node}=bindings(db,project)
  if(provider==='gbrain'&&rule.connection===connection)
    return fingerprint([project,connection,version,node.project.recall,node.project.personal])
}
export function allowedSources(db:DatabaseSync,project:string,projectOnly=false,editor=false){
  return bindings(db,project,projectOnly,editor).ids
}
