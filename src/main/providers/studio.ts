import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import type { StudioConnection, StreamEvent } from '../../core/connections'
import type { Catalog, Input, Profile, Route } from '../../core/contracts'
import { check, Fault, publicIssue } from '../../core/errors'
import type { Vault } from '../credentials/vault'
import type { SQLiteStore } from '../storage'
import { studioChat, studioHealth, studioJSON } from './studioHttp'
import { startStudio } from './studioLauncher'
import { studioDownloads, studioStatus, type StudioSession } from './studioModels'

function profile(port = 8888, available = false): Profile {
  return {
    id: 'unsloth', provider: 'unsloth', label: 'Unsloth Studio', authorization: 'apiKey',
    destination: 'http://127.0.0.1:' + port, account: null, usage: 'Local', available
  }
}

export class Studio implements StudioConnection {
  private changing = false
  private loading = false
  private replies = 0
  private readonly labels = new Map<string, string>()

  constructor(private readonly store: SQLiteStore, private readonly vault: Vault) {}

  profile() {
    const record = this.store.profiles().find(p => p.id === 'unsloth')
    if (!record) return profile()
    const port = Number(record.destination.split(':').at(-1))
    const ref = this.store.credentialRef('unsloth')
    check(record.provider === 'unsloth' && record.destination === profile(port).destination &&
      Number.isInteger(port) && port >= 1024 && port <= 65535, 'profile')
    return profile(port, Boolean(ref && this.vault.has(ref)))
  }

  private credentials(port?: number) {
    const ref = this.store.credentialRef('unsloth')
    const credential = ref && this.vault.get(ref)
    check(ref && credential && credential.kind === 'studio' && credential.profileId === 'unsloth' &&
      (port === undefined || port === credential.port) &&
      this.profile().destination === profile(credential.port).destination, 'studioKey')
    return { port: credential.port, key: credential.key, ref }
  }

  private async exclusive<T>(work: () => Promise<T>) {
    check(!this.changing && !this.replies, 'studioBusy')
    this.changing = true
    try { return await work() }
    finally { this.changing = false }
  }

  start(port: number) {
    return this.exclusive(() => startStudio(port))
  }

  connect({ port, key }: { port: number; key?: string }) {
    return this.exclusive(async () => {
      const session = key ? { port, key } : this.credentials(port)
      const result = await this.browse(session)
      if (key) {
        const old = this.store.credentialRef('unsloth')
        const ref = randomUUID()
        this.vault.put(ref, { kind: 'studio', profileId: 'unsloth', port, key })
        try { this.store.saveProfile(result.profile, ref) }
        catch (error) { this.vault.remove(ref); throw error }
        if (old) this.vault.remove(old)
      }
      return result
    })
  }

  forget() {
    check(!this.changing && !this.replies, 'studioBusy')
    const ref = this.store.credentialRef('unsloth')
    if (ref) {
      this.vault.remove(ref)
      this.store.removeKey('unsloth')
    }
    this.labels.clear()
  }

  private async browse(session: StudioSession): Promise<Catalog> {
    await studioHealth(session.port)
    const models = await studioDownloads(session)
    const { active, loading, efforts, context, audio } = await studioStatus(session)
    if (active && !models.has(active.id)) models.set(active.id, active)
    const ordered = [...models.values()].sort((a, b) =>
      Number(b.id === active?.id) - Number(a.id === active?.id) || a.label.localeCompare(b.label))
    const names: Record<string, string> = {}
    for (const model of ordered) {
      names[model.id] = model.label
      this.labels.set(model.id, model.label)
    }
    return {
      profile: profile(session.port, true), models: ordered.map(m => m.id), names,
      efforts: active ? { [active.id]: efforts } : {},
      studio: { active: active?.id ?? null, loading, context },
      issue: loading ? 'studioBusy' : !models.size ? 'studioEmpty' :
        audio ? 'unsupported' : active && !context ? 'unknownBudget' : null
    }
  }

  async catalog(): Promise<Catalog> {
    try {
      check(!this.changing, 'studioBusy')
      return await this.browse(this.credentials())
    } catch (error) {
      return { profile: this.profile(), models: [], issue: publicIssue(error, 'studioOffline') }
    }
  }

  private async sample(session: StudioSession) {
    try {
      const data = await studioJSON(session.port, '/api/inference/load-progress', session.key)
      if (data.phase !== 'mmap') return null
      const f = data.fraction
      return typeof f === 'number' && f >= 0 && f <= 1 ? Math.round(f * 100) : 0
    } catch (error) {
      // Older builds don't expose load progress. Status remains authoritative.
      if (publicIssue(error) === 'studioError') return null
      throw error
    }
  }

  async progress() {
    if (!this.loading) return null
    const session = this.credentials()
    await studioHealth(session.port)
    return this.loading ? this.sample(session) : null
  }

  switchModel(model: string, expected: string | null) {
    return this.exclusive(async () => {
      const session = this.credentials()
      await studioHealth(session.port)
      // Re-resolve the opaque ID in a fresh downloaded catalog. No renderer
      // value can become a path, model URL, shell command or load option.
      const target = (await studioDownloads(session)).get(model)
      check(target, 'studioChanged')
      check(await this.sample(session) === null, 'studioBusy')
      const before = await studioStatus(session)
      check(!before.loading, 'studioBusy')
      check((before.active?.id ?? null) === expected, 'studioChanged')
      if (expected !== model) {
        this.loading = true
        try {
          const result = await studioJSON(session.port, '/api/inference/load', session.key,
            { model_path: target.identifier, trust_remote_code: false })
          check(result.success !== false && result.status !== 'error' && result.status !== 'failed', 'studioLoad')
          const deadline = Date.now() + 90_000
          for (;;) {
            const state = await studioStatus(session)
            if (!state.loading && state.active?.id === model) break
            check((state.loading || result.status === 'loading') && Date.now() < deadline, 'studioLoad')
            await wait(750)
          }
        } finally { this.loading = false }
      }
      const refreshed = await this.browse(session)
      check(refreshed.studio?.active === model && !refreshed.studio.loading, 'studioChanged')
      return refreshed
    })
  }

  // The /v1 endpoint can ignore its "model" field and use the active
  // backend. Verify both status and local ownership at each send boundary.
  private async inspect(model: string) {
    check(!this.changing, 'studioBusy')
    const session = this.credentials()
    await studioHealth(session.port)
    const { active, context, loading, efforts, audio } = await studioStatus(session)
    check(!this.changing && !loading, 'studioBusy')
    check(this.store.credentialRef('unsloth') === session.ref && active?.id === model, 'studioChanged')
    check(!audio, 'unsupported')
    check(context, 'unknownBudget')
    const route: Route = {
      profile: profile(session.port, true), model, modelLabel: this.labels.get(model) ?? active.label,
      digest: createHash('sha256').update(session.ref + '/' + model).digest('hex'),
      context, efforts, reserve: Math.min(2048, Math.floor(context / 4)), overhead: 128
    }
    return { route, session, identifier: active.identifier }
  }

  async resolve(model: string) {
    return (await this.inspect(model)).route
  }

  async *stream(route: Route, messages: readonly Input[], signal: AbortSignal): AsyncGenerator<StreamEvent> {
    check(!this.changing, 'studioBusy')
    this.replies++
    try {
      const { route: current, session, identifier } = await this.inspect(route.model)
      check(current.digest === route.digest && current.context === route.context, 'studioChanged')
      const options = route.tuning
      yield* studioChat(session.port, session.key, identifier, {
        model: identifier, messages, stream: true, max_tokens: route.reserve,
        temperature: options?.temperature, top_p: options?.topP, top_k: options?.topK,
        reasoning_effort: options?.effort, enable_tools: false, enabled_tools: [], max_tool_calls_per_message: 0
      }, signal)
    } catch (error) {
      if (error instanceof Fault) throw error
      throw new Fault('disconnected')
    } finally { this.replies-- }
  }
}
