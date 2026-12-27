import { createHash } from 'node:crypto'
import { lstatSync,readdirSync,statfsSync } from 'node:fs'
import { join,dirname } from 'node:path'
import { tmpdir } from 'node:os'
import type { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { defaultTypes,type ImportActivity,type ImportOptions,type ImportPreview } from '../../core/archives'
import { check } from '../../core/errors'
import { object } from '../guards'
import { readExport } from './exportFile'
import { collect,namespaceOf,planChat } from './import'
import { ImportFiles } from './importFiles'
import { importProjects } from './importScope'
import type { ImportRoutes } from './importRoutes'
import type { ImportStage } from './importStage'
import { fingerprint } from './library'
import { asExternal,validatePortable,type Portable } from './portable'
import { detect,guideFor,readMapped,readUniversal } from './readers'
import { SourceMedia } from './sourceMedia'

export function sourceStamp(files:string[]) {
  const hash=createHash('sha256')
  function track(file:string) {
    const stat=lstatSync(file,{bigint:true})
    check(!stat.isSymbolicLink(),'importFailed')
    hash.update(JSON.stringify([file,String(stat.ino),String(stat.size),String(stat.mtimeNs)]))
    if(stat.isDirectory())for(const entry of readdirSync(file,{withFileTypes:true})) {
      check(!entry.isSymbolicLink(),'importFailed')
      track(join(file,entry.name))
    }
  }
  files.forEach(track)
  return hash.digest('hex')
}
export const freeBytes=(path:string)=>{const stats=statfsSync(path);return stats.bavail*stats.bsize}
export function checkCapacity(db:DatabaseSync,bytes:number,free=freeBytes) {
  const file=db.location()
  if(!file)return
  const available=free(dirname(file))
  check(available>=bytes,'importSpace')
  return available
}

export async function scan(db:DatabaseSync,stage:ImportStage,files:string[],root:string,options:ImportOptions,
  preview:ImportPreview,routes:ImportRoutes,controller:AbortController,activity:(step:ImportActivity)=>void,free=freeBytes) {
  const {signal}=controller
  const source=sourceStamp(files)
  const media=new ImportFiles()
  let current=new SourceMedia(),offset=0,invalid=0,format=''
  const catalogs=[current]
  let portable:Portable|undefined
  const mapping=options.mapping
  const flat:unknown[]=[]
  const mappedIds=new Set<string>()
  const problems:string[]=[]
  let detected=''
  const account=options.alias.trim().normalize('NFKC')
  const rawParts=files.filter(f=>/\.json$/i.test(f)&&!/(?:^|[\\/])(?:library_files|export_manifest|conversation_asset_file_names)\.json$/i.test(f))
  preview.parts=rawParts.length
  const ingest=(rows:unknown[],provider:string,kind:string)=>{
    check(!format||format===kind,'importFormat')
    format=kind
    preview.provider=provider
    invalid+=collect(rows,stage,offset,{media:current,provider,external:kind.startsWith('external-'),portable:!!portable})
    offset+=rows.length
    activity({phase:'scan',processed:offset,bytes:0})
  }
  function mapped(input:unknown) {
    if(!preview.mapping)preview.mapping=guideFor(db,input,mapping)
    if(!mapping){preview.ready=false;preview.provider='Unrecognized JSON';return}
    const rows=readMapped(input,mapping,preview.mapping,offset)
    for(const row of rows)if(row) {
      if(mappedIds.has(row.id)&&!preview.mapping.problems.includes('Conversation IDs repeat. Choose a unique ID field.'))
        preview.mapping.problems.push('Conversation IDs repeat. Choose a unique ID field.')
      mappedIds.add(row.id)
    }
    ingest(rows,mapping.provider,'external-'+fingerprint(mapping.provider.trim().normalize('NFKC')))
  }
  for await(const part of readExport(files,root,signal)) {
    check(!portable&&!signal.aborted,'importFailed')
    if('catalog' in part) {
      current=new SourceMedia(part.catalog)
      catalogs.push(current)
      media.add(part.catalog.assets)
      preview.warnings.push(...part.catalog.warnings)
      preview.parts+=part.catalog.parts
    } else if('portable' in part) {
      check(!offset&&!detected&&files.length===1,'importFormat')
      portable=validatePortable(part.portable)
      preview.portable=true
      for(const row of portable.chats) {
        ingest([asExternal(row)],'Chatlas archive','chatlas-'+portable.namespace)
        if(offset%32===0)await setImmediate()
      }
    } else {
      check(!('file' in part),'importFailed')
      const data='rows' in part?part.rows:part.document
      const match=detect(data)
      if(match==='ambiguous'&&!options.reader) {
        preview.readerChoice=true
        preview.ready=false
        preview.provider='Choose a conversation format'
        continue
      }
      if(preview.readerChoice)continue
      const kind=match==='ambiguous'?options.reader!:match==='chatgpt'&&options.reader==='mapping'?'mapping':match
      if(!detected)detected=kind
      check(detected===kind,'importFormat')
      if(kind==='chatgpt') {
        const list=Array.isArray(data)?data:[data]
        check(list.every(r=>object(r)&&object(r.mapping)),'importFormat')
        ingest(list,'ChatGPT','chatgpt')
      }
      else if(kind==='universal') {
        const input=readUniversal(data,problems)
        if(problems.length){preview.provider='Chatlas Conversations';continue}
        ingest(input.rows,input.provider,'external-'+fingerprint(input.provider.trim().normalize('NFKC')))
      } else if(Array.isArray(data)&&mapping&&!mapping.messages) {
        flat.push(...data)
      } else mapped(data)
    }
  }
  if(flat.length)mapped(flat)
  const total=stage.size
  if(problems.length){preview.problems=problems.slice(0,8);preview.ready=false}
  if(preview.mapping) {
    if(preview.mapping.problems.length)preview.ready=false
    if(mapping&&(!mapping.id||!mapping.messageId))
      preview.warnings.push('Missing IDs use the reviewed order and content. Edited or reordered records may need duplicate review.')
  }
  check(total||preview.mapping||preview.readerChoice||problems.length,'importFailed')
  if(!total)preview.ready=false
  if(preview.mapping?.problems.length)preview.warnings.push(...preview.mapping.problems)
  preview.unsupported=invalid
  preview.unlinked=catalogs.reduce((sum,item)=>sum+item.unlinked,0)
  preview.internalFiles=catalogs.reduce((sum,item)=>sum+item.internalFiles,0)
  const hash=createHash('sha256').update(JSON.stringify(['reader-v3',format,account,options.projectId,options.content??defaultTypes,
    options.organization,options.reviewDefault,options.groups,options.useSuggestedNames??true,mapping,options.restore,options.linkLegacy]))
  for(let i=0;i<total;i++) {
    check(!signal.aborted,'importFailed')
    const chat=stage.collection(i)
    routes.add(chat)
    hash.update(JSON.stringify([chat.key,chat.group,chat.selected,chat.archived,chat.starred,chat.pinned,chat.title,chat.at,chat.updated,
      [...chat.nodes].map(([key,n])=>[key,n.fingerprint,n.speaker,n.kind,n.at,n.children,n.files.map(f=>[f.key,f.size,f.state,f.kind])]),
      chat.conflicts.map(n=>n.fingerprint),...[...chat.nodes.values()].filter(n=>n.unfinished!==undefined).map(n=>[n.key,n.unfinished])]))
    if(i%32===0){activity({phase:'prepare',processed:i,total:2*total,bytes:0});await setImmediate()}
  }
  preview.batch=hash.update(JSON.stringify(portable?fingerprint(portable):null)).digest('hex')
  const active=db.prepare(`SELECT id,result FROM import_operations WHERE batch=? AND state='applying'
    ORDER BY updatedAt DESC LIMIT 1`).get(preview.batch)
  let start=0
  const resumedGroups=new Set<string>()
  if(active){
    const {processed,added,updated}=JSON.parse(String(active.result))
    if(processed>0&&processed<total)preview.resume={id:String(active.id),processed,added,updated}
  }
  if(options.resume){
    check(preview.resume?.id===options.resume,'staleImport')
    start=preview.resume.processed
    preview.resume.projects=importProjects(db,options.resume).filter(g=>g.active).map(g=>g.project)
    for(let i=0;i<start;i++)resumedGroups.add(stage.collection(i).group)
  }
  routes.plan(db,namespaceOf(format,options.alias),preview,resumedGroups)
  const pendingFiles:number[]=[]
  for(let i=start;i<total;i++) {
    check(!signal.aborted,'importFailed')
    const chat=stage.collection(i)
    const target=routes.route(chat.group)
    const plan=planChat(db,chat,{...options,projectId:target.projectId},target.skip?{...preview,types:structuredClone(preview.types),sample:[]}:preview,format)
    if(!plan.blocked&&preview.groups.length&&!portable)media.inventory(chat)
    if(target.skip) {plan.blocked=true;preview.skippedByGroup++;preview.conversations++}
    else if(!plan.blocked) {
      for(const item of [...plan.nodes,...plan.rejected,...plan.enrich])preview.bytes+=Buffer.byteLength(item.text)
      if(portable&&!plan.existing)for(const m of portable.chats[i]!.messages)for(const f of m.history?.files??[]) {
        preview.types[f.kind].count++
        if(f.state==='available') {preview.bytes+=f.size;preview.files++;preview.types[f.kind].bytes+=f.size}
        else if(f.state==='unverified')preview.unverified++
        else if(f.state==='missing')preview.unavailable++
      }
      for(const n of chat.nodes.values())for(const ref of n.files)media.note(ref,preview)
      // A retry of a formerly unverified file is only an update if its state
      // actually changes. Wait for the file signatures before counting it.
      if(plan.existing&&plan.files.length&&!plan.nodes.length&&!plan.enrich.length&&!plan.rejected.length&&!plan.completed.length)
        pendingFiles.push(i)
      else routes.destination(plan,preview)
      media.request(plan,preview)
    }
    stage.savePlan(i,plan)
    if(i%32===0){activity({phase:'prepare',processed:total+i,total:2*total,bytes:0});await setImmediate()}
  }
  preview.estimates=media.totals()
  const file=db.location()
  if(preview.stagedBytes) {
    check(free(tmpdir())>=preview.stagedBytes,'importSpace')
    const sameDisk=file&&lstatSync(tmpdir()).dev===lstatSync(file).dev
    if(sameDisk)checkCapacity(db,preview.bytes+preview.stagedBytes,free)
  }
  if(preview.ready)await media.prepare(db,stage,files,root,signal,preview,
    (processed,total,bytes)=>activity({phase:'files',processed,total,bytes}))
  for(const index of pendingFiles) {
    const plan=stage.plan(index)
    media.changes(plan)
    routes.destination(plan,preview)
  }
  preview.skippedChats=total-start+invalid-preview.newChats-preview.updatedChats
  preview.availableBytes=checkCapacity(db,preview.bytes,free)
  preview.stagedBytes=stage.diskUsage()
  if(file&&lstatSync(file).size+preview.bytes>8*1024**3)
    preview.warnings.push('This workspace may exceed the separate 8 GiB recovery snapshot limit.')
  check(!signal.aborted&&source===sourceStamp(files),'staleImport')
  activity({phase:'ready',processed:total,total,bytes:preview.bytes})
  return {portable,media,total,invalid,source,start,requiredBytes:preview.bytes}
}
