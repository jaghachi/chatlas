// Run explicitly against a local extracted export. Only aggregate evidence is
// printed. This does not open or copy any existing Chatlas database.
import { mkdtempSync,rmSync,statSync,readdirSync,openSync,closeSync,readSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join,resolve,dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { setImmediate } from 'node:timers/promises'
import { SQLiteStore } from '../../src/main/storage'
import { Archives } from '../../src/main/storage/archives'
import { verifyDatabase } from '../../src/main/storage/migrations'
import { contentTypes,defaultTypes,suggestedGroupName,type ImportOptions } from '../../src/core/archives'
import { unassigned } from '../../src/core/library'
import { inventory,digest } from './inventory'
import { fingerprint } from '../../src/main/storage/library'
import { namespaceOf } from '../../src/main/storage/import'
import { readChunks } from '../../src/main/storage/importFiles'
import { compactHistory } from '../../src/renderer/src/components/importGroups'

const dir=process.argv[2]
if(!dir)throw Error('Supply an extracted export folder')
const root=mkdtempSync(join(tmpdir(),'chatlas-import-trial-'))
const filename=join(root,'trial.sqlite')
const start=performance.now()
const parts=readdirSync(dir).filter(f=>/^(conversations(?:[-_]\d+)?|library_files|export_manifest|conversation_asset_file_names)\.json$/i.test(f))
  .map(f=>join(dir,f)).reverse()
const inputs=process.argv.includes('--parts')?parts:[dir]
let peak=0
const options:ImportOptions={projectId:unassigned,alias:'Local account',linkLegacy:false,restore:false,
  folder:true,organization:process.argv.includes('--projects')?'projects':'folders',
  content:process.argv.includes('--media')?contentTypes:defaultTypes}
async function run() {
  let store=new SQLiteStore(filename)
  let api=new Archives(store)
  const sample=setInterval(()=>{peak=Math.max(peak,process.memoryUsage.rss())},100)
  try {
    const enrich=process.argv.includes('--enrich')
    let earlier=0
    if(enrich) {
      const prior=await api.preview(parts,options)
      if(!prior.ready||prior.files||prior.recovery||prior.warnings.length)throw Error('Unexpected raw JSON preview')
      earlier=prior.readable
      let result=api.apply(prior.stamp,true)
      while(!result.done){result=api.apply(prior.stamp,true);await setImmediate()}
      console.log('JSON before folder',JSON.stringify({parts:prior.parts,readable:earlier,entries:prior.fresh,
        groups:prior.groups.length,confirmed:prior.groups.filter(g=>g.evidence==='confirmed').length,
        added:result.added,skipped:result.skipped,seconds:Math.round((performance.now()-start)/1000)}))
    }
    const preview=await api.preview(inputs,options)
    console.log('Preview',JSON.stringify({seconds:Math.round((performance.now()-start)/1000),
      chats:preview.conversations,parts:preview.parts,groups:preview.groups.length,
      confirmed:preview.groups.filter(g=>g.evidence==='confirmed').length,grouped:preview.groups.reduce((s,g)=>s+g.count,0),
      suggestedNames:preview.groups.filter(g=>suggestedGroupName(g)).length,
      withTopics:preview.groups.filter(g=>g.suggestions?.length).length,
      withExamples:preview.groups.filter(g=>g.examples.length).length,withDates:preview.groups.filter(g=>g.firstChat).length,
      searchableTitles:preview.groups.reduce((n,g)=>n+g.titleCount,0),
      fresh:preview.fresh,recovery:preview.recovery,archived:preview.archivedChats,excluded:preview.excluded,
      internal:preview.internal,empty:preview.empty,types:preview.types,unlinked:preview.unlinked,internalFiles:preview.internalFiles,
      verified:preview.files,missing:preview.unavailable,unverified:preview.unverified,
      readable:preview.readable,stagedBytes:preview.stagedBytes,bytes:preview.bytes,skipped:preview.skippedChats,warnings:preview.warnings.length}))
    if(!preview.ready||preview.warnings.length)throw Error('Review the source warnings')
    if(enrich&&(preview.newChats||preview.fresh||preview.recovery||preview.changed||!preview.files))throw Error('Unstable package identity')
    if(process.argv.includes('--preview'))return
    let count=0
    for(;;) {
      const result=api.apply(preview.stamp,true)
      if(result.done) {
        if(result.added!==preview.newChats||result.updated!==preview.updatedChats||result.skipped!==preview.skippedChats)
          throw Error('Receipt differs from preview')
        console.log('Applied',JSON.stringify({added:result.added,updated:result.updated,skipped:result.skipped,
          recovery:result.omitted,seconds:Math.round((performance.now()-start)/1000)}))
        break
      }
      if(result.processed-count>=1000){count=result.processed;console.log('Applied chats',count)}
      await setImmediate()
    }
    store.close()
    store=new SQLiteStore(filename)
    api=new Archives(store)
    const db=store.library.db
    verifyDatabase(db)
    const org=store.organizer()
    const namespace=namespaceOf('chatgpt',options.alias)
    const get=db.prepare('SELECT id FROM conversations WHERE source=?')
    const rows=db.prepare('SELECT source,messageId FROM imported_nodes WHERE conversationId=?')
    const references=db.prepare(`SELECT n.source,f.source AS file,f.digest FROM imported_nodes n
      JOIN import_files f ON n.messageId=f.messageId WHERE n.conversationId=? AND f.state='available'`)
    const verified=new Map<string,string>()
    const buffer=Buffer.alloc(512*1024)
    function checksum(name:string) {
      if(!verified.has(name)) {
        const fd=openSync(join(dir!,name),'r')
        const hash=createHash('sha256')
        try {
          for(;;) {
            const n=readSync(fd,buffer,0,buffer.length,null)
            if(!n)break
            hash.update(buffer.subarray(0,n))
          }
        } finally {closeSync(fd)}
        verified.set(name,hash.digest('hex'))
      }
      return verified.get(name)
    }
    const stats={matched:0,missingChats:0,empty:0,extra:0,missing:0,body:0,role:0,at:0,parent:0,tip:0,archive:0,group:0,
      forks:0,stars:0,pins:0,bytes:0,transcripts:0,collapsed:0,groupedMessages:0,layout:0,
      fileLinks:0,invalidFiles:0,fileOnly:0}
    const group=new Map<string,string>()
    const source=inventory(dir!,c=>{
      const found=get.get('v2.'+fingerprint([namespace,c.key]))
      if(!found){if(c.nodes.size)stats.missingChats++;else stats.empty++;return}
      const id=String(found.id)
      const {conversation,messages}=store.read(id)
      if(c.fork)stats.forks++
      if(c.archived!==Boolean(conversation.importedArchive))stats.archive++
      if(c.starred!==!!org.chats[id]?.favorite)stats.stars++
      if(c.pinned!==(org.chats[id]?.pinnedAt??0))stats.pins++
      if(c.group.startsWith('g-p-')) {
        const dest=options.organization==='folders'?org.chats[id]?.folder:conversation.projectId
        if(!dest||dest===unassigned||group.has(c.group)&&group.get(c.group)!==dest)stats.group++
        else group.set(c.group,dest)
      } else if(conversation.projectId!==unassigned||org.chats[id]?.folder)stats.group++
      const before=messages.map(m=>[m.id,m.parentId])
      const compact=compactHistory(messages,new Set(),new Set(),new Set())
      stats.collapsed+=compact.groups.size
      stats.groupedMessages+=compact.hidden.size+compact.groups.size
      const expanded=compactHistory(messages,new Set(compact.groups.keys()),new Set(),new Set())
      if(expanded.hidden.size||expanded.cards.length!==before.length||
        expanded.cards.some((m,i)=>m.id!==before[i]?.[0]||m.parentId!==before[i]?.[1]))stats.layout++
      const sourceId=new Map(rows.all(id).map(row=>[String(row.messageId),String(row.source)]))
      for(const link of references.iterate(id)) {
        const files=c.assets.get(String(link.source))
        const name=files&&[...files].find(f=>digest(JSON.stringify(f.slice(0,-4)))===link.file)
        if(!name||checksum(name)!==link.digest)stats.invalidFiles++
        stats.fileLinks++
      }
      const readable=new Map<string,string|null>()
      const checked=new Set<string>()
      for(const message of messages) {
        const original=sourceId.get(message.id)!
        const parent=message.parentId?readable.get(message.parentId)??null:null
        if(message.contentKind==='attachment') {stats.fileOnly++;readable.set(message.id,parent);continue}
        readable.set(message.id,original)
        const n=c.nodes.get(original)
        if(!n||checked.has(original)){stats.extra++;continue}
        checked.add(original)
        stats.matched++
        if(n.digest!==digest(message.text))stats.body++
        if(n.speaker!==message.role)stats.role++
        if(n.transcript!==(message.contentKind==='transcripts'))stats.transcripts++
        if((n.at&&n.at!==message.createdAt)||(!n.at&&!message.unknownTime))stats.at++
        if(n.parent!==parent)stats.parent++
      }
      stats.missing+=c.nodes.size-checked.size
      if((conversation.selectedId?readable.get(conversation.selectedId)??null:null)!==c.tip)stats.tip++
    })
    for(const row of db.prepare('SELECT * FROM import_blobs').iterate()) {
      const file={digest:String(row.digest),size:Number(row.size),mime:String(row.mime)}
      for(const bytes of readChunks(db,file))stats.bytes+=bytes.byteLength
    }
    console.log('Source',JSON.stringify(source))
    console.log('Compared',JSON.stringify({...stats,sourceFiles:verified.size,groups:group.size,distinct:new Set(group.values()).size,
      files:db.prepare('SELECT count(*) n FROM import_blobs').get()!.n,
      links:db.prepare("SELECT count(*) n FROM import_files WHERE state='available'").get()!.n,
      dbBytes:statSync(filename).size}))
    if(!process.argv.includes('--no-repeat')) {
      const repeat=await api.preview(inputs,options)
      console.log('Repeat',JSON.stringify({fresh:repeat.fresh,recovery:repeat.recovery,files:repeat.files,
        enrichments:repeat.enrichments,blocked:repeat.blocked,groups:repeat.groups.length}))
      if(!repeat.ready||repeat.fresh||repeat.files||repeat.enrichments||repeat.blocked||repeat.recovery||
        repeat.newChats||repeat.updatedChats||repeat.destinations.length)throw Error('Repeat differs')
      let again=api.apply(repeat.stamp,true)
      while(!again.done){again=api.apply(repeat.stamp,true);await setImmediate()}
      if(again.added||again.updated)throw Error('Repeat wrote a duplicate')
    }
    if(stats.matched!==source.readable||stats.forks!==source.forked||stats.missingChats||stats.extra||stats.missing||
      stats.body||stats.role||stats.at||stats.parent||stats.tip||stats.archive||stats.group||stats.stars||stats.pins||
      stats.transcripts||preview.recovery||stats.layout||stats.invalidFiles||preview.readable+earlier!==source.readable||
      (process.argv.includes('--media')&&stats.fileOnly!==source.otherWithFiles)||
      group.size!==source.groups||new Set(group.values()).size!==group.size)throw Error('Source comparison failed')
  } finally {
    clearInterval(sample)
    api.cancel()
    store.close()
    console.log('Resources',JSON.stringify({peakMiB:Math.ceil(peak/1024**2),seconds:Math.round((performance.now()-start)/1000)}))
  }
}
run().catch(e=>{console.error(e.message);process.exitCode=1}).finally(()=>{
  if(dirname(resolve(root))===resolve(tmpdir())&&root.startsWith(join(tmpdir(),'chatlas-import-trial-')))
    rmSync(root,{force:true,recursive:true,maxRetries:5})
})
