import type { DatabaseSync } from 'node:sqlite'
import { inputCost } from '../../core/conversations'
import { check } from '../../core/errors'
import { cite, quoteEvidence, unassigned, words, type Citation, type Evidence, type RecallPlan,
  type RecallQuery, type ReadScope } from '../../core/library'
import { fingerprint, memoryRow } from './library'
import { ownership,privateExcerpt, requireAccess } from './policy'
import { ftsEnabled, quote, resolveSource } from './search'

interface Candidate { source:Citation; label:string; text:string; reason:string; priority:number; score:number; at:number; covered:string[] }

function rank(body:string,terms:string[]) {
  const content = body.normalize('NFKC').toLowerCase()
  let score = 0,index = Infinity
  for (const t of terms) {
    const i = content.indexOf(t)
    if (i === -1) continue
    score++
    index = Math.min(index,i)
  }
  return { score,index }
}
export const recipientKey = (recipient:string,e:Evidence) => fingerprint([recipient,e.source,e.label,e.text])

// The same lookup is used by the desktop owner and scope-limited callers.
// Evidence is resolved at its current revision before a snippet or score can
// be exposed. No model is involved in retrieval.
export function recall(db:DatabaseSync,q:RecallQuery,policy:string,recipient?:string,access?:ReadScope):RecallPlan {
  const { conversationId:chat,options } = q
  const state = ownership(db,chat)
  const { projectId } = state
  const scope:ReadScope = access ?? { projectId,personal:state.personal && !q.projectOnly }
  if (access) requireAccess(db,scope,chat)
  const result:RecallPlan = { policy,included:[],omitted:[] }
  const explicit = options?.include ?? []
  if (options?.disabled || (!explicit.length && (!state.recall || projectId===unassigned))) return result
  check(projectId!==unassigned && state.state!=='trash','restricted')
  const exclude = new Set(options?.exclude)
  const seen = new Set(q.represented)
  const forgotten = new Set(db.prepare('SELECT id FROM forgotten').all().map(r => String(r.id)))
  const scopeIds = scope.chats ? JSON.stringify(scope.chats) : null
  const candidates:Candidate[] = []
  const terms = words(q.query)
  if (q.represented.length) {
    const represented = db.prepare(`WITH RECURSIVE covered(id) AS (
      SELECT value FROM json_each(?) UNION SELECT d.sourceId FROM dependent_sources d JOIN covered c ON d.id=c.id
    ) SELECT id FROM covered`).all(JSON.stringify(q.represented))
    for (const r of represented) seen.add(String(r.id))
  }
  const memories = db.prepare(`SELECT m.* FROM memory m CROSS JOIN workspace w
    WHERE m.status='accepted' AND m.id NOT IN (SELECT id FROM restricted_items)
    AND ((m.projectId=? AND m.scope='project') OR (m.scope='personal' AND ?=1))
    AND (? IS NULL OR m.conversationId IN (SELECT value FROM json_each(?)))
    AND coalesce(json_extract(w.organizer,'$.chats."'||m.conversationId||'".state'),'') NOT IN ('trash','archive')
    ORDER BY m.effectiveAt DESC,m.id LIMIT 1000`).all(projectId,Number(!!scope.personal && state.personal),scopeIds,scopeIds)
  const allowedMemory = new Map<string,Candidate>()
  for (const row of memories) {
    const m = memoryRow(row)
    if (m.sources.some(s => forgotten.has(s.id) || !db.prepare(`SELECT 1 FROM search_items s JOIN conversations c
      ON c.id=s.conversationId CROSS JOIN workspace w WHERE s.id=? AND s.revision=? AND c.id=? AND c.projectId=? AND
      coalesce(json_extract(w.organizer,'$.chats."'||c.id||'".state'),'')!='trash'`)
      .get(s.id,s.revision,s.conversationId,m.projectId) && !(s.kind==='material' && m.projectId===ownership(db,s.conversationId).projectId &&
        privateExcerpt(db,s.conversationId,s.id,s.revision)))) continue
    if (exclude.has(m.id)) for (const s of m.sources) exclude.add(s.id)
    const { score } = rank(m.text,terms)
    const source = cite(m.conversationId,m.id,'memory',m.text,m.revision)
    const personal = m.scope==='personal'
    const candidate:Candidate = { source,covered:m.sources.map(r => r.id),
      label:(personal ? 'Personal ' : 'Project ') + m.kind,text:m.text,reason:'Verified ' + m.kind,
      priority:m.kind==='decision' ? 1 : m.kind==='preference' ? 2:3,score,at:m.effectiveAt }
    allowedMemory.set(m.id,candidate)
    if (state.recall && (score || m.kind==='preference')) candidates.push(candidate)
  }
  const ids = new Set<string>()
  for (const source of explicit) {
    check(!ids.has(source.id),'duplicate')
    ids.add(source.id)
    check(!forgotten.has(source.id) && source.kind!=='archive','restricted')
    if (source.kind==='memory') {
      const row = allowedMemory.get(source.id)
      check(row && row.source.revision===source.revision && row.source.conversationId===source.conversationId &&
        source.start < source.end && source.end <= row.text.length,'restricted')
      candidates.push({ ...row,source,text:row.text.slice(source.start,source.end).toWellFormed(),priority:0,reason:'Explicit memory' })
    } else {
      const row = resolveSource(db,scope,source)
      candidates.push({ ...row,source,reason:'Explicit reference',priority:0,score:0,at:0,covered:[] })
    }
  }
  if (state.recall && terms.length) {
    const long = terms.filter(t => Array.from(t).length>=3)
    const indexed = long.length===terms.length && ftsEnabled(db)
    const match = indexed ? 's.seq IN (SELECT rowid FROM search_fts WHERE search_fts MATCH ?)' :
      'EXISTS(SELECT 1 FROM json_each(?) t WHERE instr(lower(s.body),t.value)>0)'
    const query = indexed ? long.map(quote).join(' OR ') : JSON.stringify(terms)
    const rows = db.prepare(`WITH RECURSIVE path(id) AS (
      SELECT c.mainId FROM conversations c CROSS JOIN workspace w
      WHERE c.classified=1 AND c.projectId=? AND c.id!=? AND c.mainId IS NOT NULL
        AND (? IS NULL OR c.id IN (SELECT value FROM json_each(?)))
        AND coalesce(json_extract(w.organizer,'$.chats."'||c.id||'".state'),CASE WHEN c.importedArchive THEN 'archive' ELSE '' END)=''
      UNION SELECT m.parentId FROM messages m JOIN path p ON p.id=m.id WHERE m.parentId IS NOT NULL
    ) SELECT s.*,c.title FROM search_items s JOIN conversations c ON c.id=s.conversationId
      WHERE s.kind='message' AND s.id IN (SELECT id FROM path) AND s.id NOT IN (SELECT id FROM restricted_items)
        AND s.id NOT IN (SELECT id FROM forgotten) AND ${match}
      ORDER BY s.at DESC,s.id LIMIT 160`).all(projectId,chat,scopeIds,scopeIds,query)
    for (const row of rows) {
      const text = String(row.body)
      const { score,index } = rank(text,terms)
      if (!score) continue
      const start = Math.max(0,index-200),end = Math.min(text.length,start+900)
      const id = String(row.id)
      candidates.push({ source:{ id,conversationId:String(row.conversationId),kind:'message',revision:0,start,end },
        label:String(row.title).slice(0,100) + ' · ' + row.author, reason:'Relevant main path',at:Number(row.at),priority:4,
        text:text.slice(start,end).toWellFormed(),score,covered:[] })
    }
  }
  const required = candidates.filter(c => !c.priority)
  const optional = candidates.filter(c => c.priority).sort((a,b) => a.priority-b.priority || b.score-a.score ||
    b.at-a.at || a.source.id.localeCompare(b.source.id))
  let remaining = q.room
  for (const row of [...required,...optional]) {
    const { source,label,text,reason,priority,covered } = row
    const id = source.id
    let omission = seen.has(id) || covered.some(key => seen.has(key)) ? 'Already represented' :
      priority && exclude.has(id) ? 'Excluded' : priority && result.included.length>=8 ? 'Recall limit' : ''
    const e:Evidence = { source,label,text,reason,estimate:0,required:!priority }
    e.estimate = inputCost(quoteEvidence(e))
    if (!omission && e.estimate>remaining) {
      check(priority,'budget')
      omission = 'Input budget'
    }
    if (omission) { result.omitted.push({ id,reason:omission }); continue }
    remaining -= e.estimate
    result.included.push(e)
    seen.add(id)
    for (const origin of covered) seen.add(origin)
    if (recipient && !db.prepare('SELECT 1 FROM disclosures WHERE projectId=? AND destination=? AND revision=?')
      .get(projectId,recipientKey(recipient,e),state.revision)) result.review = true
  }
  return result
}
