import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { deserialize, serialize } from 'node:v8'
import type { Collection, Plan } from './import'
import { fingerprint } from './library'

// An empty SQLite filename gives this preview a private temporary database
// deleted on close. It can spill to disk without writing plaintext messages
// there or holding the entire history in the desktop heap.
export class ImportStage {
  private readonly db = new DatabaseSync('')
  private readonly key = randomBytes(32)
  private readonly lookup
  private readonly save
  private readonly at
  private readonly replace
  constructor() {
    this.db.exec('CREATE TABLE stage (source TEXT UNIQUE, data BLOB)')
    this.lookup = this.db.prepare('SELECT data FROM stage WHERE source=?')
    this.save = this.db.prepare('INSERT INTO stage VALUES (?,?) ON CONFLICT(source) DO UPDATE SET data=excluded.data')
    this.at = this.db.prepare('SELECT data FROM stage WHERE rowid=?')
    this.replace = this.db.prepare('UPDATE stage SET data=? WHERE rowid=?')
  }

  private encode(value:Collection|Plan) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm',this.key,iv)
    return Buffer.concat([iv,cipher.update(serialize(value)),cipher.final(),cipher.getAuthTag()])
  }
  private decode(data:Uint8Array) {
    const decipher = createDecipheriv('aes-256-gcm',this.key,data.subarray(0,12))
    decipher.setAuthTag(data.subarray(-16))
    return deserialize(Buffer.concat([decipher.update(data.subarray(12,-16)),decipher.final()]))
  }

  // Upserts merge shards without changing first-seen order. Once all files
  // pass validation, replace each collection in place with its reviewed plan.
  get(key:string):Collection|undefined {
    const row = this.lookup.get(fingerprint(key))
    return row && this.decode(row.data as Uint8Array)
  }
  set(key:string,chat:Collection) {
    this.save.run(fingerprint(key),this.encode(chat))
  }
  get size() { return Number(this.db.prepare('SELECT count(*) n FROM stage').get()!.n) }
  collection(index:number):Collection { return this.decode(this.at.get(index+1)!.data as Uint8Array) }
  savePlan(index:number,plan:Plan) {
    this.replace.run(this.encode(plan),index+1)
  }
  plan(index:number):Plan { return this.decode(this.at.get(index+1)!.data as Uint8Array) }
  close() {
    this.key.fill(0)
    this.db.close()
  }
}
