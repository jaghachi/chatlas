import { isVendor,vendors } from '../../core/developer'
import { useCallback, useRef, useState } from 'react'
import { builtinProfileId, isLocal, type Profile } from '../../core/contracts'

export const canvasDefaults = { width: 544, height: 440, zoom: 100, spacing: 36, minimap: 166 }
export type CanvasDefaults = typeof canvasDefaults
export const canvasRanges: Record<keyof CanvasDefaults, [string, number, number, string]> = {
  width: ['Node width', 400, 1400, 'px'],
  height: ['Automatic height limit', 280, 1400, 'px'],
  zoom: ['Starting zoom', 25, 180, '%'],
  spacing: ['Branch spacing', 16, 200, 'px'],
  minimap: ['Minimap width', 112, 320, 'px']
}

interface Preferences {
  provider: string | null
  overrides: Record<string, string>
  canvas: CanvasDefaults
}

const storage = 'chatvas.preferences'
const valid = (id: unknown): id is string => typeof id === 'string' &&
  (builtinProfileId(id) || id === 'chatgpt' || /^[0-9a-f-]{36}$/i.test(id))

function readPreferences(): Preferences {
  const prefs: Preferences = { provider: null, overrides: {}, canvas: { ...canvasDefaults } }
  try {
    const saved = JSON.parse(localStorage.getItem(storage) ?? '{}')
    if (valid(saved.provider)) prefs.provider = saved.provider
    for (const [id, provider] of Object.entries(saved.overrides ?? {})) {
      if (/^[0-9a-f-]{36}$/i.test(id) && valid(provider)) prefs.overrides[id] = provider
    }
    for (const key of Object.keys(canvasDefaults) as (keyof CanvasDefaults)[]) {
      const value = saved.canvas?.[key]
      const [, min, max] = canvasRanges[key]
      if (Number.isInteger(value) && value >= min && value <= max) prefs.canvas[key] = value
    }
  } catch { /* use the first-run picker if preferences are unreadable */ }
  return prefs
}

export function connectionName(profile: Profile) {
  if (isVendor(profile.provider)) return vendors[profile.provider]+' · '+profile.label
  if (isLocal(profile)) return 'Local · ' + profile.label
  return profile.authorization === 'oauth' ? profile.label : 'API key · ' + profile.label
}

export function usePreferences() {
  const [prefs, setPrefs] = useState(readPreferences)
  const latest = useRef(prefs)
  const save = useCallback((patch: Partial<Preferences>) => {
    const next = { ...latest.current, ...patch }
    try {
      localStorage.setItem(storage, JSON.stringify(next))
      latest.current = next
      setPrefs(next)
      return true
    } catch { return false }
  }, [])
  return { prefs, save }
}
