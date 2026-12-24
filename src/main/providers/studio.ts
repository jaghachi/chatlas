import { textMessages } from './history'
import { chatFunctions } from './functionCalls'
import { protectCredential } from './framing'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { modelBudget, resolveReasoning } from '../../core/capabilities'
import type { StudioConnection, StreamEvent } from '../../core/connections'
import type { ToolRound } from '../../core/toolLoop'
import type { Catalog, Input, Profile, Route } from '../../core/contracts'
import { check, Fault, publicIssue } from '../../core/errors'
import type { Vault } from '../credentials/vault'
import { studioPort } from '../guards'
import type { SQLiteStore } from '../storage'
import { studioChat, studioHealth, studioJSON } from './studioHttp'
import { startStudio } from './studioLauncher'
import { studioDownloads, studioStatus, type StudioSession } from './studioModels'
import { chatControls } from './localMetadata'

function profile(port = 8888, available = false): Profile {
  return {
    id: 'unsloth', provider: 'unsloth', label: 'Unsloth Studio', authorization: 'apiKey',
    destination: 'http://127.0.0.1:' + port, account: null, usage: 'Local', available
  }
}

export class Studio implements StudioConnection {
  readonly functions=true
  private changing = false
  private loading = false
  private replies = 0
  private labels: Record<string, string> = {}
  private revision = 0

  constructor(private readonly store: SQLiteStore, private readonly vault: Vault) {}

  profile() {
    const record = this.store.profiles().find(p => p.id === 'unsloth')
    if (!record) return profile()
    const port = Number(record.destination.split(':').at(-1))
    const ref = this.store.credentialRef('unsloth')
    check(record.provider === 'unsloth' && record.destination === profile(port).destination && studioPort(port), 'profile')
    return profile(port, Boolean(ref && this.vault.has(ref)))
  }

  private async credentials(port?: number) {
    const revision = this.revision
    const ref = this.store.credentialRef('unsloth')
    const credential = ref && await this.vault.get(ref)
    check(revision === this.revision && ref === this.store.credentialRef('unsloth'), 'studioChanged')
    check(ref && credential && credential.kind === 'studio' && credential.profileId === 'unsloth' &&
      (port === undefined || port === credential.port) &&
      this.profile().destination === profile(credential.port).destination, 'studioKey')
    return { port: credential.port, key: credential.key, ref, revision }
  }

  private async exclusive<T>(work: () => Promise<T>) {
    check(!this.changing && !this.replies, 'studioBusy')
    this.revision++
    this.changing = true
    try { return await work() }
    finally { this.changing = false }
  }

  start(port: number) {
    return this.exclusive(() => startStudio(port))
  }

  connect({ port, key }: { port: number; key?: string }) {
    return this.exclusive(async () => {
      const session = key ? { port, key, revision: this.revision } : await this.credentials(port)
      const result = await this.browse(session)
      if (key) {
        const old = this.store.credentialRef('unsloth')
        const ref = randomUUID()
        await this.vault.put(ref, { kind: 'studio', profileId: 'unsloth', port, key })
        try { this.store.saveProfile(result.profile, ref) }
        catch (error) { this.vault.remove(ref); throw error }
        if (old) this.vault.remove(old)
      }
      this.labels = result.names ?? {}
      return result
    })
  }

  forget() {
    check(!this.changing && !this.replies, 'studioBusy')
    this.revision++
    const ref = this.store.credentialRef('unsloth')
    if (ref) {
      this.vault.remove(ref)
      this.store.removeKey('unsloth')
    }
    this.labels = {}
  }

  private async browse(session: StudioSession & { revision: number }): Promise<Catalog> {
    await studioHealth(session.port)
    check(session.revision === this.revision, 'studioChanged')
    const { models, excluded, malformed } = await studioDownloads(session)
    check(session.revision === this.revision, 'studioChanged')
    const { active, loading, capabilities, supported } = await studioStatus(session)
    if (active && !models.has(active.id)) models.set(active.id, active)
    if (active && !supported) {
      excluded.push({ id: models.get(active.id)!.label, reason: 'Active Studio model does not support streaming text chat.' })
      models.delete(active.id)
    }
    const ordered = [...models.values()].sort((a, b) =>
      Number(b.id === active?.id) - Number(a.id === active?.id) || a.label.localeCompare(b.label))
    return {
      profile: profile(session.port, true), models: ordered.map(m => m.id),
      names: Object.fromEntries(ordered.map(m => [m.id, m.label])),
      capabilities: Object.fromEntries(ordered.map(m => [m.id, m.id === active?.id ? capabilities :
        { ...chatControls(), reasoning: 'unknown', reasoningSource: 'default' }])),
      efforts: active && supported ? { [active.id]: capabilities.efforts ?? [] } : {},
      returned: ordered.length + excluded.length, excluded, refreshedAt: Date.now(),
      studio: { active: active?.id ?? null, loading, context: capabilities.runtimeContext ?? null },
      issue: loading ? 'studioBusy' : malformed ? 'malformedCatalog' :
        models.size ? null : !supported ? 'unsupported' : 'studioEmpty'
    }
  }

  async catalog(): Promise<Catalog> {
    // A late reply (including a denial) from an earlier session must not
    // change the current credential's labels, availability or cached catalog.
    const revision = this.revision
    try {
      check(!this.changing, 'studioBusy')
      const result = await this.browse(await this.credentials())
      check(revision === this.revision, 'studioChanged')
      this.labels = result.names ?? {}
      return result
    } catch (error) {
      return { profile: this.profile(), models: [], issue: revision === this.revision
        ? publicIssue(error, 'studioOffline') : 'studioChanged' }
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
    const session = await this.credentials()
    await studioHealth(session.port)
    return this.loading && session.revision === this.revision ? this.sample(session) : null
  }

  switchModel(model: string, expected: string | null) {
    return this.exclusive(async () => {
      const session = await this.credentials()
      await studioHealth(session.port)
      // Re-resolve the opaque ID in a fresh downloaded catalog. No renderer
      // value can become a path, model URL, shell command or load option.
      const target = (await studioDownloads(session)).models.get(model)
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
      this.labels = refreshed.names ?? {}
      return refreshed
    })
  }

  // The /v1 endpoint can ignore its "model" field and use the active
  // backend. Verify both status and local ownership at each send boundary.
  private async inspect(model: string) {
    check(!this.changing, 'studioBusy')
    const session = await this.credentials()
    await studioHealth(session.port)
    check(session.revision === this.revision, 'studioChanged')
    const { active, loading, capabilities, supported, gate } = await studioStatus(session)
    check(!this.changing && !loading, 'studioBusy')
    check(session.revision === this.revision && this.store.credentialRef('unsloth') === session.ref && active?.id === model, 'studioChanged')
    check(supported, 'unsupported')
    const route: Route = {
      profile: profile(session.port, true), model, modelLabel: this.labels[model] ?? active.label,
      digest: createHash('sha256').update(JSON.stringify([session.ref, model, capabilities, gate])).digest('hex'),
      capabilities, efforts: capabilities.efforts, ...modelBudget(capabilities, true), overhead: 128
    }
    return { route, session, identifier: active.identifier, gate }
  }

  async resolve(model: string) {
    return (await this.inspect(model)).route
  }

  async *stream(route: Route, messages: readonly Input[], signal: AbortSignal, round?:ToolRound, guard?:()=>void): AsyncGenerator<StreamEvent> {
    check(!this.changing, 'studioBusy')
    this.replies++
    try {
      const { route: current, session, identifier, gate } = await this.inspect(route.model)
      check(current.digest === route.digest, 'studioChanged')
      guard?.()
      const options = route.tuning
      const caps = resolveReasoning(current.capabilities!, route.capabilities, Date.now(), true, true)
      const effort = options?.effort && caps.reasoning === 'configurable' && caps.efforts?.includes(options.effort)
        ? options.effort : undefined
      const reasoning = !effort ? {} : caps.booleanEfforts?.includes(effort)
        ? { enable_thinking: effort === 'true' }
        : { reasoning_effort: effort, ...(gate && { enable_thinking: true }) }
      const wanted=route.routing?.required
      const server=wanted==='code'?'python':wanted==='shell'?'terminal':wanted==='search'?'web_search':undefined
      check(!round || caps.tools,'toolAccess')
      check(!wanted || server && !round && caps.hosted?.includes(wanted) &&
        route.routing?.native.length===1 && route.routing.native[0]===wanted,'toolAccess')
      // Studio's server loop and OpenAI-compatible function forwarding are
      // mutually exclusive. A scoped server job can expose only one tool.
      const extra=round && chatFunctions(round)
      yield* protectCredential(studioChat(session.port, session.key, identifier, {
        model:identifier,messages:[...textMessages(messages),...extra?.history??[]],tools:extra?.tools,stream:true, stream_options: { include_usage: true }, max_tokens: options?.limit,
        temperature: options?.temperature, top_p: options?.topP, top_k: options?.topK,
        ...reasoning,
        enable_tools:!!server,enabled_tools:server?[server]:[],max_tool_calls_per_message:server?1:0,
        ...(server && {auto_heal_tool_calls:false})
      },signal,round,server), session.key, 'studioStream')
    } catch (error) {
      if (error instanceof Fault) throw error
      throw new Fault('disconnected')
    } finally { this.replies-- }
  }
}
