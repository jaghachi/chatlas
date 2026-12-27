import type { Role } from '../../core/contracts'
import type { ImportGroup } from '../../core/archives'
import { object } from '../guards'
import { fingerprint } from './library'
import { SourceMedia,type FileRef } from './sourceMedia'

export const clean=(value:unknown)=>typeof value==='string'?value.replaceAll('\0','').toWellFormed():''
const time=(v:unknown)=>typeof v==='number'&&v>0&&v<1e11?Math.round(v*1000):0
const keyFor=(s:string)=>s.length<=512?s:'long-'+fingerprint(s)
export type MessageKind='text'|'transcripts'|'attachment'|'omitted'
export type Candidate = { key:string; parent:string; role?:Role; text:string; model:string; at:number; updated:number;
  kind:MessageKind; speaker:string; files:FileRef[]; children?:string[]; skip?:'root'|'internal'|'empty'
  reason?:string; fingerprint:string;unfinished?:boolean }
export type Collection = { key:string; title:string; at:number; updated:number; project:string; archived:boolean;
  provider:string; group:string; evidence:ImportGroup['evidence']; starred:boolean; pinned:number
  selected:string; nodes:Map<string,Candidate>; conflicts:Candidate[]; uncertain:boolean }
type Collections = { get(key:string):Collection|undefined; set(key:string,chat:Collection):void }
export type SourceInfo={media:SourceMedia;provider:string;external?:boolean;portable?:boolean}

// Internal records retain only their structural links. Never copy their text,
// tool payloads or metadata into the preview, Recovery or search.
function candidate(key:string,raw:unknown,defaultModel:string,chat:string,info:SourceInfo):Candidate {
  const node=object(raw)?raw:{}
  const parent=keyFor(clean(node.parent))
  const msg=object(node.message)?node.message:null
  const meta=msg&&object(msg.metadata)?msg.metadata:{}
  const content=msg&&object(msg.content)?msg.content:{}
  const author=msg&&object(msg.author)?msg.author.role:null
  const role=author==='user'||author==='assistant'?author:undefined
  const visible=role&&msg&&!meta.is_visually_hidden_from_conversation&&!meta.is_hidden&&
    (!msg.recipient||msg.recipient==='all')&&(!msg.channel||msg.channel==='final')&&
    !meta.reasoning_status&&['text','multimodal_text',undefined].includes(content.content_type as string)
  const parts=visible&&Array.isArray(content.parts)?content.parts:[]
  if(msg&&!visible)info.media.omitInternal(chat,key)
  const ordinary=parts.map(clean).filter(Boolean).join('\n')
  const transcript=parts.filter(p=>object(p)&&p.content_type==='audio_transcription')
    .map(p=>clean(p.text)).filter(Boolean).join('\n')
  const text=ordinary.trim()?ordinary:transcript.trim()?transcript:''
  const files=visible?info.media.refs(chat,key,parts,meta,role==='assistant',info.external):[]
  const kind=ordinary.trim()?'text':text?'transcripts':'attachment'
  const at=time(msg?.create_time)
  const model=role==='assistant'&&visible?(clean(meta.model_slug)||defaultModel||info.provider).slice(0,512):''
  const skip=node.message==null?'root':!visible?'internal':(!text&&!files.length&&!info.portable?'empty':undefined)
  const mismatch=[node.id,msg?.id].some(id=>id!=null&&keyFor(clean(id))!==key)
  const reason=mismatch?'Conflicting message identity':
    !object(raw)||!Object.hasOwn(node,'parent')||(node.parent!==null&&!parent)?'Unknown parent':undefined
  const speaker=(info.external||info.portable?clean(meta.sourceSpeaker):'').slice(0,120)||role||''
  return {key,parent,role,text,model,at,updated:time(msg?.update_time),speaker,files,kind,skip,reason,
    ...(role==='assistant'&&typeof msg?.status==='string'&&
      {unfinished:!['finished_successfully','completed','complete','success'].includes(msg.status)}),
    ...(Array.isArray(node.children)&&{children:node.children.map(c=>keyFor(clean(c))).filter(Boolean)}),
    fingerprint:fingerprint([parent,role,text.normalize('NFC').replaceAll('\r\n','\n'),model,reason])}
}

export function collect(rows:unknown[],chats:Collections,offset=0,info:SourceInfo={provider:'ChatGPT',media:new SourceMedia()}) {
  let invalid=0
  for(const [i,row] of rows.entries()) {
    if(!object(row)||!object(row.mapping)){invalid++;continue}
    const title=clean(row.title).trim().slice(0,256)||'Imported conversation'
    const source=clean(row.conversation_id)||clean(row.id)
    const at=time(row.create_time)
    const key=keyFor(source||'anonymous-'+fingerprint([title,at,Object.keys(row.mapping).sort(),i+offset]))
    const template=clean(row.conversation_template_id)
    const project=clean(row.project_name).trim().slice(0,256)
    const explicit=clean(row.project_id)||project
    const gizmo=clean(row.gizmo_id)
    const candidateGroup=[template,gizmo].find(id=>/^g-p-[\w-]+$/.test(id)||info.media.projects.has(id))
    const group=keyFor(explicit||candidateGroup||'')
    let chat=chats.get(key)
    if(!chat) {
      chat={key,title,at,updated:time(row.update_time),project,group,
        evidence:explicit?'explicit':info.media.projects.has(group)?'confirmed':'possible',
        provider:info.provider,archived:row.is_archived===true,starred:row.is_starred===true,pinned:time(row.pinned_time),
        selected:keyFor(clean(row.current_node)),nodes:new Map(),conflicts:[],uncertain:!source}
    }
    if(chat.group&&group&&chat.group!==group){chat.uncertain=true;chat.group='';chat.project=''}
    if(time(row.update_time)>chat.updated) {
      chat.updated=time(row.update_time)
      chat.selected=keyFor(clean(row.current_node))||chat.selected
    }
    for(const [raw,node] of Object.entries(row.mapping)) {
      const id=keyFor(clean(raw)||'missing-'+fingerprint([node,chat.nodes.size]))
      const n=candidate(id,node,clean(row.default_model_slug),source,info)
      if(!clean(raw)&&!n.skip)n.reason='Unverified message identity'
      const old=chat.nodes.get(id)
      if(!old)chat.nodes.set(id,n)
      else if(old.fingerprint!==n.fingerprint||old.skip!==n.skip||old.speaker!==n.speaker||
          (old.at&&n.at&&old.at!==n.at)||old.kind!==n.kind) {
        chat.conflicts.push({...n,reason:'Conflicting shard'})
        old.reason='Conflicting shard'
      } else {
        old.at||=n.at
        // An omitted status is not evidence an earlier partial reply finished.
        if(n.unfinished!==undefined&&!old.unfinished)old.unfinished=n.unfinished
        if(n.children)old.children=[...new Set([...(old.children??[]),...n.children])]
        const known=new Set(old.files.map(f=>f.key))
        old.files.push(...n.files.filter(f=>!known.has(f.key)))
      }
    }
    chats.set(key,chat)
  }
  return invalid
}
