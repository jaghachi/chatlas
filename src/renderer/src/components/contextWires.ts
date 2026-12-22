import type { ContextBudget, Message, TurnRequest, View } from '../../../core/contracts'
import { buildContext } from '../../../core/conversations'
import { quotedMaterial, type CardRevision } from '../../../core/graph'
import { planContext } from '../../../core/contextPlan'

// Project the planner's final membership. Drawing a line never edits a selection.
export function contextWires(messages: Message[], request: TurnRequest, view: View, budget?: ContextBudget, cards: CardRevision[] = []) {
  const result = new Map<string, string>()
  try {
    const evidence = request.materials?.flatMap(ref => {
      const card = cards.find(c => c.id === ref.id && c.revision === ref.revision)
      if (!card) return []
      result.set(card.id, ref.instruction ? 'Instruction' : card.kind + ' · v' + ref.revision)
      return [quotedMaterial(card,ref)]
    })
    const context = buildContext(messages, request, view, true, evidence)
    const plan = budget ? planContext(context, budget).messages : context.inputs
    for (const item of plan) {
      if (item.id && item.pinned) result.set(item.id, 'Pinned')
      else if (item.id && (context.offPath.has(item.id) || context.summaries.has(item.id))) {
        result.set(item.id, context.summaries.has(item.id) ? 'Summary source' : 'Selected')
      }
      for (const id of item.summaryOf ?? []) result.set(id, 'Summary source')
    }
  } catch { /* Invalid drafts have no effective plan. Preview reports the exact issue. */ }
  return result
}
