import { inherited, type MemoryBinding, type MemoryDefaults, type MemorySettings, type CaptureMode } from './memory'
import { unassigned, type Project } from './library'

// Only a layout ID. The Global reader and Personal owner both use the
// existing unassigned project ID on their respective sides of a decision.
export const personalNode='00000000-0000-4000-8000-000000000002'
export const locationName=(p:Project)=>p.id===unassigned?'Global conversations':p.name
export const sourceName=(p:Project)=>p.id===unassigned?'Personal':p.name
export type PolicyConfig=Pick<MemorySettings,'defaults'|'bindings'|'projects'> & {
  connections:Pick<MemorySettings['connections'][number],'id'|'owner'|'sourceId'|'readSources'>[]
}
type Mode=Exclude<MemoryBinding['mode'],undefined|'inherit'>
export function customSelection(ids:string[],b?:MemoryBinding){
  return [...new Set(ids.concat(b?.requested??[]))].filter(id=>!b?.excluded?.includes(id))
}
export function reconcileSelection(ids:string[],b:MemoryBinding){
  return {...b,requested:b.requested?.filter(id=>ids.includes(id)),excluded:b.excluded?.filter(id=>!ids.includes(id))}
}
export interface MemoryNode {
  project:Project; global:boolean; binding:MemoryBinding; provider:MemoryDefaults['provider']
  mode:Mode; inherited:boolean; automatic:boolean; capture:CaptureMode; summaries:boolean
  primary:string|null; pending?:string;participates:boolean
}
export interface Decision {
  from:string;to:string;requested:boolean;permitted:boolean;effective:boolean
  mandatory:boolean;inherited:boolean;blocked?:string;reason:string;connection?:string;approvedOnly?:boolean
}
export function policyModel(config:PolicyConfig) {
  const defaults=config.defaults,w=defaults.policy
  const grants=new Map(config.connections.map(c=>[c.id,c]))
  const known=new Set(w?.members)
  const nodes=new Map<string,MemoryNode>()
  for(const project of config.projects){
    const id=project.id,global=id===unassigned
    const saved=config.bindings[id]
    const b=saved??inherited
    const legacy=!b.mode && !!(b.shared.length||b.personal||!global&&project.personal)
    const inherit=global || !legacy && (!b.mode||b.mode==='inherit')
    const mode:Mode=global?w?.global??'personal':inherit?w?.projects??'own':legacy?'custom':b.mode as Mode
    const choice=global?!w && defaults.provider==='gbrain'?'native':defaults.provider:
      b.provider==='inherit'?defaults.provider:b.provider
    const provider=mode==='disabled'?'disabled':choice
    const idRef=global?w?.personal:b.connection
    const connection=idRef?grants.get(idRef):undefined
    const primary=connection?.owner===(global?'personal':id)?connection.id:null
    let pending:string|undefined
    if(provider==='gbrain'){
      if(!primary)pending='Assign a dedicated source'
      else if(mode==='isolated' && connection!.readSources.length>1)pending='Isolation requires a single-source grant'
    }
    const capture=b.captureMode && b.captureMode!=='inherit'?b.captureMode:
      !b.captureMode && saved && !global && b.connection?b.capture?'prompts':'off':w?.capture??'off'
    const summaries=b.summaries && b.summaries!=='inherit'?b.summaries==='on':
      !b.summaries && saved && !global && b.connection?!!b.captureSummaries:!!w?.summaries
    nodes.set(id,{project,global,binding:b,provider,mode,inherited:inherit,primary,pending,
      automatic:provider!=='disabled'&&defaults.automatic&&(global?!!w:project.recall)&&(provider!=='gbrain'||defaults.query!=='manual'),
      capture:provider==='gbrain'?capture:'off',summaries:provider==='gbrain' && summaries,
      participates:global||!w||w.future||known.has(id)})
  }

  // No graph traversal. Each decision uses exactly one reader and one owner.
  function decide(from:string,to:string):Decision {
    const reader=nodes.get(from)!,owner=nodes.get(to)!
    const b=reader.binding,o=owner.binding,visibility=o.visibility
    const self=from===to,personal=owner.global
    const mandatory=self && !reader.global
    const inheritedSelection=reader.global?w?.globalSources:w?.projectSources
    const selected=reader.inherited?inheritedSelection:b.selected
    const explicit=b.requested?.includes(to)??false,excluded=b.excluded?.includes(to)??false
    const legacyPersonal=!reader.global && personal && !b.mode && reader.project.personal &&
      (reader.provider==='native'||!!b.personal)
    const legacyShared=!b.mode && !!owner.primary && b.shared.includes(owner.primary)
    const legacy=legacyShared || legacyPersonal
    const automatic=reader.mode==='all' && (owner.participates||!w?.future&&!!visibility) &&
      (reader.participates||!reader.inherited) || reader.mode==='personal' && personal
    const requested=mandatory || !excluded && (explicit || automatic ||
      reader.mode==='custom' && !!selected?.includes(to) || legacy)
    const allowedByDefault=owner.participates && (reader.global?!!w?.shareGlobal:personal?!!w?.sharePersonal:!!w?.shareProjects)
    const granted=o.granted?.includes(from)??false
    const permitted=self || granted || (visibility ? reader.global?visibility.global:
      visibility.projects==='all'||visibility.projects==='selected' && visibility.selected.includes(from) :
      legacy || allowedByDefault)
    const legacyId=legacyPersonal && b.personal && grants.get(b.personal)?.owner==='personal'?b.personal:null
    const external=reader.provider==='gbrain'
    const connection=external?legacyId??owner.primary??undefined:undefined
    const blocked=reader.provider==='disabled'||owner.provider==='disabled'?'Memory disabled':
      !self && (reader.mode==='isolated'||owner.mode==='isolated')?'Isolated':
      reader.global && !w?'Apply Global preferences first':
      personal && !w && !legacyPersonal?'Apply Personal preferences first':
      !legacyId && reader.provider!==owner.provider?'Different providers':
      reader.pending||(!legacyId && owner.pending)||undefined
    const effective=!blocked && requested && permitted
    // The previous Native checkbox covered approved Personal entries only.
    // Applying unrelated defaults must never make raw unassigned chats visible.
    const approvedOnly=legacyPersonal && !external && !explicit && !granted &&
      !(visibility ? visibility.projects==='all'||visibility.projects==='selected'&&visibility.selected.includes(from):w?.sharePersonal)
    const implicit=!mandatory && !explicit && !excluded && !granted && !legacy &&
      (reader.inherited||reader.mode==='all')
    return {from,to,mandatory,requested,permitted,effective,blocked,inherited:implicit,connection,approvedOnly,
      reason:blocked??(mandatory?'Own source':excluded?'Explicitly excluded':!requested?'Not requested':
        !permitted?'Blocked by source visibility':approvedOnly?'Approved Personal memories only':implicit?'Inherited access':'Explicit access')}
  }
  function read(id:string,projectOnly=false,editor=false){
    const node=nodes.get(id)!
    if(node.provider==='disabled' || node.pending || projectOnly&&node.global ||
      editor && node.provider==='gbrain' && !node.binding.hubEditors)return []
    const list:Decision[]=[]
    for(const source of nodes.values()){
      const to=source.project.id
      if(projectOnly && to!==id || editor && id!==to && !source.binding.hubEditors)continue
      const d=decide(id,to)
      if(d.effective)list.push(d)
    }
    return list.sort((a,b)=>Number(b.to===id)-Number(a.to===id)||Number(b.to===unassigned)-Number(a.to===unassigned))
  }
  return {nodes,decide,read}
}
export type PolicyModel=ReturnType<typeof policyModel>
