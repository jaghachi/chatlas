import { isLocal, issues, type Catalog, type Issue, type Profile } from '../../core/contracts'

// A local server without authentication is often marked unavailable until
// its first successful discovery. A locked account needs user action first.
export function credentialIssue(profile: Profile, hub: boolean): Issue | undefined {
  if (profile.authorization === 'none' || profile.available) return
  if (hub) return 'hubLocked'
  if (profile.authorization === 'apiKey') {
    if (profile.provider === 'unsloth') return 'studioKey'
    return isLocal(profile) ? 'localKey' : 'keyRequired'
  }
  switch (profile.planState) {
    case 'expired': return 'signInExpired'
    case 'denied': return 'signInDenied'
    case 'noPlan': return 'noPlan'
    case 'unsupported': return 'planUnsupported'
    case 'limited': return 'planLimit'
    default: return 'signIn'
  }
}

const retryable = new Set<Issue>([
  'offline', 'missing', 'lmOffline', 'lmEmpty', 'lmChanged', 'studioOffline', 'studioEmpty',
  'studioBusy', 'studioChanged', 'cloudOffline', 'cloudBusy', 'disconnected', 'expiredCatalog'
])

export function needsModelCheck(profile: Profile, catalog: Catalog | undefined, hub: boolean, retry: boolean) {
  if (profile.id === 'chatgpt') return false
  const blocked = credentialIssue(profile, hub)
  // The plan adapter can verify whether a previous usage limit has reset.
  if (!catalog) return !blocked || blocked === 'planLimit'
  if (!retry || !catalog.issue) return false
  // A keyed compatible server also reports available=false on a network
  // failure. Its earlier result distinguishes this from a missing key.
  if (blocked && !(blocked === 'localKey' && profile.provider === 'compatible')) return false
  return retryable.has(catalog.issue) || (isLocal(profile) && catalog.issue === 'catalog')
}

export function modelStatus(profile: Profile, catalog: Catalog | undefined, checking: boolean, hub: boolean) {
  if (checking) return 'Checking…'
  const issue = catalog?.issue ?? credentialIssue(profile, hub)
  if (issue) return (catalog?.cached ? 'Cached catalog. ' : '') + issues[issue]
  if (!catalog) return 'Waiting to check…'
  const active = catalog.studio?.active
  if (active) return 'Active model is ' + (catalog.names?.[active] ?? active)
  if (catalog.studio) return 'No active model'
  return catalog.models.length + (catalog.models.length === 1 ? ' model' : ' models')
}
