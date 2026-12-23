import { isLocal,type Route } from '../../core/contracts'
import type { ToolPlan,Call } from '../../core/toolLoop'
import { randomUUID } from 'node:crypto'
import type { z } from 'zod'
import { check,Fault } from '../../core/errors'
import { invocation,toolAdmin,toolCard,toolQuery,type Approval,type Audit,type BridgeInput,type Caller,type Invocation,
  type Outcome,type Status,type ToolAdmin,type ToolQuery,type ToolState } from '../../core/tools'
import type { SQLiteStore } from '../storage'
import { Registry,type Decision } from './registry'
import { digest,normalized,validateArgs } from './target'

interface RecordRow extends Audit {
  operation:string; context:string; hash:string; grantId:string; stamp:string; effect:'read'|'write'; approval?:string
}
type Pending = { info:Approval; finish:(allow:boolean)=>void }
const safe = (r:RecordRow):Audit => ({ id:r.id,subject:r.subject,projectId:r.projectId,attempt:r.attempt ?? undefined,
  chat:r.chat ?? undefined,name:r.name,revision:r.revision,destination:r.destination,resource:r.resource,
  decision:r.decision,status:r.status,start:r.start,end:r.end ?? undefined })

export class ToolGateway extends Registry {
  private readonly pending=new Map<string,Pending>()
  private readonly authorized=new Map<string,number>()
  private readonly active=new Map<string,AbortController>()
  private expired?:NodeJS.Timeout
  private closed=false
  private readonly observers=new Set<()=>void>()
  health() {
    return { pending:this.pending.size,active:this.active.size,subscriptions:this.observers.size }
  }
  observe(listener:()=>void) {
    this.observers.add(listener)
    return ()=>{ this.observers.delete(listener) }
  }
  private notify() {
    this.changed()
    for (const listener of this.observers) listener()
  }
  constructor(store:SQLiteStore,private readonly changed:()=>void=()=>{},readonly approvalMs=60000) {
    super(store)
    this.db.prepare(`UPDATE invocations SET status=CASE WHEN status='running' AND effect='write' THEN 'unknown'
      WHEN status='running' THEN 'failed' ELSE 'denied' END, decision='Interrupted',end=?
      WHERE status IN ('pending','running')`).run(Date.now())
    this.revalidate()
  }
  model(chat:string,route:Route,allowed?:readonly string[],debate=false):ToolPlan|undefined {
    const { projectId }=this.owner(chat)
    if (!this.policy(projectId)?.enabled) return
    const caller:Caller={ mode:debate?'debate':allowed?'agent':'model',allowed,subject:'model',projectId,chat,tools:true,remote:!isLocal(route.profile),
      destination:route.profile.label+' · '+route.model+' · '+route.profile.destination }
    const tools:ToolPlan['tools']=[]
    const stamps:string[]=[]
    for (const { name,description,inputSchema,family } of this.bindings()) {
      // Service mappings are exposed only through the desktop resolver.
      if(family)continue
      try {
        const { stamp }=this.access(caller,name)
        stamps.push(stamp)
        tools.push({ name,description,inputSchema })
      } catch { /* Not granted to this model run. */ }
    }
    if (tools.length) return { caller:{ ...caller,allowed:tools.map(t=>t.name) },tools,stamps }
  }
  verify(plan:ToolPlan) {
    for (const [i,tool] of plan.tools.entries()) check(this.access(plan.caller,tool.name).stamp===plan.stamps[i],'toolAccess')
  }
  step(id:string,attempt:string,index:number,calls:Call[]) {
    this.db.prepare('INSERT INTO tool_steps VALUES(?,?,?,?)').run(id,attempt,index,JSON.stringify(
      calls.map((c,i)=>({ id:c.id ?? i,operation:id+'-'+i,name:c.name }))))
  }
  private row(id:string) {
    const row=this.db.prepare('SELECT * FROM invocations WHERE id=?').get(id) as unknown as RecordRow
    check(row,'toolAccess')
    return row
  }
  private current(row:RecordRow) {
    const { caller,snapshot }=JSON.parse(row.context) as { caller:Caller;snapshot?:string }
    const access=this.access(caller,row.name)
    check(access.stamp===row.stamp && access.grant.id===row.grantId,'toolAccess')
    if (snapshot) this.read(access,{ snapshot })
    return access
  }
  private result(row:RecordRow):Outcome {
    this.current(row)
    const text=this.db.prepare('SELECT text FROM tool_results WHERE id=? AND expires>?').get(row.id,Date.now())?.text
    return { id:row.id,status:row.status,text:typeof text==='string' ? text : undefined }
  }
  revalidate() {
    this.servers.revalidate()
    clearTimeout(this.expired)
    const ids:string[]=[]
    let expiry=Infinity
    for (const r of this.db.prepare('SELECT i.*,r.expires FROM invocations i JOIN tool_results r USING(id)').all()) {
      try {
        this.current(r as unknown as RecordRow)
        check(Number(r.expires)>Date.now(),'toolAccess')
        expiry=Math.min(expiry,Number(r.expires))
      } catch { ids.push(String(r.id)) }
    }
    for (const [id,controller] of this.active) {
      try { this.current(this.row(id)) } catch { controller.abort() }
    }
    if (ids.length) { this.store.atomic(()=>this.redact(ids)); this.notify() }
    if (Number.isFinite(expiry)) this.expired=setTimeout(()=>{ this.revalidate(); this.notify() },
      Math.max(1,Math.min(2147483646,expiry-Date.now()))).unref()
  }
  async admin(input:ToolAdmin) {
    check(toolAdmin.safeParse(input).success && !this.closed,'toolAccess')
    if (input.op==='approve') {
      const approval=this.pending.get(input.id)
      check(approval && approval.info.stamp===input.stamp && approval.info.expires>Date.now(),'toolAccess')
      approval.finish(input.allow)
    } else if (input.op==='reconcile') {
      check(this.db.prepare("UPDATE invocations SET status=?,decision='Owner reconciled',end=? WHERE id=? AND status='unknown'")
        .run(input.outcome,Date.now(),input.id).changes,'toolAccess')
    } else {
      const rows=await this.change(input)
      this.revalidate()
      this.notify()
      return rows
    }
    this.notify()
    return []
  }
  state(query:ToolQuery):ToolState {
    check(toolQuery.safeParse(query).success,'toolAccess')
    const { projectId,conversationId,attempt,filter='',offset=0 }=query
    const rows=this.db.prepare(`SELECT * FROM invocations WHERE projectId=? AND (? IS NULL OR chat=?) AND
      (? IS NULL OR attempt=?) AND instr(lower(name||' '||decision||' '||status||' '||subject||' '||destination),lower(?))>0
      ORDER BY start DESC,rowid DESC LIMIT 80 OFFSET ?`).all(projectId,conversationId ?? null,conversationId ?? null,
      attempt ?? null,attempt ?? null,filter,offset) as unknown as RecordRow[]
    const same=(r:{ projectId:string })=>r.projectId===projectId
    return { enabled:!!this.policy(projectId)?.enabled,clients:this.rows('client').filter(same),
      connectors:this.rows('connector'),bindings:this.bindings(),grants:this.rows('grant').filter(same),
      shares:this.rows('share').filter(same),approvals:[...this.pending.values()].map(p=>p.info).filter(same),
      audit:rows.map(r=>{
        const info=safe(r)
        if (conversationId && r.status==='success') {
          try { return { ...info,text:this.result(r).text } } catch { /* Redacted */ }
        }
        return info
      }) }
  }
  card(input:z.infer<typeof toolCard>) {
    check(toolCard.safeParse(input).success)
    const { id,conversationId,expected,box }=input
    const row=this.row(id)
    const { text }=this.result(row)
    check(row.chat===conversationId && row.status==='success' && text,'toolAccess')
    return this.store.graph.insert(conversationId,expected,{ kind:'tool',title:'Tool · '+row.name,body:text,sources:[],
      digest:digest(text) },box,undefined,cardId=>this.db.prepare('INSERT INTO tool_cards VALUES (?,?,?)').run(cardId,conversationId,id))
  }
  private log(row:RecordRow) {
    if (!row.chat) return
    const target=row.attempt && this.db.prepare('SELECT answerId FROM attempts WHERE attemptId=?').get(row.attempt)?.answerId
    if (this.db.prepare('SELECT 1 FROM conversations WHERE id=?').get(row.chat))
      this.store.graph.activity(row.chat,'Tool · '+row.status,target ? [String(target),row.id] : [row.id],'Tools')
  }
  private record(caller:Caller,input:Invocation,hash:string,decision?:Decision) {
    const id=randomUUID()
    const start=Date.now()
    const ctx=decision ? { caller,snapshot:decision.binding.name==='chatlas_read_branch' ? input.args.snapshot : undefined } : {}
    const b=decision?.binding
    this.db.prepare(`INSERT INTO invocations
      (id,subject,projectId,operation,context,hash,grantId,stamp,attempt,chat,name,revision,destination,resource,effect,decision,status,start,end)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id,caller.subject,caller.projectId,input.operation,JSON.stringify(ctx),hash,
      decision?.grant.id ?? '',decision?.stamp ?? '',caller.attempt ?? null,caller.chat ?? null,b?.name ?? 'Unavailable tool',b?.revision ?? 0,
      decision ? (decision.connector?.name ?? 'Chatlas') + (caller.destination ? ' → '+caller.destination : '') : 'Withheld',
      b?.resource ?? 'Withheld',b?.effect ?? 'read',decision ? 'Checking':'Access denied',decision ? 'pending':'denied',start,decision ? null:start)
    const row=this.row(id)
    this.log(row)
    return row
  }
  private approve(row:RecordRow,input:Invocation,signal:AbortSignal,reason:string,output?:string) {
    const { grant,client }=this.current(row)
    const expires=Math.min(Date.now()+this.approvalMs,grant.expires,client?.expires ?? Infinity)
    const stamp=randomUUID()
    const info:Approval={ ...safe(row),operation:row.operation,expires,stamp,reason,args:normalized(input.args),output }
    return new Promise<string|undefined>(resolve=>{
      const deny=()=>finish(false)
      const finish=(allow:boolean)=>{
        this.pending.delete(row.id)
        clearTimeout(timer)
        signal.removeEventListener('abort',deny)
        if (allow && !signal.aborted && Date.now()<expires) {
          this.authorized.set(row.id,expires)
          resolve(stamp)
        } else resolve(undefined)
      }
      const timer=setTimeout(deny,Math.max(1,expires-Date.now()))
      this.pending.set(row.id,{ info,finish })
      signal.addEventListener('abort',deny,{ once:true })
      if (signal.aborted) deny()
      this.notify()
    })
  }
  private finish(row:RecordRow,status:Status,decision:string,text?:string):Outcome {
    if (this.closed) return { id:row.id,status:'denied' }
    this.store.atomic(db=>{
      if (text!==undefined) {
        const { grant,client,binding }=this.current(row)
        if(binding.family!=='browser')db.prepare('INSERT INTO tool_results VALUES (?,?,?)').run(row.id,text,Math.min(grant.expires,client?.expires ?? Infinity))
      }
      db.prepare('UPDATE invocations SET status=?,decision=?,end=? WHERE id=?').run(status,decision,Date.now(),row.id)
      this.log({ ...row,status })
    })
    this.notify()
    return { id:row.id,status,text }
  }

  async invoke(caller:Caller,request:Invocation,outer?:AbortSignal,guard?:()=>void,
      browser?:import('./target').BrowserConnection):Promise<Outcome> {
    check(!this.closed && invocation.safeParse(request).success,'toolAccess')
    const input=structuredClone(request)
    const hash=digest([input,caller.projectId,caller.attempt,caller.chat])
    const previous=this.db.prepare('SELECT * FROM invocations WHERE subject=? AND operation=?')
      .get(caller.subject,input.operation) as unknown as RecordRow|undefined
    let access:Decision
    try {
      access=this.access(caller,input.name)
      check(!!browser===(access.binding.family==='browser'),'toolAccess')
      validateArgs(access.binding,input.args)
    } catch {
      if (!previous) { this.record(caller,input,hash); this.notify() }
      throw new Fault('toolAccess')
    }
    if (previous) {
      check(previous.hash===hash,'conflict')
      check(previous.stamp===access.stamp,'toolAccess')
      if (access.connector && previous.status==='success') {
        const tools=await this.inspect(access.connector.id)
        check(tools.some(t=>t.digest===access.binding.digest),'toolAccess')
      }
      return this.result(previous)
    }
    const row=this.record(caller,input,hash,access)
    this.notify()
    const controller=new AbortController()
    this.active.set(row.id,controller)
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(200000),...(outer ? [outer] : [])])
    const { connector,binding }=access
    const write=binding.effect==='write'
    let dispatched=false
    try {
      const approval=write ? await this.approve(row,input,signal,'Approve one external change') : undefined
      if (write && !approval || signal.aborted) return this.finish(row,'denied','Not approved')
      const begin=()=>{
        // Approval lives only in this request. The durable transition wins
        // once, before entering code which could produce an external effect.
        this.store.atomic(db=>{
          this.current(row)
          guard?.()
          check((!write || (this.authorized.get(row.id) ?? 0)>Date.now()) && !signal.aborted && row.hash===digest([input,caller.projectId,caller.attempt,caller.chat]) &&
            db.prepare("UPDATE invocations SET status='running',decision=?,approval=? WHERE id=? AND status='pending' AND approval IS NULL")
              .run(write ? 'Approved once':'Permitted',approval ?? null,row.id).changes,'toolAccess')
          this.log({ ...row,status:'running' })
        })
        this.authorized.delete(row.id)
        dispatched=true
        this.notify()
      }
      const output=connector ?
        await this.servers.use(connector,signal,async session=>{
          if (!session.tools.some(t=>t.name===binding.original && t.digest===binding.digest)) {
            this.disable('binding',binding.name)
            throw new Fault('toolSchema')
          }
          begin()
          return session.dispatch(binding,input.args,row.id)
        },browser) : (()=>{ begin(); return this.read(access,input.args) })()
      this.current(row)
      guard?.()
      check(!signal.aborted,'toolAccess')
      if (caller.remote && !await this.approve(row,input,signal,'Send this result to the selected cloud model',output))
        return this.finish(row,write ? 'success':'denied','Disclosure denied')
      guard?.()
      check(!signal.aborted,'toolAccess')
      return this.finish(row,'success',write ? 'Approved once':'Permitted',output)
    } catch (error) {
      if (!this.closed && connector && error instanceof Fault && error.issue==='toolChanged') this.disable('connector',connector.id)
      if (dispatched && write) return this.finish(row,'unknown','Outcome unknown · reconcile before retry')
      const denied=signal.aborted || error instanceof Fault && ['toolAccess','restricted'].includes(error.issue)
      const outcome=this.finish(row,denied ? 'denied':'failed',denied ? 'Access changed or cancelled':'Tool unavailable or invalid')
      if(!denied && !dispatched && !write && error instanceof Fault && error.issue==='toolTarget')outcome.unavailable=true
      return outcome
    } finally {
      this.authorized.delete(row.id)
      this.active.delete(row.id)
      if (!this.closed) this.revalidate()
    }
  }
  async bridge(key:string,request:BridgeInput,signal:AbortSignal) {
    const caller=this.paired(key)
    if (request.op==='list') {
      return (await this.list(caller,signal)).map(tool=>{
        if (this.access(caller,tool.name).binding.effect!=='write') return tool
        const schema=tool.inputSchema
        return { ...tool,inputSchema:{ ...schema,properties:{ ...(schema.properties as object),
          chatlas_operation_id:{ type:'string',maxLength:100,description:'Unique operation ID. Reuse this value only for an identical retry.' } },
          required:[...(schema.required as string[]),'chatlas_operation_id'] } }
      })
    }
    const { name,args,operation }=request
    if (!operation && this.bindings().some(b=>b.name===name && b.effect==='write')) throw new Fault('toolAccess')
    return this.invoke(caller,{ name,args,operation:operation ?? randomUUID() },signal)
  }
  close() {
    this.closed=true
    clearTimeout(this.expired)
    for (const controller of this.active.values()) controller.abort()
    this.servers.close()
  }
}
