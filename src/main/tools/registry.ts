import { createPublicKey, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { ancestry,indexMessages } from '../../core/conversations'
import { check,Fault } from '../../core/errors'
import { unassigned } from '../../core/library'
import { authorize,builtins,toolAdmin,type ToolAdmin,type Caller,type ClientRecord,type Connector,type Binding,
  type Grant,type Share,type Access,type Data,type Tool,type Candidate } from '../../core/tools'
import type { SQLiteStore } from '../storage'
import { dependents,ownership,requireAccess } from '../storage/policy'
import { shareable } from '../storage/memoryLineage'
import { resolveSource,search } from '../storage/search'
import { bounded,constrain,digest,fingerprint,LocalServers,scrub } from './target'

type Records = { grant:Grant;client:ClientRecord;connector:Connector;binding:Binding;share:Share }
type Kind = keyof Records
type Policy = { enabled:number;revision:number }
export type Decision = Access & { stamp:string }
const current = (expires:number) => expires>Date.now() && expires-Date.now()<=366*86400000
const asScope = (grant:Grant) => ({ projectId:grant.projectId,approved:grant.sources,
  chats:grant.sources.map(s => s.conversationId),personal:false })
const redacted = (binding:Binding):Tool => ({ name:binding.name,description:binding.description,inputSchema:binding.inputSchema })

export class Registry {
  readonly db:DatabaseSync
  readonly servers = new LocalServers()
  constructor(readonly store:SQLiteStore) { this.db=store.library.db }

  private put<K extends Kind>(kind:K,id:string,row:Records[K]) {
    this.db.prepare('INSERT OR REPLACE INTO tool_registry VALUES(?,?,?)').run(kind,id,JSON.stringify(row))
  }
  get<K extends Kind>(kind:K,id:string):Records[K] {
    const row = this.db.prepare('SELECT data FROM tool_registry WHERE kind=? AND id=?').get(kind,id)
    check(row,'toolAccess')
    return JSON.parse(String(row.data))
  }
  rows<K extends Kind>(kind:K):Records[K][] {
    return this.db.prepare('SELECT data FROM tool_registry WHERE kind=?').all(kind).map(r => JSON.parse(String(r.data)))
  }
  policy(projectId:string) {
    return this.db.prepare('SELECT * FROM tool_policy WHERE projectId=?').get(projectId) as Policy|undefined
  }
  bindings() { return [...builtins,...this.rows('binding')] }
  client(key:string) {
    const r = this.db.prepare("SELECT data FROM tool_registry WHERE kind='client' AND json_extract(data,'$.publicKey')=?").get(key)
    check(r,'toolAccess')
    const client:ClientRecord = JSON.parse(String(r.data))
    check(client.enabled && client.expires>Date.now(),'toolAccess')
    return client
  }
  enrollPrivate(input:Extract<ToolAdmin,{ op:'pair' }>,scope:NonNullable<ClientRecord['privateAccess']>) {
    const { name,publicKey,projectId,expires }=input
    check(toolAdmin.safeParse(input).success && name===scrub(name) && this.policy(projectId)?.enabled && current(expires) &&
      scope.allowed.length && scope.allowed.every(name=>builtins.some(b=>b.name===name)) && publicKey!==scope.deviceKey,'toolAccess')
    for (const encoded of [publicKey,scope.deviceKey]) {
      const key=createPublicKey({ key:Buffer.from(encoded,'base64url'),type:'spki',format:'der' })
      check(key.asymmetricKeyType==='ed25519' && key.export({ type:'spki',format:'der' }).toString('base64url')===encoded,'toolAccess')
    }
    check(!this.rows('client').some(c=>c.publicKey===publicKey || c.privateAccess?.deviceKey===publicKey ||
      c.publicKey===scope.deviceKey) &&
      !this.db.prepare('SELECT 1 FROM hub_clients WHERE publicKey IN (?,?)').get(publicKey,scope.deviceKey),'toolAccess')
    if (scope.agent) this.store.definitions.require(scope.agent,'agent')
    const id=randomUUID()
    this.put('client',id,{ id,name,publicKey,projectId,expires,enabled:true,revision:1,transport:'https',privateAccess:scope })
    return id
  }
  paired(key:string):Caller {
    const client=this.client(key)
    return { mode:'paired',subject:client.id,projectId:client.projectId,tools:true }
  }
  owner(chat:string):Caller {
    return { mode:'owner',subject:'owner',projectId:ownership(this.db,chat).projectId,chat,tools:true }
  }
  private scope(grant:Grant) {
    const scope=asScope(grant)
    for (const source of grant.sources) {
      const { conversationId:chat }=source
      check(requireAccess(this.db,scope,chat).epoch===grant.epochs[chat] && source.kind!=='archive','toolAccess')
      const row = this.db.prepare('SELECT body FROM search_items WHERE id=?').get(source.id)
      check(row && source.start===0 && source.end===String(row.body).length,'toolAccess')
      if (source.kind==='material') check(['note','summary','text','excerpt'].includes(this.store.graph.revision(chat,source).kind),'toolAccess')
      if (source.kind==='memory') check(this.db.prepare("SELECT 1 FROM memory WHERE id=? AND revision=? AND status='accepted' AND scope='project'")
        .get(source.id,source.revision),'toolAccess')
      resolveSource(this.db,scope,source)
    }
    return scope
  }
  access(caller:Caller,name:string):Decision {
    const { projectId,subject,mode,chat }=caller
    const client=mode==='paired' ? this.get('client',subject) : undefined
    const agent=client?.privateAccess?.agent
    if (agent) check(this.store.definitions.require<import('../../core/agents').Agent>(agent,'agent').tools.includes(name),'toolAccess')
    const chatState = chat ? requireAccess(this.db,{ projectId },chat) : undefined
    const binding=this.bindings().find(b => b.name===name)
    const matches=this.rows('grant').filter(g => g.enabled && g.subject===subject && g.projectId===projectId && g.binding===name)
    const grant=matches[0]
    check(binding && grant && matches.length===1,'toolAccess')
    const policy=this.policy(projectId)
    const connector=binding.connector ? this.get('connector',binding.connector) : undefined
    const access = { caller,client,connector,binding,grant,projectEnabled:!!policy?.enabled,
      upstream:!connector || connector.envRefs.every(key=>!!process.env[key]),now:Date.now() }
    check(authorize(access),'toolAccess')
    this.scope(grant)
    return { ...access,stamp:digest([policy,grant,client?.revision,binding,connector?.digest,chatState?.epoch,
      caller.mode,caller.destination,caller.remote]) }
  }
  async list(caller:Caller,signal=AbortSignal.timeout(12000)) {
    const tools:Tool[]=[]
    const checked=new Map<string,Candidate[]>()
    for (const binding of this.bindings()) {
      try {
        const { connector }=this.access(caller,binding.name)
        if (connector) {
          if (!checked.has(connector.id)) checked.set(connector.id,await this.inspect(connector.id,signal))
          if (!checked.get(connector.id)!.some(t => t.digest===binding.digest && t.name===binding.original)) continue
        }
        tools.push(redacted(this.access(caller,binding.name).binding))
      } catch { /* A denied entry is absent, including its description. */ }
    }
    return tools.filter(t => { try { return !!this.access(caller,t.name) } catch { return false } })
  }

  private messages(chat:string,path:string[],projectId:string) {
    const { epoch }=requireAccess(this.db,{ projectId },chat)
    const messages=this.store.read(chat).messages
    const selected=ancestry(indexMessages(messages,chat),path.at(-1)!)
    check(selected.length===path.length,'toolAccess')
    const rows = selected.map((m,i) => {
      check(m.id===path[i] && m.status==='completed' && !m.restricted && shareable(this.db,m.id,projectId) &&
        !this.db.prepare('SELECT 1 FROM forgotten WHERE id=?').get(m.id),'toolAccess')
      return { id:m.id,revision:0 as const,role:m.role,text:m.text }
    })
    check(Buffer.byteLength(JSON.stringify(rows))<=32768,'toolAccess')
    return { rows,epoch }
  }
  read({ grant,caller,binding }:Decision,args:Data) {
    const scope=this.scope(grant)
    switch (binding.name) {
      case 'chatlas_search_memory': {
        const { matches }=search(this.db,scope,{ projectId:caller.projectId,query:String(args.query),limit:10 })
        return bounded(JSON.stringify(matches.map(({ source,snippet }) =>
          ({ id:source.id,revision:source.revision,excerpt:snippet }))),binding.limit)
      }
      case 'chatlas_read_source': {
        const source = grant.sources.find(s=>s.id===args.id && s.revision===args.revision)
        check(source,'toolAccess')
        const { text }=resolveSource(this.db,scope,source)
        return bounded(JSON.stringify({ id:source.id,revision:source.revision,excerpt:text.slice(0,2048).toWellFormed() }),binding.limit)
      }
      case 'chatlas_read_branch': {
        const id=String(args.snapshot)
        check(grant.shares.includes(id),'toolAccess')
        const share=this.get('share',id)
        check(share.enabled && share.expires>Date.now() && share.projectId===caller.projectId && share.subject===caller.subject,'toolAccess')
        const { rows,epoch }=this.messages(share.conversationId,share.messages.map(m=>m.id),caller.projectId)
        check(share.epoch===epoch && rows.every((row,i) => digest(row)===share.messages[i]?.digest),'toolAccess')
        return bounded(JSON.stringify(rows),binding.limit)
      }
      default: throw new Error('Unavailable tool')
    }
  }
  disable(kind:Kind,id:string) {
    const row=this.get(kind,id)
    this.put(kind,id,{ ...row,enabled:false,...('revision' in row ? { revision:row.revision+1 } : {}) })
    if (kind==='connector') this.servers.close(id)
    for (const grant of this.rows('grant')) {
      if (!grant.enabled) continue
      if ((kind==='binding' && grant.binding===id) || (kind==='client' && grant.subject===id) ||
          (kind==='connector' && this.bindings().some(b=>b.name===grant.binding && b.connector===id))) this.disable('grant',grant.id)
      if (kind==='share' && grant.shares.includes(id)) this.put('grant',grant.id,{ ...grant,revision:grant.revision+1,
        shares:grant.shares.filter(s=>s!==id) })
    }
  }
  async inspect(id:string,signal=AbortSignal.timeout(12000)) {
    const connector=this.get('connector',id)
    const tools=await this.servers.use(connector,signal,async s=>s.tools).catch(error=>{
      if (error instanceof Fault && error.issue==='toolChanged') this.disable('connector',id)
      throw error
    })
    for (const b of this.rows('binding')) if (b.enabled && b.connector===id &&
      !tools.some(t=>t.name===b.original && t.digest===b.digest)) this.disable('binding',b.name)
    return tools
  }
  async change(input:ToolAdmin) {
    check(toolAdmin.safeParse(input).success,'toolAccess')
    if ('projectId' in input) check(input.projectId!==unassigned &&
      this.db.prepare('SELECT 1 FROM projects WHERE id=?').get(input.projectId),'toolAccess')
    if ('expires' in input) check(current(input.expires),'toolAccess')
    if ('name' in input) check(input.name===scrub(input.name),'toolAccess')
    switch (input.op) {
      case 'policy':
        this.db.prepare(`INSERT INTO tool_policy VALUES(?,?,1) ON CONFLICT(projectId) DO UPDATE
          SET enabled=excluded.enabled,revision=revision+1`).run(input.projectId,+input.enabled)
        if (!input.enabled) for (const grant of this.rows('grant')) if (grant.projectId===input.projectId && grant.enabled) this.disable('grant',grant.id)
        break
      case 'pair': {
        const { name,publicKey,projectId,expires }=input
        const key=createPublicKey({ key:Buffer.from(publicKey,'base64url'),type:'spki',format:'der' })
        check(key.asymmetricKeyType==='ed25519' && key.export({ type:'spki',format:'der' }).toString('base64url')===publicKey &&
          !this.rows('client').some(c=>c.publicKey===publicKey),'toolAccess')
        const id=randomUUID()
        this.put('client',id,{ id,name,publicKey,projectId,expires,enabled:true,revision:1,transport:'stdio' })
        break
      }
      case 'connect': {
        const { name,target }=input
        const id=randomUUID()
        check(!this.rows('connector').some(c=>c.enabled && c.name===name),'toolAccess')
        const ref='CHATLAS_TOOL_'+digest(name).slice(0,12).toUpperCase()+'_'
        this.put('connector',id,{ id,name,transport:'stdio',enabled:true,revision:1,target,digest:await fingerprint(target),
          envRefs:target.env.map(k=>ref+k) })
        break
      }
      case 'inspect': return this.inspect(input.id)
      case 'publish': {
        const { id,name,original,effect,resource,constraints,limit }=input
        const tool=(await this.inspect(id)).find(t=>t.name===original && t.digest===input.digest)
        const old=this.bindings().find(b=>b.name===name)
        check(tool && !name.toLowerCase().startsWith('chatlas_') && Object.values(constraints).every(v=>v===scrub(v)) && (!old || !old.enabled) &&
          this.get('connector',id).enabled && resource===scrub(resource),'toolSchema')
        if(input.family==='browser')check(!/(?:evaluate|execute|javascript|script|upload|cookie|storage|password)/i.test(original),'toolSchema')
        constrain(tool,constraints,input.family==='browser' && effect==='write')
        this.put('binding',name,{ ...tool,name,connector:id,original,effect,resource,constraints,limit,enabled:true,
          ...(input.family && {family:input.family}),
          revision:(old?.revision ?? 0)+1 })
        break
      }
      case 'grant': {
        const { projectId,subject,binding,revision,permission,sources,expires }=input
        const row=this.bindings().find(b=>b.name===binding)
        check(row?.enabled && (row.family!=='browser'||subject==='model') && this.policy(projectId)?.enabled && revision===row.revision &&
          (row.effect==='read' ? permission==='read' : permission==='request'),'toolAccess')
        if (subject!=='model' && subject!=='owner') {
          const client=this.get('client',subject)
          check(client.enabled && client.projectId===projectId && client.expires>=expires,'toolAccess')
        }
        const scoped=!row.connector && binding!=='chatlas_read_branch'
        check(scoped ? sources.length>0 : sources.length===0,'toolAccess')
        const grant:Grant = { id:randomUUID(),projectId,subject,binding,bindingRevision:revision,enabled:true,revision:1,
          permission,expires,sources,shares:[],epochs:Object.fromEntries(sources.map(s=>[s.conversationId,ownership(this.db,s.conversationId).epoch])) }
        this.scope(grant)
        for (const old of this.rows('grant')) if (old.enabled && old.projectId===projectId && old.subject===subject &&
          old.binding===binding) this.disable('grant',old.id)
        this.put('grant',grant.id,grant)
        break
      }
      case 'share': {
        const { subject,projectId,conversationId,expires,path }=input
        const client=this.get('client',subject)
        const { grant }=this.access(this.paired(client.publicKey),'chatlas_read_branch')
        check(grant.projectId===projectId && grant.expires>=expires && client.expires>=expires,'toolAccess')
        const { rows,epoch }=this.messages(conversationId,path,projectId)
        const id=randomUUID()
        this.put('share',id,{ id,subject,projectId,conversationId,expires,epoch,enabled:true,
          messages:rows.map(m=>({ id:m.id,revision:0,digest:digest(m) })) })
        this.put('grant',grant.id,{ ...grant,shares:[...grant.shares,id],revision:grant.revision+1 })
        break
      }
      case 'revoke': this.disable(input.kind,input.id); break
      default: check(false,'toolAccess')
    }
    return []
  }

  // Invalidate derived cards and downstream copies together. A new grant
  // cannot bring an old disclosure back into scope.
  redact(ids:string[]) {
    if (!ids.length) return
    const json=JSON.stringify(ids)
    this.db.prepare('DELETE FROM tool_results WHERE id IN (SELECT value FROM json_each(?))').run(json)
    const rows=this.db.prepare('SELECT cardId,conversationId FROM tool_cards WHERE invocation IN (SELECT value FROM json_each(?))')
      .all(json).map(r=>({ id:String(r.cardId),chat:String(r.conversationId) }))
    for (const { id,chat } of [...rows,...dependents(this.db,rows.map(r=>r.id))]) {
      this.db.prepare("INSERT OR REPLACE INTO restricted_items VALUES (?,?,'revoked')").run(id,chat)
    }
  }
}
