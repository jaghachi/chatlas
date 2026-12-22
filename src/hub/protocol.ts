import { z } from 'zod'
import type { Change,ExecutionHost,Requests } from '../core/contracts'
import { editorMethods } from '../main/operations'

export const hubMethods=[...editorMethods,'execution','toolState'] as const
export type HubMethod=typeof hubMethods[number]
const target={ version:z.literal(1),workspace:z.uuid(),generation:z.int().positive() }
const auth={ ...target,revision:z.int().positive(),session:z.uuid() }
const index=z.int().nonnegative()
export const command=z.discriminatedUnion('op',[
  z.strictObject({ ...target,op:z.literal('attach') }),
  z.strictObject({ ...auth,op:z.literal('events'),after:index }),
  z.strictObject({ ...auth,op:z.literal('command'),method:z.enum(hubMethods),operation:z.uuid(),input:z.unknown().optional() })
])
export type Command=z.infer<typeof command>
export type Invoke=Extract<Command,{ op:'command' }>
export type Session=Omit<Extract<Command,{ op:'events' }>,'op'|'after'>
export type Welcome={ session:Session;cursor:number;host:ExecutionHost }
export type Event={ seq:number;kind:'change';change:Change }|{ seq:number;kind:'discussion';chat:string }|
  { seq:number;kind:'tools' }|{ seq:number;kind:'activity';status:string }
export type Events={ events:Event[];cursor:number;gap:boolean }
export type HubResult<K extends HubMethod>=Requests[K]['output']
