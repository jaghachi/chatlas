import type { ContextInput } from '../../../core/contracts'
import { unassigned, type Citation, type MemoryMapInfo, type RecallPlan } from '../../../core/library'

export type MapRow = {
  id:string; origin:string; from:string; label:string; text:string; reason:string
  kind:'memory'|'personal'|'path'|'context'|'skipped'
  note?:string; inactive?:boolean; links?:{ id:string; conversationId:string }[]
}

export function projectRows({project,memories,chats}:MemoryMapInfo) {
  const titles = new Map(chats.map(c=>[c.id,c.title]))
  const rows:MapRow[] = memories.map(m=>{
    const personal=m.scope==='personal'
    const verified=m.status==='accepted'
    const from=m.conversationId && titles.get(m.conversationId)
    return {
      id:m.id, origin:m.conversationId ?? 'personal', from:from || 'Personal memory',
      kind:personal?'personal':'memory', label:(personal?'Personal ':'Project ')+m.kind,
      note:verified?'Verified · v'+m.revision:'Needs review', text:m.text, links:m.sources,
      inactive:!verified || !project.recall,
      reason:!verified ? 'Only verified facts, preferences and decisions can be recalled.' :
        !project.recall ? 'Saved here. Automatic recall is off.' :
        m.kind==='preference' ? 'Verified preferences can be included even without matching keywords.' :
        'Chatlas checks the draft and recent messages for matching words. The source must still be available and fit the input budget.'
    }
  })
  if (project.id!==unassigned||project.recall) for (const chat of chats) {
    if (!chat.mainId) continue
    rows.push({id:chat.mainId,origin:chat.id,from:chat.title,label:'Main path',kind:'path',
      text:chat.mainText || 'Messages up to the main reply',note:'Main reply preview',inactive:!project.recall,
      reason:project.recall ? 'Other chats in this project can recall matching excerpts along this path. Sibling branches stay out of automatic recall.' :
        'This chat has a main path. Automatic recall is off for this project.',
      links:[{conversationId:chat.id,id:chat.mainId}]})
  }
  // Keep the main path and its saved memories on the same source node.
  const byChat=new Map<string,MapRow[]>()
  for (const row of rows) {
    if(!byChat.has(row.origin))byChat.set(row.origin,[])
    byChat.get(row.origin)!.push(row)
  }
  return [...byChat.values()].flat()
}

function link(source:Citation, titles:Map<string,string>) {
  return titles.has(source.conversationId) && (source.kind==='message' || source.kind==='material') ? [source] : []
}

// Do not look up current memory text or resolve a superseded revision for a
// recorded input. The captured evidence is the authoritative text for this turn.
export function recallRows(plan:RecallPlan|undefined,info:MemoryMapInfo):MapRow[] {
  const titles=new Map(info.chats.map(c=>[c.id,c.title]))
  const memories=new Map(info.memories.map(m=>[m.id,m]))
  return (plan?.included ?? []).map(e=>{
    const s=e.source
    if(s.kind==='external') {
      const origin=s.origin && titles.has(s.origin.conversationId) ? s.origin : undefined
      return {id:s.id,origin:origin?.conversationId ?? s.connection,from:origin ? titles.get(origin.conversationId)! : s.provider+' · '+s.sourceId,
        label:e.label,kind:'memory',text:e.text,note:s.object+' · ~'+e.estimate.toLocaleString()+' tokens',
        reason:[e.reason,s.provenance,s.trust,s.validity].filter(Boolean).join(' · '),links:origin?[origin]:[]}
    }
    const saved=memories.get(s.id)
    const personal=s.kind==='memory' && e.label.startsWith('Personal ')
    const label=s.kind==='memory'?e.label:s.kind==='message'?'Chat excerpt':'Attached source'
    const links=saved?.revision===s.revision && saved.conversationId===s.conversationId ?
      saved.sources.flatMap(ref=>link(ref,titles)) : link(s,titles)
    return { id:s.id,origin:s.conversationId,from:titles.get(s.conversationId) ?? (personal?'Personal memory':'Recorded source'),
      label,kind:personal?'personal':s.kind==='memory'?'memory':'path',text:e.text,
      note:(s.revision?'v'+s.revision+' · ':'')+'~'+e.estimate.toLocaleString()+' tokens',
      reason:e.reason==='Relevant main path' ? 'Matching words in another chat’s main path.' :
        e.required ? 'Explicitly included for this turn.' :
        e.reason==='Verified preference' ? 'Verified preference. No keyword match is required.' :
        e.reason+' matched the draft or recent messages.',links }
  })
}

const omissions:Record<string,string>={
  'Already represented':'The same source is already represented in the input.',
  'Excluded':'Excluded for this turn.',
  'Recall limit':'The automatic recall limit was reached.',
  'Input budget':'This item would not fit in the remaining input budget.'
}

export function skippedRows(plan?:RecallPlan):MapRow[] {
  // Omission records only contain IDs and reasons. Never fetch the bodies of
  // things the user excluded or a source which is no longer available.
  const groups=new Map<string,string[]>()
  for (const {reason,id} of plan?.omitted ?? []) {
    if(!groups.has(reason))groups.set(reason,[])
    groups.get(reason)!.push(id.slice(0,8))
  }
  return Array.from(groups,([reason,ids])=>({id:reason,origin:'recall',from:'Recall candidates',label:reason,
    text:ids.length+(ids.length===1?' item':' items'),kind:'skipped',inactive:true,
    reason:(omissions[reason] ?? reason)+'\n\nSource IDs · '+ids.join(', ')}))
}

export function contextRows(messages:ContextInput[],chat:string,reasons?:string[]):MapRow[] {
  return messages.slice(0,-1).flatMap((m,i)=>{
    if(m.evidence)return []
    const kind=m.role==='system'?'Instructions':m.pinned?'Pinned message':m.summaryOf?'Summary':
      m.source?'Attached card':m.draftSource?'Linked prompt':m.role==='assistant'?'Assistant reply':'Your message'
    const ids=m.summaryOf ?? (m.source?[m.source.id]:m.id?[m.id]:[])
    const from=m.role==='system'?'Instructions':m.draftSource || m.source?'Canvas':'This conversation'
    return [{id:'context-'+i,origin:from,from,kind:'context' as const,label:kind,text:m.content,
      note:m.summaryOf ? m.summaryOf.length+' messages' : m.source ? 'v'+m.source.revision : undefined,
      reason:reasons?.[i] ?? (m.pinned?'Pinned across branches in this chat.':m.modelSummary?'AI summary pending review.':
        m.summaryOf ? 'A local excerpt represents the selected messages.' : 'Part of the selected conversation context.'),
      links:ids.map(id=>({id,conversationId:chat}))}]
  })
}
