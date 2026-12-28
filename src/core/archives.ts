import { z } from 'zod'
import { bodyText, uid } from './graph'

export const contentLabels = {
  text:'Text and branches',transcripts:'Voice transcripts',images:'Uploaded images',generated:'Generated images',
  documents:'Documents and other files',audio:'Audio recordings',video:'Video'
} as const
export type ContentType = keyof typeof contentLabels
export type FileKind = Exclude<ContentType,'text'|'transcripts'>
export const contentTypes=Object.keys(contentLabels) as ContentType[]
export const defaultTypes:ContentType[]=['text','transcripts']
const field = z.string().max(256).refine(s=>s.isWellFormed()&&!s.includes('\0'))
export const mappingSchema = z.strictObject({
  provider:bodyText(100), conversations:field, messages:field, id:field, title:field,
  messageId:field, speaker:field, text:field, time:field, parent:field, project:field, attachments:field,
  order:z.enum(['forward','reverse','parents']), user:field, assistant:field, save:z.boolean(),confirmOrder:z.boolean().optional()
})
export type ImportMapping=z.infer<typeof mappingSchema>
export type MappingGuide={
  signature:string; suggested:ImportMapping; saved:boolean; lists:string[]; chatFields:string[]; messageFields:string[];
  speakers:string[]; example:string; problems:string[]
}
export const routingSchema = z.strictObject({
  key:bodyText(512),action:z.enum(['folder','project','unfiled','skip','existingFolder','existingProject']),
  target:uid.optional(),name:bodyText(100).optional()
})
export type GroupChoice=z.infer<typeof routingSchema>
export type NameSuggestion={name:string;matches:number;examples:string[]}
export type ImportGroup = GroupChoice & { count:number; evidence:'confirmed'|'possible'|'explicit'; examples:string[];
  label:string; suggestions?:NameSuggestion[]; titleCount:number; firstChat?:number; lastChat?:number; conflict?:string; saved?:boolean }
// Small clusters within a large group are still useful clues during review.
// Only prefill a name when it occurs in at least a tenth of distinct titles.
export function suggestedGroupName(group:ImportGroup) {
  return group.suggestions?.find(s=>s.matches>=2&&s.matches*10>=group.titleCount)?.name
}
export function defaultGroupName(group:ImportGroup,useSuggestedNames=true) {
  return useSuggestedNames?suggestedGroupName(group)??group.label:group.label
}
export const importTitleQuery=z.strictObject({stamp:uid,search:field,group:bodyText(512).optional(),offset:z.int().nonnegative()})
  .refine(q=>!!q.group||!!q.search.trim()&&q.offset===0)
export type ImportTitleQuery=z.infer<typeof importTitleQuery>
export type ImportTitleHit={key:string;titles:string[];total:number}
export const importTitlePageSize=12
export const importOptions = z.strictObject({ alias:bodyText(100),projectId:uid,restore:z.boolean(),linkLegacy:z.boolean(),
  resume:uid.optional(),
  reader:z.enum(['chatgpt','mapping']).optional(),
  folder:z.boolean().optional(),content:z.array(z.enum(contentTypes)).min(1).max(contentTypes.length)
    .refine(a=>new Set(a).size===a.length).optional(),
  organization:z.enum(['folders','projects','review','unfiled']).optional(),
  reviewDefault:z.enum(['folders','projects']).optional(),
  useSuggestedNames:z.boolean().optional(),
  groups:z.array(routingSchema).max(10000).optional(),mapping:mappingSchema.optional() })
export type ImportOptions = z.infer<typeof importOptions>
// Deliberately separate from reader options, source matching and archive fingerprints.
export const importMemoryOptions=z.strictObject({
  users:z.boolean(),assistants:z.boolean(),unambiguous:z.boolean(),provision:z.boolean(),
  mode:z.enum(['automatic','guided']).optional(),allBranches:z.boolean().optional()
})
export type ImportMemoryOptions=z.infer<typeof importMemoryOptions>
export const initialImportMemory:ImportMemoryOptions={users:true,assistants:true,unambiguous:true,provision:false}
export type ImportReport = { added:number; updated:number; skipped:number; omitted:number }
export type FileState='available'|'missing'|'skipped'|'unverified'
export type ImportedFile={ id:string; name:string; kind:FileKind; size:number; state:FileState; mime?:string }
export const canPreviewFile=(size:number,mime?:string)=>size<=32*1024**2&&
  /^(image\/(png|jpeg|webp|gif|avif)|audio\/(wav|mpeg|ogg|flac|mp4)|video\/(mp4|webm))$/.test(mime??'')
export type ContentCount={count:number;bytes:number;missing:number;unverified:number}
export type ContentEstimate=ContentCount & {kind:ContentType;groups:string[]}
export function blankCounts() {
  return Object.fromEntries(contentTypes.map(k=>[k,{count:0,bytes:0,missing:0,unverified:0}])) as Record<ContentType,ContentCount>
}
// Each available asset contributes once across the groups that reference it.
// Ungrouped conversations are always included, even when every group is skipped.
export function estimateTypes(preview:ImportPreview,choices:GroupChoice[]) {
  if(!preview.estimates.length)return preview.types
  const skip=new Set(choices.filter(g=>g.action==='skip').map(g=>g.key))
  const totals=blankCounts()
  for(const part of preview.estimates) {
    if(part.groups.length&&part.groups.every(key=>skip.has(key)))continue
    const t=totals[part.kind]
    t.bytes+=part.bytes;t.count+=part.count;t.missing+=part.missing;t.unverified+=part.unverified
  }
  return totals
}
export type ImportActivity={phase:'scan'|'prepare'|'files'|'ready'; processed:number;total?:number;bytes:number}
export type ImportPreview = {
  resume?:{id:string;processed:number;added:number;updated:number;projects?:string[]}
  stamp:string; batch:string; conversations:number; fresh:number; duplicate:number; changed:number; unsupported:number
  uncertain:number; blocked:number; legacy:number; portable:boolean
  sample:{ title:string; items:{ role:string; parent:number|null; text:string; reason?:string }[] }[]
  provider:string; groups:ImportGroup[]; mapping?:MappingGuide; warnings:string[]; ready:boolean
  readerChoice?:boolean; problems?:string[]; roots:number; noTip:number
  types:Record<ContentType,ContentCount>; estimates:ContentEstimate[]; readable:number; bytes:number; availableBytes?:number; stagedBytes:number
  parts:number; archivedChats:number; internal:number; internalFiles:number; empty:number; excluded:number; skippedChats:number
  newChats:number; updatedChats:number; emptyChats:number; skippedByGroup:number
  recovery:number; unlinked:number; files:number; unavailable:number; unverified:number; enrichments:number
  destinations:{name:string;projectId:string;folder?:string;count:number;chat:string;create?:'folder'|'project'}[]
}
export interface ImportProgress extends ImportReport {
  operation:string;processed:number; total:number; batch:string; done:boolean
  catchUp?:{imports:number;unmatched:number}
}
export const provisionApproval=z.strictObject({profile:uid,stamp:z.hash('sha256'),confirmed:z.literal(true)})
export type ProvisionApproval=z.infer<typeof provisionApproval>
export const applyImport=z.strictObject({stamp:uid,confirmed:z.literal(true),memory:importMemoryOptions.optional(),
  provision:provisionApproval.optional()})
export type ApplyImport=z.infer<typeof applyImport>
export const exportOptions = z.strictObject({ projectId:uid, chats:z.array(uid).min(1).max(10000),
  materials:z.boolean(),memory:z.boolean() })
export type ExportOptions = z.infer<typeof exportOptions>
export type ExportPreview = { stamp:string; conversations:number; messages:number; materials:number;
  memories:number; bytes:number; excluded:number; digest:string }
export type Unsupported = { id:string; reason:string; text:string; role:string; at:number; source?:string;
  parent?:string|null; chat?:string; title?:string; batch?:string; provider?:string|null; children?:number }
export const recoveryQuery=z.strictObject({chat:uid.optional(),projectId:uid,batch:z.string().max(128).optional(),
  id:uid.optional(),parent:z.string().max(512).optional(),
  search:field.optional(),offset:z.int().min(0),reason:field.optional()})
export type RecoveryQuery=z.infer<typeof recoveryQuery>
export type RecoveryPage={items:Unsupported[];total:number;reasons:{reason:string;count:number}[];batches:string[]}
export const importResource=z.strictObject({conversationId:uid,messageId:uid,id:uid,op:z.enum(['view','save'])})
export type ImportResource=z.infer<typeof importResource>
