import type {DatabaseSync} from 'node:sqlite'
import type {Issue} from '../../core/contracts'
import {check} from '../../core/errors'
import {importMemoryOptions,type ImportProgress} from '../../core/archives'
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

export function importProjects(db:DatabaseSync,operation:string){
  return db.prepare(`WITH saved AS (
      SELECT m.conversationId chat,count(*) n FROM import_history h JOIN messages m ON m.id=h.messageId
      WHERE h.textImportId=? GROUP BY m.conversationId
    ) SELECT c.projectId project,count(*) chats,sum(saved.n) members,
    min(CASE WHEN ${activeConversation} THEN c.id END) example,
    sum(${activeConversation}) active
    FROM saved JOIN conversations c ON c.id=saved.chat CROSS JOIN workspace w
    GROUP BY c.projectId ORDER BY c.projectId`).all(operation) as unknown as
    {project:string;chats:number;members:number;example:string|null;active:number}[]
}

export function importChats(db:DatabaseSync,operation:string,project:string,after:string){
  return db.prepare(`SELECT c.id FROM conversations c WHERE c.projectId=? AND c.id>? AND EXISTS (
    SELECT 1 FROM messages m JOIN import_history h ON h.messageId=m.id
    WHERE m.conversationId=c.id AND h.textImportId=?) ORDER BY c.id LIMIT 40`).all(project,after,operation)
}

export function importMembers(db:DatabaseSync,operation:string,chat:string){
  return new Map(db.prepare(`SELECT h.messageId,h.transferBlock FROM messages m JOIN import_history h ON h.messageId=m.id
    WHERE m.conversationId=? AND h.textImportId=? ORDER BY m.ordinal`).all(chat,operation)
    .map(r=>[String(r.messageId),r.transferBlock?String(r.transferBlock):undefined]))
}
