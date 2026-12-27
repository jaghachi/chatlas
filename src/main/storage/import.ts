import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Role } from '../../core/contracts'
import { unassigned } from '../../core/library'
import { blankCounts,contentTypes,defaultTypes,type ContentType,type ImportOptions,type ImportPreview,type ImportReport } from '../../core/archives'
import { check } from '../../core/errors'
import { fingerprint } from './library'
import { ownership } from './policy'
import { collect,type Candidate,type Collection,type MessageKind } from './incoming'
import type { FileRef } from './sourceMedia'
export { collect,type Collection }

type Incoming = Candidate & { id:string; parentId:string|null; role:Role }
export type Plan = {
  chat:Omit<Collection,'nodes'|'conflicts'>; source:string; namespace:string; existing:boolean; id:string; ordinal:number; nodes:Incoming[]
  rejected:Candidate[]; map:Map<string,string>; selected:string|null; blocked:boolean; restore:boolean; projectId:string
  files:{message:string;ref:FileRef;previous?:string}[]; enrich:{id:string;kind:MessageKind;text:string;unfinished?:boolean}[]
  completed:string[]
}
export function emptyPreview(stamp:string,batch:string):ImportPreview {
  return {stamp,batch,conversations:0,fresh:0,duplicate:0,changed:0,unsupported:0,uncertain:0,blocked:0,
    legacy:0,portable:false,sample:[],provider:'ChatGPT',groups:[],warnings:[],ready:true,
    types:blankCounts(),estimates:[],readable:0,
    bytes:0,stagedBytes:0,parts:0,archivedChats:0,internal:0,internalFiles:0,empty:0,excluded:0,skippedChats:0,recovery:0,
    unlinked:0,files:0,unavailable:0,unverified:0,enrichments:0,destinations:[],roots:0,noTip:0,
    newChats:0,updatedChats:0,emptyChats:0,skippedByGroup:0}
}
export function namespaceOf(format:string,alias:string) {
  return format==='legacy'?'legacy':format+'-'+fingerprint(alias.trim().normalize('NFKC'))
}
function selectedNode(node:Candidate,types:Set<ContentType>,portable:boolean) {
  // An export without the library sidecar may describe a file-only message
  // as empty. Keep its place in the source chain without displaying it or
  // indexing empty text. Later imports can supply the file without reparenting.
  if(node.skip==='empty')return {...node,skip:undefined,kind:'omitted' as const}
  if(node.skip||portable)return node
  const files=node.files.map(ref=>types.has(ref.kind)?ref:{...ref,state:'skipped' as const})
  if(node.kind!=='attachment'&&node.kind!=='omitted'&&types.has(node.kind))return {...node,files}
  const kind:MessageKind=files.some(f=>f.state!=='skipped')?'attachment':'omitted'
  return {...node,kind,text:'',files}
}
type Known={id:string;role:Role;fingerprint:string;parentId:string|null;text:string;kind:MessageKind;unfinished:boolean}
type Link={id:string;visible:string|null}
export function planChat(db:DatabaseSync,chat:Collection,options:ImportOptions,preview:ImportPreview,format='chatgpt'):Plan {
  const namespace=namespaceOf(format,options.alias)
  const raw = format==='chatgpt'&&db.prepare(`SELECT id FROM conversations c WHERE source=? AND NOT EXISTS (
    SELECT 1 FROM import_meta i JOIN messages m ON m.id=i.messageId WHERE m.conversationId=c.id AND i.namespace!='legacy')`).get(chat.key)
  if(raw)preview.legacy++
  const source=format==='legacy'||(raw&&options.linkLegacy)?chat.key:'v2.'+fingerprint([namespace,chat.key])
  const prior=db.prepare('SELECT id,nextOrdinal,projectId FROM conversations WHERE source=?').get(source)
  const id=prior?String(prior.id):randomUUID()
  const deleted=db.prepare('SELECT 1 FROM erased_sources WHERE fingerprint=?').get(fingerprint(source))
  const blocked=!!((deleted&&!options.restore)||(prior&&(prior.projectId!==options.projectId||ownership(db,id).state==='trash')))
  const {nodes,conflicts,...header}=chat
  const result:Plan={chat:header,source,namespace,existing:!!prior,id,ordinal:Number(prior?.nextOrdinal??1),nodes:[],
    rejected:[],map:new Map(),selected:null,blocked,restore:options.restore,projectId:options.projectId,files:[],enrich:[],completed:[]}
  preview.conversations++
  if(chat.archived)preview.archivedChats++
  if(blocked){preview.blocked++;return result}
  if(chat.uncertain)preview.uncertain++
  const types=new Set(preview.portable?contentTypes:options.content??defaultTypes)
  const known=new Map<string,Known>()
  if(prior)for(const row of db.prepare(`SELECT n.source,n.messageId,m.role,m.parentId,m.text,i.fingerprint,h.kind,h.transferBlock FROM imported_nodes n
    JOIN messages m ON m.id=n.messageId LEFT JOIN import_meta i ON i.messageId=m.id
    LEFT JOIN import_history h ON h.messageId=m.id WHERE n.conversationId=?`).all(id)) {
    known.set(String(row.source),{id:String(row.messageId),role:row.role as Role,fingerprint:String(row.fingerprint??''),
      kind:(row.kind??'text') as MessageKind,text:String(row.text),parentId:row.parentId?String(row.parentId):null,
      unfinished:row.transferBlock==='unfinished'})
    result.map.set(String(row.source),String(row.messageId))
  }
  const oldFiles=new Map(db.prepare(`SELECT f.messageId,f.source,f.state FROM import_files f JOIN messages m ON m.id=f.messageId
    WHERE m.conversationId=?`).all(id).map(r=>[r.messageId+'/'+String(r.source),r.state]))
  const archived=new Set(db.prepare('SELECT source,fingerprint FROM import_archive WHERE conversationId=?')
    .all(id).map(r=>JSON.stringify([r.source,r.fingerprint])))
  function reject(node:Candidate,reason:string) {
    if(node.skip||node.kind==='omitted')return
    const key=JSON.stringify([node.key,node.fingerprint])
    if(archived.has(key)){preview.duplicate++;return}
    archived.add(key)
    result.rejected.push({...node,reason})
    preview.recovery++
    if(reason==='Changed source'||reason==='Conflicting shard')preview.changed++
    else preview.unsupported++
    preview.uncertain++
  }
  // Resolve all recorded links first. A hidden or deliberately skipped
  // record is transparent. A disputed edge invalidates just its descendants.
  const children=new Map<string,Candidate[]>()
  const queue:{node:Candidate;parent:Link|null;failed:boolean}[]=[]
  for(const n of nodes.values()) {
    for(const child of n.children??[]) {
      const target=nodes.get(child)
      if(target&&target.parent!==n.key)target.reason='Conflicting parent'
    }
    if(!n.skip&&(n.kind==='text'||n.kind==='transcripts')) {
      preview.types[n.kind].count++
      preview.types[n.kind].bytes+=Buffer.byteLength(n.text)
      if(!types.has(n.kind))preview.excluded++
    }
    if(n.skip==='internal')preview.internal++
    if(n.skip==='root')preview.roots++
    if(n.skip==='empty')preview.empty++
    const old=known.get(n.parent)
    if(!n.parent||(!nodes.has(n.parent)&&old)) {
      queue.push({node:n,parent:old?{id:old.id,visible:old.kind==='omitted'?old.parentId:old.id}:null,failed:false})
    } else {
      const list=children.get(n.parent)??[]
      list.push(n)
      children.set(n.parent,list)
    }
  }
  let last:string|null=null, selectedFound=false
  const seen=new Set<string>()
  for(const entry of queue) {
    const n=selectedNode(entry.node,types,preview.portable)
    if(seen.has(n.key))continue
    seen.add(n.key)
    let {parent,failed}=entry
    const old=known.get(n.key)
    let reason=failed?'Unverified parent':n.reason
    if(!reason&&!n.skip) {
      if(!n.role)reason='Unknown speaker'
      else if(old&&(old.parentId!==(parent?.id??null)||old.role!==n.role||
        (old.fingerprint?old.fingerprint!==n.fingerprint:old.text!==n.text)))reason='Changed source'
      else {
        const messageId=old?.id??randomUUID()
        let kind=n.kind
        if(old) {
          if(old.unfinished&&n.unfinished===false)result.completed.push(messageId)
          if((old.kind==='omitted'&&kind!=='omitted')||(old.kind==='attachment'&&n.text)) {
            result.enrich.push({id:messageId,kind,text:n.text,unfinished:n.unfinished})
            preview.enrichments++
          } else { kind=old.kind; if(kind!=='omitted')preview.duplicate++ }
        } else {
          result.nodes.push({...n,id:messageId,parentId:parent?.id??null,role:n.role})
          result.map.set(n.key,messageId)
          if(kind!=='omitted')preview.fresh++
          if(kind==='text'||kind==='transcripts')preview.readable++
        }
        if(kind!=='omitted') {
          last=messageId
          for(const ref of n.files) {
            const previous=oldFiles.get(messageId+'/'+ref.key)
            if(previous==='available'||(previous&&(ref.state==='skipped'||ref.state===previous)))continue
            result.files.push({message:messageId,ref,previous:previous?String(previous):undefined})
          }
        }
        parent={id:messageId,visible:kind!=='omitted'?messageId:parent?.visible??null}
      }
    }
    if(reason){reject(n,reason);failed=true}
    if(chat.selected===n.key){selectedFound=true;result.selected=parent?.visible??null}
    for(const child of children.get(n.key)??[])queue.push({node:child,parent,failed})
  }
  for(const n of nodes.values())if(!seen.has(n.key))reject(selectedNode(n,types,preview.portable),nodes.has(n.parent)?'Cycle or orphan':'Missing parent')
  for(const n of conflicts)reject(selectedNode(n,types,preview.portable),'Conflicting shard')
  if(!selectedFound&&!chat.selected)result.selected=last
  if(!result.selected&&last)preview.noTip++
  if(!last&&!result.rejected.length&&!prior) {
    result.nodes=[]
    if(!preview.portable)preview.emptyChats++
  }
  if(preview.sample.length<3&&(result.nodes.length||result.rejected.length)) {
    const visible=result.nodes.filter(n=>n.kind!=='omitted').slice(0,8)
    preview.sample.push({title:chat.title,items:[...visible.map(n=>({role:n.speaker,
      parent:n.parentId?visible.findIndex(p=>p.id===n.parentId)+1||null:null,text:n.text.slice(0,140)||'Attachment'})),
      ...result.rejected.slice(0,3).map(n=>({role:n.speaker||'Other',text:n.text.slice(0,120),parent:null,reason:n.reason}))]})
  }
  return result
}

export function applyPlan(db:DatabaseSync,plan:Plan,allowEmpty=false,batch='',operation?:string) :ImportReport {
  const {id,chat,source,existing,nodes,rejected,selected,projectId}=plan
  const result={added:0,updated:0,skipped:0,omitted:rejected.length}
  if(plan.blocked||(!nodes.length&&!rejected.length&&!plan.enrich.length&&!plan.completed.length&&!plan.files.length&&(!allowEmpty||existing))) {
    result.skipped++
    return result
  }
  const current=db.prepare('SELECT id,nextOrdinal,projectId FROM conversations WHERE source=?').get(source)
  check(existing?current?.id===id&&current.nextOrdinal===plan.ordinal&&current.projectId===projectId&&
    ownership(db,id).state!=='trash':!current,'staleImport')
  const restored=plan.restore&&!!db.prepare('DELETE FROM erased_sources WHERE fingerprint=?').run(fingerprint(source)).changes
  if(!plan.restore)check(!db.prepare('SELECT 1 FROM erased_sources WHERE fingerprint=?').get(fingerprint(source)),'staleImport')
  const now=Date.now(),at=chat.at||now
  if(!existing)db.prepare(`INSERT INTO conversations(id,title,createdAt,updatedAt,source,importedArchive,importedProject,classified,projectId)
    VALUES (?,?,?,?,?,?,?,0,?)`).run(id,chat.title,at,chat.updated||at,source,Number(chat.archived),chat.project||null,projectId)
  const mark=db.prepare(`INSERT INTO import_history(messageId,provider,speaker,sourceParent,kind,textImportId,transferBlock)
    VALUES (?,?,?,?,?,?,?)`)
  const membership=(n:{kind:MessageKind;text:string})=>
    operation && n.text.trim() && (n.kind==='text'||n.kind==='transcripts')?operation:null
  const insert=db.prepare("INSERT INTO messages VALUES (?,?,?,?,?,?,'completed',?,?)")
  const link=db.prepare('INSERT INTO imported_nodes VALUES (?,?,?,?)')
  const meta=db.prepare('INSERT INTO import_meta VALUES (?,?,?,?,?)')
  const resolve=db.prepare(`DELETE FROM import_archive WHERE conversationId=? AND source=? AND fingerprint=?
    AND text=? AND id NOT IN (SELECT id FROM restricted_items) RETURNING id`)
  // A linked excerpt still holds the Recovery ID and its original offsets.
  // Only an exact text match can take over that link.
  function reconnect(message:string,key:string,hash:string,text:string) {
    const previous=resolve.get(id,key,hash,text)
    if(!previous?.id)return
    db.prepare('UPDATE import_history SET resolvedFrom=? WHERE messageId=?').run(previous.id,message)
    db.prepare('UPDATE dependent_sources SET sourceId=? WHERE sourceChat=? AND sourceId=?').run(message,id,previous.id)
  }
  let order=plan.ordinal
  const external=plan.namespace.startsWith('chatgpt-')&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(chat.key)
    ?'https://chatgpt.com/c/'+chat.key:null
  for(const n of nodes) {
    const instant=n.at||at
    mark.run(n.id,chat.provider,n.speaker,n.parent||null,n.kind,membership(n),restored?'restored':n.unfinished?'unfinished':null)
    insert.run(n.id,id,n.parentId,n.role,n.text,order++,instant,n.updated||instant)
    link.run(id,n.key,n.id,n.role==='assistant'?n.model||'Imported':null)
    meta.run(n.id,Number(!n.at),n.fingerprint,plan.namespace,external)
    if(existing&&n.kind!=='omitted')reconnect(n.id,n.key,n.fingerprint,n.text)
  }
  // A later export can confirm an identical answer completed. Preserve the
  // original message and import membership, including any deletion block.
  for(const message of plan.completed)
    check(db.prepare("UPDATE import_history SET transferBlock=NULL WHERE messageId=? AND transferBlock='unfinished'")
      .run(message).changes,'staleImport')
  for(const e of plan.enrich) {
    check(!db.prepare('SELECT 1 FROM restricted_items WHERE id=?').get(e.id),'restricted')
    if(e.text)check(db.prepare("UPDATE messages SET text=? WHERE id=? AND conversationId=? AND text=''").run(e.text,e.id,id).changes,'staleImport')
    check(db.prepare(`UPDATE import_history SET kind=?,textImportId=coalesce(textImportId,?),
      transferBlock=coalesce(transferBlock,?) WHERE messageId=? AND kind IN ('omitted','attachment')`)
      .run(e.kind,membership(e),e.unfinished?'unfinished':null,e.id).changes,'staleImport')
    if(e.text) {
      const n=db.prepare('SELECT n.source,i.fingerprint FROM imported_nodes n JOIN import_meta i ON i.messageId=n.messageId WHERE n.messageId=?').get(e.id)
      if(n)reconnect(e.id,String(n.source),String(n.fingerprint),e.text)
    }
  }
  const put=db.prepare('INSERT OR IGNORE INTO import_archive VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  for(const n of rejected)put.run(randomUUID(),id,n.key,n.fingerprint,n.reason!,n.speaker||'unknown',n.text,n.at||at,n.parent||null,batch,chat.provider)
  db.prepare('UPDATE conversations SET nextOrdinal=?,selectedId=coalesce(selectedId,?),updatedAt=max(updatedAt,?) WHERE id=?')
    .run(order,selected,chat.updated||at,id)
  if(existing)result.updated++
  else result.added++
  return result
}

// Compatibility for already-authorized internal callers. The renderer uses
// the same normalization and commit functions through the preview service.
export function importBatch(db:DatabaseSync,rows:unknown[]) {
  const chats = new Map<string,Collection>()
  const invalid = collect(rows,chats)
  const report:ImportReport = { added:0,updated:0,skipped:invalid,omitted:0 }
  const options = { projectId:unassigned,alias:'legacy',restore:false,linkLegacy:false }
  for (const chat of chats.values()) {
    const result = applyPlan(db,planChat(db,chat,options,emptyPreview('',''),'legacy'))
    for (const key of Object.keys(report) as (keyof ImportReport)[]) report[key] += result[key]
  }
  return report
}
