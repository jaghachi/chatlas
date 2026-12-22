import type { Input } from '../src/core/contracts'

interface Slot { peer:string;alias:string }
export function task(input:readonly Input[]) {
  const header=input[0]?.content.match(/^Respond as (\{.*\})\. Private/m)
  const prompt=input.at(-1)!.content
  const n=/^Round ([1-5]) · /.exec(prompt)
  if (!header || !n) return
  const slot=JSON.parse(header[1]!) as Slot
  return { ...slot,round:Number(n[1]),marker:slot.peer+n[1] }
}
export function peerReply(input:readonly Input[]) {
  const q=task(input)
  if (!q) return
  const { peer,round,marker }=q
  const prompt=input.at(-1)!.content
  const mark='WORK_'+marker+'_END'
  const peers=JSON.parse(/^New peer material · (.*)$/m.exec(prompt)?.[1] ?? '[]') as Slot[]
  switch (round) {
    case 1: return mark+' · Offline storage prevents outages. Assume local access. Check backup integrity and recovery time.'
    case 2: return JSON.stringify({ reviews:peers.map(({ peer,alias },i)=>({ peer,alias,
      assessment:(i===0?mark+' · ':'')+'Good integrity checks. Add recovery tests.' })) })
    case 3: return JSON.stringify({ revision:mark+' · Add backup tests',disagreements:'Keep the archive private.' })
    case 4: return JSON.stringify({ items:(peer==='A'?['Keep the live archive local','Enable remote access by default',
      'Set backup retention to 30 days']:['Test offline recovery']).map((recommendation,i)=>({
        recommendation,rationale:i===0?mark:'Assess reliability',order:i+1,risks:'Loss',tests:'Restore'
      })) })
    case 5: {
      const items=JSON.parse(/^Shared item labels · (.*)$/m.exec(prompt)![1]!) as string[]
      return JSON.stringify({ positions:items.map((item,i)=>({
        item,position:item==='A2' && peer==='D'?'object':item==='A3' && peer==='B'?'conditional':
          item==='A3' && peer==='C'?'unresolved':'agree',
        reason:item==='A2' && peer==='D'?'DISSENT_ONLY · Protect field notes.':(i===0?mark:'Explicit position')+' · Verify recovery.'
      })),proposals:[{ name:'record',args:peer==='A'?{ text:'ONE_OWNER_ACTION',shelf:'orchard' }:{ shelf:'orchard',text:'ONE_OWNER_ACTION' } }] })
    }
  }
}
