import type { DatabaseSync } from 'node:sqlite'
import { check } from '../../core/errors'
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
  const node=model.nodes.get(project)
  check(node,'project')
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

export function removeProjectMemory(db:DatabaseSync,projects:ReadonlySet<string>) {
  // Keep history and the original destination for withdrawals. Never turn a
  // deleted project's credentials or transfer jobs into a Personal grant.
  const ids=JSON.stringify([...projects])
  check(!db.prepare(`SELECT 1 FROM memory_sync_jobs WHERE project IN (SELECT value FROM json_each(?))
    AND kind!='withdraw' AND state IN ('writing','verify')`).get(ids),'memoryPending')
  const withdrawals=db.prepare(`SELECT DISTINCT project FROM memory_sync_jobs WHERE project IN (SELECT value FROM json_each(?))
    AND kind='withdraw' AND state IN ('pending','writing','verify','failed','conflict')`).all(ids)
  const authorize=db.prepare(`UPDATE memory_sync_jobs SET metadata=json_set(metadata,'$.privacy',json('true'))
    WHERE project=? AND kind='withdraw' AND state IN ('pending','writing','verify','failed','conflict')
    AND connection IN (?,?) AND NOT coalesce(json_extract(metadata,'$.incoming'),0)`)
  for(const {project} of withdrawals){
    const {provider,rule}=bindings(db,String(project))
    if(provider==='gbrain')authorize.run(project!,rule.connection,rule.personal)
  }
  db.prepare("DELETE FROM memory_sync_runs WHERE project IN (SELECT value FROM json_each(?)) AND state IN ('building','preview')").run(ids)
  db.prepare("UPDATE memory_sync_runs SET state='cancelled' WHERE project IN (SELECT value FROM json_each(?)) AND state IN ('running','paused')").run(ids)
  // Older revisions can still point here even after their chat moved elsewhere.
  db.prepare(`UPDATE memory SET projectId=(SELECT projectId FROM conversations WHERE id=memory.conversationId)
    WHERE projectId IN (SELECT value FROM json_each(?))`).run(ids)
  db.prepare('DELETE FROM memory_layout WHERE id IN (SELECT value FROM json_each(?))').run(ids)
  db.prepare('DELETE FROM memory_bindings WHERE scope IN (SELECT value FROM json_each(?))').run(ids)
  const sources=new Set(db.prepare('SELECT id FROM memory_connections WHERE owner IN (SELECT value FROM json_each(?))').all(ids).map(c=>c.id))
  const update=db.prepare('UPDATE memory_bindings SET data=?,revision=revision+1 WHERE scope=?')
  for(const row of db.prepare('SELECT scope,data FROM memory_bindings').all()){
    // The lists in a binding contain project IDs, except for legacy shared
    // connections. Scalar settings (including the workspace server) stay put.
    const data=JSON.parse(String(row.data),(key,value)=>Array.isArray(value)
      ?value.filter(id=>key==='shared'?!sources.has(id):!projects.has(id)):value)
    const next=JSON.stringify(data)
    if(next!==row.data)update.run(next,row.scope!)
  }
}
