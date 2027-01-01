import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { check } from '../../core/errors'
import { searchInput, type Citation, type Match, type ReadScope, type SearchInput, type SearchResult } from '../../core/library'
import { authorizedDependency,dependencies } from './memoryLineage'
import { bindings } from './memoryScope'
import { privateExcerpt,requireAccess, restricted } from './policy'

type Row = { id:string; conversationId:string; kind:Citation['kind']; revision:number; body:string; at:number;
  author:string; model:string; title:string }
export const quote = (s:string) => '"' + s.replaceAll('"','""') + '"'
export const ftsEnabled = (db:DatabaseSync) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='fts_insert'").get()

// The materialized move restrictions reflect the owner's rights. A hub
// reader or a scoped tool can have a smaller audience than that owner.
function reader(db:DatabaseSync,scope:ReadScope,editor:boolean){
  const limited=!!scope.chats||!!scope.approved
  if(!limited&&!editor)return
  const access=authorizedDependency(db,bindings(db,scope.projectId,limited,editor))
  const chats=scope.chats&&new Set(scope.chats)
  return (id:string)=>dependencies(db,[id]).every(d=>access(d) &&
    (!chats||chats.has(String(d.chat))) && (!limited||!d.personal&&!d.connection&&d.project===scope.projectId))
}

// Use only fixed fragments in SQL. Even a query containing FTS operators
// is treated as literal data. Restrict the candidate set before LIMIT.
export function search(db:DatabaseSync,scope:ReadScope,input:SearchInput,forceLiteral = false,editor=false):SearchResult {
  check(searchInput.safeParse(input).success && input.projectId === scope.projectId,'restricted')
  if (input.conversationId) requireAccess(db,scope,input.conversationId)
  const query = input.query.trim()
  const fts = !forceLiteral && Array.from(query).length >= 3 && ftsEnabled(db)
  const limit = input.limit ?? 40
  const filters = [`c.projectId=?`,`s.id NOT IN (SELECT id FROM restricted_items)`,
    `coalesce(json_extract(w.organizer,'$.chats."'||c.id||'".state'),'')!='trash'`]
  const params:SQLInputValue[] = [scope.projectId]
  if (scope.chats) { filters.push('c.id IN (SELECT value FROM json_each(?))'); params.push(JSON.stringify(scope.chats)) }
  if (scope.approved) {
    filters.push(`s.id NOT IN (SELECT id FROM forgotten) AND EXISTS(SELECT 1 FROM json_each(?) approved
      WHERE s.id=json_extract(approved.value,'$.id') AND s.revision=json_extract(approved.value,'$.revision')
      AND s.kind=json_extract(approved.value,'$.kind') AND c.id=json_extract(approved.value,'$.conversationId')
      AND json_extract(approved.value,'$.start')=0 AND length(s.body)<=json_extract(approved.value,'$.end'))`)
    params.push(JSON.stringify(scope.approved))
  }
  if (scope.personal !== true) filters.push("NOT EXISTS(SELECT 1 FROM memory m WHERE m.id=s.id AND m.scope='personal')")
  if (input.conversationId) { filters.push('c.id=?'); params.push(input.conversationId) }
  if (input.author) {
    filters.push('(s.author=? COLLATE NOCASE OR h.speaker=? COLLATE NOCASE)')
    params.push(input.author,input.author)
  }
  if (input.model) { filters.push('s.model=? COLLATE NOCASE'); params.push(input.model) }
  if (input.since !== undefined) { filters.push('s.at>=?'); params.push(input.since) }
  if (input.until !== undefined) { filters.push('s.at<?'); params.push(input.until) }
  if (fts) { filters.push('s.seq IN (SELECT rowid FROM search_fts WHERE search_fts MATCH ?)'); params.push(quote(query)) }
  else { filters.push('instr(lower(s.body),lower(?))>0'); params.push(query) }
  const allowed=reader(db,scope,editor)
  const rows:(Row & {speaker:string;provider?:string})[]=[]
  let skip=input.offset??0
  const candidates=db.prepare(`SELECT s.*,c.title,coalesce(h.speaker,s.author) AS speaker,h.provider,
    EXISTS(SELECT 1 FROM dependent_sources WHERE id=s.id) derived FROM search_items s
    JOIN conversations c ON c.id=s.conversationId LEFT JOIN import_history h ON h.messageId=s.id
    CROSS JOIN workspace w WHERE ${filters.join(' AND ')} ORDER BY s.at DESC,s.id LIMIT ? OFFSET ?`)
    .iterate(...params,allowed?-1:limit+1,allowed?0:skip)
  for(const row of candidates){
    if(allowed && row.derived && !allowed(String(row.id)))continue
    if(allowed && skip>0){skip--;continue}
    rows.push(row as unknown as typeof rows[number])
    if(rows.length>limit)break
  }
  const matches = rows.slice(0,limit).map((row):Match => {
    const i = Math.max(0,row.body.toLowerCase().indexOf(query.toLowerCase()))
    const start = Math.max(0,i-75),end = Math.min(start+Math.max(260,query.length+150),row.body.length)
    return { source:{ conversationId:row.conversationId,id:row.id,kind:row.kind,revision:row.revision,start,end },
      title:row.title,author:row.speaker,model:row.model,at:row.at,snippet:row.body.slice(start,end).toWellFormed(),
      ...(row.provider&&{provider:row.provider}) }
  })
  return { matches,more:rows.length > limit,engine:fts ? 'fts5':'literal' }
}

export function resolveSource(db:DatabaseSync,scope:ReadScope,source:Citation) {
  requireAccess(db,scope,source.conversationId)
  check(!restricted(db,source.id) && reader(db,scope,false)?.(source.id)!==false,'restricted')
  if (scope.approved) check(!db.prepare('SELECT 1 FROM forgotten WHERE id=?').get(source.id) &&
    scope.approved.some(a => a.id===source.id && a.kind===source.kind && a.conversationId===source.conversationId &&
      a.revision===source.revision && a.start<=source.start && a.end>=source.end),'restricted')
  const item = db.prepare(`SELECT s.*,c.title FROM search_items s JOIN conversations c ON c.id=s.conversationId
    WHERE s.id=? AND s.conversationId=? AND s.kind=? AND s.revision=?`)
    .get(source.id,source.conversationId,source.kind,source.revision) as unknown as Row|undefined
  if (!item && !scope.approved && source.kind==='material') {
    const excerpt=privateExcerpt(db,source.conversationId,source.id,source.revision)
    check(excerpt && source.start<source.end && source.end<=excerpt.body.length,'restricted')
    return { label:excerpt.title,text:excerpt.body.slice(source.start,source.end).toWellFormed() }
  }
  check(item && source.start < source.end && source.end <= item.body.length && source.end-source.start <= 200000,'restricted')
  if (item.kind === 'memory' && !scope.personal) check(!db.prepare("SELECT 1 FROM memory WHERE id=? AND scope='personal'").get(item.id),'restricted')
  return { label:item.title + ' · ' + item.author,text:item.body.slice(source.start,source.end).toWellFormed() }
}
