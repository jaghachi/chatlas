import type { ContextInput } from '../../core/contracts'
import { runtimeText,type RuntimeBinding,type RuntimePlan,type RuntimePreview } from '../../core/runtime'
import { check } from '../../core/errors'
import { object } from '../guards'
import { digest } from './catalog'

type Exchange={id:string;sent:string;answer:string}
type Retained={thread:string;grant:string;prefix:string[];turns:Exchange[]}
function stamp(m:ContextInput) {
  return digest([m.id,m.role,m.content,m.source,m.draftSource,m.pinned,m.summaryOf,m.evidence])
}

// Authorization is an exact prefix check, not a "same conversation" test.
// No ledger survives logout, account/project changes, process loss or restart.
export class History {
  private readonly rows=new Map<string,Retained>()
  private readonly tips=new Map<string,string>()

  clear(){this.rows.clear();this.tips.clear()}
  plan({request:r,messages,grant}:RuntimePlan,workspace:string):RuntimePreview {
    const row=r.targetId && r.action==='continue' ? this.rows.get(r.targetId):undefined
    const matched=row && row.grant===grant && messages.length>row.prefix.length &&
      row.prefix.every((key,i)=>key===stamp(messages[i]!)) ? row:undefined
    const retained=matched?.prefix.length ?? 0
    return {workspace,policy:'Project read-only · Review additional file access · Shell, edits, external tools and tool network disabled',
      mode:matched ? (this.tips.get(matched.thread)===r.targetId?'resume':'fork'):'fresh',
      ...(matched && {threadId:matched.thread,lastTurnId:matched.turns.at(-1)!.id}),
      retained,supplied:runtimeText(messages.slice(retained))}
  }

  verify(plan:RuntimePlan,preview:RuntimePreview,thread:Record<string,unknown>):Exchange[] {
    const turns=thread.turns
    check(Array.isArray(turns),'runtimeProtocol')
    if(preview.mode==='fresh'){
      check(turns.length===0 && !thread.forkedFromId && !thread.parentThreadId,'runtimeProtocol')
      return []
    }
    const row=this.rows.get(plan.request.targetId!)
    check(row && row.thread===preview.threadId && row.turns.length===turns.length,'runtimeProtocol')
    if(preview.mode==='resume')check(thread.id===row.thread,'runtimeProtocol')
    else check(thread.id!==row.thread && thread.forkedFromId===row.thread,'runtimeProtocol')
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
      check(items.length && items.every(item=>object(item) && item.type==='agentMessage' && item.memoryCitation==null && typeof item.text==='string') &&
        digest(items.map(item=>item.text).join(''))===saved.answer,'runtimeProtocol')
    }
    return row.turns
  }
  remember(input:RuntimePlan,preview:RuntimePreview,binding:RuntimeBinding,prior:Exchange[],text:string) {
    const prefix=input.messages.map((m,i)=>stamp(i===input.messages.length-1?{...m,id:binding.promptId}:m))
    prefix.push(stamp({id:binding.answerId,role:'assistant',content:text}))
    const turns=[...prior,{id:binding.turnId,sent:digest(preview.supplied),answer:digest(text)}]
    this.rows.set(binding.answerId,{thread:binding.threadId,grant:input.grant,prefix,turns})
    this.tips.set(binding.threadId,binding.answerId)
    if(this.rows.size>128)this.rows.delete(this.rows.keys().next().value!)
    if(this.tips.size>128)this.tips.delete(this.tips.keys().next().value!)
  }
}
