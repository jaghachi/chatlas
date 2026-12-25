import type { DatabaseSync } from 'node:sqlite'
import { defaults, inherited, memoryBinding, memoryDefaults } from '../../core/memory'
import { unassigned } from '../../core/library'

// Read the current policy at every boundary, including the background owner.
// A project override names a connection. A graph edge cannot extend this list.
export function bindings(db:DatabaseSync,project:string) {
  const read=db.prepare('SELECT data,revision,enabledAt FROM memory_bindings WHERE scope=?')
  const base=read.get('workspace'),local=read.get(project)
  const settings=base?memoryDefaults.parse(JSON.parse(String(base.data))):defaults
  const rule=local?memoryBinding.parse(JSON.parse(String(local.data))):inherited
  const provider=project===unassigned?settings.provider==='disabled'?'disabled':'native':
    rule.provider==='inherit'?settings.provider:rule.provider
  return {settings,rule,provider,enabledAt:Number(local?.enabledAt??0),
    version:[Number(base?.revision??0),Number(local?.revision??0)]}
}
export function liveBinding(db:DatabaseSync,project:string,connection:string) {
  const config=bindings(db,project)
  if(config.provider!=='gbrain')return false
  const owner=db.prepare('SELECT owner FROM memory_connections WHERE id=?').get(connection)?.owner
  return owner===project && config.rule.connection===connection || owner==='personal' &&
    config.rule.personal===connection && !!db.prepare('SELECT personal FROM projects WHERE id=?').get(project)?.personal
}
export function allowedSources(db:DatabaseSync,project:string,projectOnly=false,editor=false){
  const {provider,rule}=bindings(db,project)
  if(provider!=='gbrain' || editor&&!rule.hubEditors || !rule.connection || !liveBinding(db,project,rule.connection))return []
  const ids=[rule.connection]
  if(!projectOnly){
    if(rule.personal && liveBinding(db,project,rule.personal))ids.push(rule.personal)
    for(const id of rule.shared){
      const owner=db.prepare('SELECT owner FROM memory_connections WHERE id=?').get(id)?.owner
      if(owner && owner!==project && owner!=='personal' && liveBinding(db,String(owner),id))ids.push(id)
    }
  }
  return ids
}
