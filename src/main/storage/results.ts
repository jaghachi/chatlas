import type { DatabaseSync } from 'node:sqlite'
import { check } from '../../core/errors'
import { attachment,maxAnswer,resultSchema,webLink,type ResultAction,type ResultMeta } from '../../core/results'
import { filename,type ResultBytes } from '../../core/resultBuffer'

export function persistResults(db:DatabaseSync,answer:string,meta:ResultMeta,bytes:ResultBytes[]){
  const clean=resultSchema.parse(meta)
  // Retain the slot for citation indices, without saving a signed URL or a
  // title echoing that URL in SQLite, backups or portable history.
  clean.sources=clean.sources.map(s=>{
    if(!s.temporary)return s
    const url=new URL(s.url)
    return {...s,url:url.origin+'/',title:url.hostname,expires:1}
  })
  check(bytes.length===clean.files.length && bytes.reduce((n,f)=>n+f.data.byteLength,0)<=maxAnswer,'storage')
  db.prepare('INSERT INTO answer_results VALUES(?,?)').run(answer,JSON.stringify(clean))
  for(const file of clean.files){
    const data=bytes.find(f=>f.id===file.id)?.data
    check(data && data.byteLength===file.size,'storage')
    db.prepare('INSERT INTO answer_files VALUES(?,?,?,?)').run(file.id,answer,file.mime,data)
  }
}
export function resultMetadata(db:DatabaseSync,chat:string) {
  const out=new Map<string,ResultMeta>()
  for(const row of db.prepare('SELECT r.* FROM answer_results r JOIN messages m ON m.id=r.answer WHERE m.conversationId=?').iterate(chat)){
    const value=resultSchema.safeParse(JSON.parse(String(row.data)))
    if(value.success)out.set(String(row.answer),value.data)
  }
  return out
}
export function fileData(db:DatabaseSync,answer:string,file:ResultMeta['files'][number]){
  const row=db.prepare('SELECT data FROM answer_files WHERE id=? AND answer=? AND mime=?').get(file.id,answer,file.mime)
  check(row?.data instanceof Uint8Array && row.data.byteLength===file.size,'storage')
  return Buffer.from(row.data)
}
export function resultResource(db:DatabaseSync,action:ResultAction,display?:ResultMeta['sources']){
  const row=db.prepare('SELECT r.data FROM answer_results r JOIN messages m ON m.id=r.answer '+
    'WHERE m.id=? AND m.conversationId=? AND m.role=? AND NOT EXISTS(SELECT 1 FROM restricted_items WHERE id=m.id)').get(
      action.answerId,action.conversationId,'assistant')
  check(row,'restricted')
  const result=resultSchema.parse(JSON.parse(String(row.data)))
  if(action.op==='source'){
    const item=(display ?? result.sources)[action.index]
    const url=webLink(item?.url)
    check(item && url && (!item.expires || Date.now()<item.expires),'denied')
    return {url}
  }
  const file=attachment.parse(result.files.find(f=>f.id===action.id))
  check(action.op!=='image'||file.mime.startsWith('image/'),'denied')
  return {file:{...file,name:filename(file.name,file.mime)},bytes:fileData(db,action.answerId,file)}
}
