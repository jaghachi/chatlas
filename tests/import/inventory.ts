// Independent, read-only reference for the local ChatGPT trial. Never print or
// persist titles, IDs, file names, text or per-message digests in the report.
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

type Part = { content_type:string; text?:string; asset_pointer?:string; size_bytes?:number; audio_asset_pointer?:Part
  video_container_asset_pointer?:Part; frames_asset_pointers?:Part[] }
type Row = {
  id:string; current_node:string; conversation_template_id?:string; is_archived?:boolean; is_starred?:boolean; pinned_time?:number
  mapping:Record<string,{ parent:string|null; message?:{ author:{ role:string }; create_time?:number
    metadata?:{ attachments?:{ id:string }[] }; content:{ content_type:string; parts?:(string|Part)[] } } }>
}
export type RefNode = { speaker:string; at:number; parent:string|null; digest:string; transcript:boolean }
export type RefChat = { key:string; group:string; nodes:Map<string,RefNode>; assets:Map<string,Set<string>>; tip:string|null; archived:boolean;
  fork:boolean; starred:boolean; pinned:number }
export const digest = (text:string) => createHash('sha256').update(text).digest('hex')
export function inventory(dir:string, inspect?:(chat:RefChat)=>void) {
  const files = readdirSync(dir)
  const parts = files.filter(f=>/^conversations(?:[-_]\d+)?\.json$/i.test(f)).sort((a,b)=>a.localeCompare(b,'en',{numeric:true}))
  const data = new Map(files.filter(f=>f.endsWith('.dat')).map(f=>[f,statSync(join(dir,f)).size]))
  const library:{file_id:string;file_size_bytes:number;origination_thread_id:string;origination_message_id:string;
    is_project?:boolean;gizmo_id?:string}[] = files.includes('library_files.json') ?
      JSON.parse(readFileSync(join(dir,'library_files.json'),'utf8')) : []
  const supported = new Set(library.filter(l=>l.is_project).map(l=>l.gizmo_id))
  const groups = new Set<string>(), chats = new Set<string>(), confirmed = new Set<string>()
  const direct = new Set<string>(), indirect = new Set<string>(), images = new Map<string,number>()
  const ids = new Set<string>(), reused = new Set<string>()
  const out = { parts:parts.length,bytes:0,chats:0,duplicates:0,roots:0,emptyRoots:0,messages:0,links:0,broken:0,
    forked:0,archived:0,stars:0,pins:0,plain:0,transcripts:0,voiceChats:0,readableChats:0,internal:0,other:0,
    readable:0,longest:0,hiddenTips:0,grouped:0,corroborated:0,otherTemplate:0,noTemplate:0,
    sameRole:0,atFork:0,plainSameRole:0,plainAtFork:0,audio:0,localAudio:0,nestedAudio:0,
    sameRoleChats:0,plainSameRoleChats:0,ordinaryTips:0,transcriptTips:0,transcriptOnlyPaths:0,
    otherWithFiles:0,otherEmpty:0,attachmentOnlyChats:0 }
  for (const file of parts) {
    const buffer = readFileSync(join(dir,file))
    out.bytes+=buffer.length
    for (const row of JSON.parse(buffer.toString('utf8')) as Row[]) {
      if(chats.has(row.id))out.duplicates++
      chats.add(row.id)
      out.chats++
      if(row.is_archived)out.archived++
      if(row.is_starred)out.stars++
      if(row.pinned_time)out.pins++
      const group = row.conversation_template_id ?? ''
      if(group.startsWith('g-p-')) {
        groups.add(group)
        out.grouped++
        if(supported.has(group)) { confirmed.add(group); out.corroborated++ }
      } else if(group)out.otherTemplate++
      else out.noTemplate++
      const nodes = new Map<string,RefNode>(), children = new Map<string,number>(), visible = new Set<string>()
      const assets=new Map<string,Set<string>>()
      function record(message:string,name:string) {
        if(!data.has(name))return
        const names=assets.get(message)??new Set<string>()
        names.add(name)
        assets.set(message,names)
      }
      let voice = false
      let hasOtherFile=false
      for(const [key,{message:m,parent}] of Object.entries(row.mapping)) {
        if(parent!=null) {
          out.links++
          if(!Object.hasOwn(row.mapping,parent))out.broken++
          children.set(parent,1+(children.get(parent)??0))
        }
        if(!m){out.roots++; if(!key)out.emptyRoots++; continue}
        if(ids.has(key))reused.add(key)
        ids.add(key)
        out.messages++
        if(['reasoning_recap','thoughts'].includes(m.content.content_type)) {
          if(key===row.current_node)out.hiddenTips++
          out.internal++
          continue
        }
        visible.add(key)
        const pieces = m.content.parts??[]
        const plain = pieces.filter((p):p is string=>typeof p==='string').filter(Boolean).join('\n')
        const speech:string[] = []
        for(const part of pieces) {
          if(typeof part==='string')continue
          for(const file of [part,part.audio_asset_pointer,part.video_container_asset_pointer,...(part.frames_asset_pointers??[])])
            if(file?.asset_pointer)record(key,file.asset_pointer.split('://').at(-1)+'.dat')
          if(part.content_type==='audio_transcription'&&part.text)speech.push(part.text)
          const p = part.audio_asset_pointer??part
          if(!p.asset_pointer)continue
          const name = p.asset_pointer.split('://').at(-1)+'.dat'
          if(data.has(name))direct.add(name)
          if(p.content_type==='image_asset_pointer')images.set(name,p.size_bytes??0)
          if(p.content_type==='audio_asset_pointer') {
            out.audio++
            if(data.has(name)) { out.localAudio++; if(part.audio_asset_pointer)out.nestedAudio++ }
          }
        }
        for(const a of m.metadata?.attachments??[]) if(data.has(a.id+'.dat')) {
          direct.add(a.id+'.dat')
          record(key,a.id+'.dat')
        }
        const text = plain.trim()?plain:speech.join('\n')
        if(!text.trim()) {
          out.other++
          if(pieces.some(p=>typeof p!=='string'&&(p.asset_pointer||p.audio_asset_pointer?.asset_pointer))||
            m.metadata?.attachments?.some(a=>!!a.id)||library.some(l=>l.origination_thread_id===row.id&&
            l.origination_message_id===key&&l.file_id&&l.file_size_bytes>0)) {
            out.otherWithFiles++
            hasOtherFile=true
          } else out.otherEmpty++
          continue
        }
        const transcript = !plain.trim()
        if(transcript) { out.transcripts++; voice=true } else out.plain++
        out.longest=Math.max(out.longest,text.length)
        nodes.set(key,{speaker:m.author.role,at:Math.round((m.create_time??0)*1000),parent,digest:digest(text),transcript})
      }
      if(voice)out.voiceChats++
      if(nodes.size)out.readableChats++
      out.readable+=nodes.size
      const fork = [...children.values()].some(n=>n>1)
      if(fork)out.forked++
      const nearest=(start:string|null,keep:ReadonlySet<string>|ReadonlyMap<string,RefNode>=nodes)=>{
        let p=start
        const seen=new Set<string>()
        while(p&&!keep.has(p)) {
          if(seen.has(p))throw Error('Cycle in reference input')
          seen.add(p)
          p=row.mapping[p]?.parent??null
        }
        return p||null
      }
      // The baseline groups skip internal records only. An intervening
      // attachment is a separate source turn even if it has no readable text.
      let sameRole=false,plainSameRole=false
      for(const n of nodes.values()) {
        const p=nearest(n.parent,visible)
        if(p&&nodes.get(p)?.speaker===n.speaker) {
          let split=false
          for(let via=n.parent;via;via=row.mapping[via]!.parent) {
            if((children.get(via)??0)>1)split=true
            if(via===p)break
          }
          out.sameRole++
          sameRole=true
          if(split)out.atFork++
          if(!n.transcript&&!nodes.get(p)!.transcript) {
            out.plainSameRole++
            plainSameRole=true
            if(split)out.plainAtFork++
          }
        }
        n.parent=nearest(n.parent)
      }
      if(sameRole)out.sameRoleChats++
      if(plainSameRole)out.plainSameRoleChats++
      if(!nodes.size&&hasOtherFile)out.attachmentOnlyChats++
      const tip=nearest(row.current_node)
      if(tip) {
        let plain=false
        for(let k:string|null=tip;k;k=nodes.get(k)!.parent)if(!nodes.get(k)!.transcript){plain=true;break}
        if(nodes.get(tip)!.transcript)out.transcriptTips++
        else out.ordinaryTips++
        if(!plain)out.transcriptOnlyPaths++
      }
      for(const l of library) {
        if(l.origination_thread_id!==row.id||!Object.hasOwn(row.mapping,l.origination_message_id))continue
        const name=l.file_id+'.dat'
        if(data.get(name)===l.file_size_bytes) {
          indirect.add(name)
          if(visible.has(l.origination_message_id))record(l.origination_message_id,name)
        }
      }
      inspect?.({key:row.id,group,nodes,assets,tip,archived:!!row.is_archived,fork,starred:!!row.is_starred,
        pinned:Math.round((row.pinned_time??0)*1000)})
    }
  }
  for(const name of direct)indirect.delete(name)
  return {...out,reused:reused.size,groups:groups.size,confirmed:confirmed.size,files:data.size,direct:direct.size,
    indirect:indirect.size,unassigned:data.size-direct.size-indirect.size,images:images.size,
    localImages:[...images.keys()].filter(id=>data.has(id)).length,
    sizeMatchedImages:[...images].filter(([id,size])=>data.get(id)===size).length}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  if(!process.argv[2])throw Error('Pass the extracted export folder')
  console.log(inventory(process.argv[2]))
}
