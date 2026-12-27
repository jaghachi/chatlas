import { randomUUID } from 'node:crypto'
import { type Connections, LOCAL, type Provider } from '../../core/connections'
import { isLocal, localProviderForId, type Catalog, type LocalInput, type Profile } from '../../core/contracts'
import { check } from '../../core/errors'
import type { Vault } from '../credentials/vault'
import { studioPort } from '../guards'
import type { SQLiteStore } from '../storage'
import { Compatible } from './compatible'
import { LMStudio } from './lmstudio'
import { OllamaInstance } from './ollama'
import { Studio } from './studio'

// Older workspaces seeded a placeholder Ollama row and never persisted LM
// Studio's connection. Keep previously used IDs for chat and model settings.
function adoptLegacy(store: SQLiteStore) {
  const seed = store.profiles().find(p => p.id === LOCAL.id)
  if (!seed || seed.usage !== LOCAL.usage || seed.provider !== LOCAL.provider ||
      seed.destination !== LOCAL.destination || seed.authorization !== 'none') return
  store.atomic(db => {
    const used = (id: string) => db.prepare(`
      SELECT 1 FROM model_catalogs WHERE profileId=?
      UNION ALL SELECT 1 FROM owner_state WHERE json_extract(settings,'$.profileId')=?
      UNION ALL SELECT 1 FROM attempts WHERE json_extract(route,'$.profile.id')=? LIMIT 1
    `).get(id, id, id)
    if (seed.available || used(seed.id)) store.saveProfile({ ...seed, usage: 'Ollama · loopback' }, null)
    else db.prepare('DELETE FROM profiles WHERE id=?').run(seed.id)
    if (used('lmstudio') && store.credentialRef('lmstudio') === undefined)
      store.saveProfile(new LMStudio().profile(), null)
  })
}

// The host owns the adapter map. Never let the renderer pass an origin or
// supply a new profile ID. Probe changes before replacing a working profile.
export class LocalProfiles {
  private get adapters() { return this.connections.localAdapters }
  private changing = false

  constructor(private readonly store: SQLiteStore, private readonly vault: Vault,
              private readonly connections: Connections, private readonly defaultOllama: Provider) {
    adoptLegacy(store)
    for (const profile of store.profiles()) {
      const port = Number(profile.destination.split(':').at(-1))
      if (!isLocal(profile) || !studioPort(port) || profile.destination !== 'http://127.0.0.1:' + port ||
          profile.account !== null || localProviderForId(profile.id) !== profile.provider) continue
      if (profile.provider === 'unsloth' && profile.authorization === 'apiKey')
        connections.register(new Studio(store, vault, profile.id, this.adapters))
      else if (profile.provider === 'compatible' && profile.authorization !== 'oauth') {
        const ref = store.credentialRef(profile.id)
        connections.register(this.compatible({ ...profile, available: Boolean(ref && vault.has(ref)) }, port, ref))
      } else if ((profile.provider === 'ollama' || profile.provider === 'lmstudio') &&
                 profile.authorization === 'none') connections.register(this.native(profile, port))
    }
  }

  private native(profile: Profile, port: number) {
    if (profile.provider === 'lmstudio') return new LMStudio(port, profile.id, profile.label)
    check(profile.provider === 'ollama', 'profile')
    return new OllamaInstance(profile, profile.id === LOCAL.id && profile.destination === LOCAL.destination
      ? this.defaultOllama : undefined)
  }

  private async readKey(id: string, port: number, ref?: string | null) {
    const credential = ref && await this.vault.get(ref)
    check(ref && ref === this.store.credentialRef(id) && credential && credential.kind === 'compatible' &&
      credential.profileId === id && credential.port === port, 'localKey')
    return credential.key
  }

  private compatible(profile: Profile, port: number, ref?: string | null) {
    return new Compatible(profile, async () => profile.authorization === 'apiKey'
      ? this.readKey(profile.id, port, ref) : undefined, ref ?? undefined)
  }

  studio(id = 'unsloth') {
    const adapter = this.adapters.get(id)
    check(adapter instanceof Studio, 'profile')
    return adapter
  }

  async save(input: LocalInput, legacyStudio = false): Promise<Catalog> {
    const { provider, port, label, authenticated } = input
    check(!this.changing, 'changed')
    check(studioPort(port) && (!input.id || localProviderForId(input.id) === provider), 'profile')
    const id = input.id ?? (legacyStudio ? 'unsloth' : provider + ':' + randomUUID())
    const existing = this.adapters.get(id)
    check(input.id ? existing : !existing, 'profile')
    check(!legacyStudio || provider === 'unsloth', 'profile')
    check(!this.store.profiles().some(p => isLocal(p) && p.id !== id &&
      p.label.toLowerCase() === label.toLowerCase()), 'duplicateLabel')
    this.changing = true
    try {
      if (provider === 'unsloth') {
        const studio = existing ? this.studio(id) : new Studio(this.store, this.vault, id, this.adapters)
        const result = await studio.connect({ port, label, key: input.key })
        this.connections.register(studio, !!existing)
        return this.store.recordCatalog(result)
      }
      const profile: Profile = {
        id, label, provider, destination: 'http://127.0.0.1:' + port,
        authorization: authenticated ? 'apiKey' : 'none', available: false, account: null,
        usage: provider === 'ollama' ? 'Ollama · loopback' : provider === 'lmstudio' ? 'LM Studio · loopback' : 'Local'
      }
      const old = this.store.credentialRef(id)
      const ref = authenticated ? input.key ? randomUUID() : old : null
      check(!authenticated || (provider === 'compatible' && ref), 'localKey')
      const adapter = provider === 'compatible'
        ? new Compatible(profile, async () => authenticated ? input.key ?? this.readKey(id, port, old) : undefined)
        : this.native(profile, port)
      const result = await adapter.catalog()
      const issue = result.issue
      if (issue) check((issue === 'missing' && result.returned !== undefined) || issue === 'lmEmpty' || issue === 'catalog' ||
        (issue === 'malformedCatalog' && result.models.length > 0), issue)
      if (ref && input.key) await this.vault.put(ref, { kind: 'compatible', profileId: id, port, key: input.key })
      try { this.store.saveProfile(result.profile, ref ?? null) }
      catch (error) {
        if (ref && ref !== old) this.vault.remove(ref)
        throw error
      }
      // The retained adapter never closes over a key from the form.
      this.connections.register(provider === 'compatible' ? this.compatible(result.profile, port, ref) : adapter, !!existing)
      if (old && old !== ref) this.vault.remove(old)
      return this.store.recordCatalog(result)
    } finally { this.changing = false }
  }

  remove(id: string) {
    const adapter = this.adapters.get(id)
    check(adapter, 'profile')
    check(!this.changing && (!(adapter instanceof Studio) || !adapter.isBusy()), 'studioBusy')
    const ref = this.store.credentialRef(id)
    this.store.atomic(db => {
      this.store.forgetCatalog(id)
      check(db.prepare('DELETE FROM profiles WHERE id=? AND provider=?').run(id, adapter.profile().provider).changes, 'profile')
      db.prepare("UPDATE owner_state SET settings=NULL WHERE json_extract(settings,'$.profileId')=?").run(id)
    })
    this.connections.unregister(id)
    if (ref) this.vault.remove(ref)
  }
}
