import type { Message } from './contracts'

// Keep exact excerpts with speaker attribution. No inference request, model
// dependency or generated facts. The same source must always give the same preview.
const cues = /\b(?:goals?|requirements?|need|must|never|avoid|agreed|decided|decision|chosen|prefer|deadline|blocked|todo|next steps?|remaining|unresolved|fixed|result|conclusion)\b/i
const encoder = new TextEncoder()
type Excerpt = { text: string; score: number; order: number }
const cache = new WeakMap<Message, Excerpt[]>()

function candidates(message: Message) {
  const cached = cache.get(message)
  if (cached) return cached
  const unique = new Set<string>()
  const parts: Excerpt[] = []
  for (const line of message.text.split(/\n+|(?<=[.!?])\s+|(?<=[。！？])/u)) {
    const text = line.trim().replace(/\s+/g, ' ')
    if (!text || /^(\x60{3}|~~~)/.test(text) || unique.has(text)) continue
    unique.add(text)
    const score = (cues.test(text) ? 6 : 0) + (/[?？]$/.test(text) ? 3 : 0)
      + (/\d/.test(text) ? 1 : 0) + (parts.length === 0 ? 2 : 0)
    parts.push({ text, score, order: parts.length })
  }
  if (!parts.length) parts.push({ text: message.text.trim(), score: 0, order: 0 })
  parts.at(-1)!.score += 2
  const best = parts.sort((a, b) => b.score - a.score).slice(0, 4)
  cache.set(message, best)
  return best
}

function clip(text: string, bytes: number) {
  let result = ''
  for (const char of text) {
    const code = char.codePointAt(0)!
    bytes -= code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4
    if (bytes < 3) {
      const space = result.lastIndexOf(' ')
      return (space > result.length * 0.7 ? result.slice(0, space) : result) + '…'
    }
    result += char
  }
  return result
}

export function summarize(segment: readonly Message[], limit: number) {
  const ranked = segment.flatMap((m, i) => candidates(m).map(({ text, score, order }, rank) => ({
    text, sentence: order, index: i,
    label: m.role === 'user' ? 'User' : 'Assistant',
    // Favor the opening goal and latest conclusion, then cover distinct nodes.
    score: score + (rank === 0 ? 4 : 0) + (i === 0 || i === segment.length - 1 ? 4 : 0)
  })))
  ranked.sort((a, b) => b.score - a.score || b.index - a.index)
  // Save a slot for each speaker, even when most high-scoring lines are
  // from the same reply. Reduce a short, two-sentence answer to one point.
  const other = ranked.findIndex(part => part.label !== ranked[0]!.label)
  if (other > 1) ranked.splice(1, 0, ranked.splice(other, 1)[0]!)
  const count = Math.min(8, Math.max(other >= 0 ? 2 : 1, Math.ceil(ranked.length * 0.4)))
  const used = new Set<string>()
  const chosen = []
  let remaining = limit
  for (const part of ranked) {
    if (remaining < 35 || chosen.length === count) break
    const prefix = part.label + ' · '
    const lineLimit = ranked.length === 1 ? Math.max(40, Math.floor(encoder.encode(part.text).length * 0.55)) : 240
    const excerpt = clip(part.text, Math.min(lineLimit, Math.min(Math.floor(limit / 2), remaining) - prefix.length - 2))
    const line = prefix + excerpt
    if (used.has(line)) continue
    used.add(line)
    chosen.push({ ...part, line })
    remaining -= encoder.encode(line).length + 1
  }
  return chosen.sort((a, b) => a.index - b.index || a.sentence - b.sentence).map(p => p.line).join('\n')
}
