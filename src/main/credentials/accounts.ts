import { createHash, randomUUID } from 'node:crypto'
import type { Issue, PlanState, Profile } from '../../core/contracts'
import { uid } from '../../core/graph'
import { check, Fault, publicIssue } from '../../core/errors'
import { API } from '../providers/http'
import type { Registration, SQLiteStore } from '../storage'
import { PLAN_SCOPE } from './authorization'
import type { Grant, OAuth } from './oauth'
import type { Vault } from './vault'

const identity = (subject: string) => createHash('sha256').update(subject).digest('hex')
const planProfile = {
  provider: 'openai', destination: API, authorization: 'oauth', usage: 'Using ChatGPT plan'
} as const

const issueFor: Record<Exclude<PlanState, 'authorized'>, Issue> = {
  noPlan: 'noPlan', disconnected: 'signIn', expired: 'signInExpired', denied: 'signInDenied',
  unsupported: 'planUnsupported', limited: 'planLimit'
}

export class Accounts {
  private login?: { id: string | null; controller: AbortController }
  private readonly renewals = new Map<string, Promise<Grant>>()
  private readonly leaving = new Set<string>()
  private readonly lifetime = new AbortController()

  constructor(private readonly store: SQLiteStore, private readonly vault: Vault, private readonly oauth: OAuth,
              private readonly loginTimeout = 180_000) {}

  private registration(id: string) {
    const registration = this.store.registrations().find(r => r.profileId === id)
    check(registration, 'profile')
    return registration
  }

  private profile(registration: Registration) {
    const id = registration.profileId
    const profile = this.store.profiles().find(p => p.id === id)
    check(uid.safeParse(id).success && (registration.state === 'authorized' || Object.hasOwn(issueFor, registration.state)), 'profile')
    check(profile && profile.provider === planProfile.provider && profile.destination === API &&
      profile.authorization === 'oauth' && profile.usage === planProfile.usage && profile.account, 'profile')
    const ref = this.store.credentialRef(id)
    const missing = !ref || !this.vault.has(ref)
    const state: PlanState = this.leaving.has(id) || (missing && !['expired', 'denied', 'unsupported'].includes(registration.state))
      ? 'disconnected' : registration.state
    return { ...profile, planState: state, available: state === 'authorized' }
  }

  profiles() {
    // A malformed legacy registration cannot disable another connection.
    // Keep its row for recovery and reject any direct request for that ID.
    return this.store.registrations().flatMap(registration => {
      try { return [this.profile(registration)] }
      catch (error) {
        if (error instanceof Fault && error.issue === 'profile') return []
        throw error
      }
    })
  }

  async checkPlan(id: string) {
    const registration = this.registration(id)
    const state = this.profile(registration).planState
    if (state !== 'authorized') throw new Fault(issueFor[state])
    check(this.login?.id !== id, 'signInBusy')
    // Verify the local binding before commit. Only dispatch or an explicitly
    // requested catalog lookup is allowed to perform a network refresh.
    const grant = await this.read(registration)
    check(!this.leaving.has(id) && this.login?.id !== id && !this.lifetime.signal.aborted, 'signInBusy')
    check(grant, 'signIn')
    check(grant.scopes.includes(PLAN_SCOPE), 'noPlan')
    check(grant.refresh || grant.expiresAt > Date.now(), 'signInExpired')
  }

  private async read(registration: Registration) {
    const ref = this.store.credentialRef(registration.profileId)
    if (!ref) return
    const saved = await this.vault.get(ref)
    this.lifetime.signal.throwIfAborted()
    if (!saved || this.store.credentialRef(registration.profileId) !== ref) return
    check(saved.kind === 'oauth' && saved.profileId === registration.profileId &&
      saved.grant.clientId === registration.clientId && identity(saved.grant.subject) === registration.subjectHash &&
      saved.grant.hostId === this.store.hostId(), 'signInAccount')
    return saved.grant
  }

  private state(registration: Registration, state: PlanState, clear = false) {
    const profile = this.profile(registration)
    const ref = this.store.credentialRef(profile.id) ?? null
    if (clear && ref) this.vault.remove(ref)
    this.store.saveRegistration({ ...profile, available: state === 'authorized' },
      { ...registration, state }, clear ? null : ref)
  }

  async signIn(id: string | null, enablePlan: boolean) {
    check(!this.login && !this.lifetime.signal.aborted && (!id || !this.leaving.has(id)), 'signInBusy')
    const registration = id ? this.registration(id) : undefined
    if (registration) this.profile(registration)
    check(!enablePlan || registration, 'invalid')
    const controller = new AbortController()
    this.login = { id, controller }
    const timer = setTimeout(() => controller.abort(new Fault('signInTimeout')), this.loginTimeout)
    try {
      if (id) await this.renewals.get(id)?.catch(() => {})
      controller.signal.throwIfAborted()
      const previous = registration && await this.read(registration)
      controller.signal.throwIfAborted()
      const grant = await this.oauth.login({ hostId: this.store.hostId(), clientId: registration?.clientId,
        idToken: previous?.idToken, enablePlan }, controller.signal)
      controller.signal.throwIfAborted()
      const subjectHash = identity(grant.subject)
      const all = this.store.registrations()
      if (registration) {
        check(registration.clientId === grant.clientId && registration.subjectHash === subjectHash, 'signInAccount')
      } else {
        check(!all.some(r => r.clientId === grant.clientId), 'signInAccount')
      }
      // Never use email as identity. A distinct local label also disambiguates
      // two workspaces belonging to the same verified subject.
      const profileId = id ?? randomUUID()
      const account = registration ? this.profile(registration).account! : 'Account ' + (all.length + 1)
      const enabled = grant.scopes.includes(PLAN_SCOPE)
      const profile: Profile = { ...planProfile, id: profileId, label: 'ChatGPT · ' + account, account,
        planState: enabled ? 'authorized' : 'noPlan', available: enabled }
      const welcomed = all.some(r => r.subjectHash === subjectHash && r.welcomed)
      const newRegistration: Registration = { profileId, subjectHash, clientId: grant.clientId,
        state: enabled ? 'authorized' : 'noPlan', welcomed: Number(enabled || welcomed) }
      const old = this.store.credentialRef(profileId)
      const ref = randomUUID()
      await this.vault.put(ref, { kind: 'oauth', profileId, grant })
      try {
        controller.signal.throwIfAborted()
        check(this.store.credentialRef(profileId) === old, 'signInAccount')
        this.store.saveRegistration(profile, newRegistration, ref)
      }
      catch (error) { this.vault.remove(ref); throw error }
      if (old) this.vault.remove(old)
      return { profile, welcome: enabled && !welcomed }
    } catch (error) {
      if (controller.signal.aborted) throw controller.signal.reason
      const issue = publicIssue(error, 'signInInvalid')
      if (registration && !this.store.credentialRef(registration.profileId)) {
        if (issue === 'signInDenied') this.state(registration, 'denied')
        if (issue === 'planConfiguration') this.state(registration, 'unsupported')
      }
      throw new Fault(issue)
    } finally {
      clearTimeout(timer)
      this.login = undefined
    }
  }

  cancel() {
    this.login?.controller.abort(new Fault('signInCancelled'))
  }

  private async rotate(registration: Registration, previous: Grant) {
    const id = registration.profileId
    const save = async (grant: Grant) => {
      this.lifetime.signal.throwIfAborted()
      const ref = this.store.credentialRef(id)
      check(ref && (await this.read(registration))?.refresh === previous.refresh, 'signInAccount')
      await this.vault.put(ref, { kind: 'oauth', profileId: id, grant })
      this.lifetime.signal.throwIfAborted()
    }
    try {
      const grant = await this.oauth.refresh(previous, this.lifetime.signal, save)
      await save(grant)
      if (!grant.scopes.includes(PLAN_SCOPE)) this.state(registration, 'noPlan')
      else if (registration.state === 'expired') this.state(registration, 'authorized')
      return grant
    } catch (error) {
      if (!this.lifetime.signal.aborted) {
        const issue = publicIssue(error)
        if (issue === 'signInExpired') this.state(registration, 'expired', true)
        // Pause instead of retrying a consumed grant. Keep the previous
        // verified identity for reauthorization of this same registration.
        if (issue === 'signInInvalid' || issue === 'signInAccount' || issue === 'signInDenied') this.state(registration, 'expired')
        if (issue === 'planConfiguration') this.state(registration, 'unsupported')
      }
      throw error
    }
  }

  private async currentGrant(registration: Registration, recheck: boolean) {
    const grant = await this.read(registration)
    check(!this.leaving.has(registration.profileId) && !this.lifetime.signal.aborted, 'signIn')
    if (recheck) check(grant?.pending?.tokens.idToken, 'signInExpired')
    check(grant, 'signIn')
    check(grant.scopes.includes(PLAN_SCOPE), 'noPlan')
    const now = Date.now()
    if (now >= grant.expiresAt && !grant.refresh) {
      this.state(registration, 'expired', true)
      throw new Fault('signInExpired')
    }
    if (grant.pending || (grant.refresh && now >= grant.expiresAt - 60_000 && now >= grant.earliestRefresh)) {
      return this.rotate(registration, grant)
    }
    return grant
  }

  async access(id: string, forCatalog = false) {
    check(!this.leaving.has(id) && this.login?.id !== id && !this.lifetime.signal.aborted, 'signInBusy')
    const registration = this.registration(id)
    const state = this.profile(registration).planState
    // An explicit model refresh can recheck a pending identity after a clock
    // correction. A paused session cannot dispatch or reuse the old token.
    const recheck = forCatalog && state === 'expired'
    if (state !== 'authorized' && !(forCatalog && state === 'limited') && !recheck) throw new Fault(issueFor[state])
    // Share the read as well as the exchange so two overlapping decryptions
    // cannot both try to spend the same single-use refresh token.
    const request = this.renewals.get(id) ?? this.currentGrant(registration, recheck)
    this.renewals.set(id, request)
    let grant: Grant
    try { grant = await request }
    finally { if (this.renewals.get(id) === request) this.renewals.delete(id) }
    check(!this.leaving.has(id) && !this.lifetime.signal.aborted, 'signIn')
    check(grant.scopes.includes(PLAN_SCOPE), 'noPlan')
    check(grant.expiresAt > Date.now(), 'cloudBusy')
    return grant.access
  }

  async observed(id: string, access: string, issue: Issue | null) {
    const stale = () => this.lifetime.signal.aborted || this.leaving.has(id) || this.login?.id === id
    if (stale()) return
    if (this.renewals.has(id)) await this.renewals.get(id)?.catch(() => {})
    if (stale()) return
    const registration = this.registration(id)
    const grant = await this.read(registration)
    if (stale() || this.renewals.has(id) || grant?.access !== access || grant.pending) return
    if (!issue && registration.state === 'limited') this.state(registration, 'authorized')
    if (issue === 'planLimit') this.state(registration, 'limited')
    if (issue === 'noPlan') this.state(registration, 'noPlan')
    if (issue === 'planConfiguration' || issue === 'planUnsupported') this.state(registration, 'unsupported')
    // A generic admission failure pauses the profile without deleting a
    // renewable session. Only a confirmed disconnection clears its credentials.
    if (issue === 'signIn') this.state(registration, 'expired')
    if (issue === 'signInExpired') this.state(registration, 'expired', true)
  }

  async signOut(id: string) {
    const registration = this.registration(id)
    check(!this.leaving.has(id), 'signInBusy')
    this.leaving.add(id)
    if (this.login?.id === id) this.cancel()
    try {
      // Wait for an in-progress rotation so revocation uses the newest token.
      await this.renewals.get(id)?.catch(() => {})
      this.lifetime.signal.throwIfAborted()
      let revoked = false
      try {
        const grant = await this.read(registration)
        if (grant) revoked = await this.oauth.revoke(grant, this.lifetime.signal)
      } finally {
        if (!this.lifetime.signal.aborted) this.state(registration, 'disconnected', true)
      }
      return { revoked }
    } finally { this.leaving.delete(id) }
  }

  usage() { return this.oauth.usage() }

  close() {
    this.cancel()
    this.lifetime.abort()
    // If the window closes during remote revocation, finish the user's local
    // sign-out synchronously before the archive closes.
    for (const id of this.leaving) {
      try { this.state(this.registration(id), 'disconnected', true) }
      catch { /* closing the archive must still proceed */ }
    }
  }
}
