import { check } from '../../core/errors'
import type { Call,ToolRound } from '../../core/toolLoop'
import { toolName,type Data } from '../../core/tools'

function object(row:unknown):row is Data { return !!row && typeof row==='object' && !Array.isArray(row) }
const planNamespace='chatlas'
const validId=(value:unknown):value is string=>typeof value==='string' && /^[\w.-]{1,160}$/.test(value)

// Preserve provider call identity across deltas. A completed response must
// confirm every argument byte and every advertised call exactly once.
export class ResponseCalls {
  private readonly items=new Map<number,{ id:string;call:Call;done:boolean;complete?:string }>()
  private readonly replay=new Map<number,Data>()
  constructor(private readonly token:string,private readonly plan:boolean) {}
  add(event:Data) {
    const index=event.output_index
    const item=event.item
    if (event.type==='response.output_item.added' || event.type==='response.output_item.done') {
      if (!object(item)) return
      if (event.type==='response.output_item.done' && typeof index==='number') this.replay.set(index,item)
      if (item.type!=='function_call') return
      this.item(index,item,event.type==='response.output_item.done')
    } else if (event.type==='response.function_call_arguments.delta' || event.type==='response.function_call_arguments.done') {
      check(typeof index==='number','cloudStream')
      const row=this.items.get(index)
      check(row && !row.done && row.id===event.item_id && row.complete===undefined,'cloudStream')
      if (event.type==='response.function_call_arguments.delta') {
        check(typeof event.delta==='string' && (row.call.arguments+=event.delta).length<=16384,'cloudStream')
      } else {
        check(typeof event.arguments==='string' && (!row.call.arguments || row.call.arguments===event.arguments),'cloudStream')
        row.complete=event.arguments
      }
    }
  }
  private item(index:unknown,item:Data,done:boolean,terminal=false) {
    const { id,call_id,name,arguments:args }=item
    check(this.plan ? item.namespace===planNamespace : item.namespace==null,'cloudStream')
    check(typeof index==='number' && Number.isSafeInteger(index) && index>=0 && validId(id) && validId(call_id) &&
      typeof name==='string' && toolName.safeParse(name).success && typeof args==='string' && args.length<=16384 &&
      !args.includes(this.token) && !name.includes(this.token) && !call_id.includes(this.token),'cloudStream')
    const prior=this.items.get(index)
    if (prior) check(done && (!prior.done || terminal) && prior.id===id && prior.call.id===call_id &&
      prior.call.name===name && (!prior.call.arguments || prior.call.arguments===args) &&
      (prior.complete===undefined || prior.complete===args),'cloudStream')
    else check(this.items.size<8 && ![...this.items.values()].some(r=>r.call.id===call_id || r.id===id),'cloudStream')
    this.items.set(index,{ id,call:{ id:call_id,name,arguments:args },done })
  }
  finish(output:unknown,hosted:(type:unknown)=>boolean=()=>false) {
    const final=Array.isArray(output) && output.length ? output : [...this.replay].sort(([a],[b])=>a-b).map(([,item])=>item)
    let count=0
    const continuation:Data[]=[]
    for (const [index,item] of final.entries()) {
      check(object(item),'cloudStream')
      if (item.type==='function_call') {
        if (Array.isArray(output) && output.length) this.item(index,item,true,true)
        count++
      } else if (item.type==='reasoning') {
        if (typeof item.encrypted_content==='string') {
          check(item.encrypted_content.length<=262144 && !item.encrypted_content.includes(this.token),'cloudStream')
          continuation.push({ type:'reasoning',encrypted_content:item.encrypted_content,summary:[] })
        }
      } else check(item.type==='message'||hosted(item.type),'tool')
    }
    check(count===this.items.size && [...this.items.values()].every(r=>r.done),'cloudStream')
    const calls=[...this.items].sort(([a],[b])=>a-b).map(([,item])=>item.call)
    return { calls,continuation }
  }
}

export function responseFunctions(round:ToolRound,plan:boolean) {
  const functions=round.tools.map(t=>({ type:'function',name:t.name,description:t.description,parameters:t.inputSchema,strict:false }))
  const scope=plan ? { namespace:planNamespace } : {}
  return {
    tools:plan && functions.length ? [{ type:'namespace',name:planNamespace,description:'Approved Chatlas tools.',tools:functions }] : functions,
    history:round.history.flatMap(step=>[
      ...(step.continuation ?? []),...(step.text ? [{ role:'assistant',content:step.text }] : []),
      ...step.calls.map(c=>({ type:'function_call',...scope,call_id:c.id,name:c.name,arguments:c.arguments })),
      ...step.calls.map((c,i)=>({ type:'function_call_output',...scope,...(plan && { name:c.name }),call_id:c.id,output:step.outputs[i] }))
    ])
  }
}
export function ollamaFunctions(round:ToolRound) {
  return {
    tools:round.tools.map(t=>({ type:'function',function:{ name:t.name,description:t.description,parameters:t.inputSchema } })),
    history:round.history.flatMap(step=>[
      { role:'assistant',content:step.text,tool_calls:step.calls.map(c=>({ function:{ name:c.name,arguments:JSON.parse(c.arguments) } })) },
      ...step.calls.map((c,i)=>({ role:'tool',tool_name:c.name,content:step.outputs[i] }))
    ])
  }
}
export function localCalls(calls:Call[],raw:unknown[]) {
  for (const row of raw) {
    check(object(row) && object(row.function) && typeof row.function.name==='string' &&
      toolName.safeParse(row.function.name).success && object(row.function.arguments) && calls.length<8,'tool')
    check(row.id===undefined || validId(row.id) && !calls.some(c=>c.id===row.id),'tool')
    const args=JSON.stringify(row.function.arguments)
    check(Buffer.byteLength(args)<=16384,'toolSchema')
    calls.push({ name:row.function.name,arguments:args,...(validId(row.id) && { id:row.id }) })
  }
}


// LM Studio and Studio's client-handled path both speak Chat Completions.
// A native server execution never passes through this accumulator.
export function chatFunctions(round:ToolRound){
  return {
    tools:round.tools.map(t=>({type:'function',function:{name:t.name,description:t.description,parameters:t.inputSchema}})),
    history:round.history.flatMap(step=>[
      {role:'assistant',content:step.text||null,tool_calls:step.calls.map(c=>{
        check(c.id && validId(c.id),'toolSchema')
        return {id:c.id,type:'function',function:{name:c.name,arguments:c.arguments}}
      })},
      ...step.calls.map((call,index)=>({role:'tool',tool_call_id:call.id,content:step.outputs[index]}))
    ])
  }
}
export class ChatCalls {
  private readonly calls=new Map<number,Call>()
  constructor(private readonly round:ToolRound){}
  add(raw:unknown){
    check(Array.isArray(raw) && raw.length<=8,'toolSchema')
    for(const item of raw){
      check(object(item) && object(item.function) && (item.type==null||item.type==='function'),'toolSchema')
      const {index,id}=item
      check(typeof index==='number' && Number.isInteger(index) && index>=0 && index<8,'toolSchema')
      const current=this.calls.get(index) ?? {name:'',arguments:''}
      if(id!=null && id!==''){
        check(validId(id) && (!current.id || current.id===id) &&
          ![...this.calls].some(([i,c])=>i!==index && c.id===id),'toolSchema')
        current.id=id
      }
      const {name,arguments:delta}=item.function
      if(name!=null){
        check(typeof name==='string' && (current.name+=name).length<=64,'toolSchema')
      }
      if(delta!=null)check(typeof delta==='string' && (current.arguments+=delta).length<=16384,'toolSchema')
      this.calls.set(index,current)
    }
  }
  finish(reason:string){
    if(reason!=='tool_calls'){
      check(!this.calls.size || reason==='length','toolSchema')
      return
    }
    check(this.calls.size,'toolSchema')
    return Array.from({length:this.calls.size},(_,index)=>{
      const call=this.calls.get(index)
      check(call && validId(call.id) && this.round.tools.some(t=>t.name===call.name) &&
        Buffer.byteLength(call.arguments)<=16384,'toolSchema')
      let args:unknown
      try{args=JSON.parse(call.arguments)}catch{check(false,'toolSchema')}
      check(object(args),'toolSchema')
      return call
    })
  }
}
