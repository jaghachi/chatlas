import type { RecallPlan, RecallQuery } from './library'
import { quoteEvidence } from './library'
import type { TurnRequest } from './contracts'
import type { ContextBudget, ContextInput, Message } from './contracts'
import { type buildContext, inputCost, measureContext } from './conversations'
import { summarize } from './summaries'
import { inputBudget } from './capabilities'

type Context = ReturnType<typeof buildContext>
type Segment = { kind: 'branch' | 'older' | 'full'; nodes: Message[] }

// Stop summaries at forks, gaps and full-text messages. Even when two conversations
// interleave in creation order, an excerpt can belong to only one branch.
function segments(context: Context, cutoff: number) {
  const { history, fullText, summaries, parentId } = context
  const children = new Map<string | null, number>([[parentId, 1]])
  for (const m of history) children.set(m.parentId, (children.get(m.parentId) ?? 0) + 1)
  const tails = new Map<string, Segment>()
  const groups: Segment[] = []
  history.forEach((m, i) => {
    const kind = summaries.has(m.id) ? 'branch' : i < cutoff && !fullText.has(m.id) ? 'older' : 'full'
    const parent = m.parentId && tails.get(m.parentId)
    // An AI summary can be reused after a neighbor is excluded or pinned.
    // Its model input must therefore contain only this one source.
    if (!context.modelSummaries && kind !== 'full' && parent && parent.kind === kind && children.get(m.parentId) === 1) {
      parent.nodes.push(m)
      tails.set(m.id, parent)
    } else {
      const group = { kind, nodes: [m] } satisfies Segment
      groups.push(group)
      tails.set(m.id, group)
    }
  })
  return groups
}

function referenceNote(positions: number[], kind: 'pinned' | 'selected') {
  const scope = kind === 'pinned' ? 'every branch, including the current one' : 'this request'
  if (positions.length === 1) {
    return `Message ${positions[0]} in the numbered conversation tree is ${kind}. ` +
      `It is shared context for ${scope}. Use it when relevant even if its parent is omitted.`
  }
  return `Messages ${positions.join(', ')} in the numbered conversation tree are ${kind}. ` +
    `They are shared context for ${scope}. Use them when relevant even if their parents are omitted.`
}

function assemble(context: Context, budget: ContextBudget, cutoff: number, limit: number) {
  const { inputs, history, instructions, offPath, parentId } = context
  const messages: ContextInput[] = []
  const parents: (string | null)[] = []
  const numbers = new Map<string, number>()
  const pins: number[] = []
  const selected: number[] = []
  function append(input: ContextInput, parent: string | null) {
    messages.push(input)
    parents.push(parent)
    if (input.id) numbers.set(input.id, messages.length)
    for (const id of input.summaryOf ?? []) numbers.set(id, messages.length)
    // Use the final preview position, including a single position per summary.
    if (input.pinned) pins.push(messages.length)
    else if (input.id ? offPath.has(input.id) : input.summaryOf?.some(id => offPath.has(id))) {
      selected.push(messages.length)
    }
  }
  if (!cutoff && !context.summaries.size) {
    history.forEach((m, i) => append(inputs[i]!, m.parentId))
  } else {
    const original = new Map(history.map((m, i) => [m.id, inputs[i]!]))
    for (const { kind, nodes } of segments(context, cutoff)) {
      if (kind !== 'full') {
        const label = kind === 'branch' ? 'Branch summary' : 'Earlier conversation summary'
        // In model mode plan the groups only. The meter and ordinary preview
        // must never call a model or substitute algorithmic excerpts.
        const summary: ContextInput = {
          id: null, role: 'assistant', summaryOf: nodes.map(m => m.id),
          ...(context.modelSummaries ? { modelSummary: true, content: label + '\n' }
            : { content: label + '\n' + summarize(nodes, limit) })
        }
        // Never expand a short exchange just because auto-summary is on.
        if (kind === 'branch' || inputCost(summary) < nodes.reduce((n, m) => n + inputCost(original.get(m.id)!), 0)) {
          append(summary, nodes[0]!.parentId)
          continue
        }
      }
      for (const m of nodes) append(original.get(m.id)!, m.parentId)
    }
  }
  for (const item of context.evidence) if (item.role !== 'system') append(item, null)
  if (context.order?.length) {
    // Preserve an explicit mixed-source order, then number the final plan.
    // Summaries occupy the position of their first contributing source.
    const ranks = new Map(context.order.map((id,i)=>[id,i]))
    const rows = messages.map((item,i)=>({item,parent:parents[i]!,
      rank:ranks.get(item.source?.id ?? item.draftSource ?? item.id ?? item.summaryOf?.[0] ?? '') ?? -1}))
    messages.length=parents.length=pins.length=selected.length=0
    numbers.clear()
    for (const { item,parent } of rows.sort((a,b)=>a.rank-b.rank)) append(item,parent)
  }
  append(inputs.at(-1)!, parentId)
  // Providers receive only roles and text. Describe sharing without copying
  // message content or database IDs into the system instructions.
  const guide: string[] = []
  if (pins.length || selected.length) {
    guide.push('Conversation tree. Number the non-system messages in order starting at 1.')
    if (pins.length) guide.push(referenceNote(pins, 'pinned'))
    if (selected.length) guide.push(referenceNote(selected, 'selected'))
    guide.push('Answer the final user message.')
  }
  if (offPath.size) {
    const links = parents.map((id, i) => `${i + 1} → ${id === null ? 'root' : numbers.get(id) ?? 'omitted'}`)
    guide.push('Each pair is message → parent. Only the parent is absent when a link says “omitted”.', links.join(', '))
  }
  const system = [instructions, ...context.evidence.filter(m => m.role === 'system').map(m => m.content), guide.join('\n')].filter(Boolean).join('\n\n')
  if (system) messages.unshift({ id: null, role: 'system', content: system })
  return { messages, estimate: measureContext(messages, budget) }
}

// The meter can report an overflow. Preview and send must reject it. The
// original archive, system instructions and final prompt are never shortened.
export function planContext(context: Context, budget: ContextBudget) {
  const available = inputBudget(budget)
  const limit = Math.max(120, Math.min(840, Math.floor(available * 0.14)))
  let plan = assemble(context, budget, 0, limit)
  if (!context.auto || plan.estimate <= available * 0.85) return plan

  // Aim for headroom while keeping the most recent exchange verbatim.
  const keepRecent = Math.max(0, context.history.length - 2)
  let needed = plan.estimate - available * 0.7 + limit
  let cutoff = 0
  while (cutoff < keepRecent && needed > 0) {
    const input = context.inputs[cutoff++]!
    if (!context.fullText.has(input.id!) && !context.summaries.has(input.id!)) needed -= inputCost(input)
  }
  function tryShorter(count: number, size: number) {
    const candidate = assemble(context, budget, count, size)
    if (candidate.estimate < plan.estimate) plan = candidate
  }
  if (cutoff) tryShorter(cutoff, limit)
  if (plan.estimate > available) tryShorter(keepRecent, 120)
  if (plan.estimate > available) tryShorter(context.history.length, limit)
  if (plan.estimate > available) tryShorter(context.history.length, 120)
  return plan
}

export function recallQuery(request:TurnRequest,context:Context,prepared:ContextInput[],budget:ContextBudget):RecallQuery {
  const recent = context.history.filter(m => !context.offPath.has(m.id)).slice(-3)
  const query = [context.inputs.at(-1)?.content.slice(0,1600),...recent.reverse().map(m => m.text.slice(-650))].join(' ')
  // A floating root starts with explicitly attached inputs and existing
  // conversation pins. The ordinary draft keeps its project recall policy.
  const options=request.recall ?? (request.placement?{disabled:true}:undefined)
  return { conversationId:request.conversationId,options,query,
    represented:[...context.history.map(m => m.id),...(request.materials ?? []).map(ref => ref.id)],
    room:inputBudget(budget) - measureContext(prepared,budget) }
}

export function withEvidence(messages:ContextInput[],recall?:RecallPlan):ContextInput[] {
  if (!recall?.included.length) return messages
  return [...messages.slice(0,-1),...recall.included.map(quoteEvidence),messages.at(-1)!]
}
