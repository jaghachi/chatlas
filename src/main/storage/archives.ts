import { createHash, randomUUID } from 'node:crypto'
import { rename,unlink,writeFile } from 'node:fs/promises'
import { setImmediate } from 'node:timers/promises'
import { check,Fault } from '../../core/errors'
import { exportOptions, importOptions, type ExportOptions, type ExportPreview, type ImportOptions,
  type ImportProgress, type Unsupported } from '../../core/archives'
import { collect, emptyPreview, planChat, applyPlan } from './import'
import { ImportStage } from './importStage'
import { fingerprint } from './library'
import { readExport } from './exportFile'
import { asExternal, projectExport, restorePortable, validatePortable, type Portable } from './portable'
import type { SQLiteStore } from './index'

type Staged = { stage:ImportStage; progress:ImportProgress; stamp:string; expiry:NodeJS.Timeout; portable?:Portable; projectId:string; revision:number }
type Saving = { options:ExportOptions; stamp:string; digest:string; expires:number; policy:string[] }

// Reopening a file after a crash rebuilds the plan from committed identities.
// Receipts contain counts only.
export class Archives {
  private staged?:Staged
  private saving?:Saving
  private reader?:AbortController
  constructor(private readonly store:SQLiteStore) {}

  async preview(files:string[],options:ImportOptions,root = process.cwd()) {
    check(importOptions.safeParse(options).success && !this.reader,'importFailed')
    const project = this.store.library.projects().find(p => p.id === options.projectId)
    check(project,'project')
    this.discardStage()
    const stage = new ImportStage()
    const controller = this.reader = new AbortController()
    let invalid = 0, offset = 0
    let portable:Portable|undefined
    try {
      for await (const part of readExport(files,root,controller.signal)) {
        check(!portable && !controller.signal.aborted,'importFailed')
        if ('portable' in part) {
          check(!offset && files.length===1,'importFailed')
          portable = validatePortable(part.portable)
          for (const row of portable.chats) {
            collect([asExternal(row)],stage)
            if (++offset%32===0) await setImmediate()
          }
        } else {
          invalid += collect(part.rows,stage,offset)
          offset += part.rows.length
        }
      }
      const total = stage.size
      check(total,'importFailed')
      const stamp = randomUUID()
      const format = portable ? 'chatlas-'+portable.namespace : 'chatgpt'
      // Preserve the receipt hash of [format,alias,project,chats,portable]
      // without building one JSON string containing every message identity.
      const hash = createHash('sha256').update(JSON.stringify([format,options.alias,project.id]).slice(0,-1)+',[')
      const preview = emptyPreview(stamp,'')
      preview.portable = !!portable
      preview.unsupported = invalid
      for (let i=0; i<total; i++) {
        check(!controller.signal.aborted,'importFailed')
        const chat = stage.collection(i)
        if (i) hash.update(',')
        hash.update(JSON.stringify([chat.key,[...chat.nodes].map(([key,n]) => [key,n.fingerprint])]))
        stage.savePlan(i,planChat(this.store.library.db,chat,options,preview,format))
        if ((i+1)%32===0) await setImmediate()
      }
      check(!controller.signal.aborted,'importFailed')
      const batch = hash.update('],'+JSON.stringify(portable ? fingerprint(portable) : null)+']').digest('hex')
      preview.batch = batch
      const expiry = setTimeout(() => this.discardStage(),900000).unref()
      this.staged = { stamp,stage,expiry,portable,projectId:project.id,revision:project.revision,
        progress:{ added:0,updated:0,skipped:invalid,omitted:0,batch,processed:0,total,done:false } }
      return preview
    } catch (e) {
      stage.close()
      if (e instanceof Fault && ['project','staleImport'].includes(e.issue)) throw e
      throw new Fault('importFailed')
    } finally { this.reader = undefined }
  }

  apply(stamp:string,confirmed:true,limit=8):ImportProgress {
    const staged = this.staged
    check(staged && confirmed === true && staged.stamp === stamp,'staleImport')
    const { progress,stage,portable } = staged
    check(this.store.library.projects().find(p => p.id === staged.projectId)?.revision === staged.revision,'staleImport')
    // Amortize a FULL WAL sync over small conversations. Never split a tree,
    // wait on the renderer or advance the checkpoint inside a transaction.
    const end = Math.min(progress.processed+limit,progress.total)
    const next = { ...progress }
    this.store.atomic(db => {
      const receipt = db.prepare('INSERT OR IGNORE INTO import_receipts VALUES (?,?,?,?,?)')
      let rows = 0
      while (next.processed < end) {
        const plan = stage.plan(next.processed)
        const size = plan.nodes.length+plan.rejected.length
        if (rows && rows+size > 300) break
        const counts = applyPlan(db,plan,!!portable)
        if (!plan.blocked) {
          if (portable) restorePortable(this.store,db,plan,portable.chats[next.processed]!)
          receipt.run(next.batch,plan.source,plan.id,Date.now(),JSON.stringify(counts))
        }
        for (const key of Object.keys(counts) as (keyof typeof counts)[]) next[key] += counts[key]
        next.processed++
        rows += size
      }
    })
    next.done = next.processed === progress.total
    if (next.done) this.discardStage()
    else {
      staged.progress = next
      staged.expiry.refresh()
    }
    return { ...next }
  }
  private discardStage() {
    if (!this.staged) return
    clearTimeout(this.staged.expiry)
    this.staged.stage.close()
    this.staged = undefined
  }
  cancel() {
    this.reader?.abort()
    this.discardStage()
    this.saving = undefined
  }
  providerLink(chat:string,id:string) {
    const result = this.store.library.db.prepare(`SELECT i.providerLink FROM import_meta i JOIN messages m ON i.messageId=m.id
      WHERE m.id=? AND m.conversationId=? AND m.id NOT IN (SELECT id FROM restricted_items)`).get(id,chat)
    const link = String(result?.providerLink ?? '')
    check(/^https:\/\/chatgpt\.com\/c\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(link),'unavailable')
    return link
  }
  unsupported(chat:string):Unsupported[] {
    return this.store.library.db.prepare(`SELECT id,reason,text,role,at FROM import_archive WHERE conversationId=?
      ORDER BY at,id LIMIT 500`).all(chat) as unknown as Unsupported[]
  }
  planExport(options:ExportOptions):ExportPreview {
    check(exportOptions.safeParse(options).success,'exportFailed')
    const { json,result,digest } = projectExport(this.store,options)
    const stamp = randomUUID()
    this.saving = { stamp,options:structuredClone(options),digest,expires:Date.now()+600000,
      policy:options.chats.map(id => this.store.library.version(id)) }
    return { stamp,digest,conversations:result.chats.length,bytes:Buffer.byteLength(json),excluded:result.manifest.excluded,
      messages:result.chats.reduce((n,c)=>n+c.messages.length,0),materials:result.chats.reduce((n,c)=>n+c.materials.length,0),
      memories:result.chats.reduce((n,c)=>n+c.memory.length,0) }
  }
  async save(file:string,stamp:string,confirmed:true) {
    const job = this.saving
    check(job && job.stamp === stamp && job.expires > Date.now() && confirmed && /\.json$/i.test(file),'consent')
    this.saving = undefined
    const { json,digest } = projectExport(this.store,job.options)
    check(digest === job.digest,'changed')
    const partial = file + '.' + randomUUID() + '.partial'
    try {
      await writeFile(partial,json,{ flag:'wx',mode:0o600,flush:true })
      check(job.options.chats.every((id,i) => this.store.library.version(id)===job.policy[i]) &&
        projectExport(this.store,job.options).digest===digest,'changed')
      await rename(partial,file)
    } catch (err) {
      await unlink(partial).catch(() => {})
      if (err instanceof Fault) throw err
      throw new Fault('exportFailed')
    }
  }
}
