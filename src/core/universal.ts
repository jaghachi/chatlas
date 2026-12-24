import { z } from 'zod'
import { bodyText } from './graph'

// This public format carries conversation data only. The native Chatlas
// archive uses its own versioned validator for cards and workspace features.
const key=bodyText(512)
const timestamp=z.union([z.number().nonnegative().max(8640000000000000),z.iso.datetime({offset:true})])
export const relativeFile=bodyText(1024).refine(s=>!/[\\:\x00-\x1f]/.test(s)&&s.split('/').every(p=>p!==''&&p!=='.'&&p!=='..'),
  'Use a relative path inside the export.')
export const universalFile=z.strictObject({
  path:relativeFile,
  name:bodyText(180).optional(),mime:bodyText(120).optional(),size:z.int().positive().optional()
})
const item=z.strictObject({
  id:key,role:z.enum(['user','assistant']),speaker:bodyText(120).optional(),parent:key.nullable().optional(),
  text:z.string().refine(s=>s.isWellFormed()&&!s.includes('\0')).optional(),kind:z.enum(['text','transcript']).optional(),
  at:timestamp.optional(),model:bodyText(512).optional(),attachments:z.array(universalFile).optional()
}).refine(m=>!!m.text?.trim()||!!m.attachments?.length,'Include text or at least one attachment.')
const conversation=z.strictObject({
  id:key,title:bodyText(256).optional(),mode:z.enum(['transcript','tree']),messages:z.array(item),
  selected:key.optional(),created:timestamp.optional(),updated:timestamp.optional(),archived:z.boolean().optional(),
  project:z.strictObject({id:key,name:bodyText(100).optional()}).optional()
}).superRefine((c,ctx)=>{
  const ids=new Set<string>()
  for(const [i,m] of c.messages.entries()) {
    if(c.mode==='tree'?m.parent===undefined:m.parent!==undefined)
      ctx.addIssue({code:'custom',path:['messages',i,'parent'],message:c.mode==='tree'?
        'A tree needs a parent ID or null for an opening.':'Leave parent out of an ordered transcript.'})
    if(ids.has(m.id))ctx.addIssue({code:'custom',path:['messages',i,'id'],message:'Two messages have the same ID.'})
    ids.add(m.id)
  }
  if(c.selected&&!ids.has(c.selected))ctx.addIssue({code:'custom',path:['selected'],message:'The selected message ID is missing.'})
})
export const universal=z.strictObject({
  format:z.literal('Chatlas Conversations'),version:z.literal(1),provider:bodyText(100),
  conversations:z.array(conversation).min(1)
}).superRefine((doc,ctx)=>{
  const ids=new Set<string>()
  for(const [i,c] of doc.conversations.entries()) {
    if(ids.has(c.id))ctx.addIssue({code:'custom',path:['conversations',i,'id'],message:'Two conversations have the same ID.'})
    ids.add(c.id)
  }
})
export type Universal = z.infer<typeof universal>
