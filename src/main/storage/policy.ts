import type { DatabaseSync } from 'node:sqlite'
import { check } from '../../core/errors'
import type { ReadScope } from '../../core/library'
import { trackDescendant } from './moveLinks'
import { allowedSources,bindings } from './memoryScope'

export function ownership(db:DatabaseSync,chat:string) {
  const row = db.prepare(`SELECT c.projectId, c.epoch, p.revision, p.recall, p.personal, c.classified,
    coalesce(json_extract(w.organizer,'$.chats."'||c.id||'".state'),'') AS state
    FROM conversations c JOIN projects p ON c.projectId=p.id CROSS JOIN workspace w WHERE c.id=?`).get(chat)
  check(row,'restricted')
  return { projectId:String(row.projectId),epoch:Number(row.epoch),revision:Number(row.revision),
    recall:!!row.recall,personal:!!row.personal,classified:!!row.classified,state:String(row.state) }
}
export function requireAccess(db:DatabaseSync,scope:ReadScope,chat:string) {
  const row = ownership(db,chat)
  check(row.projectId === scope.projectId && (!scope.chats || scope.chats.includes(chat)) && row.state !== 'trash','restricted')
  return row
}
export function restricted(db:DatabaseSync,id:string) {
  return !!db.prepare('SELECT 1 FROM restricted_items WHERE id=?').get(id)
}
// A result linked to a private run stays outside ordinary search. A reviewed
// excerpt may be cited by the local owner, subject to the run's permissions.
export function visibleDebate(db:DatabaseSync,chat:string,id:string) {
  const row=db.prepare(`SELECT r.projectId,r.cardId,json_extract(r.setup,'$.context') AS evidence FROM debate_runs r
    WHERE r.id=? AND r.conversationId=? AND r.cardId NOT IN (SELECT id FROM restricted_items)
    AND r.cardId NOT IN (SELECT id FROM forgotten)`).get(id,chat)
  if (!row) return false
  const owner=ownership(db,chat)
  if (owner.state==='trash' || owner.projectId!==row.projectId) return false
  const evidence=JSON.parse(String(row.evidence)) as import('../../core/debate').CommonText[]
  for(const {external} of evidence)if(external){
    if(!allowedSources(db,owner.projectId).includes(external.connection) ||
      db.prepare('SELECT 1 FROM memory_withdrawals WHERE connection=? AND object=? AND remoteId=?')
        .get(external.connection,external.object,external.remoteId))return false
  }
  for (const { memory } of evidence) if (memory) {
    const access=bindings(db,owner.projectId)
    if(access.provider!=='native')return false
    if (!db.prepare(`SELECT 1 FROM memory m WHERE m.id=? AND revision=? AND conversationId=? AND status='accepted'
        AND id NOT IN (SELECT id FROM restricted_items) AND id NOT IN (SELECT id FROM forgotten)
        AND ((m.scope='personal' AND ?=1) OR (m.scope='project' AND m.projectId IN (SELECT value FROM json_each(?))))`)
      .get(memory.id,memory.revision,memory.conversationId,+access.personal,JSON.stringify(access.allowed.map(d=>d.to))) ||
        ['archive','trash'].includes(ownership(db,memory.conversationId).state)) return false
  }
  return true
}
export function privateExcerpt(db:DatabaseSync,chat:string,id:string,revision:number) {
  const card=db.prepare(`SELECT c.data FROM graph_states g,json_each(g.data,'$.cards') s JOIN card_revisions c
    ON c.cardId=s.key AND c.revision=json_extract(s.value,'$.revision')
    WHERE c.conversationId=g.conversationId AND g.conversationId=? AND c.cardId=? AND c.revision=?
    AND json_extract(c.data,'$.kind')='excerpt' AND json_extract(c.data,'$.debate') IS NOT NULL`).get(chat,id,revision)
  if (!card || restricted(db,id)) return
  const value=JSON.parse(String(card.data)) as { debate:string;body:string;title:string }
  if (visibleDebate(db,chat,value.debate)) return value
}

export function recordSources(db:DatabaseSync,chat:string,id:string,refs:{ id:string; conversationId?:string }[]) {
  if (!refs.length) return
  const put = db.prepare('INSERT OR IGNORE INTO dependent_sources VALUES (?,?,?,?)')
  for (const ref of refs) if (ref.id !== id) put.run(chat,id,ref.conversationId ?? chat,ref.id)
  trackDescendant(db,chat,id)
}

export function dependents(db:DatabaseSync,ids:string[]) {
  if (!ids.length) return []
  return db.prepare(`WITH RECURSIVE affected(id) AS (
    SELECT value FROM json_each(?) UNION SELECT d.id FROM dependent_sources d JOIN affected a ON a.id=d.sourceId
  ) SELECT DISTINCT d.id,d.conversationId FROM dependent_sources d JOIN affected a ON a.id=d.id`)
    .all(JSON.stringify(ids)).map(r => ({ id:String(r.id),chat:String(r.conversationId) }))
}

// Permanent deletion is independent of explicit, reversible project moves.
export function revokeLinks(db:DatabaseSync,chats:string[],reason:'moved'|'deleted') {
  const list = JSON.stringify(chats)
  const seeds = db.prepare(`SELECT DISTINCT id FROM dependent_sources WHERE sourceChat!=conversationId AND
    (sourceChat IN (SELECT value FROM json_each(?)) OR conversationId IN (SELECT value FROM json_each(?)))`)
    .all(list,list).map(row => String(row.id))
  const rows = dependents(db,seeds)
  const hide = db.prepare('INSERT OR REPLACE INTO restricted_items VALUES (?,?,?)')
  const review = db.prepare("UPDATE memory SET status='review' WHERE id=? AND status IN ('accepted','proposal')")
  for (const { id,chat } of rows) {
    if(reason==='deleted'||!db.prepare("SELECT 1 FROM restricted_items WHERE id=? AND reason!='movePending'").get(id))
      hide.run(id,chat,reason==='moved'?'projectDeleted':reason)
    review.run(id)
  }
  return rows
}

export function revokeMemory(db:DatabaseSync,ids:string[]) {
  for (const { id } of dependents(db,ids)) {
    db.prepare('INSERT OR IGNORE INTO forgotten VALUES (?)').run(id)
    db.prepare("UPDATE memory SET status='review' WHERE id=? AND status IN ('accepted','proposal')").run(id)
  }
}
