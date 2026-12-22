import { createHash,randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { extname } from 'node:path'
import { check,Fault } from '../../core/errors'
import { personality,versionOf,type Personality,type VersionRef } from '../../core/agents'
import { datasetHash,datasetRevision,exportStyles,importStyles,promptFile,type ImportStyles,type PromptStage } from '../../core/prompts'
import type { SQLiteStore } from './index'
import { fingerprint } from './library'

const max=16*1024*1024
const tooSensitive=/(?:\b(?:sk-|ghp_|AIza|xai-)[\w-]{12,}|-----BEGIN [^\r\n]*PRIVATE KEY|Bearer\s+[\w.-]{12,})/i

// Preserve quoted CR/LF, commas and doubled quotes, including across reads.
// A malformed or oversized record is excluded without activating any text.
class Csv {
  private line=1
  private start=1
  private field=''
  private row:string[]=[]
  private quoted=false
  private after=false
  private bad=''
  private cr=false
  constructor(private readonly emit:(cells:string[],line:number,error:string)=>void) {}
  private cell() {
    if (this.row.length<32) this.row.push(this.field)
    else this.bad='Too many columns'
    this.field='';this.after=false
  }
  private end() {
    this.cell()
    if (this.row.length>1 || this.row[0] || this.bad) this.emit(this.row,this.start,this.bad)
    this.start=++this.line
    this.row=[];this.bad=''
  }
  feed(chunk:string) {
    for (const c of chunk) {
      const cr=this.cr
      this.cr=c==='\r'
      if (this.quoted) {
        if (c==='"') { this.after=true;this.quoted=false;continue }
        if (c==='\n' || (c==='\r' && !cr)) this.line+=cr && c==='\n'?0:1
      } else {
        if (cr && c==='\n') continue
        if (c==='\r' || c==='\n') { this.end();continue }
        if (c===',') { this.cell();continue }
        if (c==='"') {
          if (this.after) { this.after=false;this.quoted=true }
          else if (!this.field) { this.quoted=true;continue }
          else this.bad='Unexpected quote'
        } else if (this.after) this.bad='Unexpected text after closing quote'
      }
      if (this.field.length<60000) this.field+=c
      else this.bad='Field exceeds 60,000 characters'
    }
  }
  finish() { if (this.quoted) this.bad='Unclosed quote';this.end() }
}

export class PromptFiles {
  private readonly stages=new Map<string,{ stage:PromptStage;expires:number }>()
  constructor(private readonly store:SQLiteStore) {}
  clear() { this.stages.clear() }
  private receipt(sql:string,key:string) {
    const row=this.store.library.db.prepare(sql).get(key)
    return row ? { id:String(row.id),revision:Number(row.revision) }:undefined
  }
  private hash(data:Personality) {
    return fingerprint([data.name,data.body,data.tags,data.language,data.author,data.forDevs])
  }
  private source(data:Personality) { return fingerprint([data.name.trim().toLowerCase(),data.author.trim().toLowerCase()]) }
  private prior(hash:string) { return this.receipt('SELECT id,revision FROM personality_imports WHERE hash=?',hash) }
  private latest(data:Personality) {
    return this.receipt(`SELECT d.id,d.revision FROM personality_imports p JOIN current_definitions d ON p.id=d.id
      WHERE p.origin=? AND d.archived=0 ORDER BY p.rowid DESC LIMIT 1`,this.source(data))
  }
  async preview(path:string):Promise<PromptStage> {
    const json=extname(path).toLowerCase()==='.json'
    const stage:PromptStage={ id:randomUUID(),hash:'',rows:[],errors:[],invalid:0,unsupported:0 }
    const seen=new Set<string>()
    function error(row:number,reason:string) {
      stage.invalid++
      if (stage.errors.length<100) stage.errors.push({ row,reason })
    }
    const accept=(value:unknown,row:number)=>{
      const result=personality.safeParse(value)
      if (!result.success) { error(row,'Missing title or body, invalid attribution or field limit exceeded');return }
      const data=result.data
      const hash=this.hash(data)
      if (seen.has(hash)) { error(row,'Repeated row in this file');return }
      seen.add(hash)
      stage.rows.push({ row,data,hash })
    }
    let headers:string[]|undefined,count=0
    const csv=new Csv((values,row,reason)=>{
      check(++count<=20001,'promptFile')
      if (!headers) {
        headers=values.map(v=>v.trim().toLowerCase())
        check(!reason && new Set(headers).size===headers.length && ['act','prompt','contributor','type','for_devs'].every(k=>headers!.includes(k)),'promptFile')
        return
      }
      if (reason || values.length!==headers.length) { error(row,reason || 'Wrong column count');return }
      const cell=(name:string)=>values[headers!.indexOf(name)]!
      if (cell('type').trim().toUpperCase()!=='TEXT') { stage.unsupported++;return }
      const dev=cell('for_devs').trim().toLowerCase()
      if (!['','true','false','0','1'].includes(dev)) { error(row,'Invalid for_devs');return }
      accept({ kind:'personality',name:cell('act'),body:cell('prompt'),author:cell('contributor'),origin:'Local CSV',
        tags:[],language:'Unknown',reviewed:false,license:'unknown',forDevs:dev==='true'||dev==='1' },row)
    })
    const decoder=new TextDecoder('utf-8',{ fatal:true }),hash=createHash('sha256')
    let size=0,body=''
    try {
      for await (const chunk of createReadStream(path,{ highWaterMark:65536,signal:AbortSignal.timeout(30000) })) {
        check((size+=chunk.length)<=max,'promptFile')
        hash.update(chunk)
        const part=decoder.decode(chunk,{ stream:true })
        if (json) body+=part
        else csv.feed(part)
      }
      stage.hash=hash.digest('hex')
      if (json) {
        const data=promptFile.parse(JSON.parse(body+decoder.decode()))
        for (const [index,row] of data.rows.entries()) {
          accept({ ...row,origin:('JSON · '+row.origin).slice(0,256).toWellFormed(),license:'unknown',reviewed:false },index+1)
        }
      } else {
        csv.feed(decoder.decode());csv.finish()
        check(headers,'promptFile')
        if (stage.hash===datasetHash) stage.reference=datasetRevision
      }
    } catch { throw new Fault('promptFile') }
    for (const row of stage.rows) {
      if (stage.reference) { row.data.license='CC0-1.0';row.data.origin='prompts.chat @ '+stage.reference }
      row.duplicate=this.prior(row.hash)
      if (!row.duplicate) row.changed=this.latest(row.data)
    }
    for (const [id,item] of this.stages) if (item.expires<Date.now()) this.stages.delete(id)
    if (this.stages.size>=3) this.stages.delete(this.stages.keys().next().value!)
    this.stages.set(stage.id,{ stage,expires:Date.now()+1800000 })
    return structuredClone(stage)
  }
  apply(input:ImportStyles) {
    check(importStyles.safeParse(input).success,'promptFile')
    const pending=this.stages.get(input.id)
    check(pending && pending.expires>Date.now(),'changed')
    const candidates=new Map(pending.stage.rows.map(r=>[r.row,r]))
    const result=this.store.atomic(db=>{
      let imported=0,duplicates=0
      for (const item of input.rows) {
        const row=candidates.get(item.row)
        check(row,'promptFile')
        if (this.prior(row.hash)) { duplicates++;continue }
        if (item.revise) check(item.revise.id===row.changed?.id && item.revise.revision===row.changed.revision,'changed')
        const next=this.store.definitions.add({ ...row.data,reviewed:true },item.revise)
        db.prepare('INSERT INTO personality_imports VALUES(?,?,?,?)').run(row.hash,this.source(row.data),next.id,next.revision)
        imported++
      }
      return { imported,duplicates }
    })
    this.stages.delete(input.id)
    return result
  }
  export(rows:VersionRef[]) {
    check(exportStyles.safeParse(rows).success,'promptFile')
    const selected=rows.map(ref=>{
      const { reviewed,...data }=this.store.definitions.require<Personality>(versionOf(ref),'personality')
      check(reviewed && data.license!=='unknown' && !tooSensitive.test(JSON.stringify(data)),'promptRights')
      return data
    })
    const body=JSON.stringify({ format:'chatlas-personalities',version:1,rows:selected },null,2)
    check(Buffer.byteLength(body)<=max,'promptFile')
    return body
  }
  async save(rows:VersionRef[],path:string) {
    await writeFile(path,this.export(rows),{ flag:'wx',mode:0o600,flush:true })
  }
}
