import { randomUUID } from 'node:crypto'
import { accessSync, constants, existsSync, mkdirSync, rmdirSync, lstatSync, realpathSync, readFileSync, renameSync, statfsSync,
  statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { check } from '../core/errors'
import { SQLiteStore } from './storage'
import { schemaVersion, verifyDatabase, versionOf } from './storage/migrations'

const mode=z.enum(['standalone','hub'])
export type Mode=z.infer<typeof mode>
const manifest=z.strictObject({
  version:z.literal(1), workspace:z.uuid(), generation:z.int().nonnegative(), mode,
  phase:z.enum(['active','preparing','pending','accepting','quarantine','fenced']),
  target:mode.optional(), checkpoint:z.hash('sha256').optional(), ticket:z.union([z.uuid(),z.hash('sha256')]).optional(),
  at:z.int().nonnegative()
})
export type OwnerState=z.infer<typeof manifest>
export const reservationFile='chatlas-lease'
export const stateFile='chatlas-workspace.json'
export const archiveFile='chatvas.sqlite'

export function loadState(root:string):OwnerState|undefined {
  const file=join(root,stateFile)
  if (!existsSync(file)) return
  const meta=lstatSync(file)
  check(meta.isFile() && meta.nlink===1 && meta.size<4096,'storage')
  return manifest.parse(JSON.parse(readFileSync(file,'utf8')))
}

// Only private directories on the local host can be used for a live archive.
// The administrator must also attest that a mapped drive is local. Node cannot
// identify every network filesystem by type on every supported runtime.
export function localDirectory(dir:string) {
  check(isAbsolute(dir) && !/^[/\\]{2}/.test(dir),'storage')
  const root=realpathSync.native(dir)
  check(!/^[/\\]{2}/.test(root),'storage')
  const info=statSync(root)
  check(info.isDirectory() && (!process.getuid || (info.uid===process.getuid() && !(info.mode&0o022))),'storage')
  const type=statfsSync(root).type>>>0
  check(![0x6969,0x517b,0xff534d42,0xfe534d42,0x73757245].includes(type),'storage')
  accessSync(root,constants.R_OK|constants.W_OK)
  return root
}

export function ownerRow(db:DatabaseSync) {
  const row=db.prepare('SELECT * FROM owner_state WHERE singleton=1').get()
  check(row && typeof row.workspaceId==='string' && typeof row.generation==='number','storage')
  return { workspace:row.workspaceId,generation:row.generation,storedMode:String(row.mode) }
}

export function canary(db:DatabaseSync,expected:Pick<OwnerState,'workspace'|'generation'>,current:string) {
  verifyDatabase(db)
  probeWorkspace(db,expected,current)
}

export function probeWorkspace(db:DatabaseSync,expected:Pick<OwnerState,'workspace'|'generation'>,current:string) {
  const row=ownerRow(db)
  check(row.workspace===expected.workspace && row.generation===expected.generation && row.storedMode===current,'storage')
  check(db.prepare('SELECT count(*) AS n FROM workspace WHERE singleton=1').get()?.n===1,'storage')
  db.prepare('SELECT id,selectedId FROM conversations ORDER BY updatedAt DESC LIMIT 1').get()
  db.prepare('SELECT id,revision FROM memory WHERE status=? LIMIT 1').get('accepted')
  db.prepare('SELECT id,state FROM debate_runs LIMIT 1').get()
}

const lockSchema=z.strictObject({ port:z.int().min(1).max(65535),id:z.uuid() })
function readLock(dir:string) {
  check(lstatSync(dir).isDirectory(),'storage')
  const file=join(dir,'lease.json')
  const meta=lstatSync(file)
  check(meta.isFile() && meta.size<1024,'storage')
  return lockSchema.parse(JSON.parse(readFileSync(file,'utf8')))
}

// The OS chooses an available loopback endpoint. An atomic directory rename publishes
// its number once. On a crash the next owner must reacquire exactly that
// endpoint, then recheck the record. No stale timeout or process killing.
export class Lease {
  private released=false
  private store?:SQLiteStore
  readonly file:string
  private constructor(readonly root:string,private readonly guard:Server,private readonly token:string) {
    this.file=join(root,archiveFile)
  }

  static async acquire(dir:string) {
    const root=localDirectory(dir)
    const file=join(root,reservationFile)
    const previous=existsSync(file) ? readLock(file) : undefined
    const server=createServer(socket=>socket.destroy())
    await new Promise<void>((resolve,reject)=>{
      server.once('error',reject)
      server.listen({ host:'127.0.0.1',port:previous?.port ?? 0,exclusive:true },resolve)
    })
    server.unref()
    try {
      const address=server.address()
      check(address && typeof address!=='string','storage')
      const id=previous?.id ?? randomUUID()
      if (!previous) {
        const temp=file+'.'+id
        mkdirSync(temp,{ mode:0o700 })
        writeFileSync(join(temp,'lease.json'),JSON.stringify({ port:address.port,id }),{ flag:'wx',mode:0o600,flush:true })
        // Renaming onto a nonempty directory is exclusive, including on
        // filesystems that cannot create hard links.
        try { renameSync(temp,file) }
        catch (error) {
          unlinkSync(join(temp,'lease.json'))
          rmdirSync(temp)
          throw error
        }
      }
      const current=readLock(file)
      check(current.id===id && current.port===address.port,'busy')
      return new Lease(root,server,id)
    } catch (error) { server.close();throw error }
  }

  state() {
    check(!this.released,'storage')
    return loadState(this.root)
  }
  write(input:OwnerState) {
    check(!this.released,'storage')
    const value=manifest.parse(input)
    const path=join(this.root,stateFile)
    const stage=path+'.'+randomUUID()
    writeFileSync(stage,JSON.stringify(value),{ flag:'wx',mode:0o600,flush:true })
    renameSync(stage,path)
    return value
  }
  inspect<T>(run:(db:DatabaseSync)=>T) {
    check(!this.released && !this.store,'storage')
    this.checkFiles()
    using db=new DatabaseSync(this.file,{ readOnly:true })
    db.exec('PRAGMA query_only=ON; PRAGMA foreign_keys=ON')
    return run(db)
  }
  private checkFiles() {
    for (const suffix of ['','-wal','-shm','-journal']) {
      const file=this.file+suffix
      if (!existsSync(file) && suffix) continue
      const info=lstatSync(file)
      check(info.isFile() && info.nlink===1 && (!process.getuid || info.uid===process.getuid()),'storage')
      accessSync(file,constants.R_OK|constants.W_OK)
    }
  }
  open(requested:Mode) {
    check(!this.store && !this.released,'storage')
    const state=this.state()
    if (state) {
      check(state.mode===requested && state.phase==='active','busy')
      this.inspect(db=>{
        const row=ownerRow(db)
        check(row.storedMode===requested && row.workspace===state.workspace && row.generation===state.generation,'storage')
        check(versionOf(db)>=10,'storage')
      })
    } else {
      check(requested==='standalone','restricted')
      if (existsSync(this.file)) this.inspect(db=>{
        const version=versionOf(db)
        check(version<10 || ownerRow(db).storedMode==='unclaimed','storage')
      })
      else check(!['-wal','-shm','-journal'].some(s=>existsSync(this.file+s)),'storage')
    }
    const store=this.store=new SQLiteStore(this.file)
    if (!state) {
      const row=ownerRow(store.library.db)
      check(row.storedMode==='unclaimed','storage')
      const next=this.write({ version:1,workspace:row.workspace,generation:1,mode:requested,phase:'accepting',at:Date.now() })
      store.atomic(db=>db.exec("UPDATE owner_state SET mode='standalone',generation=1"))
      this.write({ ...next,phase:'active' })
    }
    store.startMoveRepair()
    return store
  }
  // Only the offline handoff commands may change a mode. Recheck the entire
  // previous state read-only before opening a write handle. No job recovery.
  setMode(prior:Pick<OwnerState,'workspace'|'generation'>,from:string,to:string,generation:number) {
    check(!this.store && !this.released,'storage')
    this.inspect(db=>canary(db,prior,from))
    using db=new DatabaseSync(this.file)
    db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL')
    check(versionOf(db)===schemaVersion,'storage')
    check(db.prepare('UPDATE owner_state SET mode=?,generation=? WHERE workspaceId=? AND mode=? AND generation=?')
      .run(to,generation,prior.workspace,from,prior.generation).changes===1,'storage')
  }
  close() {
    if (this.released) return
    this.store?.close()
    this.store=undefined
    this.released=true
    const file=join(this.root,reservationFile)
    try {
      if (readLock(file).id===this.token) {
        const stale=file+'.'+randomUUID()
        renameSync(file,stale)
        unlinkSync(join(stale,'lease.json'))
        rmdirSync(stale)
      }
    }
    finally { this.guard.close() }
  }
}
