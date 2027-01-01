import type { DatabaseSync } from 'node:sqlite'
import type { CardRevision,SourceRef } from '../../core/graph'
import { unassigned,type Citation,type Evidence } from '../../core/library'
import { authorizedDependency,citationText,dependencies,onMainPath } from './memoryLineage'
import { bindings } from './memoryScope'
import { externalId } from '../memory/provider'

// Keep review state independent of visibility. The source of truth for cards
// and sent answers remains their immutable revision / input, never a new copy.
export function trackMove(db:DatabaseSync,chats:string[],external:string[]=[]) {
  const list=JSON.stringify(chats)
  db.prepare(`WITH RECURSIVE targets AS (SELECT value FROM json_each(?)),
    linked(id,chat) AS (
      SELECT id,conversationId FROM dependent_sources WHERE sourceChat IN targets OR conversationId IN targets
        OR sourceId IN (SELECT value FROM json_each(?))
      UNION SELECT d.id,d.conversationId FROM dependent_sources d JOIN linked l ON d.sourceId=l.id
    )
    INSERT OR IGNORE INTO memory_move_items
      SELECT id,conversationId,revision,status,sources FROM memory WHERE conversationId IN targets
        AND status IN ('accepted','proposal','review','transferred')
      UNION ALL SELECT l.id,l.chat,coalesce(m.revision,0),coalesce(m.status,'derived'),coalesce(m.sources,'[]')
        FROM linked l LEFT JOIN memory m ON m.id=l.id AND m.status IN ('accepted','proposal','review','transferred')`).run(list,JSON.stringify(external))
  db.exec('UPDATE memory_move_repair SET dirty=1')
}

// Shared GBrain results have no local chat handle. Follow their opaque
// evidence IDs to replies and summaries in other projects as well.
export function trackExternal(db:DatabaseSync,rows:{connection:string;kind:string;remoteId:string}[]){
  if(!rows.length||!db.prepare('SELECT 1 FROM dependent_sources LIMIT 1').get())return
  const linked=db.prepare('SELECT 1 FROM dependent_sources WHERE sourceId=? LIMIT 1')
  const ids=rows.map(p=>externalId(p.connection,p.kind==='message'||p.kind==='summary'?'page':'fact',p.remoteId))
    .filter(id=>linked.get(id))
  if(ids.length)trackMove(db,[],ids)
}

// A reader can first use a shared projection after its last move. The
// private chat ID is deliberately absent from that reader's model input.
export function trackExternalUse(db:DatabaseSync,chat:string,id:string,entries:Evidence[]){
  const refs=entries.flatMap(({source:s})=>s.kind==='external'?[s]:[])
  if(!refs.length)return
  const moved=db.prepare(`SELECT 1 FROM memory_projections p WHERE p.connection=? AND p.remoteId=?
    AND (p.kind IN ('message','summary'))=? AND EXISTS(SELECT 1 FROM memory_moves WHERE chat=p.chat)`)
  if(refs.some(s=>moved.get(s.connection,s.remoteId,+(s.object==='page')))){
    db.prepare("INSERT OR IGNORE INTO memory_move_items VALUES (?,?,0,'derived','[]')").run(id,chat)
    db.exec('UPDATE memory_move_repair SET dirty=1')
  }
}

export function trackDescendant(db:DatabaseSync,chat:string,id:string){
  const result=db.prepare(`INSERT OR IGNORE INTO memory_move_items
    SELECT d.id,d.conversationId,coalesce(m.revision,0),coalesce(m.status,'derived'),coalesce(m.sources,'[]')
    FROM dependent_sources d LEFT JOIN memory m ON m.id=d.id AND m.status IN ('accepted','proposal','review','transferred')
    WHERE d.id=? AND d.conversationId=? AND (EXISTS(SELECT 1 FROM memory_move_items WHERE id=d.sourceId)
      OR d.sourceChat!=d.conversationId AND EXISTS(SELECT 1 FROM memory_moves WHERE chat IN (d.sourceChat,d.conversationId))
      OR m.id IS NOT NULL AND EXISTS(SELECT 1 FROM conversations WHERE id=d.sourceChat AND projectId!=m.projectId)) LIMIT 1`).run(id,chat)
  if(result.changes)db.exec('UPDATE memory_move_repair SET dirty=1')
}

type Edge=ReturnType<typeof dependencies>[number]
function referenceCheck(db:DatabaseSync) {
  const memory=db.prepare(`SELECT sources FROM memory WHERE id=? AND conversationId=? AND status IN ('accepted','review','proposal','transferred')`)
  const card=db.prepare(`SELECT c.data FROM graph_states g JOIN card_revisions c ON c.conversationId=g.conversationId
    WHERE c.cardId=? AND c.conversationId=? AND c.revision=json_extract(g.data,'$.cards."'||c.cardId||'".revision')
      AND NOT coalesce(json_extract(g.data,'$.cards."'||c.cardId||'".archived'),0)`)
  const message=db.prepare("SELECT 1 FROM messages WHERE id=? AND conversationId=? AND status='completed'")
  const input=db.prepare(`SELECT i.sources,a.inputIds,
      EXISTS(SELECT 1 FROM json_each(i.data,'$.recall.included') e WHERE
        json_extract(e.value,'$.source.kind')='external' AND json_extract(e.value,'$.source.origin.id')=?
        AND json_extract(e.value,'$.source.origin.conversationId')=?) origin
    FROM attempts a JOIN effective_inputs i ON a.attemptId=i.attemptId AND i.conversationId=a.conversationId
    WHERE a.answerId=? AND a.conversationId=?`)
  return (d:Edge)=>{
    if(d.connection)return !!d.evidence
    const id=String(d.id),chat=String(d.chat)
    if(d.evidence){
      const {source,text}:Evidence=JSON.parse(String(d.evidence))
      return source.kind!=='external' && source.conversationId===chat && citationText(db,source)===text
    }
    const m=memory.get(d.parent!,d.parentChat!)
    if(m){
      const refs:Citation[]=JSON.parse(String(m.sources))
      const matching=refs.filter(s=>s.id===id && s.conversationId===chat)
      return matching.length>0 && matching.every(s=>citationText(db,s)!==undefined &&
        (s.kind!=='message'||onMainPath(db,chat,id)))
    }
    const parent=card.get(d.parent!,d.parentChat!)
    let ref:SourceRef|undefined
    if(parent){
      const current:CardRevision=JSON.parse(String(parent.data))
      const origin=current.origin
      if(origin){
        const {source,start,end,archive}=origin
        return source.id===id && origin.conversationId===chat && citationText(db,
          {...source,conversationId:chat,start,end,kind:archive?'archive':source.revision?'material':'message'})!==undefined
      }
      ref=current.sources.find(s=>s.id===id)
      if(!ref)return false
    }else{
      const sent=input.get(id,chat,d.parent!,d.parentChat!)
      if(!sent)return false
      const refs:SourceRef[]=JSON.parse(String(sent.sources))
      ref=refs.find(s=>s.id===id)
      if(!ref && !sent.origin && (chat!==d.parentChat || !JSON.parse(String(sent.inputIds)).includes(id)))return false
    }
    if(!ref?.revision)return !!message.get(id,chat)
    const source=card.get(id,chat)
    if(!source)return false
    const value:CardRevision=JSON.parse(String(source.data))
    return !value.unavailable && value.revision===ref.revision
  }
}

// Re-evaluate against the final state of a batch. Ignore only our own previous
// pause during the pass. All permanent restrictions continue to participate.
export function refreshMoveLinks(db:DatabaseSync){
  while(db.prepare('SELECT 1 FROM memory_move_repair WHERE dirty=1').get())evaluateLinks(db)
}
function evaluateLinks(db:DatabaseSync){
  db.exec('UPDATE memory_move_repair SET dirty=0')
  const items=db.prepare(`SELECT i.id,i.conversationId,c.projectId,i.refs,i.revision,m.sources FROM memory_move_items i
    JOIN conversations c ON c.id=i.conversationId
    LEFT JOIN memory m ON m.id=i.id AND m.revision=i.revision AND m.conversationId=i.conversationId AND m.projectId=c.projectId
      AND m.status IN ('accepted','proposal','review','transferred')
    WHERE i.refs!='[]' OR EXISTS(SELECT 1 FROM dependent_sources WHERE id=i.id)
    OR EXISTS(SELECT 1 FROM restricted_items WHERE id=i.id AND reason='movePending')`).all()
  if(!items.length && !db.prepare("SELECT 1 FROM memory_move_items WHERE approval='verified'").get())return
  const readers=new Map<string,ReturnType<typeof authorizedDependency>>()
  const exact=referenceCheck(db)
  const blocked=db.prepare('INSERT OR IGNORE INTO memory_move_blocks VALUES (?,?,?)')
  db.exec('DELETE FROM memory_move_blocks')
  for(const item of items){
    const project=String(item.projectId)
    let allowed=readers.get(project)
    if(!allowed){
      const config=bindings(db,project)
      const permit=authorizedDependency(db,config)
      allowed=d=>permit(d) && !(project===unassigned && d.chat!==d.parentChat && !config.settings.policy)
      readers.set(project,allowed)
    }
    const edges=dependencies(db,[String(item.id)],true,true)
    // A missing dependency row is a missing proof, even if the current join
    // still yields other readable sources for this record.
    if(item.refs!=='[]'){
      const original:Citation[]=JSON.parse(String(item.refs))
      for(const ref of original)if(item.sources!==item.refs ||
        !edges.some(d=>d.parent===item.id&&d.id===ref.id&&d.chat===ref.conversationId))
        blocked.run(item.id!,ref.id,'revision')
    }
    for(const d of edges){
      const reason=d.hidden||d.state?'unavailable':!allowed(d)?'permission':!exact(d)?'revision':null
      if(reason)blocked.run(item.id!,d.id!,reason)
    }
  }
  // A consumer also needs its parent to remain eligible in the parent's
  // own project. Propagate each independent cause, including across cycles.
  db.exec(`WITH RECURSIVE denied(id,sourceId) AS (
      SELECT id,sourceId FROM memory_move_blocks UNION
      SELECT d.id,a.sourceId FROM denied a JOIN dependent_sources d ON d.sourceId=a.id
        JOIN memory_move_items i ON i.id=d.id
    ) INSERT OR IGNORE INTO memory_move_blocks SELECT id,sourceId,'dependency' FROM denied;`)
  const hidden=db.prepare(`INSERT OR IGNORE INTO restricted_items
    SELECT DISTINCT b.id,i.conversationId,'movePending' FROM memory_move_blocks b JOIN memory_move_items i ON i.id=b.id`).run()
  const restored=db.prepare(`DELETE FROM restricted_items WHERE reason='movePending'
    AND NOT EXISTS(SELECT 1 FROM memory_move_blocks WHERE id=restricted_items.id)`).run()
  // Only the legacy repair pass can supply independent proof. A later
  // revocation, edit or withdrawal must still win over a delayed repair.
  const approved=db.prepare(`UPDATE memory AS m SET status='accepted'
    WHERE m.status='review' AND EXISTS(SELECT 1 FROM memory_move_items i JOIN conversations c ON c.id=i.conversationId
      CROSS JOIN workspace w WHERE i.id=m.id AND i.approval='verified' AND i.revision=m.revision
        AND i.refs=m.sources AND c.id=m.conversationId AND c.projectId=m.projectId AND c.projectId!=?
        AND coalesce(json_extract(w.organizer,'$.chats."'||c.id||'".state'),CASE WHEN c.importedArchive THEN 'archive' ELSE '' END)='')
      AND NOT EXISTS(SELECT 1 FROM forgotten WHERE id=m.id UNION ALL SELECT 1 FROM restricted_items WHERE id=m.id
        UNION ALL SELECT 1 FROM memory_withdrawals WHERE localId=m.id)`).run(unassigned)
  if(approved.changes)db.exec(`UPDATE memory_move_items SET approval='accepted' WHERE approval='verified'
    AND EXISTS(SELECT 1 FROM memory m WHERE m.id=memory_move_items.id AND m.revision=memory_move_items.revision AND status='accepted')`)
  if(hidden.changes||restored.changes||approved.changes)db.exec('UPDATE projects SET revision=revision+1; UPDATE memory_move_repair SET generation=generation+1')
}
