import type { DatabaseSync } from 'node:sqlite'
import { packEvidence, type Candidate as Ranked } from '../../core/memoryEvidence'
import { check } from '../../core/errors'
import { cite, unassigned, words, type Citation, type Evidence, type RecallPlan,
  type RecallQuery, type ReadScope } from '../../core/library'
import { fingerprint, memoryRow } from './library'
import { ownership,privateExcerpt, requireAccess } from './policy'
import { ftsEnabled, quote, resolveSource } from './search'
import { bindings } from './memoryScope'
import { canQuote,citationText,hiddenMessage,lineageAllowed,onMainPath,shareable } from './memoryLineage'

type Candidate = Ranked<Citation>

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
export function recall(db:DatabaseSync,q:RecallQuery,policy:string,recipient?:string,access?:ReadScope,automatic=true):RecallPlan<Citation> {
  const {candidates,seen,exclude}=nativeCandidates(db,q,access,automatic)
  const result:RecallPlan<Citation> = { policy,included:[],omitted:[] }
  return packEvidence(result,candidates,seen,exclude,q.room,reviewNeeded(db,q.conversationId,recipient))
}

export function reviewNeeded(db:DatabaseSync,chat:string,recipient?:string) {
  const state=ownership(db,chat)
  return (e:Evidence)=>!!recipient && !db.prepare('SELECT 1 FROM disclosures WHERE projectId=? AND destination=? AND revision=?')
    .get(state.projectId,recipientKey(recipient,e),state.revision)
}

export function nativeCandidates(db:DatabaseSync,q:RecallQuery,access?:ReadScope,automatic=true) {
  const { conversationId:chat,options } = q
  const state = ownership(db,chat)
  const { projectId } = state
  const config=bindings(db,projectId,q.projectOnly,q.editor)
  const sharing=config.provider==='native' && !access
  // The legacy Personal checkbox applied to verified memories only. It
  // never authorized reading unassigned transcript history.
  const owners=sharing?config.allowed.filter(s=>!s.approvedOnly).map(s=>s.to)
    .filter(id=>id!==unassigned||!!config.settings.policy):[projectId]
  const scope:ReadScope = access ?? { projectId,personal:sharing && config.personal }
  const auto=automatic && (projectId===unassigned?!!config.settings.policy && config.node.automatic:state.recall)
  if (access) requireAccess(db,scope,chat)
  const explicit = options?.include ?? []
  const exclude = new Set(options?.exclude)
  const seen = new Set(q.represented)
  const candidates:Candidate[] = []
  const selection={ candidates,seen,exclude }
  if (options?.disabled || config.provider==='disabled')return selection
  if (!auto && !explicit.length) {
    if(q.represented.length)expandRepresented(db,seen)
    return selection
  }
  check((projectId!==unassigned || config.settings.policy) && state.state!=='trash','restricted')
  const forgotten = new Set(db.prepare('SELECT id FROM forgotten').all().map(r => String(r.id)))
  const scopeIds = scope.chats ? JSON.stringify(scope.chats) : null
  const terms = words(q.query)
  if (q.represented.length) expandRepresented(db,seen)
  const idsJson=JSON.stringify(owners)
  const nodes=config.nodes
  const selected=auto?null:JSON.stringify(explicit.filter(s=>s.kind==='memory').map(s=>s.id))
  const memories = db.prepare(`SELECT m.* FROM memory m CROSS JOIN workspace w
    WHERE m.status='accepted' AND m.id NOT IN (SELECT id FROM restricted_items)
    AND (? IS NULL OR m.id IN (SELECT value FROM json_each(?)))
    AND ((m.projectId IN (SELECT value FROM json_each(?)) AND m.scope='project') OR (m.scope='personal' AND ?=1))
    AND (? IS NULL OR m.conversationId IN (SELECT value FROM json_each(?)))
    AND coalesce(json_extract(w.organizer,'$.chats."'||m.conversationId||'".state'),'') NOT IN ('trash','archive')
    ORDER BY m.effectiveAt DESC,m.id`).iterate(selected,selected,idsJson,Number(!!scope.personal && config.personal),scopeIds,scopeIds)
  const allowedMemory = new Map<string,Candidate>()
  for (const row of memories) {
    const m = memoryRow(row)
    const owner=nodes.get(m.projectId)
    if(!owner || forgotten.has(m.id) || m.projectId!==projectId && (owner.mode==='isolated'||owner.provider!=='native'))continue
    if(m.scope==='personal'?!shareable(db,m.id,m.projectId):
      !lineageAllowed(db,projectId,[m.id],q.projectOnly||!!access,q.editor))continue
    if(m.sources.some(s=>{
      if(forgotten.has(s.id)||scope.chats&&!scope.chats.includes(s.conversationId)||hiddenMessage(db,s.conversationId,s.id))return true
      const c=db.prepare(`SELECT projectId FROM conversations c CROSS JOIN workspace w
        WHERE c.id=? AND coalesce(json_extract(w.organizer,'$.chats."'||c.id||'".state'),
          CASE WHEN c.importedArchive THEN 'archive' ELSE '' END)=''
        AND NOT EXISTS(SELECT 1 FROM restricted_items WHERE id=?)`).get(s.conversationId,s.id)
      if(!c || c.projectId!==m.projectId && (!owners.includes(String(c.projectId)) ||
        s.kind!=='memory' && (s.kind!=='message'||!onMainPath(db,s.conversationId,s.id))))return true
      return citationText(db,s)===undefined && !(s.kind==='material' && c.projectId===m.projectId &&
        privateExcerpt(db,s.conversationId,s.id,s.revision))
    }))continue
    if (exclude.has(m.id)) for (const s of m.sources) exclude.add(s.id)
    const { score } = rank(m.text,terms)
    const source = cite(m.conversationId,m.id,'memory',m.text,m.revision)
    const personal = m.scope==='personal'
    const candidate:Candidate = { source,covered:m.sources.map(r => r.id),
      label:(personal||m.projectId===unassigned ? 'Personal ' : m.projectId===projectId?'Project ':owner.project.name+' · ') + m.kind,text:m.text,reason:'Verified ' + m.kind,
      priority:m.kind==='decision' ? 1 : m.kind==='preference' ? 2:3,score,at:m.effectiveAt }
    allowedMemory.set(m.id,candidate)
    if (auto && (score || m.kind==='preference')) candidates.push(candidate)
    if(allowedMemory.size>=1000)break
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
      const other=ownership(db,source.conversationId)
      check(owners.includes(other.projectId) && lineageAllowed(db,projectId,[source.id],q.projectOnly,q.editor),'restricted')
      if(other.projectId!==projectId)check(!other.state && canQuote(db,source.id,other.projectId) &&
        source.kind==='message' && !hiddenMessage(db,source.conversationId,source.id) &&
        onMainPath(db,source.conversationId,source.id),'restricted')
      const row = resolveSource(db,{...scope,projectId:other.projectId},source)
      candidates.push({ ...row,source,reason:'Explicit reference',priority:0,score:0,at:0,covered:[] })
    }
  }
  if (auto && terms.length) {
    const long = terms.filter(t => Array.from(t).length>=3)
    const indexed = long.length===terms.length && ftsEnabled(db)
    const match = indexed ? 's.seq IN (SELECT rowid FROM search_fts WHERE search_fts MATCH ?)' :
      'EXISTS(SELECT 1 FROM json_each(?) t WHERE instr(lower(s.body),t.value)>0)'
    const query = indexed ? long.map(quote).join(' OR ') : JSON.stringify(terms)
    const rows = db.prepare(`WITH RECURSIVE path(id) AS (
      SELECT c.mainId FROM conversations c CROSS JOIN workspace w
      WHERE c.classified=1 AND c.projectId IN (SELECT value FROM json_each(?)) AND c.id!=? AND c.mainId IS NOT NULL
        AND (? IS NULL OR c.id IN (SELECT value FROM json_each(?)))
        AND coalesce(json_extract(w.organizer,'$.chats."'||c.id||'".state'),CASE WHEN c.importedArchive THEN 'archive' ELSE '' END)=''
      UNION SELECT m.parentId FROM messages m JOIN path p ON p.id=m.id WHERE m.parentId IS NOT NULL
    ) SELECT s.*,c.title,c.projectId FROM search_items s JOIN conversations c ON c.id=s.conversationId
      WHERE s.kind='message' AND s.id IN (SELECT id FROM path) AND s.id NOT IN (SELECT id FROM restricted_items)
        AND s.id NOT IN (SELECT id FROM forgotten) AND ${match}
      ORDER BY s.at DESC,s.id`).iterate(idsJson,chat,scopeIds,scopeIds,query)
    let eligible=0
    for (const row of rows) {
      const text = String(row.body)
      const { score,index } = rank(text,terms)
      if (!score) continue
      const start = Math.max(0,index-200),end = Math.min(text.length,start+900)
      const id = String(row.id)
      const owner=String(row.projectId)
      if(hiddenMessage(db,String(row.conversationId),id) || (owner!==projectId&&!canQuote(db,id,owner)) ||
        !lineageAllowed(db,projectId,[id],q.projectOnly,q.editor))continue
      if(++eligible>160)break
      const prefix=owner===projectId?'':owner===unassigned?'Personal · ':nodes.get(owner)!.project.name+' · '
      candidates.push({ source:{ id,conversationId:String(row.conversationId),kind:'message',revision:0,start,end },
        label:prefix+(owner===projectId?String(row.title).slice(0,100):'Shared passage') + ' · ' + row.author, reason:'Relevant main path',at:Number(row.at),priority:4,
        text:text.slice(start,end).toWellFormed(),score:score+(projectId!==unassigned&&owner===projectId?0.1:0),covered:[] })
    }
  }
  return selection
}

function expandRepresented(db:DatabaseSync,seen:Set<string>) {
  const represented = db.prepare(`WITH RECURSIVE covered(id) AS (
    SELECT value FROM json_each(?) UNION SELECT d.sourceId FROM dependent_sources d JOIN covered c ON d.id=c.id
  ) SELECT id FROM covered`).all(JSON.stringify([...seen]))
  for (const r of represented) seen.add(String(r.id))
}
