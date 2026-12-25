import { inputCost } from './conversations'
import { check } from './errors'
import { quoteEvidence, type Evidence, type EvidenceSource, type RecallPlan } from './library'

export interface Candidate<S extends EvidenceSource=EvidenceSource> {
  source:S; label:string; text:string; reason:string; priority:number; score:number; at:number; covered:string[]
}

// Providers rank their results. Chatlas alone controls which quoted evidence
// fits the selected model, what a pin requires and who may receive it.
export function packEvidence<S extends EvidenceSource>(
  result:RecallPlan<S>, candidates:Candidate<S>[], seen:Set<string>, exclude:Set<string>,
  room:number, needsReview:(e:Evidence<S>)=>boolean, representedText?:Set<string>
) {
  const required = candidates.filter(c => !c.priority)
  const optional = candidates.filter(c => c.priority).sort((a,b) => a.priority-b.priority || b.score-a.score ||
    b.at-a.at || a.source.id.localeCompare(b.source.id))
  let remaining = room
  for (const row of [...required,...optional]) {
    const { source,label,text,reason,priority,covered } = row
    const id = source.id
    const normalized=representedText && normalizeEvidence(text)
    const omission = seen.has(id) || covered.some(key => seen.has(key)) || (normalized && representedText?.has(normalized)) ? 'Already represented' :
      priority && (exclude.has(id) || source.kind==='external' && covered.some(key=>exclude.has(key))) ? 'Excluded' :
      priority && result.included.length>=8 ? 'Recall limit' : ''
    const e:Evidence<S> = { source,label,text,reason,estimate:0,required:!priority }
    e.estimate = inputCost(quoteEvidence(e))
    if (!omission && e.estimate>remaining) {
      check(priority,'budget')
      result.omitted.push({id,reason:'Input budget'})
      continue
    }
    if (omission) { result.omitted.push({ id,reason:omission }); continue }
    remaining -= e.estimate
    result.included.push(e)
    seen.add(id)
    if(normalized)representedText?.add(normalized)
    for (const origin of covered) seen.add(origin)
    if (needsReview(e)) result.review = true
  }
  return result
}

export const normalizeEvidence=(text:string)=>text.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu,' ')
