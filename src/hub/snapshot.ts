import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  rmSync, statfsSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { ReadableStream as WebStream } from 'node:stream/web'
import { z } from 'zod'
import { check } from '../core/errors'
import { discardShadow } from '../main/storage/librarySchema'
import { probeWorkspace, localDirectory, ownerRow, archiveFile } from '../main/workspace'
import { schemaVersion, verifyDatabase } from '../main/storage/migrations'
import { memoryTables,moveTables,pauseMoveJobs } from '../main/storage/memorySchema'
import { interruptDebates } from '../main/storage/debateSchema'

export const sha=(s:string)=>createHash('sha256').update(s).digest('hex')
export const maxSize=8*1024**3
const tables=['conversations','messages','attempts','effective_inputs','definitions','projects','memory',
  'card_revisions','graph_states','debate_runs','debate_members','debate_attempts','peer_deliveries','invocations','deletion_log']
export const counts=(db:DatabaseSync,version=schemaVersion)=>{
  const current=version>=12?[...tables,'answer_results','answer_files']:tables
  if(version>=13)current.push('import_history','import_archive','import_groups','import_files','import_blobs','import_chunks','import_mappings')
  if(version>=14)current.push('context_summaries')
  if(version>=15)current.push(...memoryTables)
  if(version>=16)current.push('memory_layout','memory_provisioner')
  if(version>=17)current.push('import_operations')
  if(version>=19)current.push(...moveTables,'dependent_sources','restricted_items','forgotten')
  return Object.fromEntries(current.map(table=>[table,Number(db.prepare('SELECT count(*) AS n FROM '+table).get()!.n)]))
}

const sum=z.hash('sha256')
const file=z.strictObject({ name:z.literal(archiveFile),bytes:z.int().positive().max(maxSize),sha256:sum })
export const manifest=z.strictObject({
  format:z.literal('chatlas.recovery.1'),version:z.string().min(1).max(60),schema:z.int().min(10).max(schemaVersion),
  workspace:z.uuid(),generation:z.int().nonnegative(),at:z.int().positive(),
  assets:z.tuple([file]),counts:z.record(z.string(),z.int().nonnegative()),
  transfer:z.strictObject({ destination:z.uuid(),proof:sum }).optional()
})
export type Manifest=z.infer<typeof manifest>

export async function checksum(path:string) {
  const hash=createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}
export async function* chunks(stream:ReadableStream<Uint8Array>) {
  const reader=stream.getReader()
  try {
    while (true) {
      const part=await reader.read()
      if (part.done) return
      yield part.value
    }
  } finally { await reader.cancel().catch(()=>{}) }
}
// Pull on demand. A cancelled decryption must also stop the file iterator,
// including when the next read completes after a header or identity failure.
export const asWeb=(input:AsyncIterable<Uint8Array>)=>WebStream.from(input) as unknown as ReadableStream<Uint8Array>
export async function saveStream(path:string,source:AsyncIterable<Uint8Array>,max:number,signal?:AbortSignal,progress?:(bytes:number)=>void) {
  const handle=await open(path,'wx',0o600)
  try {
    let total=0
    for await (const part of source) {
      signal?.throwIfAborted()
      total+=part.length
      check(total<=max,'storage')
      await handle.writeFile(part)
      progress?.(total)
    }
    signal?.throwIfAborted()
    await handle.sync()
    return total
  } finally { await handle.close() }
}

export function privateStage(root:string) {
  const parent=join(localDirectory(root),'chatlas-recovery')
  mkdirSync(parent,{ recursive:true,mode:0o700 })
  check(lstatSync(parent).isDirectory() && (!process.getuid || !(statSync(parent).mode&0o077)),'storage')
  return mkdtempSync(join(parent,'stage-'))
}

export function space(root:string,bytes:number) {
  const fs=statfsSync(root)
  check(Number.isSafeInteger(bytes) && fs.bavail*fs.bsize>bytes+16*1024**2,'storage')
}

// All durable document text, page anchors, revisions and attachments are in
// SQLite. The input files, browser profile and credential directory stay out.
const cleanup=`
    PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON; PRAGMA foreign_keys=ON;
    BEGIN IMMEDIATE;
    DROP TRIGGER IF EXISTS fts_insert; DROP TRIGGER IF EXISTS fts_delete;
    ${discardShadow}
    DROP TABLE IF EXISTS search_fts;
    DELETE FROM search_items; DELETE FROM model_catalogs;
    DELETE FROM registrations; DELETE FROM runtime_runs; DELETE FROM codex_projects;
    DELETE FROM display_answers; DELETE FROM browser_profiles;
    DELETE FROM service_rules WHERE owner='ollama-web' OR owner LIKE 'resources/%';
    UPDATE profiles SET credentialRef=NULL, available=0, account=NULL;
    UPDATE memory_connections SET credentialRef=NULL;
    DELETE FROM memory_provisioner;
    UPDATE import_operations SET state='closed',memoryOptions=NULL;
    DELETE FROM memory_sync_runs WHERE state IN ('preview','building');
    UPDATE memory_sync_runs SET state='paused' WHERE state='running';
    ${pauseMoveJobs}
    UPDATE memory_sync_jobs SET state='verify' WHERE state='writing';
    UPDATE memory_bindings SET data=json_set(data,'$.capture',json('false'),'$.captureSummaries',json('false'),
      '$.captureMode','off','$.summaries','off','$.hubEditors',json('false'))
      WHERE scope!='workspace';
    UPDATE memory_bindings SET data=json_set(data,'$.policy.capture','off','$.policy.summaries',json('false'))
      WHERE scope='workspace' AND json_type(data,'$.policy')='object';
    UPDATE workspace SET hostId=NULL,currentId=NULL;
    UPDATE owner_state SET mode='quarantine',settings=NULL;
    DELETE FROM hub_clients; DELETE FROM hub_receipts; DELETE FROM debate_owners;
    DELETE FROM tool_registry; DELETE FROM tool_results; DELETE FROM disclosures;
    UPDATE tool_policy SET enabled=0,revision=revision+1;
    UPDATE invocations SET status=CASE WHEN status='running' AND effect='write' THEN 'unknown'
      WHEN status='running' THEN 'failed' ELSE 'denied' END,decision='Interrupted',
      end=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE status IN ('pending','running');
    UPDATE attempts SET status='interrupted',failure='restarted' WHERE status IN ('pending','streaming');
    UPDATE messages SET status='interrupted' WHERE status IN ('pending','streaming');
    ${interruptDebates}
    COMMIT;
    VACUUM;
  `

async function sanitize(path:string,size:number,signal?:AbortSignal) {
  signal?.throwIfAborted()
  if (size<4*1024**2) {
    using copy=new DatabaseSync(path)
    verifyDatabase(copy)
    copy.exec(cleanup)
    verifyDatabase(copy)
  } else {
    await inBackground(path,signal)
  }
  using db=new DatabaseSync(path,{readOnly:true})
  const row=ownerRow(db)
  probeWorkspace(db,row,'quarantine')
  check(!db.prepare('PRAGMA freelist_count').get()!.freelist_count,'storage')
  return { workspace:row.workspace,generation:row.generation,counts:counts(db) }
}

// A large integrity scan and VACUUM block all hub requests if run inline.
// The worker touches only an offline snapshot. Wait for it to close SQLite
// before collecting the digest, deleting the stage or releasing the lease.
async function inBackground(path:string,signal?:AbortSignal) {
  const worker=new Worker(join(__dirname,'backupWorker.cjs'),{
    workerData:{ path,schema:schemaVersion,cleanup },execArgv:[],env:{},stdout:true,stderr:true,resourceLimits:{maxOldGenerationSizeMb:128}
  })
  const limit=AbortSignal.timeout(30*60_000)
  const stop=signal ? AbortSignal.any([signal,limit]):limit
  const cancel=()=>{ void worker.terminate() }
  stop.addEventListener('abort',cancel,{once:true})
  let completed=false
  let failed=false
  try {
    const code=await new Promise<number>(resolve=>{
      worker.once('message',value=>{completed=value===true})
      worker.once('error',()=>{failed=true})
      worker.once('exit',resolve)
    })
    stop.throwIfAborted()
    check(code===0 && !failed && completed,'storage')
  } finally {stop.removeEventListener('abort',cancel)}
}

const receipt=z.strictObject({ workspace:z.uuid(),at:z.int().positive(),file:z.string().max(200),
  digest:sum,bytes:z.int().positive(),pages:z.int().positive() })
export type BackupReceipt=z.infer<typeof receipt>
export type BackupPlan={
  destination:string; recipient:string; retain:number; maxBytes:number; intervalHours?:number
}
export function history(root:string) {
  const path=join(root,'chatlas-backups.json')
  return existsSync(path) ? z.array(receipt).max(500).parse(JSON.parse(readFileSync(path,'utf8'))) : []
}
function record(root:string,dest:string,retain:number,next:BackupReceipt) {
  const rows=[next,...history(root)]
  const file=join(root,'chatlas-backups.json')
  const tmp=file+'.'+randomUUID()
  writeFileSync(tmp,JSON.stringify(rows.slice(0,retain)),{ flag:'wx',mode:0o600,flush:true })
  renameSync(tmp,file)
  // Only remove an older file published by this owner, at this destination,
  // after a new verified copy. Unknown, partial and moved files stay untouched.
  return Promise.all(rows.slice(retain).map(async old=>{
    if (old.workspace!==next.workspace || !/^chatlas-[0-9a-f-]+\.age$/.test(old.file) || old.file===next.file) return
    const path=join(dest,old.file)
    try {
      if (lstatSync(path).isFile() && await checksum(path)===old.digest) unlinkSync(path)
    } catch { /* Retention never removes a file on a failed verification. */ }
  }))
}

export function backupHealth(root:string,plan?:BackupPlan) {
  const last=history(root)[0]
  const age=last ? Math.max(0,Date.now()-last.at) : null
  return { last,age,stale:age===null || age>(plan?.intervalHours ?? 24)*3600_000,
    maxBytes:plan?.maxBytes,retain:plan?.retain,intervalHours:plan?.intervalHours }
}

export async function snapshot(db:DatabaseSync,root:string,plan:BackupPlan,options:{
  transfer?:Manifest['transfer'];signal?:AbortSignal;transferred?:(bytes:number)=>void
}={}) {
  const { destination,recipient,retain,maxBytes }=plan
  check(Number.isSafeInteger(retain) && retain>=1 && retain<=100 && Number.isSafeInteger(maxBytes) &&
    maxBytes>0 && maxBytes<=maxSize && resolve(destination)===destination,'storage')
  const dest=realpathSync.native(destination)
  const info=lstatSync(destination)
  check(info.isDirectory() && (!process.getuid || (info.uid===process.getuid() && !(info.mode&0o077))),'storage')
  const size=Number(db.prepare('PRAGMA page_count').get()!.page_count)*Number(db.prepare('PRAGMA page_size').get()!.page_size)
  space(root,size*3)
  space(dest,size+65536)
  check(size<=maxBytes,'storage')
  const { Encrypter }=await import('age-encryption')
  const age=new Encrypter()
  age.addRecipient(recipient)
  const dir=privateStage(root)
  const path=join(dir,archiveFile)
  const name='chatlas-'+randomUUID()+'.age'
  const temp=join(dest,name+'.partial')
  try {
    options.signal?.throwIfAborted()
    const pages=await backup(db,path)
    const at=Date.now()
    const data=await sanitize(path,statSync(path).size,options.signal)
    const bytes=statSync(path).size
    const meta=manifest.parse({ format:'chatlas.recovery.1',version:appVersion(),schema:schemaVersion,at,...data,
      assets:[{ name:archiveFile,bytes,sha256:await checksum(path) }],transfer:options.transfer })
    async function* envelope() {
      yield Buffer.from(JSON.stringify(meta)+'\n')
      yield* createReadStream(path)
    }
    const stream=await age.encrypt(asWeb(envelope()))
    const sealed=join(dir,name)
    const length=await saveStream(sealed,chunks(stream),maxBytes,options.signal)
    const digest=await checksum(sealed)
    const copied=await saveStream(temp,createReadStream(sealed),maxBytes,options.signal,options.transferred)
    check(length===copied && await checksum(temp)===digest,'storage')
    options.signal?.throwIfAborted()
    renameSync(temp,join(dest,name))
    check(await checksum(join(dest,name))===digest,'storage')
    const result=receipt.parse({ workspace:meta.workspace,at,digest,bytes:length,pages,file:name })
    await record(root,dest,retain,result)
    return result
  } finally {
    try { unlinkSync(temp) } catch { /* Never remove a previous verified backup. */ }
    rmSync(dir,{ recursive:true,force:true })
  }
}

function appVersion() {
  const pkg=JSON.parse(readFileSync(join(__dirname,'../../package.json'),'utf8'))
  check(pkg.name==='chatlas','storage')
  return String(pkg.version)
}
