import type { DatabaseSync } from 'node:sqlite'
import { mappingSchema,type ImportMapping,type MappingGuide } from '../../core/archives'
import { check } from '../../core/errors'
import { universal,universalFile } from '../../core/universal'
import { object } from '../guards'
import { clean } from './incoming'
import { fingerprint } from './library'

const key=(v:unknown)=>typeof v==='number'&&Number.isSafeInteger(v)?String(v):clean(v)
function get(row:unknown,path:string):unknown {
  if(!path)return undefined
  let value=row
  for(const name of path.split('.')) {
    if(!object(value)||!Object.hasOwn(value,name)||['__proto__','prototype','constructor'].includes(name))return undefined
    value=value[name]
  }
  return value
}
function fields(row:unknown,prefix='',depth=0):string[] {
  if(depth>4||!object(row))return []
  return Object.entries(row).slice(0,128).flatMap(([k,value])=>{
    const path=prefix+k
    if(path.length>256||k.includes('.'))return []
    return object(value)?fields(value,path+'.',depth+1):[path]
  }).slice(0,256)
}
function timestamp(v:unknown) {
  if(typeof v==='number'&&Number.isFinite(v)&&v>0)return v>1e11?v/1000:v
  if(typeof v==='string'&&/^\d{4}-\d\d-\d\d/.test(v)&&Number.isFinite(Date.parse(v)))return Date.parse(v)/1000
  return 0
}
function attachments(v:unknown,problem:(s:string)=>void) {
  if(v==null)return []
  if(!Array.isArray(v)){problem('File references must be a list.');return []}
  return v.flatMap(a=>{
    const parsed=universalFile.safeParse(typeof a==='string'?{path:a}:a)
    if(parsed.success)return [parsed.data]
    problem('Each attachment needs a relative path and optional name, size or MIME type.')
    return []
  })
}
const match=(keys:string[],patterns:string[])=>patterns.map(n=>keys.find(k=>k.toLowerCase()===n)).find(Boolean)??''
export function detect(data:unknown) {
  if(object(data)&&data.format==='Chatlas Conversations')return 'universal'
  const sample=Array.isArray(data)?data.find(row=>object(row)&&Object.keys(row).length):data
  if(object(sample)&&object(sample.mapping)&&(sample.id||sample.conversation_id||sample.title||sample.current_node||
    Object.keys(sample.mapping).length)&&Object.values(sample.mapping).every(n=>object(n)&&
    ('parent' in n||'message' in n))) {
    if(['messages','history','turns','entries','items'].some(k=>Array.isArray(sample[k])&&sample[k].some(object)))return 'ambiguous'
    return 'chatgpt'
  }
  return 'mapping'
}

export function guideFor(db:DatabaseSync,input:unknown,requested?:ImportMapping):MappingGuide {
  const lists=fields(input).filter(path=>Array.isArray(get(input,path)))
  const conversations=requested?.conversations??(match(lists,['conversations','chats','threads','data'])||lists[0]||'')
  const rows=Array.isArray(input)?input:get(input,conversations)
  const first=Array.isArray(rows)?rows.find(object):undefined
  const chatFields=fields(first)
  const messages=requested?.messages??(match(chatFields,['messages','entries','turns','items','history'])||
    chatFields.find(k=>Array.isArray(get(first,k)))||'')
  const parts=messages?get(first,messages):rows
  const sample=Array.isArray(parts)?parts.slice(0,60):[]
  const messageFields=[...new Set(sample.flatMap(row=>fields(row)))].slice(0,256)
  const speaker=requested?.speaker??match(messageFields,['role','sender','author.role','author','speaker','from'])
  const text=requested?.text??match(messageFields,['text','content','body','message','content.text'])
  const parent=match(messageFields,['parent','parent_id','parentid','replyto','reply_to'])
  const speakers=[...new Set(sample.map(row=>key(get(row,speaker)).slice(0,120)).filter(Boolean))]
  const signature=fingerprint([lists.sort(),chatFields.sort(),messageFields.sort(),speakers.map(s=>s.toLowerCase()).sort()])
  const saved=db.prepare('SELECT data FROM import_mappings WHERE signature=?').get(signature)
  const prior=saved?mappingSchema.safeParse(JSON.parse(String(saved.data))):undefined
  const suggested=requested??(prior?.success?{...prior.data,confirmOrder:false}:undefined)??{
    provider:'',conversations,messages,id:messages?match(chatFields,['conversation_id','id','key']):'',
    title:messages?match(chatFields,['title','name','subject']):'',speaker,text,
    messageId:match(messageFields,['id','message_id','key']),parent,order:parent?'parents':'forward',
    time:match(messageFields,['timestamp','at','created_at','time','date']),project:match(chatFields,['project.name','project','group']),
    attachments:match(messageFields,['attachments','files']),user:match(speakers,['user','human','me']),
    assistant:match(speakers,['assistant','bot','ai']),save:false
  } satisfies ImportMapping
  return {signature,suggested,saved:!!prior?.success,lists,chatFields,messageFields,speakers,
    example:clean(get(sample[0],text)).slice(0,160),problems:[]}
}

function message(parent:string|null,role:'assistant'|'user',text:string,at:number,speaker:string,files:unknown[],
  transcript=false,model='') {
  return {parent,message:{author:{role},create_time:at,metadata:{model_slug:model,sourceSpeaker:speaker,attachments:files},
    content:{parts:transcript?[{content_type:'audio_transcription',text}]:[text]}}}
}

export function readUniversal(document:unknown,problems?:string[]) {
  const parsed=universal.safeParse(document)
  if(!parsed.success&&problems) {
    for(const issue of parsed.error.issues.slice(0,8)) {
      const at=issue.path.map(k=>typeof k==='number'?'['+(k+1)+']':String(k)).join('.').replaceAll('.[','[')
      const reason=issue.code==='custom'&&issue.message!=='Invalid input'?issue.message:
        issue.code==='unrecognized_keys'?'Remove fields outside the template.':
        at==='version'?'Use version 1 of Chatlas Conversations.':'Check this field against the JSON template.'
      problems.push((at||'Document')+' · '+reason)
    }
    return {provider:'Chatlas Conversations',rows:[]}
  }
  check(parsed.success,'importFormat')
  const seen=new Set<string>()
  const rows=parsed.data.conversations.map(c=>{
    check(!seen.has(c.id),'importFormat')
    seen.add(c.id)
    const mapping=new Map<string,ReturnType<typeof message>>()
    let previous:string|null=null
    for(const m of c.messages) {
      check(!mapping.has(m.id),'importFormat')
      mapping.set(m.id,message(c.mode==='tree'?m.parent??null:previous,m.role,m.text??'',timestamp(m.at),
        m.speaker??m.role,m.attachments??[],m.kind==='transcript',m.model))
      previous=m.id
    }
    check(!c.selected||mapping.has(c.selected),'importFormat')
    return {id:c.id,title:c.title,create_time:timestamp(c.created),update_time:timestamp(c.updated),
      current_node:c.selected??previous,project_id:c.project?.id,project_name:c.project?.name,is_archived:c.archived,
      mapping:Object.fromEntries(mapping)}
  })
  return {provider:parsed.data.provider,rows}
}

// Mapping is declarative. Values are read from own properties only. No
// expressions, remote URLs, code, source permissions or provider settings.
export function readMapped(input:unknown,rules:ImportMapping,guide:MappingGuide,offset:number) {
  const problem=(s:string)=>{if(guide.problems.length<12&&!guide.problems.includes(s))guide.problems.push(s)}
  const data=Array.isArray(input)?input:get(input,rules.conversations)
  if(!Array.isArray(data)) {problem('Choose the list of conversations.');return []}
  if(!data.length)problem('This list is empty. Choose one with messages.')
  if(!rules.speaker||!rules.text)problem('Choose the author and message text fields.')
  if(rules.order==='parents'&&(!rules.parent||!rules.messageId))problem('Reply links require message and parent IDs.')
  if(rules.order!=='parents'&&rules.parent)problem('Choose reply links or clear the parent field to confirm a transcript.')
  if(rules.order!=='parents'&&!rules.confirmOrder)problem('Confirm the reading order for this transcript.')
  const normalize=(s:string)=>s.trim().toLowerCase()
  const user=new Set(rules.user.split(',').map(normalize).filter(Boolean))
  const assistant=new Set(rules.assistant.split(',').map(normalize).filter(Boolean))
  if([...user].some(k=>assistant.has(k)))problem('Each speaker must have a single role.')
  const rows=rules.messages?data:[{items:data}]
  return rows.map((row,i)=>{
    const raw=rules.messages?get(row,rules.messages):data
    if(!Array.isArray(raw)) {problem('The message list is missing from a conversation.');return null}
    const list=rules.order==='reverse'?[...raw].reverse():raw
    const title=clean(get(row,rules.title))
    const source=key(get(row,rules.id))
    if(rules.id&&!source)problem('A conversation ID is empty. Choose a stable ID or clear the field.')
    const id=source||'unkeyed-'+fingerprint([title,offset+i,raw])
    const mapping=new Map<string,ReturnType<typeof message>>()
    let previous:string|null=null
    let time=0
    for(const [j,item] of list.entries()) {
      const speaker=key(get(item,rules.speaker)),author=normalize(speaker)
      const role=user.has(author)?'user':assistant.has(author)?'assistant':undefined
      if(!role){problem('Map every speaker to a role. Unknown speakers cannot be guessed.');continue}
      const text=clean(get(item,rules.text))
      const files=attachments(get(item,rules.attachments),problem)
      if(!text.trim()&&!files.length){problem('One or more messages have no readable text or files. Check the selected fields.');continue}
      const at=timestamp(get(item,rules.time))
      if(rules.time&&get(item,rules.time)!=null&&!at)problem('Check the timestamp field or leave it blank.')
      if(rules.order!=='parents'&&at&&time>at&&!rules.confirmOrder)problem('Dates disagree with the selected order. Review and confirm the order or reverse the list.')
      if(at)time=at
      const original=key(get(item,rules.messageId))
      if(!original&&rules.messageId)problem('A message ID is empty. Check the selected field.')
      const k=original||'ordered-'+j
      if(mapping.has(k)){problem('Message IDs repeat in the same conversation.');continue}
      const p=get(item,rules.parent)
      if(rules.order==='parents'&&p!==null&&!key(p))problem('A parent ID is invalid or missing. Roots must have a null parent.')
      mapping.set(k,message(rules.order==='parents'?key(p)||null:previous,role,text,at,speaker,files))
      previous=k
    }
    return {id,title,project_name:key(get(row,rules.project)),mapping:Object.fromEntries(mapping),current_node:previous}
  })
}
