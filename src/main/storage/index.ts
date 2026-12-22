import { createHash, randomUUID } from 'node:crypto'
import { closeSync, openSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { indexMessages } from '../../core/conversations'
import type { Archive, Catalog, Conversation, Message, Organizer, PlanState, Profile, Route, View } from '../../core/contracts'
import { isLocal } from '../../core/contracts'
import { accessDenied, catalogLifetime, catalogReasoning, rejectReasoning, resolveReasoning } from '../../core/capabilities'
import { check, Fault } from '../../core/errors'
import type { Attempt, Prepared, Progress, Repository } from '../../core/repository'
import { importBatch } from './import'
import { migrate } from './schema'

const summary = 'id, title, selectedId, createdAt, updatedAt, importedArchive, importedProject'
const digest = (...values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex')
export interface Registration {
  profileId: string
  clientId: string
  subjectHash: string
  state: PlanState
  welcomed: number
}
const messagesQuery = `
  SELECT m.*, i.model AS importedModel, a.attemptId, a.reportedModel, a.failure, a.status AS attemptStatus,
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
  WHERE m.conversationId = ? ORDER BY m.ordinal`

type Row = Omit<Message, 'generation'> & NonNullable<Message['generation']> & { attemptStatus: string; importedModel: string | null }
function toMessage(row: Row): Message {
  const { attemptId, profileId, legacyModelId, reportedModel, failure, provider, label, account, usage,
    model, attemptStatus, importedModel, ...message } = row
  if (message.role === 'assistant' && importedModel !== null && !attemptId) {
    return { ...message, generation: { attemptId: message.id, provider: 'openai', label: 'ChatGPT',
      account: null, usage: 'Imported', model: importedModel, reportedModel: null, failure: null } }
  }
  check(message.role === 'user' ? !attemptId : attemptId && message.status === attemptStatus, 'history')
  return { ...message, generation: attemptId ? { attemptId, profileId, legacyModelId, reportedModel,
    failure, provider, label, account, usage, model } : null }
}

export class SQLiteStore implements Repository {
  private readonly db: DatabaseSync

  constructor(filename: string) {
    // SQLite derives the mode of its WAL and shared memory files from the
    // database. Create it privately even when the desktop user has umask 022.
    if (filename !== ':memory:' && process.platform !== 'win32') closeSync(openSync(filename, 'a', 0o600))
    this.db = new DatabaseSync(filename)
    try {
      this.db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 3000')
      this.transaction(() => {
        migrate(this.db)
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

  close() { this.db.close() }

  private transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = run()
      this.db.exec('COMMIT')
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
    this.db.prepare('UPDATE workspace SET organizer=?').run(JSON.stringify(value))
  }

  importChats(rows: unknown[]) {
    return this.transaction(() => importBatch(this.db, rows))
  }

  list() {
    const currentId = this.db.prepare('SELECT currentId FROM workspace').get()!.currentId as string | null
    const conversations = this.db.prepare(`SELECT ${summary} FROM conversations ORDER BY updatedAt DESC, rowid DESC`).all()
    return { currentId, conversations: conversations as unknown as Conversation[] }
  }

  create() {
    const id = randomUUID()
    const now = Date.now()
    return this.transaction(() => {
      this.db.prepare('INSERT INTO conversations(id, title, createdAt, updatedAt) VALUES (?, ?, ?, ?)')
        .run(id, 'New conversation', now, now)
      this.activate(id)
      return id
    })
  }

  read(id: string): Archive {
    const conversation = this.db.prepare(`SELECT ${summary} FROM conversations WHERE id=?`).get(id) as unknown as Conversation
    check(conversation, 'history')
    const rows = this.db.prepare(messagesQuery).all(id) as unknown as Row[]
    const messages = rows.map(toMessage)
    const indexed = indexMessages(messages, id)
    check(conversation.selectedId === null || indexed.has(conversation.selectedId), 'history')
    const saved = this.db.prepare('SELECT data FROM views WHERE conversationId=?').get(id)
    const view: View = saved ? JSON.parse(saved.data as string) : { collapsed: [], positions: {}, viewport: null }
    return { conversation, messages, view }
  }

  activate(id: string) {
    this.db.prepare('UPDATE workspace SET currentId=? WHERE singleton=1').run(id)
  }

  select(conversationId: string, messageId: string) {
    const result = this.db.prepare(`UPDATE conversations SET selectedId=? WHERE id=?
      AND EXISTS (SELECT 1 FROM messages WHERE conversationId=? AND id=?)`)
      .run(messageId, conversationId, conversationId, messageId)
    check(result.changes, 'history')
  }

  saveView(conversationId: string, view: View) {
    const ids = new Map(this.db.prepare('SELECT id, status FROM messages WHERE conversationId=?')
      .all(conversationId).map(row => [row.id, row.status]))
    check([...view.collapsed, ...Object.keys(view.positions), ...Object.keys(view.sizes ?? {})].every(id => ids.has(id)), 'history')
    check(!view.draft?.parentId || ids.has(view.draft.parentId), 'history')
    check(view.pinned?.every(id => ids.get(id) === 'completed') ?? true, 'history')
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

  private catalogScope({ id, destination, provider, authorization }: Profile) {
    const ref = this.credentialRef(id)
    if (authorization !== 'none' && !ref) return
    return digest(id, destination, provider, authorization, ref)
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
    const { models, capabilities, names, efforts, returned, excluded, studio } = catalog
    const data = JSON.stringify({ models, capabilities, names, efforts, returned, excluded, studio })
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
      if (!isLocal(id) && issue === 'malformedCatalog' && catalog.returned) {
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
      if (fresh?.models.length && !(isLocal(id) && catalog.models.length) &&
          ['cloudBusy','cloudOffline','rate','cloudError','malformedCatalog','offline','provider','stream',
            'studioOffline','studioError','studioService','lmOffline','lmError'].includes(issue)) {
        return catalogReasoning({ ...fresh, ...preferences, profile: isLocal(id) ? { ...profile, available: false } : profile,
          refreshedAt, issue, cached: true }, now)
      }
      return catalogReasoning({ ...catalog, ...preferences, refreshedAt }, now, fresh)
    } catch { /* A corrupt or unwritable cache must not take down live discovery. */ }
    return { ...catalog, ...preferences, ...(!issue && { refreshedAt: now }) }
  }

  saveProfile(profile: Profile, ref: string | null) {
    check(profile.id !== 'ollama', 'profile')
    this.db.prepare(`INSERT INTO profiles (id,label,provider,destination,authorization,usage,account,credentialRef,available)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET label=excluded.label,account=excluded.account,
      destination=excluded.destination,credentialRef=excluded.credentialRef,available=excluded.available`)
      .run(profile.id, profile.label, profile.provider, profile.destination, profile.authorization, profile.usage,
        profile.account, ref, +profile.available)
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
    const row = this.db.prepare('SELECT * FROM attempts WHERE operationId=?').get(operationId)
    if (!row) return null
    return {
      ...row as unknown as Attempt, inputIds: JSON.parse(row.inputIds as string),
      route: JSON.parse(row.route as string)
    }
  }

  hasOpen(id: string) {
    return Boolean(this.db.prepare("SELECT 1 FROM attempts WHERE conversationId=? AND status IN ('pending','streaming')").get(id))
  }

  commit({ attempt: a, newPrompt, selectionAtStart }: Prepared) {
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
        a.attemptId, a.operationId, a.requestHash, a.conversationId, a.promptId, a.answerId,
        JSON.stringify(a.inputIds), JSON.stringify(a.route), 'pending', a.createdAt, a.createdAt)
      const title = Array.from(newPrompt?.text.trim().replace(/\s+/g, ' ').slice(0, 128) ?? '').slice(0, 64).join('')
      this.db.prepare(`UPDATE conversations SET nextOrdinal=?, updatedAt=?,
        title=CASE WHEN nextOrdinal=1 THEN ? ELSE title END,
        selectedId=CASE WHEN selectedId IS ? THEN ? ELSE selectedId END WHERE id=?`)
        .run(order, a.createdAt, title, selectionAtStart, a.answerId, a.conversationId)
    })
  }

  private writeProgress(p: Progress): boolean {
    const now = Date.now()
    const result = this.db.prepare(`UPDATE attempts SET status=?, reportedModel=?, failure=?, updatedAt=?
      WHERE attemptId=? AND answerId=? AND conversationId=? AND status IN ('pending', 'streaming')`)
      .run(p.status, p.reportedModel, p.failure, now, p.attemptId, p.answerId, p.conversationId)
    if (!result.changes) return false
    const answer = this.db.prepare('UPDATE messages SET text=?, status=?, updatedAt=? WHERE id=? AND conversationId=?')
      .run(p.text, p.status, now, p.answerId, p.conversationId)
    check(answer.changes, 'storage')
    this.db.prepare('UPDATE conversations SET updatedAt=? WHERE id=?').run(now, p.conversationId)
    return true
  }

  save(progress: Progress) {
    return this.transaction(() => this.writeProgress(progress))
  }
}
