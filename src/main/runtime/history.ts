import type { ContextInput } from '../../core/contracts'
import { runtimeText,type RuntimeBinding,type RuntimePlan,type RuntimePreview } from '../../core/runtime'
import { check } from '../../core/errors'
import { object } from '../guards'
import { digest } from './policy'
import type { Stdio } from './stdio'

type Exchange={id:string;sent:string;answer:string;items:string[]}
// Plan text can complete before a surrounding agent message. Always project
// completed proposals after the public reply, in the same order on replay.
export function planSuffix(body:string,plans:readonly string[]){
  return plans.length?(body?'\n\n':'')+plans.join('\n\n'):''
}
// App Server rebuilds item ids and durations from the rollout on resume.
// Retain digests of the semantic content only, including every tool result.
export function itemStamp(item:Record<string,unknown>) {
  if(item.type==='agentMessage' && !item.memoryCitation && item.phase!=='commentary')return undefined
  const {id:_id,durationMs:_duration,processId:_process,...content}=item
  return digest(content)
}
async function completeTurns(io:Stdio,id:string,initial:unknown[],expected:Exchange[]){
  if(initial.length===expected.length && initial.every(t=>object(t)&&t.itemsView==='full'))return initial
  check(initial.length<=expected.length && initial.every(t=>object(t)&&expected.some(e=>e.id===t.id)),'runtimeProtocol')
  const turns:unknown[]=[],seen=new Set<string>()
  let cursor:string|undefined
  for(;;){
    const page=await io.call('thread/turns/list',{threadId:id,sortDirection:'asc',itemsView:'full',limit:50,...(cursor && {cursor})})
    check(Array.isArray(page.data) && page.data.length<=50 && turns.length+page.data.length<=expected.length,'runtimeProtocol')
    turns.push(...page.data)
    if(page.nextCursor==null)break
    check(page.data.length && typeof page.nextCursor==='string' && page.nextCursor.length<=4096 &&
      !seen.has(page.nextCursor),'runtimeProtocol')
    seen.add(page.nextCursor)
    cursor=page.nextCursor
  }
  return turns
}
type Retained={thread:string;grant:string;plan?:true;prefix:string[];turns:Exchange[]}
function stamp(m:ContextInput) {
  return digest([m.id,m.role,m.content,m.source,m.draftSource,m.pinned,m.summaryOf,m.evidence])
}

// Authorization is an exact prefix check, not a "same conversation" test.
// No ledger survives logout, account/project changes, process loss or restart.
export class History {
  private readonly rows=new Map<string,Retained>()
  private readonly tips=new Map<string,string>()

  clear(){this.rows.clear();this.tips.clear()}
  plan({request:r,messages,grant}:RuntimePlan,workspace:string,policy:string):RuntimePreview {
    const row=r.targetId && r.action==='continue' ? this.rows.get(r.targetId):undefined
    const matched=row && row.grant===grant && row.plan===r.runtime?.plan && messages.length>row.prefix.length &&
      row.prefix.every((key,i)=>key===stamp(messages[i]!)) ? row:undefined
    const retained=matched?.prefix.length ?? 0
    return {workspace,policy,...(r.runtime?.plan && {plan:true}),
      mode:matched ? (this.tips.get(matched.thread)===r.targetId?'resume':'fork'):'fresh',
      ...(matched && {threadId:matched.thread,lastTurnId:matched.turns.at(-1)!.id}),
      retained,supplied:runtimeText(messages.slice(retained))}
  }

  async verify(plan:RuntimePlan,preview:RuntimePreview,thread:Record<string,unknown>,io:Stdio):Promise<Exchange[]> {
    let turns=thread.turns
    check(Array.isArray(turns),'runtimeProtocol')
    if(preview.mode==='fresh'){
      check(turns.length===0 && !thread.forkedFromId && !thread.parentThreadId,'runtimeProtocol')
      return []
    }
    const row=this.rows.get(plan.request.targetId!)
    check(row && row.plan===preview.plan && row.thread===preview.threadId && typeof thread.id==='string','runtimeProtocol')
    if(preview.mode==='resume')check(thread.id===row.thread,'runtimeProtocol')
    else check(thread.id!==row.thread && thread.forkedFromId===row.thread,'runtimeProtocol')
    turns=await completeTurns(io,thread.id,turns,row.turns)
    check(Array.isArray(turns) && row.turns.length===turns.length,'runtimeProtocol')
    // Verify what the server actually retained, including contents. Never use
    // a paginated, compressed or partial history as authorization for a turn.
    for(const [i,saved] of row.turns.entries()) {
      const turn=turns[i]
      check(object(turn) && turn.id===saved.id && turn.status==='completed' && turn.error===null &&
        turn.itemsView==='full' && Array.isArray(turn.items),'runtimeProtocol')
      const items=turn.items.filter(item=>!object(item) || item.type!=='reasoning')
      const first=items.shift()
      check(object(first) && first.type==='userMessage' && Array.isArray(first.content) && first.content.length===1 &&
        first.content[0]?.type==='text' && typeof first.content[0].text==='string' &&
        Array.isArray(first.content[0].text_elements) && !first.content[0].text_elements.length &&
        digest(first.content[0].text)===saved.sent,'runtimeProtocol')
      const stamps:string[]=[],answers:string[]=[],plans:string[]=[]
      for(const item of items){
        check(object(item),'runtimeProtocol')
        const key=itemStamp(item)
        if(key)stamps.push(key)
        if(item.type==='agentMessage' && item.phase!=='commentary'){
          check(typeof item.text==='string','runtimeProtocol')
          answers.push(item.text)
        }else if(item.type==='plan' && preview.plan){
          check(typeof item.text==='string','runtimeProtocol')
          plans.push(item.text)
        }
      }
      const body=answers.join('')
      check(digest(stamps)===digest(saved.items) && digest(body+planSuffix(body,plans))===saved.answer,'runtimeProtocol')
    }
    return row.turns
  }
  remember(input:RuntimePlan,preview:RuntimePreview,binding:RuntimeBinding,prior:Exchange[],text:string,items:string[]) {
    const prefix=input.messages.map((m,i)=>stamp(i===input.messages.length-1?{...m,id:binding.promptId}:m))
    prefix.push(stamp({id:binding.answerId,role:'assistant',content:text}))
    const turns=[...prior,{id:binding.turnId,sent:digest(preview.supplied),answer:digest(text),items}]
    this.rows.set(binding.answerId,{thread:binding.threadId,grant:input.grant,plan:preview.plan,prefix,turns})
    this.tips.set(binding.threadId,binding.answerId)
    if(this.rows.size>128)this.rows.delete(this.rows.keys().next().value!)
    if(this.tips.size>128)this.tips.delete(this.tips.keys().next().value!)
  }
}
