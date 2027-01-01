import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { LocalOwner } from '../bridge/local'
import { type Provider } from '../core/connections'
import type { Change,Requests,Result,Snapshot,StartRequest } from '../core/contracts'
import { check,Fault,publicIssue } from '../core/errors'
import { Turns } from '../core/turns'
import { execution } from '../main/approvals'
import { Vault } from '../main/credentials/vault'
import { DebateCoordinator } from '../main/debate'
import { validate } from '../main/ipc/validate'
import { editorOperations } from '../main/operations'
import { Participants } from '../main/participants'
import { services,clientPath } from '../main/services'
import { digest } from '../main/tools/target'
import { Lease } from '../main/workspace'
import { command,type Event,type Events,type Invoke,type Session,type Welcome } from './protocol'

interface Principal { id:string;role:'editor'|'observer';projectId:string|null;revision:number;expires:number }
const writes=new Set(['transfer','projectChat','revise','agentCard','compare','launchDebate','controlDebate','saveDebateExcerpt',
  'saveCard','graph','create','select','saveView','runRefresh','start','generateCard','generateSummaries','reviseSummaries'])
const consumes=new Set(['runRefresh','compare','launchDebate','declineDebate','generateCard','saveCard','generateSummaries','reviewRegeneration','reviseSummaries','start'])
const returnsToken=new Set(['planRefresh','planComparison','reviewDebate','synthesis','preview','generateSummaries','reviewRegeneration','reviseSummaries'])
const graphMethods=new Set(['graph','saveCard','agentCard','saveDebateExcerpt'])
type Published=Event extends infer E ? E extends Event ? Omit<E,'seq'>:never:never

class Feed {
  sequence=0
  private bytes=0
  private invalidated=0
  invalidate(){
    this.invalidated=++this.sequence
    this.events=[]
    this.bytes=0
    this.wake()
  }
  private events:{ item:Event;bytes:number }[]=[]
  private waits=new Set<()=>void>()
  push(body:Published) {
    const item={ ...body,seq:++this.sequence }
    const bytes=Buffer.byteLength(JSON.stringify(item))
    this.events.push({ item,bytes })
    this.bytes+=bytes
    while (this.events.length>96 || (this.events.length>1 && this.bytes>4*1024**2)) this.bytes-=this.events.shift()!.bytes
    this.wake()
  }
  get usage() { return {waiting:this.waits.size,events:this.events.length,bytes:this.bytes} }
  wake(){ for (const done of [...this.waits]) done() }
  async next(after:number,signal:AbortSignal):Promise<Events> {
    if (after===this.sequence && !signal.aborted) await new Promise<void>(resolve=>{
      check(this.waits.size<4,'busy')
      const done=()=>{
        this.waits.delete(done)
        signal.removeEventListener('abort',done)
        clearTimeout(timer)
        resolve()
      }
      const timer=setTimeout(done,8000).unref()
      signal.addEventListener('abort',done,{ once:true })
      this.waits.add(done)
    })
    const gap=after<this.invalidated || after>this.sequence || after+1<(this.events[0]?.item.seq ?? 1)
    return { cursor:this.sequence,gap,events:gap?[]:this.events.filter(e=>e.item.seq>after).map(e=>e.item) }
  }
}
interface Client {
  principal:Principal
  session:Session
  feed:Feed
  approvals:Map<string,{ expires:number;chat?:string }>
  outcomes:Map<string,string>
  editor?:ReturnType<typeof editorOperations>&{ turns:Turns }
  deadline:NodeJS.Timeout
  pending:number
}

export class Hub {
  readonly runtime
  readonly debates
  readonly workspace
  private readonly socket:LocalOwner
  private readonly clients=new Map<string,Client>()
  private closing=false

  constructor(readonly lease:Lease,provider:Provider) {
    const store=lease.open('hub')
    this.workspace=lease.state()!
    // No desktop protection API in this runtime. A missing grant never
    // causes a credential read from an alternative or a plaintext store.
    const locked=()=>{ throw new Fault('hubLocked') }
    const vault=Vault.sessionOnly(join(lease.root,'credentials'))
    this.runtime=services(lease.root,store,provider,vault,locked,()=>{
      for (const c of this.clients.values()) if (c.editor) {
        c.editor.turns.revalidateSources()
        c.feed.push({ kind:'tools' })
      }
    })
    store.onMemoryChange=()=>{
      if(this.closing)return
      this.runtime.gateway.revalidate()
      for(const client of this.clients.values()){
        client.approvals.clear()
        client.editor?.turns.revalidateSources()
        client.feed.invalidate()
      }
    }
    this.debates=new DebateCoordinator(new Participants(store,this.runtime.connections,this.runtime.gateway),chat=>{
      for (const c of this.clients.values()) if (c.editor) c.feed.push({ kind:'discussion',chat })
    })
    this.socket=new LocalOwner(clientPath(lease.root),(key,value,signal)=>this.handle(key,value,signal),12*1024**2)
  }
  private get db(){ return this.runtime.store.library.db }
  async start() {
    await this.socket.start()
    await this.runtime.bridge.sync()
  }
  health() {
    const feeds=[...this.clients.values()].map(client=>client.feed.usage)
    return { waits:feeds.reduce((n,f)=>n+f.waiting,0),events:feeds.reduce((n,f)=>n+f.events,0),
      eventBytes:feeds.reduce((n,f)=>n+f.bytes,0),tools:this.runtime.gateway.health(),
      status:this.closing?'stopping':'ready',mode:'hub',protocol:1,clients:this.clients.size,
      active:Number(this.db.prepare("SELECT count(*) AS n FROM attempts WHERE status IN ('pending','streaming')").get()!.n),
      debates:Number(this.db.prepare("SELECT count(*) AS n FROM debate_runs WHERE state='running'").get()!.n),
      uncertain:Number(this.db.prepare("SELECT count(*) AS n FROM invocations WHERE status='unknown'").get()!.n),
      vault:'desktop unavailable' }
  }
  private authorized(key:string) {
    check(!this.closing,'hubUnavailable')
    const row=this.db.prepare('SELECT id,role,projectId,revision,expires FROM hub_clients WHERE publicKey=? AND enabled=1 AND expires>?')
      .get(key,Date.now()) as unknown as Principal|undefined
    check(row,'restricted')
    return row
  }
  private changes(id:string,change:Change) {
    this.clients.get(id)?.feed.push({ kind:'change',change })
    if (!['pending','streaming'].includes(change.status)) {
      const project=this.db.prepare('SELECT projectId FROM conversations WHERE id=?').get(change.conversationId)?.projectId
      for (const client of this.clients.values()) if (client.principal.role==='observer' && client.principal.projectId===project) {
        client.feed.push({ kind:'activity',status:change.status })
      }
    }
  }
  private attach(key:string,p:Principal):Welcome {
    const { workspace,generation }=this.workspace
    const session:Session={ workspace,generation,version:1,session:randomUUID(),revision:p.revision }
    let client=this.clients.get(p.id)
    if (client && client.principal.revision!==p.revision) { this.drop(p.id);client=undefined }
    if (!client) {
      check(this.clients.size<32,'busy')
      const expire=()=>{
        if (Date.now()>=p.expires) this.drop(p.id)
        else if (client) client.deadline=setTimeout(expire,Math.min(2147483646,p.expires-Date.now())).unref()
      }
      client={ principal:p,session,feed:new Feed(),approvals:new Map(),outcomes:new Map(),pending:0,
        deadline:setTimeout(expire,Math.min(2147483646,p.expires-Date.now())).unref() }
      if (p.role==='editor') {
        const { connections,gateway,store }=this.runtime
        const scoped=store.forClient(p.id)
        const turns=new Turns(scoped,connections,change=>this.changes(p.id,change),gateway)
        const editor=editorOperations(scoped,connections,turns,gateway,this.debates,run=>{
          check(this.authorized(key).revision===p.revision,'restricted')
          this.db.prepare('INSERT INTO debate_owners VALUES(?,?)').run(run,p.id)
        })
        client.editor={ ...editor,turns }
      }
      this.clients.set(p.id,client)
    }
    client.feed.wake()
    client.session=session
    client.approvals.clear()
    client.outcomes.clear()
    const host=execution(this.db,'hub')
    if (!client.editor) delete host.defaults
    return { session,cursor:client.feed.sequence,host }
  }
  private current(key:string,ref:Session) {
    const p=this.authorized(key)
    const c=this.clients.get(p.id)
    check(c && c.session.session===ref.session && p.revision===ref.revision && c.principal.revision===ref.revision,'restricted')
    return c
  }

  async handle(key:string,payload:unknown,signal=new AbortController().signal):Promise<Result<unknown>> {
    try {
      const p=this.authorized(key)
      const parsed=command.safeParse(payload)
      check(parsed.success)
      const q=parsed.data
      check(q.workspace===this.workspace.workspace && q.generation===this.workspace.generation,'changed')
      if (q.op==='attach') return { ok:true,value:this.attach(key,p) }
      const c=this.current(key,q)
      check(c.pending<16,'busy')
      c.pending++
      try {
        const value=q.op==='events' ? await this.events(c,q.after,signal) : await this.execute(c,q)
        check(this.current(key,q)===c,'restricted')
        return { ok:true,value }
      } finally { c.pending-- }
    } catch (error) { return { ok:false,issue:publicIssue(error) } }
  }

  private async events(c:Client,after:number,signal:AbortSignal) {
    const batch=await c.feed.next(after,signal)
    // A client can ask for a cursor from before a revocation. Invalidate
    // the whole batch so the desktop reloads the current redacted snapshot.
    const ids=batch.events.flatMap(e=>e.kind==='change' ? [e.change.answerId] : [])
    if (ids.length && this.db.prepare('SELECT 1 FROM restricted_items WHERE id IN (SELECT value FROM json_each(?)) LIMIT 1')
      .get(JSON.stringify(ids))) return { cursor:batch.cursor,gap:true,events:[] }
    return batch
  }

  private async execute(c:Client,q:Invoke) {
    const { method,input,operation }=q
    const { id }=c.principal
    const { editor }=c
    check(editor,'restricted')
    validate(method,input)
    if(method==='preview'||method==='start')check(!(input as StartRequest).runtime && !(input as StartRequest).nodeSettings,'hubLocal')
    if (method==='execution') return execution(this.db,'hub')
    if (method==='toolState') {
      const state=this.runtime.gateway.state(input as Requests['toolState']['input'])
      const audit=state.audit.filter(r=>!!r.attempt && r.subject==='model').map(({ text:_text,...r })=>r)
      return { ...state,audit,clients:[],connectors:[],bindings:[],grants:[],shares:[],approvals:[] }
    }
    const data=(input ?? {}) as Record<string,unknown>
    if (method==='controlDebate') {
      const owner=this.db.prepare('SELECT client FROM debate_owners WHERE run=?').get(String(data.id))
      check(!owner || owner.client===id,'restricted')
    }
    if (method==='models' || method==='budget') {
      const profile=method==='models' ? input : data.profileId
      const config=this.runtime.connections.profiles().find(p=>p.id===profile)
      check(config && (config.authorization==='none' || config.available),'hubLocked')
    }
    const hash=digest([q.workspace,id,method,input])
    if (method==='start') check((input as StartRequest).operationId===operation)
    const prior=this.db.prepare('SELECT hash,result FROM hub_receipts WHERE client=? AND operation=?').get(id,operation)
    if (prior) {
      check(prior.hash===hash,'conflict')
      // Turns rechecks current profile and source visibility against the
      // immutable attempt, including retries after an owner restart.
      if (method==='start' && this.runtime.store.forClient(id).byOperation(operation)) return editor.registry.call(method,input)
      const review=c.outcomes.get(operation)
      if (review && (c.approvals.get(review)?.expires ?? 0)>Date.now()) {
        return method==='generateCard' ? editor.synthesis.reviewed(review) : editor.turns.reviewedSummary(review)
      }
      check(prior.result,'changed')
      return this.replay(c,method,JSON.parse(String(prior.result)))
    }
    const stamp=typeof input==='string' ? input : String(data.stamp)
    const now=Date.now()
    for (const [token,entry] of c.approvals) if (entry.expires<=now) c.approvals.delete(token)
    for (const [op,token] of c.outcomes) if (!c.approvals.has(token)) c.outcomes.delete(op)
    if (consumes.has(method)) check(c.approvals.has(stamp),'consent')
    if (writes.has(method)) this.db.prepare('INSERT INTO hub_receipts VALUES(?,?,?,NULL,?)').run(id,operation,hash,now)
    const value=await editor.registry.call(method,input)
    if (returnsToken.has(method) && q.session===c.session.session) {
      const token=(value as { stamp:string }).stamp
      check(typeof token==='string','changed')
      if (c.approvals.size>=128) c.approvals.delete(c.approvals.keys().next().value!)
      const chat=typeof data.conversationId==='string'?data.conversationId:c.approvals.get(stamp)?.chat
      c.approvals.set(token,{ expires:Date.now()+600000,chat })
    }
    if (writes.has(method)) {
      if (['generateCard','generateSummaries','reviseSummaries'].includes(method) && q.session===c.session.session) {
        c.outcomes.set(operation,(value as { stamp:string }).stamp)
      }
      // Receipts store pointers, never cached source material or approval text.
      let receipt:unknown
      if (value===undefined) receipt={ done:true }
      if (method==='create') receipt={ chat:(value as Snapshot).conversation.id }
      if (method==='projectChat') receipt={ chat:value }
      if (method==='launchDebate') receipt={ run:(value as Requests['launchDebate']['output']).id }
      if (method==='revise') {
        const ref=value as Requests['revise']['output']
        receipt={ id:ref.id,revision:ref.revision }
      }
      if (method==='transfer') receipt={ transfer:value }
      if (method==='compare' || method==='runRefresh') {
        const chat=c.approvals.get(stamp)?.chat ?? (method==='compare' ? (value as Requests['compare']['output'])
          .map(row=>row.answerId && this.db.prepare('SELECT conversationId FROM messages WHERE id=?').get(row.answerId)?.conversationId)
          .find(Boolean):undefined)
        if (typeof chat==='string') receipt={ chat,policy:this.runtime.store.policy(chat),batch:value }
      }
      if (graphMethods.has(method)) receipt={ chat:data.conversationId ?? c.approvals.get(stamp)?.chat,revision:(value as Requests['graph']['output']).revision }
      if (receipt) this.db.prepare('UPDATE hub_receipts SET result=? WHERE client=? AND operation=?')
        .run(JSON.stringify(receipt),id,operation)
    }
    return value
  }
  private replay(c:Client,method:Invoke['method'],ref:{ done?:boolean;chat:string;run?:string;revision?:number;id?:string;
    transfer?:Requests['transfer']['output'];policy?:string;batch?:unknown[] }) {
    const store=this.runtime.store.forClient(c.principal.id)
    if (ref.done) return
    if (ref.transfer) {
      store.graph.revision(ref.transfer.conversationId,ref.transfer.source)
      return ref.transfer
    }
    if (ref.batch) {
      check(ref.policy===store.policy(ref.chat),'changed')
      return ref.batch
    }
    if (method==='revise') return store.definitions.read({ id:ref.id!,revision:ref.revision! })
    if (method==='launchDebate') {
      const chat=String(this.db.prepare('SELECT conversationId FROM debate_runs WHERE id=?').get(ref.run!)?.conversationId)
      this.debates.view({ conversationId:chat,id:ref.run! })
      return { graph:store.graphState(chat),id:ref.run }
    }
    const snapshot=store.read(ref.chat)
    if (method==='projectChat') return ref.chat
    const graph=store.graphState(ref.chat)
    if (method==='create') return { ...snapshot,graph,sequence:0,live:null }
    check(graph.revision===ref.revision,'changed')
    return graph
  }

  revoke(id:string) {
    const result=this.db.prepare('UPDATE hub_clients SET enabled=0,revision=revision+1 WHERE id=? AND enabled=1').run(id)
    check(result.changes,'restricted')
    this.drop(id)
  }
  private drop(id:string) {
    const c=this.clients.get(id)
    if (!c) return
    this.clients.delete(id)
    clearTimeout(c.deadline)
    c.feed.wake()
    c.editor?.clear()
    c.editor?.turns.shutdown()
    if (!this.closing) for (const r of this.db.prepare(`SELECT id,conversationId FROM debate_runs r JOIN debate_owners o ON o.run=r.id
      WHERE client=? AND state='running'`).all(id)) {
      this.debates.control({ op:'pause',id:String(r.id),conversationId:String(r.conversationId) })
    }
  }
  close() {
    if (this.closing) return
    this.closing=true
    this.socket.close()
    for (const id of this.clients.keys()) this.drop(id)
    this.debates.close()
    this.runtime.close()
    this.lease.close()
  }
}
