import type { Message } from '../../../core/contracts'

export type MessageGroup={id:string;members:string[];expanded:boolean}
// A projection for layout only. The tail remains the real selectable message,
// and a revealed member always gets its own node again.
export function compactHistory(messages:Message[],expanded:ReadonlySet<string>,keep:ReadonlySet<string>,
  reveal:ReadonlySet<string>) {
  const children=new Map<string,number>()
  const groups=new Map<string,MessageGroup>()
  const hidden=new Map<string,string>()
  const byId=new Map(messages.map(m=>[m.id,m]))
  for(const m of messages)if(m.parentId)children.set(m.parentId,(children.get(m.parentId)??0)+1)
  const eligible=(m:Message)=>m.imported&&!m.restricted&&m.status==='completed'&&!keep.has(m.id)
  for(const m of messages) {
    if(!eligible(m)||!m.parentId)continue
    const p=byId.get(m.parentId)
    if(!p||!eligible(p)||children.get(p.id)!==1||(children.get(m.id)??0)>1||
      p.role!==m.role||p.sourceSpeaker!==m.sourceSpeaker||p.sourceProvider!==m.sourceProvider)continue
    const group=groups.get(p.id)??{id:m.id,members:[p.id],expanded:false}
    groups.delete(p.id)
    group.members.push(m.id)
    group.id=m.id
    groups.set(m.id,group)
  }
  for(const [id,g] of groups) {
    g.expanded=expanded.has(id)||g.members.some(k=>k!==id&&reveal.has(k))
    if(!g.expanded)for(const k of g.members)if(k!==id)hidden.set(k,id)
  }
  const cards=hidden.size?messages.filter(m=>!hidden.has(m.id)).map(m=>{
    const g=groups.get(m.id)
    return g&&!g.expanded?{...m,parentId:byId.get(g.members[0]!)!.parentId}:m
  }):messages
  return {cards,groups,hidden}
}
