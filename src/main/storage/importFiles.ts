import { createHash,randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile,open,link,unlink } from 'node:fs/promises'
import type { DatabaseSync } from 'node:sqlite'
import type { ContentEstimate, ContentType, FileKind, ImportedFile, ImportPreview } from '../../core/archives'
import { check } from '../../core/errors'
import { readExport,type AssetEntry } from './exportFile'
import type { Collection,Plan } from './import'
import type { ImportStage } from './importStage'
import { ownership, restricted } from './policy'
import { displayFilename,type FileRef } from './sourceMedia'

export type Verified={digest:string;mime:string;size:number}
export function detectFile(head:Buffer) {
  const starts=(s:string)=>head.subarray(0,s.length).toString('latin1')===s
  if(head.subarray(0,8).toString('hex')==='89504e470d0a1a0a')return 'image/png'
  if(head.subarray(0,3).toString('hex')==='ffd8ff')return 'image/jpeg'
  if(starts('GIF87a')||starts('GIF89a'))return 'image/gif'
  if(starts('RIFF')) {
    if(head.toString('ascii',8,12)==='WEBP')return 'image/webp'
    if(head.toString('ascii',8,12)==='WAVE')return 'audio/wav'
  }
  if(starts('\xff\xfe')||starts('\xfe\xff'))return 'text/plain'
  if(starts('ID3')||head[0]===255&&((head[1]??0)&0xe0)===0xe0)return 'audio/mpeg'
  if(starts('fLaC'))return 'audio/flac'
  if(starts('OggS'))return 'audio/ogg'
  if(head.toString('ascii',4,8)==='ftyp') {
    const tag=head.toString('ascii',8,12)
    if(['heic','heix','mif1','avif'].includes(tag))return tag==='avif'?'image/avif':'image/heic'
    return tag==='M4A '?'audio/mp4':'video/mp4'
  }
  if(head.subarray(0,4).toString('hex')==='1a45dfa3')return 'video/webm'
  if(starts('%PDF-'))return 'application/pdf'
  if(starts('PK\x03\x04'))return 'application/zip'
  if(['d4c3b2a1','a1b2c3d4','4d3cb2a1','a1b23c4d','0a0d0d0a'].includes(head.subarray(0,4).toString('hex')))
    return 'application/vnd.tcpdump.pcap'
  if(starts('MZ')||starts('\x7fELF')||starts('#!'))return ''
  if(head.length&&!head.includes(0)) {
    try {new TextDecoder('utf-8',{fatal:true}).decode(head,{stream:true});return 'text/plain'} catch {return ''}
  }
  return ''
}
export function validType(kind:FileKind,mime:string,stated?:string) {
  if(!mime)return false
  const expected=stated?.toLowerCase().split(';')[0]?.trim().replace('image/jpg','image/jpeg').replace('audio/x-wav','audio/wav')
  if(kind==='documents') {
    if(/^(image|audio|video)\//.test(mime))return false
    if(!expected||expected==='application/octet-stream'||expected===mime)return true
    if(expected.startsWith('text/')||/\b(json|xml|yaml)$/.test(expected))return mime==='text/plain'
    return mime==='application/zip'&&/^(application\/(x-zip-compressed|vnd\.(openxmlformats-officedocument|oasis\.opendocument)\.))/.test(expected)
  }
  const family=kind==='images'||kind==='generated'?'image':kind
  if(!mime.startsWith(family+'/'))return false
  return !expected||expected==='application/octet-stream'||expected===mime
}
export class ImportFiles {
  private readonly estimates=new Map<string,ContentEstimate>()
  private readonly shared=new Map<string,{ref:FileRef;groups:Set<string>}>()
  private readonly entries=new Map<string,AssetEntry>()
  private readonly requests=new Map<string,AssetEntry>()
  private readonly verified=new Map<string,Verified>()
  private readonly known=new Set<string>()
  private readonly counted=new Set<string>()
  private readonly checked=new Map<string,FileRef[]>()
  private readonly enrich=new Set<FileRef>()
  private estimate(kind:ContentType,groups:string[],bytes:number,state?:FileRef['state']) {
    const key=JSON.stringify([kind,groups])
    const item=this.estimates.get(key)??{kind,groups,bytes:0,count:0,missing:0,unverified:0}
    item.count++
    if(state==='missing')item.missing++
    else if(state==='unverified')item.unverified++
    else item.bytes+=bytes
    this.estimates.set(key,item)
  }
  // Aggregate by group membership. Only the totals cross the IPC boundary.
  inventory(chat:Collection) {
    for(const n of chat.nodes.values()) {
      if(n.skip)continue
      if(n.kind==='text'||n.kind==='transcripts')this.estimate(n.kind,chat.group?[chat.group]:[],Buffer.byteLength(n.text))
      for(const ref of n.files) {
        const key=ref.entry??ref.key
        const item=this.shared.get(key)??{ref,groups:new Set<string>()}
        item.groups.add(chat.group)
        this.shared.set(key,item)
      }
    }
  }
  totals() {
    for(const {ref,groups} of this.shared.values())
      this.estimate(ref.kind,groups.has('')?[]:[...groups].sort(),ref.size,ref.state)
    this.shared.clear()
    return [...this.estimates.values()]
  }
  add(entries:AssetEntry[]) {for(const e of entries)this.entries.set(e.id,e)}
  note(ref:FileRef,preview:ImportPreview) {
    const id=ref.entry??ref.key
    if(this.counted.has(id))return
    this.counted.add(id)
    const t=preview.types[ref.kind]
    t.count++
    if(ref.state==='missing')t.missing++
    else if(ref.state==='unverified')t.unverified++
    else t.bytes+=ref.size
  }
  request(plan:Plan,preview:ImportPreview) {
    for(const {ref,previous} of plan.files) {
      if(previous)this.enrich.add(ref)
      if(ref.state==='skipped')continue
      if(ref.state==='missing'){preview.unavailable++;continue}
      if(ref.state==='unverified'||!ref.entry){preview.unverified++;continue}
      const entry=this.entries.get(ref.entry)
      check(entry,'importFailed')
      const refs=this.checked.get(entry.id)??[]
      refs.push(ref)
      this.checked.set(entry.id,refs)
      if(!this.requests.has(entry.id)) {
        this.requests.set(entry.id,entry)
        preview.stagedBytes+=ref.size
      }
    }
  }
  async prepare(db:DatabaseSync,stage:ImportStage,files:string[],root:string,signal:AbortSignal,preview:ImportPreview,
    report:(done:number,total:number,bytes:number)=>void) {
    if(!this.requests.size)return
    const total=this.requests.size
    const saved=db.prepare('SELECT 1 FROM import_blobs WHERE digest=?')
    let completed=0,bytes=0,part=0,seen=0,hash=createHash('sha256'),head=Buffer.alloc(0)
    report(0,total,0)
    for await(const block of readExport(files,root,signal,[...this.requests.values()])) {
      check('file' in block&&!signal.aborted,'importFailed')
      const {file,data,end}=block
      const entry=this.requests.get(file)
      check(entry,'importFailed')
      if(data.length) {
        if(!part)head=Buffer.from(data.subarray(0,4096))
        hash.update(data)
        stage.append(file,part++,data)
        seen+=data.length
        bytes+=data.length
      }
      if(end) {
        check(seen===entry.size,'importFailed')
        const digest=hash.digest('hex'),mime=detectFile(head)
        const refs=this.checked.get(file)!
        const valid=refs.filter(ref=>seen&&validType(ref.kind,mime,ref.mime))
        preview.enrichments+=valid.filter(ref=>this.enrich.has(ref)).length
        preview.unverified+=refs.length-valid.length
        if(valid.length) {
          this.verified.set(file,{digest,mime,size:seen})
          if(!this.known.has(digest)) {
            this.known.add(digest)
            if(!saved.get(digest)){
              preview.files++
              preview.bytes+=seen
            }
          }
        }
        seen=0
        completed++
        part=0
        hash=createHash('sha256')
      }
      report(completed,total,bytes)
    }
    check(completed===total,'importFailed')
  }
  changes(plan:Plan) {
    plan.files=plan.files.filter(({ref,previous})=>{
      if(!previous)return true
      const file=ref.entry?this.verified.get(ref.entry):undefined
      if(ref.state==='available'&&(!file||!validType(ref.kind,file.mime,ref.mime)))ref.state='unverified'
      return previous!==ref.state
    })
  }
  persist(db:DatabaseSync,stage:ImportStage,plan:Plan) {
    if(!plan.files.length)return
    const lookup=db.prepare('SELECT 1 FROM import_blobs WHERE digest=?')
    const blob=db.prepare('INSERT INTO import_blobs VALUES (?,?,?)')
    const insert=db.prepare('INSERT INTO import_chunks VALUES (?,?,?)')
    const save=db.prepare(`INSERT INTO import_files VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(messageId,source)
      DO UPDATE SET state=excluded.state,digest=excluded.digest,size=excluded.size,name=excluded.name,kind=excluded.kind
      WHERE import_files.state!='available' AND excluded.state!='skipped'`)
    for(const {ref,message} of plan.files) {
      check(!restricted(db,message),'restricted')
      const file=ref.state==='available'&&ref.entry?this.verified.get(ref.entry):undefined
      const verified=file&&validType(ref.kind,file.mime,ref.mime)?file:undefined
      if(verified&&!lookup.get(verified.digest)) {
        blob.run(verified.digest,verified.size,verified.mime)
        let n=0,size=0
        for(const bytes of stage.bytes(ref.entry!)) {
          insert.run(verified.digest,n++,bytes)
          size+=bytes.length
        }
        check(size===verified.size,'storage')
      }
      save.run(randomUUID(),message,ref.key,ref.kind,ref.name,ref.size,
        ref.state==='available'&&!verified?'unverified':ref.state,verified?.digest??null)
    }
  }
}

export function importedFiles(db:DatabaseSync,chat:string) {
  const rows=db.prepare(`SELECT f.id,f.messageId,f.kind,f.size,f.state,f.name,b.mime FROM import_files f
    JOIN messages m ON m.id=f.messageId LEFT JOIN import_blobs b ON b.digest=f.digest
    WHERE m.conversationId=? AND f.messageId NOT IN (SELECT id FROM restricted_items) ORDER BY f.rowid`).iterate(chat)
  const result=new Map<string,ImportedFile[]>()
  for(const {messageId,...row} of rows) {
    const list=result.get(String(messageId))??[]
    list.push(row as unknown as ImportedFile)
    result.set(String(messageId),list)
  }
  return result
}
export type FileRequest={conversationId:string;messageId:string;id:string}
function suggestedName(name:string,mime:string) {
  const extensions:Record<string,string>={'image/jpeg':'jpg','audio/mpeg':'mp3','text/plain':'txt',
    'audio/mp4':'m4a','application/vnd.tcpdump.pcap':'pcap'}
  const ext=extensions[mime]??mime.split('/')[1]??'bin'
  const current=name.toLowerCase().split('.').at(-1)
  if(current===ext||current==='jpeg'&&ext==='jpg'||ext==='zip'&&['docx','pptx','xlsx','odt','ods','odp'].includes(current??'')||
    ext==='txt'&&['csv','md','log','json','txt','tsv'].includes(current??''))return name
  // Never offer an executable, browser shortcut or active markup extension.
  return name+'.'+ext
}
export function fileAccess(db:DatabaseSync,r:FileRequest) {
  const row=db.prepare(`SELECT f.name,b.digest,b.size,b.mime FROM import_files f JOIN import_blobs b ON b.digest=f.digest
    JOIN messages m ON m.id=f.messageId WHERE f.id=? AND m.id=? AND m.conversationId=? AND f.state='available'`)
    .get(r.id,r.messageId,r.conversationId)
  check(row&&!restricted(db,r.messageId)&&ownership(db,r.conversationId).state!=='trash','restricted')
  const name=displayFilename(String(row.name))
  return {digest:String(row.digest),size:Number(row.size),mime:String(row.mime),
    name:suggestedName(name,String(row.mime))}
}
export function* readChunks(db:DatabaseSync,file:Verified) {
  const hash=createHash('sha256')
  let size=0
  for(const row of db.prepare('SELECT data FROM import_chunks WHERE digest=? ORDER BY part').iterate(file.digest)) {
    const data=row.data as Uint8Array
    size+=data.length
    check(size<=file.size,'storage')
    hash.update(data)
    yield data
  }
  check(size===file.size&&hash.digest('hex')===file.digest,'storage')
}
export async function saveImportedFile(db:DatabaseSync,r:FileRequest,path:string) {
  const file=fileAccess(db,r)
  const tmp=path+'.'+randomUUID()+'.partial'
  const handle=await open(tmp,'wx',0o600)
  try {
    try {
      for(const part of readChunks(db,file))await handle.writeFile(part)
      await handle.sync()
    } finally {await handle.close()}
    check(fileAccess(db,r).digest===file.digest,'changed')
    try {await link(tmp,path)}
    catch(error) {
      // FAT and some network volumes cannot create hard links. Copy only a
      // verified, complete file, still respecting the no-overwrite guarantee.
      if(!['EPERM','ENOTSUP','EOPNOTSUPP','ENOSYS'].includes((error as NodeJS.ErrnoException).code??''))throw error
      await copyFile(tmp,path,constants.COPYFILE_EXCL)
    }
    await unlink(tmp)
  } catch(e) {
    await unlink(tmp).catch(()=>{})
    throw e
  }
}
