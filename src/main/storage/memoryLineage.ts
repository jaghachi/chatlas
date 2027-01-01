import type { DatabaseSync } from 'node:sqlite'
import { unassigned,type Evidence,type ExternalSource,type Citation } from '../../core/library'
import { bindings } from './memoryScope'

export function onPath(db:DatabaseSync,chat:string,tip:string,id:string){
  return !!db.prepare(`WITH RECURSIVE path(id) AS (SELECT ? UNION
    SELECT parentId FROM messages JOIN path ON messages.id=path.id
    WHERE conversationId=? AND parentId IS NOT NULL AND status='completed')
    SELECT 1 FROM path WHERE id=?`).get(tip,chat,id)
}
// Keep each message once, with the completed replies that made it
// eligible at preview time. Hiding one reply leaves the shared prompt
// eligible through its other original replies, never a reply added later.
// Parents precede children by schema invariant. At write time validate
// only the original ancestry, up to the approved reply.
export function completedBranches(db:DatabaseSync,chat:string,tip?:string){
  const ancestors=tip?`WITH RECURSIVE branch(id) AS (SELECT ? UNION
    SELECT parentId FROM messages JOIN branch ON messages.id=branch.id
    WHERE conversationId=? AND parentId IS NOT NULL)`:''
  const rows=db.prepare(`${ancestors}
    SELECT m.id,m.parentId,m.role,a.attemptId FROM messages m
    LEFT JOIN import_history h ON h.messageId=m.id LEFT JOIN attempts a ON a.answerId=m.id
    WHERE m.conversationId=? ${tip?'AND m.id IN (SELECT id FROM branch)':''}
      AND m.status='completed' AND h.transferBlock IS NULL
      AND (h.kind IS NULL OR h.kind IN ('text','transcripts'))
      AND m.text!='[Google-grounded answer · available in desktop chat history only]'
      AND NOT EXISTS(SELECT 1 FROM display_answers WHERE answer=m.id)
      AND NOT EXISTS(SELECT 1 FROM restricted_items WHERE id=m.id UNION ALL SELECT 1 FROM forgotten WHERE id=m.id)
      AND m.id NOT IN (SELECT value FROM graph_states g,json_each(g.data,'$.hiddenMessages') WHERE g.conversationId=?)
    ORDER BY m.ordinal`).all(...(tip?[tip,chat]:[]),chat,chat)
  const parents=new Map<string,string|null>(),replies=new Map<string,string[]>()
  for(const row of rows){
    const id=String(row.id),parent=row.parentId?String(row.parentId):null
    if(parent&&!parents.has(parent))continue
    if(row.attemptId&&!visibleInputs(db,chat,[id],id,false))continue
    parents.set(id,parent)
    if(row.role!=='assistant')continue
    let current:string|null=id
    // Stop at the previous completed exchange. An unfinished follow-up
    // never disqualifies the completed exchanges before it.
    while(current){
      const tips=replies.get(current)
      if(tips?.[0]===current)break
      if(tips)tips.push(id)
      else replies.set(current,[id])
      current=parents.get(current)??null
    }
  }
  return replies
}
export function onMainPath(db:DatabaseSync,chat:string,id:string){
  const tip=db.prepare('SELECT mainId FROM conversations WHERE id=? AND classified=1').get(chat)?.mainId
  return !!tip && onPath(db,chat,String(tip),id)
}

// Traverse evidence dependencies only. Sharing edges are never traversed.
// A previously retrieved excerpt can be present in later replies, summaries,
// approved facts or attached cards even when it is absent from today's hits.
export function dependencies(db:DatabaseSync,roots:string[],includeEvidence=false,refresh=false){
  if(!roots.length)return []
  return db.prepare(`WITH RECURSIVE lineage(id) AS (
      SELECT value FROM json_each(?) UNION SELECT d.sourceId FROM dependent_sources d JOIN lineage l ON d.id=l.id
    ) SELECT DISTINCT d.id parent,d.conversationId parentChat,d.sourceId id,d.sourceChat chat,c.projectId project,
      coalesce(json_extract(w.organizer,'$.chats."'||c.id||'".state'),CASE WHEN c.importedArchive THEN 'archive' ELSE '' END) state,
      EXISTS(SELECT 1 FROM restricted_items WHERE id=d.sourceId AND (?=0 OR reason!='movePending')
        UNION ALL SELECT 1 FROM forgotten WHERE id=d.sourceId
        UNION ALL SELECT 1 FROM graph_states g,json_each(g.data,'$.hiddenMessages') h WHERE g.conversationId=d.sourceChat AND h.value=d.sourceId) hidden,
      EXISTS(SELECT 1 FROM memory WHERE id=d.sourceId AND scope='personal' AND status='accepted') personal,
      json_extract(e.value,'$.source.kind') recalled,json_extract(e.value,'$.source.connection') connection,
      json_extract(e.value,'$.source.revision') revision,
      json_extract(e.value,'$.source.object') object,json_extract(e.value,'$.source.remoteId') remote,
      json_extract(e.value,'$.source.pageRevision') pageRevision,CASE WHEN ? THEN e.value END evidence
    FROM lineage l JOIN dependent_sources d ON d.id=l.id CROSS JOIN workspace w
    LEFT JOIN conversations c ON c.id=d.sourceChat
    LEFT JOIN attempts a ON a.answerId=d.id LEFT JOIN effective_inputs i ON i.attemptId=a.attemptId
    LEFT JOIN json_each(i.data,'$.recall.included') e ON json_extract(e.value,'$.source.id')=d.sourceId`)
    .all(JSON.stringify(roots),+refresh,+includeEvidence)
}

// Read the exact reviewed references only for messages that will actually
// be reused. No previous answer text is sent back to the memory provider.
export function previousEvidence(db:DatabaseSync,ids:string[]){
  const result=new Map<string,Evidence<ExternalSource>>()
  for(const row of dependencies(db,ids,true)){
    if(row.connection&&row.evidence){
      const item:Evidence<ExternalSource>=JSON.parse(String(row.evidence))
      result.set(item.source.id+'/'+item.source.revision,item)
    }
  }
  return [...result.values()]
}

// A contributed page has a single audience at GBrain. Keep derivatives with
// another audience local. In particular, granting A -> B cannot publish C
// evidence from an earlier B -> C lookup as a B page or a B fact.
export function shareable(db:DatabaseSync,id:string,project:string){
  return canQuote(db,id,project,false)
}
// Local readers may combine directly permitted evidence. A GBrain page or
// a tool share can only carry derivatives from the publishing project.
export function canQuote(db:DatabaseSync,id:string,project:string,localReader=true){
  const attempt=db.prepare('SELECT conversationId FROM attempts WHERE answerId=?').get(id)
  if(attempt && !visibleInputs(db,String(attempt.conversationId),[id],id,false))return false
  if(!db.prepare('SELECT 1 FROM dependent_sources WHERE id=?').get(id))return true
  return dependencies(db,[id]).every(d=>!d.hidden && !d.state && (localReader||d.project===project) &&
    (!d.personal||project===unassigned) && !d.connection)
}

// A reply may quote an earlier Chatlas page in the same source. Recheck
// those revisions at write time. Cross-owner evidence, arbitrary external
// pages and facts have no safe audience or revocation mapping for a copy.
export function replyPages(db:DatabaseSync,id:string,project:string){
  const pages=new Map<string,{slug:string;revision:string;localId:string}>()
  let primary:string|null|undefined
  for(const d of dependencies(db,[id])){
    if(d.hidden || d.state || d.project!==project || d.personal&&project!==unassigned)return
    if(!d.connection)continue
    primary??=bindings(db,project).rule.connection
    if(!primary || d.connection!==primary || d.object!=='page'||!d.pageRevision)return
    const p=db.prepare(`SELECT p.localId FROM memory_projections p
      WHERE p.connection=? AND p.project=? AND p.remoteId=? AND p.revision=?
      AND p.kind='message' AND p.state='active' AND p.owned=1`)
      .get(primary,project,d.remote??null,d.pageRevision)
    if(!p)return
    pages.set(String(d.remote),{slug:String(d.remote),revision:String(d.pageRevision),localId:String(p.localId)})
  }
  return [...pages.values()]
}

// Inspect only identifiers and flags from the actual inputs. Never project
// system instructions, tool payloads, private drafts or off-path context.
export function completedPath(db:DatabaseSync,chat:string,tip:string){
  return new Set(db.prepare(`WITH RECURSIVE path(id) AS (SELECT ? UNION
    SELECT parentId FROM messages JOIN path ON messages.id=path.id
    WHERE conversationId=? AND parentId IS NOT NULL AND status='completed')
    SELECT id FROM path`).all(tip,chat).map(r=>String(r.id)))
}
export function visibleInputs(db:DatabaseSync,chat:string,ids:string[],tip:string,automatic:boolean,knownPath?:Set<string>){
  const path=knownPath??completedPath(db,chat,tip)
  const unsafe=db.prepare(`WITH RECURSIVE used(id) AS (
      SELECT value FROM json_each(?) UNION SELECT i.value FROM used u JOIN attempts a ON a.answerId=u.id
      JOIN json_each(a.inputIds) i LEFT JOIN effective_inputs e ON e.attemptId=a.attemptId
      WHERE NOT EXISTS (SELECT 1 FROM json_each(e.data,'$.messages') m
        WHERE json_extract(m.value,'$.id')=i.value AND json_extract(m.value,'$.memoryOmitted'))
    ) SELECT 1 FROM used u LEFT JOIN messages m ON m.id=u.id
      LEFT JOIN attempts a ON a.answerId=u.id LEFT JOIN effective_inputs e ON e.attemptId=a.attemptId
      LEFT JOIN import_history h ON h.messageId=u.id
    WHERE m.conversationId IS NOT ? OR m.status IS NOT 'completed'
      OR u.id NOT IN (SELECT value FROM json_each(?))
      OR u.id IN (SELECT value FROM graph_states g,json_each(g.data,'$.hiddenMessages') WHERE g.conversationId=?)
      OR EXISTS (SELECT 1 FROM restricted_items WHERE id=u.id UNION ALL SELECT 1 FROM forgotten WHERE id=u.id)
      OR EXISTS (SELECT 1 FROM display_answers WHERE answer=u.id)
      OR m.text='[Google-grounded answer · available in desktop chat history only]'
      OR h.kind NOT IN ('text','transcripts')
      OR json_array_length(e.data,'$.request.draftSources') OR json_array_length(e.data,'$.request.materials')
      OR (? AND json_extract(e.data,'$.skipCapture'))
      OR EXISTS (SELECT 1 FROM invocations WHERE attempt=a.attemptId UNION ALL SELECT 1 FROM tool_steps WHERE attempt=a.attemptId)
    LIMIT 1`).get(JSON.stringify(ids),chat,JSON.stringify([...path]),chat,+automatic)
  return !unsafe
}

export function canSendRecent(db:DatabaseSync,chat:string,ids:string[]){
  if(!ids.length)return true
  const tip=db.prepare('SELECT mainId FROM conversations WHERE id=? AND classified=1').get(chat)?.mainId
  return !!tip && !dependencies(db,ids).length && visibleInputs(db,chat,ids,String(tip),true)
}

export function lineageAllowed(db:DatabaseSync,project:string,ids:string[],projectOnly=false,editor=false,
  memoryOff=false,usable?:(connection:string)=>boolean){
  const deps=dependencies(db,ids)
  if(!deps.length)return true
  const config=bindings(db,project,projectOnly,editor)
  return deps.every(authorizedDependency(db,config,memoryOff,usable))
}

type Dependency=ReturnType<typeof dependencies>[number]
export function authorizedDependency(db:DatabaseSync,config:ReturnType<typeof bindings>,memoryOff=false,usable?:(connection:string)=>boolean){
  const project=config.node.project.id
  const owners=new Set(config.allowed.filter(d=>!d.approvedOnly).map(d=>d.to))
  return (d:Dependency)=>{
    if(d.hidden||!d.project||d.state==='trash'||(memoryOff||config.provider==='disabled')&&d.recalled)return false
    if(d.connection)return config.ids.includes(String(d.connection)) && (!usable||config.node.automatic&&usable(String(d.connection))) && !db.prepare(
      `SELECT 1 FROM memory_withdrawals WHERE connection=? AND object=? AND remoteId=?
        UNION ALL SELECT 1 FROM memory_projections WHERE connection=? AND remoteId=?
          AND (kind IN ('summary','message'))=? AND (state!='active' OR kind IN ('summary','message') AND revision IS NOT ?)`)
      .get(d.connection,d.object??null,d.remote??null,d.connection,d.remote??null,+(d.object==='page'),d.pageRevision??null)
    if(d.recalled==='memory'&&!db.prepare("SELECT 1 FROM memory WHERE id=? AND revision=? AND conversationId=? AND status='accepted'")
      .get(d.id!,d.revision??null,d.chat!))return false
    if(d.recalled==='message'&&d.project!==project&&!onMainPath(db,String(d.chat),String(d.id)))return false
    if(d.personal){
      const owner=config.nodes.get(String(d.project))
      return config.personal && !d.state && owner?.provider==='native' && owner.mode!=='isolated'
    }
    if(d.project===project)return true
    if(config.provider!=='native'||!owners.has(String(d.project))||d.state)return false
    // A grant to read another project's main path never covers a private fork,
    // an arbitrary material, or an unapproved memory referenced through a link.
    return onMainPath(db,String(d.chat),String(d.id)) || !!db.prepare(`SELECT 1 FROM memory
      WHERE id=? AND conversationId=? AND projectId=? AND status='accepted' AND scope='project'`).get(d.id!,d.chat!,d.project)
  }
}

// Source text is immutable at a given revision. Resolve it from canonical
// tables even while a temporary move restriction has removed its search row.
export function citationText(db:DatabaseSync,s:Citation){
  if(s.start<0 || s.start>=s.end || s.end-s.start>200000)return
  const row=s.kind==='message' && s.revision===0?
    db.prepare("SELECT text FROM messages WHERE id=? AND conversationId=? AND status='completed'").get(s.id,s.conversationId):
    s.kind==='memory'?db.prepare(`SELECT m.text FROM memory m JOIN conversations c ON c.id=m.conversationId AND m.projectId=c.projectId
      WHERE m.id=? AND m.conversationId=? AND m.revision=? AND m.status='accepted'`).get(s.id,s.conversationId,s.revision):
    s.kind==='material'?db.prepare(`SELECT body text FROM active_materials WHERE id=? AND conversationId=? AND revision=?`)
      .get(s.id,s.conversationId,s.revision):
    s.kind==='archive' && s.revision===0?db.prepare('SELECT text FROM import_archive WHERE id=? AND conversationId=?').get(s.id,s.conversationId):undefined
  if(typeof row?.text==='string' && s.end<=row.text.length)return row.text.slice(s.start,s.end).toWellFormed()
}

export function hiddenMessage(db:DatabaseSync,chat:string,id:string) {
  return !!db.prepare(`SELECT 1 FROM graph_states g,json_each(g.data,'$.hiddenMessages') m
    WHERE g.conversationId=? AND m.value=?`).get(chat,id)
}
