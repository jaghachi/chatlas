import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { defaultGroupName,importTitlePageSize,type ImportGroup,type ImportOptions,type ImportPreview,
  type ImportTitleHit,type ImportTitleQuery } from '../../core/archives'
import type { Organizer } from '../../core/contracts'
import type { Project } from '../../core/library'
import { check } from '../../core/errors'
import { fingerprint } from './library'
import type { Collection,Plan } from './import'
import { prepareProjectHints } from './projectHints'

type Route={projectId:string;folder?:string;name:string;create?:'folder'|'project';skip?:boolean}
const label=(s:string)=>s.trim().slice(0,100).toWellFormed()
function unused(value:string,used:Set<string>) {
  let name=value
  for(let i=2;used.has(name.toLowerCase());i++)name=value.slice(0,91).toWellFormed()+' ('+i+')'
  used.add(name.toLowerCase())
  return name
}

export class ImportRoutes {
  private readonly groups=new Map<string,ImportGroup>()
  private titleIndex=new Map<string,string[]>()
  private readonly routes=new Map<string,Route>()
  private readonly home:Route
  private readonly revisions=new Map<string,number>()
  private organizerStamp:string
  private readonly destinations=new Map<string,ImportPreview['destinations'][number]>()
  constructor(private options:ImportOptions,private projects:Project[],private organizer:Organizer) {
    const project=projects.find(p=>p.id===options.projectId)
    check(project,'project')
    this.home={projectId:project.id,name:project.name}
    this.revisions.set(project.id,project.revision)
    this.organizerStamp=fingerprint(organizer)
  }
  add(chat:Collection) {
    if(!chat.group)return
    const item:ImportGroup=this.groups.get(chat.group)??{key:chat.group,action:'unfiled',count:0,evidence:chat.evidence,
      examples:[],titleCount:0,label:''}
    if(chat.evidence==='confirmed')item.evidence='confirmed'
    item.label||=label(chat.project)
    if(chat.at) {
      item.firstChat=Math.min(item.firstChat??chat.at,chat.at)
      item.lastChat=Math.max(item.lastChat??chat.at,chat.at)
    }
    item.examples.push(chat.title)
    item.count++
    this.groups.set(item.key,item)
  }
  plan(db:DatabaseSync,namespace:string,preview:ImportPreview,resumedGroups?:Set<string>) {
    const choices=new Map(this.options.groups?.map(c=>[c.key,c]))
    check(choices.size===(this.options.groups?.length??0)&&[...choices.keys()].every(k=>this.groups.has(k)),'staleImport')
    const projectNames=new Set(this.projects.map(p=>p.name.toLowerCase()))
    const folderNames=new Set(Object.values(this.organizer.folders).map(f=>f.name.toLowerCase()))
    const saved=db.prepare('SELECT projectId,folderId,mode FROM import_groups WHERE namespace=? AND source=?')
    const groups=[...this.groups.values()].sort((a,b)=>a.key.localeCompare(b.key))
    this.titleIndex=prepareProjectHints(groups)
    // Keep the numbered labels and the review order stable, but reserve
    // explicit names before assigning a potentially conflicting suggestion.
    groups.forEach((item,i)=>{
      item.label||='Project '+String(i+1).padStart(2,'0')
      preview.groups.push(item)
    })
    const priority=(item:ImportGroup)=>choices.get(item.key)?.name?0:item.suggestions?2:1
    const method=preview.portable?'folders':this.options.organization==='review'?
      this.options.reviewDefault??'folders':this.options.organization
    for(const item of groups.sort((a,b)=>priority(a)-priority(b))) {
      const existing=saved.get(namespace,item.key)
      const requested=choices.get(item.key)
      const choice=existing&&resumedGroups?.has(item.key)&&requested?.action!=='skip'?undefined:requested
      const previous=existing?.folderId?'existingFolder':existing?.mode==='unfiled'?'unfiled':'existingProject'
      const action=choice?.action??(existing?previous:method==='folders'?'folder':method==='projects'?'project':'unfiled')
      const target=choice?.target??(existing?String(existing.folderId??existing.projectId):undefined)
      item.action=action
      item.saved=!!existing
      const name=label(choice?.name??defaultGroupName(item,this.options.useSuggestedNames))
      let route:Route={...this.home}
      if(action==='folder') {
        item.name=unused(name,folderNames)
        route={...this.home,name:item.name,folder:randomUUID(),create:'folder'}
      } else if(action==='project') {
        item.name=unused(name,projectNames)
        route={projectId:randomUUID(),name:item.name,create:'project'}
      } else if(action==='existingProject') {
        const p=this.projects.find(p=>p.id===target)
        if(!p)item.conflict='The project no longer exists. Choose a destination.'
        else {
          item.target=p.id
          route={projectId:p.id,name:p.name}
          this.revisions.set(p.id,p.revision)
        }
      } else if(action==='existingFolder') {
        const f=target&&this.organizer.folders[target]
        if(!f||!target||(f.projectId&&f.projectId!==this.home.projectId))
          item.conflict='The folder is missing or belongs to another project.'
        else {
          item.target=target
          route={...this.home,folder:target,name:f.name}
          const visited=new Set<string>()
          for(let k=target;k;) {
            const parent=this.organizer.folders[k]
            if(!parent||visited.has(k)||(parent.projectId&&parent.projectId!==this.home.projectId)) {
              item.conflict='Choose a folder inside the destination project.'
              break
            }
            visited.add(k)
            if(parent.instructions.trim()||parent.notes.trim()){
              const warning='Future prompts in “'+f.name+'” can include shared folder instructions or notes. Review this destination.'
              if(!preview.warnings.includes(warning))preview.warnings.push(warning)
              break
            }
            if(parent.isolated)break
            k=parent.parent
          }
        }
      } else if(action==='skip')route.skip=true
      if(item.conflict)preview.ready=false
      this.routes.set(item.key,route)
    }
  }
  titles({group,search,offset}:ImportTitleQuery) {
    const term=search.trim().normalize('NFKC').toLowerCase()
    const hits:ImportTitleHit[]=[]
    for(const [key,list] of this.titleIndex) {
      if(group&&key!==group)continue
      const titles=term?list.filter(t=>t.normalize('NFKC').toLowerCase().includes(term)):list
      if(titles.length)hits.push({key,total:titles.length,titles:titles.slice(offset,offset+(group?importTitlePageSize:2))})
    }
    return hits
  }
  route(group:string) {return this.routes.get(group)??this.home}
  destination(plan:Plan,preview:ImportPreview) {
    if(plan.blocked||(!plan.nodes.length&&!plan.rejected.length&&!plan.enrich.length&&!plan.completed.length&&!plan.files.length&&
      (plan.existing||!preview.portable)))return
    if(plan.existing)preview.updatedChats++
    else preview.newChats++
    let r=this.route(plan.chat.group)
    if(plan.existing) {
      const actual=this.organizer.chats[plan.id]?.folder
      const folder=actual&&this.organizer.folders[actual]
      const project=this.projects.find(p=>p.id===plan.projectId)
      if(folder&&(!folder.projectId||folder.projectId===plan.projectId))r={projectId:plan.projectId,folder:actual,name:folder.name}
      else if(project)r={projectId:project.id,name:project.name}
    }
    const key=r.folder??r.projectId
    let dest=this.destinations.get(key)
    if(!dest) {
      dest={projectId:r.projectId,folder:r.folder,name:r.name,count:0,chat:plan.id,create:r.create}
      this.destinations.set(key,dest)
      preview.destinations.push(dest)
    }
    dest.count++
  }
  begin(db:DatabaseSync) {
    const current=JSON.parse(String(db.prepare('SELECT organizer FROM workspace').get()!.organizer)) as Organizer
    check(fingerprint(current)===this.organizerStamp,'staleImport')
    const revision=db.prepare('SELECT revision FROM projects WHERE id=?')
    for(const [id,v] of this.revisions)check(revision.get(id)?.revision===v,'staleImport')
    this.titleIndex.clear()
    return current
  }
  // Create each destination in the same transaction as its first chat.
  assign(db:DatabaseSync,org:Organizer,plan:Plan) {
    const r=this.route(plan.chat.group)
    if(plan.blocked||plan.existing||(!plan.nodes.length&&!plan.rejected.length&&!plan.namespace.startsWith('chatlas-')))return
    if(r.create==='project'&&!db.prepare('SELECT 1 FROM projects WHERE id=?').get(r.projectId)) {
      check(!db.prepare('SELECT 1 FROM projects WHERE name=?').get(r.name),'staleImport')
      db.prepare('INSERT INTO projects(id,name,recall) VALUES (?,?,0)').run(r.projectId,r.name)
    }
    if(r.create==='folder'&&r.folder&&!org.folders[r.folder]) {
      org.folders[r.folder]={projectId:r.projectId,name:r.name,parent:'',color:'#417f79',icon:'',instructions:'',notes:'',isolated:false}
    }
    const c=plan.chat
    if(c.group&&(this.options.organization||plan.namespace.startsWith('chatlas-'))) {
      const mode=r.folder?'folder':r.projectId===this.home.projectId?'unfiled':'project'
      db.prepare(`INSERT INTO import_groups VALUES(?,?,?,?,?) ON CONFLICT(namespace,source) DO UPDATE SET
        projectId=excluded.projectId,folderId=excluded.folderId,mode=excluded.mode`)
        .run(plan.namespace,c.group,r.projectId,r.folder??null,mode)
    }
    if(r.folder||c.starred||c.pinned)org.chats[plan.id]={...(r.folder&&{folder:r.folder}),
      ...(c.starred&&{favorite:true}),...(c.pinned?{pinned:true,pinnedAt:c.pinned}:{})}
  }
  save(db:DatabaseSync,org:Organizer) {
    const stamp=fingerprint(org)
    if(stamp!==this.organizerStamp)db.prepare('UPDATE workspace SET organizer=?').run(JSON.stringify(org))
    return stamp
  }
  committed(db:DatabaseSync,stamp:string) {
    this.organizerStamp=stamp
    for(const r of this.routes.values())if(r.create==='project'&&!this.revisions.has(r.projectId)) {
      const p=db.prepare('SELECT revision FROM projects WHERE id=?').get(r.projectId)
      if(p)this.revisions.set(r.projectId,Number(p.revision))
    }
  }
}
