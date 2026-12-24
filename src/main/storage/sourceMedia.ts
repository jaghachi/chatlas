import type { FileKind, FileState } from '../../core/archives'
import { object } from '../guards'
import type { AssetEntry, Catalog } from './exportFile'
import { fingerprint } from './library'

export type FileRef={
  key:string; name:string; kind:FileKind; size:number; entry?:string; state:FileState; mime?:string
}
type LibraryRef={ file:string; name:string; size:number; mime:string; generated:boolean }
const string=(x:unknown)=>typeof x==='string'?x.replaceAll('\0','').toWellFormed():''
const size=(x:unknown)=>typeof x==='number'&&Number.isSafeInteger(x)&&x>0?x:0
export function displayFilename(name:string) {
  const value=name.split(/[\\/]/).at(-1)?.replace(/[\x00-\x1f\x7f<>:"|?*\u202a-\u202e\u2066-\u2069]/g,'_')
    .trim().slice(0,180).replace(/[. ]+$/,'').toWellFormed()
  if(!value||/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value))return 'Attachment'
  return value
}
function category(mime:string,name:string,generated:boolean):FileKind {
  if(mime.startsWith('image/')||/\.(png|jpg|jpeg|webp|gif|heic|avif)$/i.test(name))return generated?'generated':'images'
  if(mime.startsWith('audio/')||/\.(wav|mp3|m4a|ogg|opus|flac)$/i.test(name))return 'audio'
  if(mime.startsWith('video/')||/\.(mp4|webm|mov|mkv)$/i.test(name))return 'video'
  return 'documents'
}

// One catalog per container. A name alone never links a library file to a chat.
export class SourceMedia {
  readonly projects=new Set<string>()
  private readonly byName=new Map<string,AssetEntry>()
  private readonly names:Record<string,unknown>
  private readonly library=new Map<string,LibraryRef[]>()
  readonly linked=new Set<string>()
  private readonly hidden=new Set<string>()
  constructor(readonly catalog?:Catalog) {
    const side=catalog?.sidecars??{}
    const names=side['conversation_asset_file_names.json']
    this.names=object(names)?names:{}
    for(const e of catalog?.assets??[])this.byName.set(e.name,e)
    const files=side['library_files.json']
    if(Array.isArray(files))for(const row of files) {
      if(!object(row))continue
      if(row.is_project===true&&string(row.gizmo_id))this.projects.add(string(row.gizmo_id))
      const chat=string(row.origination_thread_id), node=string(row.origination_message_id), file=string(row.file_id)
      const amount=size(row.file_size_bytes)
      // Keep a uniquely identified reference even if only JSON parts were
      // selected. Its own message must survive until the bytes arrive later.
      if(!chat||!node||!file||!amount)continue
      const key=JSON.stringify([chat,node])
      const list=this.library.get(key)??[]
      list.push({file,name:string(row.file_name),size:amount,mime:string(row.mime_type),
        generated:row.version_provenance && object(row.version_provenance)?row.version_provenance.actor==='assistant':false})
      this.library.set(key,list)
    }
  }
  omitInternal(chat:string,key:string) {
    for(const file of this.library.get(JSON.stringify([chat,key]))??[]) {
      const entry=this.byName.get(file.file+'.dat')
      if(entry&&entry.size===file.size)this.hidden.add(entry.id)
    }
  }
  get internalFiles() {return [...this.hidden].filter(id=>!this.linked.has(id)).length}
  refs(chat:string,key:string,parts:unknown[],metadata:Record<string,unknown>,assistant:boolean,external=false) {
    const refs=new Map<string,FileRef>()
    const add=(id:string,title:string,expected:number,mime:string,kind?:FileKind,generated=assistant,relative=false)=>{
      if(!id||id.length>1024||id.includes('\\')||id.includes(':')||id.split('/').some(c=>!c||c==='.'||c==='..'))return
      if(!relative && id.includes('/'))return
      const path=relative?id:id+'.dat'
      const entry=this.byName.get(path)
      if(entry)this.linked.add(entry.id)
      const name=displayFilename(title||string(this.names[path])||(relative?path:'Attachment'))
      const ref:FileRef={key:fingerprint(id),name,kind:kind??category(mime,name,generated),
        size:entry?.size??expected,state:!entry?'missing':expected&&expected!==entry.size?'unverified':'available',
        ...(entry?{entry:entry.id}:{}),...(mime&&{mime:mime.toLowerCase().slice(0,120)})}
      const known=refs.get(id)
      if(known) {
        if(known.name==='Attachment'&&title)known.name=name
        if(known.mime&&ref.mime&&known.mime!==ref.mime)known.state='unverified'
        if(!known.mime&&ref.mime)known.mime=ref.mime
        if(ref.state==='unverified')known.state='unverified'
      } else refs.set(id,ref)
    }
    const pointer=(value:unknown)=>{
      if(!object(value))return
      const id=/^(?:file-service|sediment):\/\/([^/]+)$/.exec(string(value.asset_pointer))?.[1]
      if(id) {
        const kind=value.content_type==='audio_asset_pointer'?'audio':
          value.content_type==='image_asset_pointer'?(assistant?'generated':'images'):
          value.content_type==='video_asset_pointer'?'video':undefined
        add(id,'',size(value.size_bytes),'',kind)
      }
    }
    for(const p of parts)if(object(p)) {
      pointer(p)
      if(p.content_type==='real_time_user_audio_video_asset_pointer') {
        pointer(p.audio_asset_pointer)
        pointer(p.video_container_asset_pointer)
        if(Array.isArray(p.frames_asset_pointers))for(const frame of p.frames_asset_pointers)pointer(frame)
      }
    }
    if(Array.isArray(metadata.attachments))for(const a of metadata.attachments) {
      if(!object(a))continue
      if(external&&typeof a.path==='string')add(a.path,string(a.name),size(a.size),string(a.mime),undefined,assistant,true)
      else add(string(a.id),string(a.name),size(a.size),string(a.mimeType))
    }
    for(const file of this.library.get(JSON.stringify([chat,key]))??[])
      add(file.file,file.name,file.size,file.mime,undefined,file.generated||assistant)
    return [...refs.values()]
  }
  get unlinked() {
    return this.catalog?.assets.filter(e=>e.name.endsWith('.dat')&&!this.linked.has(e.id)&&!this.hidden.has(e.id)).length??0
  }
}
