import { createHash,randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { check } from '../../core/errors'
import { bodyText,uid } from '../../core/graph'
import { fingerprint } from './library'
import { detectFile,validType } from './importFiles'
import { displayFilename } from './sourceMedia'

// This is the separate, single-document Chatlas exchange format. Large
// ChatGPT inputs never pass through this base64 encoder or its byte budget.
export const portableBudget=64*1024**2
export const portableFile=z.strictObject({
  id:uid,name:bodyText(180),size:z.int().nonnegative(),
  kind:z.enum(['images','generated','documents','audio','video']),
  state:z.enum(['available','missing','skipped','unverified']),
  data:z.string().max(portableBudget).optional()
})
type File=z.infer<typeof portableFile>

export function validateFile(file:File) {
  check(displayFilename(file.name)===file.name,'importFailed')
  if(file.state!=='available') {
    check(file.data===undefined,'importFailed')
    return
  }
  check(file.data&&file.size>0&&Math.ceil(file.size/3)*4===file.data.length,'importFailed')
  const bytes=Buffer.from(file.data,'base64')
  const mime=detectFile(bytes.subarray(0,4096))
  check(bytes.length===file.size&&bytes.toString('base64')===file.data&&validType(file.kind,mime),'importFailed')
  return {bytes,mime,digest:createHash('sha256').update(bytes).digest('hex')}
}

export function restoreFiles(db:DatabaseSync,message:string,files:File[]) {
  for(const file of files) {
    const data=validateFile(file)
    if(data&&db.prepare('INSERT OR IGNORE INTO import_blobs VALUES(?,?,?)').run(data.digest,file.size,data.mime).changes) {
      const insert=db.prepare('INSERT INTO import_chunks VALUES (?,?,?)')
      const chunk=512*1024
      for(let i=0;i<data.bytes.length;i+=chunk)
        insert.run(data.digest,i/chunk,data.bytes.subarray(i,i+chunk))
    }
    db.prepare('INSERT INTO import_files VALUES(?,?,?,?,?,?,?,?)')
      .run(randomUUID(),message,fingerprint(file.id),file.kind,file.name,file.size,file.state,data?.digest??null)
  }
}
