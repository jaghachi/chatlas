import {randomUUID} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import type {Issue} from '../../core/contracts'
import {check} from '../../core/errors'
import {importMemoryOptions,initialImportMemory,type ImportProgress} from '../../core/archives'
import {activeConversation} from './memorySync'

// A deterministic batch can describe many executions. Only this execution's
// committed text is a candidate, even if the conversation has older imports.
export function importOperation(db:DatabaseSync,id:string){
  const row=db.prepare("SELECT * FROM import_operations WHERE id=? AND state='review'").get(id)
  check(row&&row.memoryOptions,'changed')
  const progress:ImportProgress=JSON.parse(String(row.result))
  check(progress.done&&progress.operation===id,'changed')
  const {options:input,provisioned={},issues={}}=JSON.parse(String(row.memoryOptions)) as {
    options:unknown;provisioned?:Record<string,string>;issues?:Record<string,Issue>
  }
  const options=importMemoryOptions.parse(input)
  check(options.users||options.assistants,'changed')
  return {progress,options,provisioned,issues}
}

// Freeze the set of completed receipts for this new review. It owns no
// imported text, so it can never itself become an input to a later scan.
// A newer import (even of the same file) cannot extend this selection.
export function missingReview(db:DatabaseSync,reuse?:string){
  const ids=db.prepare(`SELECT id FROM import_operations o WHERE state IN ('review','closed')
    AND json_extract(result,'$.done')=1 AND json_extract(result,'$.operation')=o.id
    AND EXISTS(SELECT 1 FROM import_history WHERE textImportId=o.id) ORDER BY o.rowid`).all().map(r=>String(r.id))
  const unmatched=Number(db.prepare(`SELECT count(*) n FROM import_history h JOIN messages m ON m.id=h.messageId
    WHERE h.textImportId IS NULL AND h.kind IN ('text','transcripts')`).get()!.n)
  const chats=Number(db.prepare(`SELECT count(DISTINCT m.conversationId) n FROM import_history h JOIN messages m ON m.id=h.messageId
    WHERE h.textImportId IN (SELECT value FROM json_each(?))`).get(JSON.stringify(ids))!.n)
  const operation=reuse??randomUUID()
  const progress:ImportProgress={operation,batch:operation,added:0,updated:0,skipped:0,omitted:0,
    processed:chats,total:chats,done:true,catchUp:{imports:ids.length,unmatched}}
  const options={...initialImportMemory,mode:'automatic',allBranches:true}
  db.prepare(`INSERT INTO import_operations(id,batch,state,startedAt,updatedAt,result,memoryOptions)
    VALUES (?,?,'review',?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET updatedAt=excluded.updatedAt,result=excluded.result,
      memoryOptions=json_set(memoryOptions,'$.operations',json_extract(excluded.memoryOptions,'$.operations'))`)
    .run(operation,operation,Date.now(),Date.now(),JSON.stringify(progress),JSON.stringify({options,catchUp:true,operations:ids}))
  return operation
}

// Closed imports retain their exact textImportId. Only a dedicated catch-up
// review can select more than one receipt.
const membership=`SELECT value FROM import_operations o,
  json_each(CASE WHEN json_extract(o.memoryOptions,'$.catchUp') THEN json_extract(o.memoryOptions,'$.operations')
    ELSE json_array(o.id) END) WHERE o.id=?`

export function importProjects(db:DatabaseSync,operation:string){
  return db.prepare(`WITH saved AS (
      SELECT m.conversationId chat,count(*) n FROM import_history h JOIN messages m ON m.id=h.messageId
      WHERE h.textImportId IN (${membership}) GROUP BY m.conversationId
    ) SELECT c.projectId project,count(*) chats,sum(saved.n) members,
    min(CASE WHEN ${activeConversation} THEN c.id END) example,
    sum(${activeConversation}) active
    FROM saved JOIN conversations c ON c.id=saved.chat CROSS JOIN workspace w
    GROUP BY c.projectId ORDER BY c.projectId`).all(operation) as unknown as
    {project:string;chats:number;members:number;example:string|null;active:number}[]
}

// Keep the conversation lookup first for these two per-chat queries.
// With a large single import SQLite can otherwise choose the import_text
// index first, revisiting the entire archive for each conversation.
export function importChats(db:DatabaseSync,operation:string,project:string,after:string){
  return db.prepare(`SELECT c.id FROM conversations c WHERE c.projectId=? AND c.id>? AND EXISTS (
    SELECT 1 FROM messages m CROSS JOIN import_history h ON h.messageId=m.id
    WHERE m.conversationId=c.id AND h.textImportId IN (${membership})) ORDER BY c.id LIMIT 40`).all(project,after,operation)
}

export function importMembers(db:DatabaseSync,operation:string,chat:string){
  return new Map(db.prepare(`SELECT h.messageId,h.transferBlock FROM messages m CROSS JOIN import_history h ON h.messageId=m.id
    WHERE m.conversationId=? AND h.textImportId IN (${membership}) ORDER BY m.ordinal`).all(chat,operation)
    .map(r=>[String(r.messageId),r.transferBlock?String(r.transferBlock):undefined]))
}
