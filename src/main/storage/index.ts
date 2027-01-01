import { persistResults,resultMetadata } from './results'
import { interruptDebates } from './debateSchema'
import { patchPositions, type GraphRequest } from '../../core/graph'
import { Definitions } from './agents'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, openSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { indexMessages, titleFromPrompt } from '../../core/conversations'
import type { Archive, Catalog, Conversation, Message, Organizer, PlanState, Profile, Route, View } from '../../core/contracts'
import { isLocal } from '../../core/contracts'
import { accessDenied, catalogLifetime, catalogReasoning, rejectReasoning, resolveReasoning } from '../../core/capabilities'
import { check, Fault } from '../../core/errors'
import { summaryKey, type Attempt, type Prepared, type Progress, type Repository, type SavedSummary } from '../../core/repository'
import { Library } from './library'
import { ownership,recordSources,restricted } from './policy'
import { recall,recipientKey } from './recall'
import type { RecallQuery } from '../../core/library'
import { prepareSearch } from './librarySchema'
import { importBatch } from './import'
import { importedFiles } from './importFiles'
import { beforeMigration, verifyDatabase } from './migrations'
import { GraphStore } from './graph'
import type { MaterialRef } from '../../core/graph'
import { migrate } from './schema'
import { upgradeHistory } from './historySchema'
import { captureCompleted,revokeProjections } from './memorySync'
import { bindings } from './memoryScope'
import { repairMoveBatch } from './moveRepair'
import { refreshMoveLinks,trackExternalUse } from './moveLinks'
import { lineageAllowed } from './memoryLineage'

const summary = 'id, title, selectedId, createdAt, updatedAt, importedArchive, importedProject, projectId, mainId'
const summarySource = `m.status='completed' AND length(m.text)>0
  AND m.id NOT IN (SELECT id FROM restricted_items)
  AND NOT EXISTS (SELECT 1 FROM import_history h WHERE h.messageId=m.id AND h.kind IN ('attachment','omitted'))`
const validSummaryText = (text:string) => text.trim() && text.isWellFormed() && !text.includes('\0')
const digest = (...values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex')
export interface Registration {
  profileId: string
  clientId: string
  subjectHash: string
  state: PlanState
  welcomed: number
}
const messagesQuery = `
  SELECT m.*, h.kind AS historyKind,h.speaker AS historySpeaker,h.provider AS historyProvider,
    i.model AS importedModel, i.messageId AS importedId, im.unknownTime AS missingTime, im.namespace AS originType, im.providerLink IS NOT NULL AS hasLink, a.attemptId, a.reportedModel, a.failure, a.status AS attemptStatus,
    json_extract(a.route, '$.profile.id') AS profileId,
    CASE WHEN json_type(a.route, '$.capabilities') IS NULL
      THEN json_extract(a.route, '$.model') END AS legacyModelId,
    json_extract(a.route, '$.profile.provider') AS provider,
    json_extract(a.route, '$.profile.label') AS label,
    json_extract(a.route, '$.profile.account') AS account,
    json_extract(a.route, '$.profile.usage') AS usage,
    coalesce(json_extract(a.route, '$.modelLabel'), json_extract(a.route, '$.model')) AS model
  FROM messages m LEFT JOIN attempts a ON m.id = a.answerId
  LEFT JOIN imported_nodes i ON i.messageId=m.id
  LEFT JOIN import_meta im ON im.messageId=m.id
  LEFT JOIN import_history h ON h.messageId=m.id
  WHERE m.conversationId = ? ORDER BY m.ordinal`

type Row = Omit<Message, 'generation'> & NonNullable<Message['generation']> & { attemptStatus: string; importedModel: string | null; importedId:string|null; missingTime:number|null; hasLink:number; originType:string|null }
function toMessage(row: Row & {historyKind?:Message['contentKind'];historySpeaker?:string;historyProvider?:string}): Message {
  const { historyKind,historySpeaker,historyProvider,attemptId, profileId, legacyModelId, reportedModel, failure, provider, label, account, usage,
    model, attemptStatus, importedModel, importedId, missingTime, hasLink,originType,...message } = row
  if (importedId) message.imported = true
  if(historyKind)message.contentKind=historyKind
  if(historySpeaker)message.sourceSpeaker=historySpeaker
  if(historyProvider)message.sourceProvider=historyProvider
  if (missingTime) message.unknownTime = true
  if (hasLink) message.hasProviderLink = true
  if (message.role === 'assistant' && importedModel !== null && !attemptId) {
    const chatgpt = originType?.startsWith('chatgpt-')||originType==='legacy'
    return { ...message, generation: { provider: chatgpt ? 'openai' : 'archive', label: historyProvider||(chatgpt?'ChatGPT':'Chatlas archive'),
      account: null, usage: 'Imported', model: importedModel, reportedModel: null, failure: null } }
  }
  check(message.role === 'user' ? !attemptId : attemptId && message.status === attemptStatus, 'history')
  return { ...message, generation: attemptId ? { attemptId, profileId, legacyModelId, reportedModel,
    failure, provider, label, account, usage, model } : null }
}

function decodeView(data:unknown):View {
  return data ? JSON.parse(data as string) : { collapsed: [], positions: {}, viewport: null }
}

export class SQLiteStore implements Repository {
  memory?:import('../memory/service').MemoryService
  private readonly db: DatabaseSync
  private client?:string
  private readonly liveLinks=new Map<string,{sources:import('../../core/results').WebSource[];grounded:boolean}>()

  private requireEditor(id:string) {
    check(this.db.prepare("SELECT 1 FROM hub_clients WHERE id=? AND enabled=1 AND role='editor' AND expires>?")
      .get(id,Date.now()),'restricted')
  }

  // All client views use this owner's connection and transaction boundary.
  // Changes to a client view cannot reset the original desktop selection.
  forClient(id:string) {
    check(!this.client,'restricted')
    this.requireEditor(id)
    const scoped:SQLiteStore=Object.create(this)
    scoped.client=id
    // The graph uses this editor's permission checks and records the editor
    // on a queued summary, while sharing the owner's transaction and data.
    scoped.graphStore=scoped.createGraph()
    return scoped
  }

  private operation(id:string) {
    return this.client ? 'hub.'+digest(this.client,id) : id
  }

  readonly definitions:Definitions
  readonly library:Library
  private graphStore:GraphStore
  get graph(){return this.graphStore}
  private createGraph(){
    return new GraphStore(this.db,run=>this.transaction(run),(from,to)=>{
      const a=ownership(this.db,from),b=ownership(this.db,to)
      return a.projectId===b.projectId && a.state!=='trash'
    },(chat,id)=>this.contextAccess(chat,[id],false),()=>this.client)
  }
  readonly migrationBackup?: string
  constructor(filename: string) {
    // SQLite derives the mode of its WAL and shared memory files from the
    // database. Create it privately even when the desktop user has umask 022.
    if (filename !== ':memory:' && process.platform !== 'win32') closeSync(openSync(filename, 'a', 0o600))
    this.db = new DatabaseSync(filename)
    this.definitions=new Definitions(this.db,run=>this.transaction(run))
    this.library = new Library(this.db,run => this.transaction(run))
    this.graphStore=this.createGraph()
    try {
      this.migrationBackup = beforeMigration(this.db, filename)
      // Session-only ceiling. SQLite grows the cache on demand. Keeping the
      // active index pages resident reduces churn during bulk archive writes.
      this.db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 3000; PRAGMA cache_size = -24576')
      if(upgradeHistory(this.db)) {
        this.db.exec('PRAGMA foreign_keys=OFF')
        try { this.transaction(()=>{migrate(this.db);verifyDatabase(this.db)}) }
        finally { this.db.exec('PRAGMA foreign_keys=ON') }
      }
      this.transaction(() => {
        migrate(this.db)
        this.db.prepare('DELETE FROM display_answers WHERE expires<=?').run(Date.now())
        this.db.exec(interruptDebates)
        prepareSearch(this.db)
        if (this.migrationBackup) verifyDatabase(this.db)
        const abandoned = this.db.prepare(`
          SELECT a.conversationId, a.attemptId, a.answerId, m.text, a.reportedModel FROM attempts a
          JOIN messages m ON a.answerId=m.id WHERE a.status IN ('pending','streaming')`).all()
        for (const row of abandoned) {
          this.writeProgress({ ...row as unknown as Progress, status: 'interrupted', failure: 'restarted' })
        }
      })
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  identity(request:import('../../core/contracts').TurnRequest) {
    const result=this.definitions.identity(request)
    if(result)result.memory=this.agentMemory(request.conversationId,result.memory)
    return result
  }
  agentMemory(chat:string,limit:import('../../core/agents').MemoryLevel){
    const config=bindings(this.db,ownership(this.db,chat).projectId,false,!!this.client)
    if(config.provider==='disabled'||limit==='off')return 'off'
    // Global has no project-owned source. Project-only agents must never
    // inherit the Personal grant simply because it is the write destination.
    if(limit==='personal'&&config.personal)return 'personal'
    return config.node.global?'off':'project'
  }
  policy(chat:string) { return this.library.version(chat) }
  codexProject(chat:string) {
    check(!this.client && ownership(this.db,chat).state!=='trash','restricted')
    return this.db.prepare('SELECT workspace FROM codex_projects WHERE conversationId=?').get(chat)?.workspace as string|undefined
  }
  setCodexProject(chat:string,workspace:string|null) {
    check(!this.client && ownership(this.db,chat).state!=='trash','restricted')
    if(workspace===null)this.db.prepare('DELETE FROM codex_projects WHERE conversationId=?').run(chat)
    else this.db.prepare('INSERT OR REPLACE INTO codex_projects(conversationId,workspace) VALUES(?,?)').run(chat,workspace)
  }
  canRetry(chat:string,answerId:string) {
    return !restricted(this.db,answerId) && ownership(this.db,chat).state!=='trash' &&
      (!this.db.prepare('SELECT 1 FROM dependent_sources WHERE id=?').get(answerId)||this.contextAccess(chat,[answerId],false))
  }
  private recipient(profile:Profile) {
    return isLocal(profile) ? undefined : this.catalogScope(profile) ?? digest(profile.id,profile.account,profile.destination,profile.provider)
  }
  activeMemory(id:string) { return this.memory?.settings.activeInfo(id,!!this.client) }
  memoryMap(id:string) { return this.library.memoryMap(id,!!this.client) }
  contextAccess(chat:string,ids:string[],projectOnly:boolean,memoryOff=false,offline=false,editor=!!this.client){
    return lineageAllowed(this.db,ownership(this.db,chat).projectId,ids,projectOnly,editor,memoryOff,
      id=>!offline&&!!this.memory?.settings.usable(id))
  }
  async sent(chat:string,answerId:string,verify=false){
    const record=this.graph.sent(chat,answerId)
    if(!record||!this.memory)return record
    const policy=this.policy(chat)
    const guard=()=>{
      if(this.client)this.requireEditor(this.client)
      check(policy===this.policy(chat) && !restricted(this.db,answerId),'restricted')
    }
    return this.memory.recorded(chat,record,verify,guard,!!this.client)
  }
  estimateRecall(query:RecallQuery):import('../../core/library').RecallPlan {
    if(this.memory)return this.memory.estimate(query,!!this.client)
    return recall(this.db,query,this.policy(query.conversationId))
  }
  async prepareMemory(input:import('../../core/memory').MemoryPreparation):Promise<import('../../core/memory').PreparedMemory>{
    if(!this.memory)return {plan:this.recall(input.query,input.route)}
    const guard=()=>{
      if(this.client)this.requireEditor(this.client)
      input.guard()
    }
    return this.memory.prepare({...input,guard},this.recipient(input.route.profile),!!this.client)
  }
  recall(query:RecallQuery,route:Route) {
    return recall(this.db,query,this.policy(query.conversationId),this.recipient(route.profile))
  }
  // Resolve the client view through this owner. Never put a client's message
  // coordinates into the shared graph history or open a nested transaction.
  editGraph(input:GraphRequest) {
    return this.graph.edit(input,()=>{
      const chat=input.conversationId
      this.saveView(chat,patchPositions(this.view(chat),input.positions!))
    })
  }
  graphState(id: string) { return this.graph.load(id) }
  materials(id: string, refs: MaterialRef[]) { return this.graph.materials(id,refs) }

  // Start only after the workspace has an active lease. Detached restores
  // reconcile the deletion ledger and rebuild their index before this point.
  startMoveRepair(){
    const advance=()=>{
      if(!this.db.isOpen || !this.db.prepare("SELECT 1 FROM owner_state WHERE mode IN ('standalone','hub')").get())return
      if(this.atomic(db=>repairMoveBatch(db)))setImmediate(advance).unref()
    }
    if(this.db.prepare('SELECT 1 FROM memory_move_repair WHERE done=0').get())advance()
  }
  close() { this.db.close() }

  onMemoryChange?:()=>void
  private transaction<T>(run: () => T): T {
    const version=this.onMemoryChange?this.db.prepare('SELECT generation FROM memory_move_repair'):undefined
    const previous=version?.get()?.generation
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = run()
      refreshMoveLinks(this.db)
      const changed=version && previous!==version.get()?.generation
      this.db.exec('COMMIT')
      if(changed)queueMicrotask(()=>this.onMemoryChange?.())
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error instanceof Fault ? error : new Fault('storage')
    }
  }

  organizer(): Organizer {
    return JSON.parse(String(this.db.prepare('SELECT organizer FROM workspace').get()!.organizer))
  }

  organize(value: Organizer) {
    this.transaction(()=>{
      const previous=this.organizer()
      this.db.prepare('UPDATE workspace SET organizer=?').run(JSON.stringify(value))
      for(const [id,filing] of Object.entries(value.chats)){
        if(filing.state && filing.state!==previous.chats[id]?.state)revokeProjections(this.db,id)
      }
    })
  }

  atomic<T>(run:(db:DatabaseSync) => T) { return this.transaction(() => run(this.db)) }

  importChats(rows: unknown[]) {
    return this.transaction(() => importBatch(this.db, rows))
  }

  list() {
    const currentId = this.db.prepare('SELECT currentId FROM workspace').get()!.currentId as string | null
    const conversations = this.db.prepare(`SELECT ${summary} FROM conversations ORDER BY updatedAt DESC, rowid DESC`).all()
    if (!this.client) return { currentId, conversations: conversations as unknown as Conversation[] }
    const selected=new Map(this.db.prepare('SELECT conversationId,selectedId FROM client_views WHERE client=?')
      .all(this.client).map(r=>[r.conversationId,r.selectedId]))
    for (const chat of conversations) chat.selectedId=selected.get(chat.id) ?? null
    return { currentId:this.db.prepare('SELECT currentId FROM hub_clients WHERE id=?').get(this.client)!.currentId as string|null,
      conversations:conversations as unknown as Conversation[] }
  }

  create(projectId?:string) {
    const id = randomUUID()
    const now = Date.now()
    return this.transaction(() => {
      this.db.prepare('INSERT INTO conversations(id, title, createdAt, updatedAt) VALUES (?, ?, ?, ?)')
        .run(id, 'New conversation', now, now)
      if (projectId) this.db.prepare('UPDATE conversations SET projectId=? WHERE id=?').run(projectId,id)
      this.activate(id)
      return id
    })
  }

  private savedView(id:string) {
    return this.client ? this.db.prepare('SELECT data,selectedId FROM client_views WHERE client=? AND conversationId=?').get(this.client,id)
      : this.db.prepare('SELECT data FROM views WHERE conversationId=?').get(id)
  }

  // Recheck pins and compression after async work without decoding the transcript.
  view(id:string):View {
    return decodeView(this.savedView(id)?.data)
  }

  // The standalone owner has a NULL client. Hub editors can share a chat
  // without seeing each other's unsubmitted summaries or corrections.
  private requireSummaryAccess(conversationId:string) {
    if (this.client) this.requireEditor(this.client)
    check(ownership(this.db,conversationId).state!=='trash','restricted')
  }

  savedSummaries(conversationId:string) {
    this.requireSummaryAccess(conversationId)
    const summaries:{messageId:string; text:string}[]=[]
    for (const row of this.db.prepare(`SELECT s.messageId,s.key,s.text,m.role,m.text AS original
      FROM context_summaries s JOIN messages m ON m.id=s.messageId AND m.conversationId=s.conversationId
      WHERE s.conversationId=? AND coalesce(s.client,'')=? AND ${summarySource}`)
      .iterate(conversationId,this.client ?? '')) {
      const messageId=String(row.messageId), text=String(row.text)
      if (validSummaryText(text) && row.key===summaryKey(messageId,String(row.role),String(row.original)) &&
        this.contextAccess(conversationId,[messageId],false)) {
        summaries.push({messageId,text})
      }
    }
    return summaries
  }

  readSummaries(conversationId:string,keys:string[]) {
    const result=new Map<string,string>()
    if (!keys.length) return result
    this.requireSummaryAccess(conversationId)
    for (const row of this.db.prepare(`SELECT messageId,key,text FROM context_summaries
      WHERE conversationId=? AND coalesce(client,'')=? AND key IN (SELECT value FROM json_each(?))`)
      .iterate(conversationId,this.client ?? '',JSON.stringify(keys))) {
      if(this.contextAccess(conversationId,[String(row.messageId)],false))result.set(String(row.key),String(row.text))
    }
    return result
  }

  saveSummaries(conversationId:string,entries:SavedSummary[]) {
    if (!entries.length) return
    this.transaction(()=>{
      this.requireSummaryAccess(conversationId)
      // Keep only the current summary per source. A failed source check
      // rolls back the entire batch, including prior edits.
      const save=this.db.prepare(`INSERT INTO context_summaries(conversationId,messageId,client,key,text)
        SELECT m.conversationId,m.id,?,?,? FROM messages m
        WHERE m.conversationId=? AND m.id=? AND ${summarySource}
        ON CONFLICT(messageId,conversationId,coalesce(client,'')) DO UPDATE SET key=excluded.key,text=excluded.text`)
      for (const {key,text,messageId} of entries) {
        check(/^[a-f0-9]{64}$/.test(key) && validSummaryText(text),'summaryIncomplete')
        check(save.run(this.client ?? null,key,text,conversationId,messageId).changes===1,'restricted')
      }
    })
  }

  // Keep Google-grounded text out of recall, later prompts, exports, paired
  // clients and search indexes. Only the owning desktop's view joins it.
  displayAnswers(id:string,archive:Archive){
    if(this.client)return
    if(this.liveLinks.size)for(const message of archive.messages){
      const entry=this.liveLinks.get(message.id)
      if(entry && !entry.grounded && message.results && !message.restricted)message.results.sources=entry.sources
    }
    if(!archive.messages.some(m=>m.results?.activity.includes('Google grounding · For display in this chat only')))return
    const messages=new Map(archive.messages.map(m=>[m.id,m]))
    for(const row of this.db.prepare('SELECT d.* FROM display_answers d JOIN messages m ON d.answer=m.id WHERE m.conversationId=? AND d.expires>?')
      .iterate(id,Date.now())){
      const message=messages.get(String(row.answer))
      if(!message || message.restricted || !message.results)continue
      message.text=String(row.text)
      message.results.sources=this.liveLinks.get(message.id)?.sources ?? []
    }
  }
  displaySources(answer:string){
    const entry=this.liveLinks.get(answer)
    if(!this.client && entry && (!entry.grounded || this.db.prepare('SELECT 1 FROM display_answers WHERE answer=? AND expires>?').get(answer,Date.now())))
      return entry.sources
  }
  read(id: string): Archive {
    const conversation = this.db.prepare(`SELECT ${summary} FROM conversations WHERE id=?`).get(id) as unknown as Conversation
    check(conversation, 'history')
    const saved=this.savedView(id)
    if (this.client) conversation.selectedId=saved?.selectedId as string|null ?? null
    const rows = this.db.prepare(messagesQuery).all(id) as unknown as Row[]
    const hidden = new Set(this.db.prepare('SELECT id FROM restricted_items WHERE conversationId=?').all(id).map(r => r.id))
    const derived=!!this.client&&new Set(this.db.prepare('SELECT DISTINCT id FROM dependent_sources WHERE conversationId=?').all(id).map(r=>r.id))
    const results=this.client?undefined:resultMetadata(this.db,id)
    const attachments=this.client?undefined:importedFiles(this.db,id)
    const messages:Message[]=[]
    const skipped=new Map<string,string|null>()
    for(const row of rows) {
      const message = toMessage(row)
      if(derived&&derived.has(message.id) && !this.contextAccess(id,[message.id],false))hidden.add(message.id)
      if(message.parentId&&skipped.has(message.parentId))message.parentId=skipped.get(message.parentId)??null
      if(message.contentKind==='omitted'){skipped.set(message.id,message.parentId);continue}
      if(results?.has(message.id) && !hidden.has(message.id))message.results=results.get(message.id)
      if(attachments?.has(message.id)&&!hidden.has(message.id))message.attachments=attachments.get(message.id)
      messages.push(hidden.has(message.id) ? { ...message,restricted:true as const,text:'Source unavailable' } : message)
    }
    if(conversation.selectedId&&skipped.has(conversation.selectedId))conversation.selectedId=skipped.get(conversation.selectedId)??null
    const indexed = indexMessages(messages, id)
    check(conversation.selectedId === null || indexed.has(conversation.selectedId), 'history')
    return { conversation, messages, view:decodeView(saved?.data) }
  }

  activate(id: string) {
    if (this.client) {
      this.db.prepare('UPDATE hub_clients SET currentId=? WHERE id=?').run(id,this.client)
      return
    }
    this.db.prepare('UPDATE workspace SET currentId=? WHERE singleton=1').run(id)
  }

  select(conversationId: string, messageId: string | null) {
    if (this.client) {
      check(messageId===null || this.db.prepare('SELECT 1 FROM messages WHERE conversationId=? AND id=?').get(conversationId,messageId),'history')
      this.db.prepare(`INSERT INTO client_views(client,conversationId,selectedId) VALUES (?,?,?)
        ON CONFLICT(client,conversationId) DO UPDATE SET selectedId=excluded.selectedId`).run(this.client,conversationId,messageId)
      return
    }
    const result = this.db.prepare(`UPDATE conversations SET selectedId=? WHERE id=?
      AND (? IS NULL OR EXISTS (SELECT 1 FROM messages WHERE conversationId=? AND id=?))`)
      .run(messageId, conversationId, messageId, conversationId, messageId)
    check(result.changes, 'history')
  }

  saveView(conversationId: string, view: View) {
    const ids = new Map(this.db.prepare('SELECT id, status FROM messages WHERE conversationId=?')
      .all(conversationId).map(row => [row.id, row.status]))
    check([...view.collapsed, ...Object.keys(view.positions), ...Object.keys(view.sizes ?? {})].every(id => ids.has(id)), 'history')
    check(!view.draft?.parentId || ids.has(view.draft.parentId), 'history')
    check(view.pinned?.every(id => ids.get(id) === 'completed') ?? true, 'history')
    if (this.client) {
      this.db.prepare(`INSERT INTO client_views(client,conversationId,data) VALUES (?,?,?)
        ON CONFLICT(client,conversationId) DO UPDATE SET data=excluded.data`).run(this.client,conversationId,JSON.stringify(view))
      return
    }
    this.db.prepare(`INSERT INTO views VALUES (?,?) ON CONFLICT(conversationId)
      DO UPDATE SET data=excluded.data`).run(conversationId, JSON.stringify(view))
  }

  profiles(): Profile[] {
    const rows = this.db.prepare('SELECT id,label,provider,destination,authorization,usage,account,available FROM profiles ORDER BY rowid').all()
    return rows.map(row => ({ ...row, available: Boolean(row.available) }) as unknown as Profile)
  }

  credentialRef(id: string) {
    return this.db.prepare('SELECT credentialRef FROM profiles WHERE id=?').get(id)?.credentialRef as string | null | undefined
  }

  forgetCatalog(id: string) {
    this.db.prepare('DELETE FROM model_catalogs WHERE profileId=?').run(id)
  }

  catalogScope({ id, destination, provider, authorization }: Profile) {
    const ref = this.credentialRef(id)
    if (authorization !== 'none' && !ref) return
    return digest(id, destination, provider, authorization, ref)
  }

  serviceVersion(profile:Profile,scope:string,at:number){
    return scope===this.catalogScope(profile) && !!this.db.prepare(
      'SELECT 1 FROM model_catalogs WHERE profileId=? AND scope=? AND refreshedAt=?').get(profile.id,scope,at)
  }
  serviceCatalog(profile:Profile){
    const scope=this.catalogScope(profile)
    const catalog=scope && this.savedCatalog(profile,scope)
    if(catalog)return {scope:scope!,catalog}
  }

  private savedCatalog(profile: Profile, scope: string): Catalog | undefined {
    try {
      const row = this.db.prepare('SELECT * FROM model_catalogs WHERE profileId=? AND scope=?').get(profile.id, scope)
      if (!row || typeof row.data !== 'string' || typeof row.refreshedAt !== 'number' ||
          row.checksum !== digest(scope, row.refreshedAt, row.data)) return
      const saved = JSON.parse(row.data)
      if (!Array.isArray(saved?.models)) return
      return { ...saved, profile, issue: null, refreshedAt: row.refreshedAt }
    } catch { return }
  }

  private saveCatalog(catalog: Catalog, scope: string, at: number) {
    const { models, capabilities, names, efforts, returned, excluded, studio,images } = catalog
    const data = JSON.stringify({ models, capabilities, names, efforts, returned, excluded, studio,images })
    this.db.prepare('INSERT OR REPLACE INTO model_catalogs VALUES (?,?,?,?,?)')
      .run(catalog.profile.id, scope, at, data, digest(scope, at, data))
  }

  localReasoning(route: Route): Route {
    const c = route.capabilities
    if (!c?.reasoningIdentity) return route
    const scope = this.catalogScope(route.profile)
    const saved = scope && this.savedCatalog(route.profile, scope)
    if (!saved || !saved.models.includes(route.model)) return route
    const capabilities = resolveReasoning(c, saved.capabilities?.[route.model], Date.now(), true, true)
    return { ...route, catalogAt: saved.refreshedAt, capabilities, efforts: capabilities.efforts }
  }

  rejectEffort(route: Route) {
    try {
      const scope = this.catalogScope(route.profile)
      if (!scope || !route.catalogAt || !route.tuning?.effort) return
      const saved = this.savedCatalog(route.profile, scope)
      if (!saved || saved.refreshedAt !== route.catalogAt ||
          saved.capabilities?.[route.model]?.reasoningIdentity !== route.capabilities?.reasoningIdentity) return
      this.saveCatalog(rejectReasoning(saved, route.model, route.catalogAt), scope, route.catalogAt)
    } catch { /* Keep the original provider error even when storage is unavailable. */ }
  }

  // Store only the adapter's sanitized projection, never the wire response,
  // account details, a credential reference or a request. A replaced key
  // starts a new scope even if the profile ID and display name stay the same.
  recordCatalog(catalog: Catalog): Catalog {
    const { profile, issue } = catalog
    const { id, authorization } = profile
    const scope = this.catalogScope(profile)
    const preferences = authorization === 'apiKey' && scope ? { scope } : {}
    const now = Date.now()
    try {
      if (!scope || (issue && accessDenied(issue))) {
        this.forgetCatalog(id)
        return { ...catalog, ...preferences }
      }
      const saved = this.savedCatalog(profile, scope)
      const refreshedAt = saved?.refreshedAt
      const fresh = refreshedAt && now >= refreshedAt && now - refreshedAt < catalogLifetime ? saved : undefined
      // A definitive empty list or a list consisting only of incompatible
      // models supersedes the old catalog. A failed lookup does not.
      if (!issue || ['catalog','missing','studioEmpty','lmEmpty','unknownBudget','unsupported'].includes(issue)) {
        const live = catalogReasoning({ ...catalog, ...preferences, refreshedAt: now }, now, fresh)
        this.saveCatalog(live, scope, now)
        return live
      }
      // A malformed sibling cannot undo an explicit access restriction or
      // hide a verified model. Keep the old snapshot's age and membership
      // for unrelated rows, but never resurrect a denied ID on outage.
      if (!isLocal(profile) && issue === 'malformedCatalog' && catalog.returned) {
        const verified = new Set(catalog.models)
        const denied = catalog.excluded?.filter(row => !row.malformed && !verified.has(row.id)) ?? []
        const blocked = new Set(denied.map(row => row.id))
        const live = catalogReasoning({ ...catalog, ...preferences, refreshedAt: now }, now, fresh)
        if (fresh && refreshedAt && fresh.models.some(key => blocked.has(key) || verified.has(key))) {
          const models = fresh.models.filter(key => !blocked.has(key))
          const source = (key: string) => verified.has(key) ? live : fresh
          this.saveCatalog({ ...fresh, models,
            excluded: [...fresh.excluded ?? [], ...denied.filter(row => fresh.models.includes(row.id))],
            capabilities: Object.fromEntries(models.map(key => [key, source(key).capabilities?.[key] ?? {}])),
            efforts: Object.fromEntries(models.map(key => [key, source(key).efforts?.[key] ?? []]))
          }, scope, refreshedAt)
        }
        if (verified.size || blocked.size) return live
      }
      // Independently verified local instances remain usable after partial
      // discovery. The complete previous snapshot stays on disk.
      if (fresh?.models.length && !(isLocal(profile) && catalog.models.length) &&
          ['cloudBusy','cloudOffline','rate','cloudError','malformedCatalog','offline','provider','stream',
            'studioOffline','studioError','studioService','lmOffline','lmError'].includes(issue)) {
        return catalogReasoning({ ...fresh, ...preferences, profile: isLocal(profile) ? { ...profile, available: false } : profile,
          refreshedAt, issue, cached: true }, now)
      }
      return catalogReasoning({ ...catalog, ...preferences, refreshedAt }, now, fresh)
    } catch { /* A corrupt or unwritable cache must not take down live discovery. */ }
    return { ...catalog, ...preferences, ...(!issue && { refreshedAt: now }) }
  }

  saveProfile(profile: Profile, ref: string | null) {
    check(profile.id !== 'ollama' || (profile.provider === 'ollama' && isLocal(profile) &&
      profile.authorization === 'none' && ref === null), 'profile')
    const result = this.db.prepare(`INSERT INTO profiles (id,label,provider,destination,authorization,usage,account,credentialRef,available)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET label=excluded.label,account=excluded.account,
      authorization=excluded.authorization,usage=excluded.usage,
      destination=excluded.destination,credentialRef=excluded.credentialRef,available=excluded.available
      WHERE profiles.provider=excluded.provider AND
        (profiles.authorization=excluded.authorization OR profiles.provider='compatible')`)
      .run(profile.id, profile.label, profile.provider, profile.destination, profile.authorization, profile.usage,
        profile.account, ref, +profile.available)
    check(result.changes === 1, 'profile')
  }

  removeKey(id: string) {
    this.forgetCatalog(id)
    const result = this.db.prepare("DELETE FROM profiles WHERE id=? AND authorization='apiKey'").run(id)
    check(result.changes, 'profile')
  }

  hostId() {
    const row = this.db.prepare('SELECT hostId FROM workspace WHERE singleton=1').get()
    if (typeof row?.hostId === 'string') {
      check(/^urn:uuid:[a-f0-9-]{36}$/.test(row.hostId), 'storage')
      return row.hostId
    }
    const hostId = 'urn:uuid:' + randomUUID()
    this.db.prepare('UPDATE workspace SET hostId=? WHERE singleton=1').run(hostId)
    return hostId
  }

  registrations(): Registration[] {
    return this.db.prepare('SELECT * FROM registrations ORDER BY rowid').all() as unknown as Registration[]
  }

  saveRegistration(profile: Profile, registration: Registration, ref: string | null) {
    this.transaction(() => {
      const { profileId, clientId, subjectHash, state, welcomed } = registration
      check(profile.id === profileId && profile.authorization === 'oauth', 'profile')
      this.saveProfile(profile, ref)
      const result = this.db.prepare(`INSERT INTO registrations VALUES (?,?,?,?,?)
        ON CONFLICT(profileId) DO UPDATE SET state=excluded.state, welcomed=excluded.welcomed
        WHERE clientId=excluded.clientId AND subjectHash=excluded.subjectHash`)
        .run(profileId, clientId, subjectHash, state, welcomed)
      check(result.changes, 'signInAccount')
    })
  }

  setAvailability(id: string, available: boolean) {
    this.db.prepare('UPDATE profiles SET available=? WHERE id=? AND available!=?').run(+available, id, +available)
  }

  byOperation(operationId: string): Attempt | null {
    const row = this.db.prepare('SELECT * FROM attempts WHERE operationId=?').get(this.operation(operationId))
    if (!row) return null
    return {
      ...row as unknown as Attempt, operationId, inputIds: JSON.parse(row.inputIds as string),
      route: JSON.parse(row.route as string)
    }
  }

  hasOpen(id: string) {
    return Boolean(this.db.prepare("SELECT 1 FROM attempts WHERE conversationId=? AND status IN ('pending','streaming')").get(id))
  }

  commit({ attempt: a, newPrompt, selectionAtStart, sent }: Prepared) {
    this.transaction(() => {
      check(!this.hasOpen(a.conversationId), 'busy')
      const row = this.db.prepare('SELECT nextOrdinal FROM conversations WHERE id=?').get(a.conversationId)
      check(row, 'history')
      let order = Number(row.nextOrdinal)
      const insert = this.db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?)')
      if (newPrompt) {
        insert.run(a.promptId, a.conversationId, newPrompt.parentId, 'user', newPrompt.text, order++, 'completed', a.createdAt, a.createdAt)
      }
      insert.run(a.answerId, a.conversationId, a.promptId, 'assistant', '', order++, 'pending', a.createdAt, a.createdAt)
      this.db.prepare(`INSERT INTO attempts (attemptId,operationId,requestHash,conversationId,promptId,answerId,
        inputIds,route,status,createdAt,updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
        a.attemptId, this.operation(a.operationId), a.requestHash, a.conversationId, a.promptId, a.answerId,
        JSON.stringify(a.inputIds), JSON.stringify(a.route), 'pending', a.createdAt, a.createdAt)
      if (sent) {
        const { route: _route, ...data } = sent
        if (sent.recall?.included.length) {
          const { projectId,revision } = ownership(this.db,a.conversationId)
          check(sent.recall.policy === this.policy(a.conversationId),'changed')
          const recipient = this.recipient(a.route.profile)
          recordSources(this.db,a.conversationId,a.answerId,sent.recall.included.flatMap<{id:string;conversationId?:string}>(({source})=>
            source.kind==='external'?[{id:source.id},...(source.origin?[source.origin]:[])]:[source]))
          trackExternalUse(this.db,a.conversationId,a.answerId,sent.recall.included)
          if (recipient) for (const entry of sent.recall.included) {
            this.db.prepare('INSERT OR REPLACE INTO disclosures VALUES (?,?,?)').run(projectId,recipientKey(recipient,entry),revision)
          }
        }
        if (sent.sources.length) {
          const direct = sent.sources.filter(s => s.revision > 0)
          const omitted=new Set(sent.messages.filter(m=>m.memoryOmitted).map(m=>m.id))
          const previous = this.db.prepare(`SELECT DISTINCT id FROM dependent_sources WHERE conversationId=? AND
            id IN (SELECT value FROM json_each(?))`).all(a.conversationId,JSON.stringify(a.inputIds.filter(id=>!omitted.has(id))))
          recordSources(this.db,a.conversationId,a.answerId,[...direct,...previous.map(r => ({ id:String(r.id) }))])
        }
        this.db.prepare('INSERT INTO effective_inputs VALUES (?,?,?,?,?)')
          .run(a.attemptId,a.conversationId,sent.digest,JSON.stringify(sent.sources),JSON.stringify(data))
      }
      // Bind floating geometry and its separate reply in the claim transaction.
      // This send must not navigate the conversation's regular branch draft.
      if (newPrompt?.placement) {
        const { x,y,width,height }=newPrompt.placement
        const view=this.view(a.conversationId)
        view.positions[a.promptId]={x,y}
        view.positions[a.answerId]={x,y:y+height+56}
        view.sizes={...view.sizes,[a.promptId]:{width},[a.answerId]:{width}}
        this.saveView(a.conversationId,view)
      }
      const title = titleFromPrompt(newPrompt?.text)
      this.db.prepare(`UPDATE conversations SET nextOrdinal=?, updatedAt=?,
        title=CASE WHEN nextOrdinal=1 THEN ? ELSE title END,
        selectedId=CASE WHEN selectedId IS ? THEN ? ELSE selectedId END WHERE id=?`)
        .run(order, a.createdAt, title, this.client || newPrompt?.placement || sent?.replayOf ? '' : selectionAtStart, a.answerId, a.conversationId)
      if (this.client && !newPrompt?.placement && !sent?.replayOf) {
        const selection=this.db.prepare('SELECT selectedId FROM client_views WHERE client=? AND conversationId=?')
          .get(this.client,a.conversationId)?.selectedId ?? null
        if (selection===selectionAtStart) this.select(a.conversationId,a.answerId)
      }
    })
  }

  // App Server returns IDs after the operation claim. Keep the association
  // separate from the immutable route, request digest and input snapshot.
  bindRuntime(run:import('../../core/runtime').RuntimeBinding) {
    const result=this.db.prepare(`INSERT INTO runtime_runs(attemptId,threadId,turnId,branch)
      SELECT attemptId,?,?,? FROM attempts WHERE attemptId=? AND conversationId=? AND promptId=? AND answerId=?
      AND status='pending' AND json_extract(route,'$.profile.provider')='codex'`)
      .run(run.threadId,run.turnId,run.branch,run.attemptId,run.conversationId,run.promptId,run.answerId)
    check(result.changes===1,'storage')
  }

  private writeProgress(p: Progress): boolean {
    const now = Date.now()
    const result = this.db.prepare(`UPDATE attempts SET status=?, reportedModel=?, failure=?, updatedAt=?
      WHERE attemptId=? AND answerId=? AND conversationId=? AND status IN ('pending', 'streaming')`)
      .run(p.status, p.reportedModel, p.failure, now, p.attemptId, p.answerId, p.conversationId)
    if (!result.changes) return false
    const answer = this.db.prepare('UPDATE messages SET text=?, status=?, updatedAt=? WHERE id=? AND conversationId=?')
      .run(p.grounded?'[Google-grounded answer · available in desktop chat history only]':p.text, p.status, now, p.answerId, p.conversationId)
    check(answer.changes, 'storage')
    if(p.grounded && p.results){
      // A common 180-day upper bound for Maps and Search history. Search
      // suggestions and provider links stay in memory during this session.
      this.db.prepare('INSERT INTO display_answers VALUES(?,?,?)').run(p.answerId,p.text,now+180*86400000)
      persistResults(this.db,p.answerId,{...p.results,sources:[]},p.fileBytes ?? [])
    }else if(p.results)persistResults(this.db,p.answerId,p.results,p.fileBytes ?? [])
    if(p.results && (p.grounded || p.results.sources.some(s=>s.temporary))){
      if(this.liveLinks.size>=256)this.liveLinks.delete(this.liveLinks.keys().next().value!)
      this.liveLinks.set(p.answerId,{sources:p.results.sources,grounded:!!p.grounded})
    }
    this.db.prepare('UPDATE conversations SET updatedAt=? WHERE id=?').run(now, p.conversationId)
    if(p.status==='completed' && !p.grounded)captureCompleted(this.db,p.conversationId,p.answerId,this.client)
    return true
  }

  save(progress: Progress) {
    return this.transaction(() => this.writeProgress(progress))
  }
}
