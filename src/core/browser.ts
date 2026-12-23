import { z } from 'zod'
import { check } from './errors'
import type { Message } from './contracts'
import { webLink } from './results'

const id=z.string().uuid()
const target={chat:id,anchor:id.nullable()}
const active={...target,session:id}
const tab={...active,tab:id}
const bounds=z.strictObject({x:z.int().min(0).max(16384),y:z.int().min(0).max(16384),
  width:z.int().min(80).max(16384),height:z.int().min(64).max(16384)})
export const profileName=z.string().trim().min(1).max(48).refine(value=>value.isWellFormed() &&
  !/[\p{C}:/\\]|sk-|Bearer |password|token=/iu.test(value))
export const browserAction=z.discriminatedUnion('op',[
  z.strictObject({...target,op:z.literal('status')}),
  z.strictObject({...active,op:z.literal('show'),tab:id.optional(),bounds:bounds.nullable()}),
  z.strictObject({...active,op:z.literal('control'),action:z.enum(['take','return','stop'])}),
  z.strictObject({...active,op:z.literal('newTab')}),
  z.strictObject({...tab,op:z.literal('tab'),action:z.enum(['select','close','back','forward','reload','stop','capture'])}),
  z.strictObject({...tab,op:z.literal('visit'),url:z.string().max(4096).refine(v=>!!webLink(v))}),
  z.strictObject({...active,op:z.literal('create'),name:profileName}),
  z.strictObject({...active,op:z.literal('profile'),id:id.nullable()}),
  z.strictObject({...active,op:z.literal('erase'),id,remove:z.boolean(),confirmed:z.literal(true)})
])
export type BrowserAction=z.infer<typeof browserAction>
export type Target={chat:string;anchor:string|null}
export type BrowserControl='manual'|'agent'|'stopped'
export type BrowserEvent={chat:string;anchor:string|null;focus?:boolean}
export type BrowserProfile={id:string;name:string}
export interface BrowserState extends Target {
  session:string
  profiles:BrowserProfile[]
  profile?:string
  selected?:string
  tabs:{id:string;title:string;origin:string;loading:boolean;back:boolean;forward:boolean}[]
  mode:BrowserControl
  active:boolean
  notice?:string
  captured?:string
  service:string
}
export const browserInput=z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('open'),url:z.string().max(4096).refine(v=>!!webLink(v))}),
  z.strictObject({action:z.literal('read')}),
  z.strictObject({action:z.literal('scroll'),direction:z.enum(['up','down'])}),
  z.strictObject({action:z.literal('click'),element:z.int().min(1).max(100)}),
  z.strictObject({action:z.literal('fill'),element:z.int().min(1).max(100),text:z.string().min(1).max(2048)
    .refine(s=>s.isWellFormed() && !/[\p{C}]/u.test(s))}),
  z.strictObject({action:z.literal('screenshot')})
])
export type BrowserInput=z.infer<typeof browserInput>

// The first reply continues its parent's session. Every other reply starts
// a separate branch, irrespective of visual moves, joins, pins and summaries.
export function branchAnchor(rows:Pick<Message,'id'|'parentId'|'ordinal'>[],target:string|null){
  if(!target)return null
  const nodes=new Map(rows.map(r=>[r.id,r]))
  const first=new Map<string,{id:string;ordinal:number}>()
  for(const row of rows){
    if(!row.parentId)continue
    const previous=first.get(row.parentId)
    if(!previous || previous.ordinal>row.ordinal)first.set(row.parentId,row)
  }
  let current=nodes.get(target),remaining=nodes.size
  while(current && remaining-->0){
    if(!current.parentId || first.get(current.parentId)?.id!==current.id)return current.id
    current=nodes.get(current.parentId)
  }
  check(false,'history')
}
