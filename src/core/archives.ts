import { z } from 'zod'
import { bodyText, uid } from './graph'

export const importOptions = z.strictObject({ alias:bodyText(100),projectId:uid,restore:z.boolean(),linkLegacy:z.boolean() })
export type ImportOptions = z.infer<typeof importOptions>
export type ImportReport = { added:number; updated:number; skipped:number; omitted:number }
export type ImportPreview = {
  stamp:string; batch:string; conversations:number; fresh:number; duplicate:number; changed:number; unsupported:number
  uncertain:number; blocked:number; legacy:number; portable:boolean
  sample:{ title:string; items:{ role:string; parent:number|null; text:string; reason?:string }[] }[]
}
export interface ImportProgress extends ImportReport { processed:number; total:number; batch:string; done:boolean }
export const exportOptions = z.strictObject({ projectId:uid, chats:z.array(uid).min(1).max(10000),
  materials:z.boolean(),memory:z.boolean() })
export type ExportOptions = z.infer<typeof exportOptions>
export type ExportPreview = { stamp:string; conversations:number; messages:number; materials:number;
  memories:number; bytes:number; excluded:number; digest:string }
export type Unsupported = { id:string; reason:string; text:string; role:string; at:number }
