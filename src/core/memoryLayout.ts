import type { ConversationPoint,MemoryMessage,Neighbor,StoredLink } from './memoryExplore'

export interface MapPoint {
  id:string;chat:string;title:string;count:number;ordinal?:number;other?:boolean;at?:number
  x:number;y:number;group:number
}
export interface Cluster {id:number;x:number;y:number;radius:number;label:string;members:string[]}
export interface Segment {from:string;to:string;score:number}
type Line=Pick<Segment,'from'|'to'>
export interface MemoryLayout {
  points:MapPoint[]
  groups:Cluster[]
  edges:Segment[]
  recorded:Line[]
  ungrouped:number
  reply?:boolean
}
const angle=Math.PI*(3-Math.sqrt(5))
const pair=(a:string,b:string)=>a<b?a+'/'+b:b+'/'+a
const ordered=(a:Segment,b:Segment)=>b.score-a.score||a.from.localeCompare(b.from)||a.to.localeCompare(b.to)

// Deduplicate reciprocal neighbors. The strongest three distinct passages get
// one normalized score per conversation pair. A long chat never gets a larger
// spring just because more of its messages were indexed.
export function conversationEdges(chats:ConversationPoint[],neighbors:Neighbor[]){
  const permitted=new Map(chats.map(c=>[c.id,c.connection]))
  const best=new Map<string,{edge:Segment;passages:{id:string;score:number}[]}>()
  for(const e of neighbors){
    const a=e.fromChat,b=e.toChat
    if(a===b||!permitted.has(a)||permitted.get(a)!==permitted.get(b)||!(e.score>0&&e.score<=1))continue
    const k=pair(a,b),id=pair(e.from,e.to)
    const item=best.get(k)??{edge:{from:a<b?a:b,to:a<b?b:a,score:0},passages:[]}
    const hit=item.passages.find(p=>p.id===id)
    if(hit)hit.score=Math.max(hit.score,e.score)
    else item.passages.push({id,score:e.score})
    item.passages.sort((x,y)=>y.score-x.score)
    if(item.passages.length>3)item.passages.pop()
    best.set(k,item)
  }
  return [...best.values()].map(({edge,passages})=>({...edge,score:passages.reduce((s,p)=>s+p.score,0)/passages.length})).sort(ordered)
}

// Keep the strongest local evidence. The cosine cutoff is a display heuristic,
// not a GBrain classification. Nothing is imputed for disconnected dots.
export function sparseEdges(edges:Segment[]){
  const unique=new Map<string,Segment>()
  for(const edge of edges){
    if(edge.from===edge.to||!(edge.score>=.4&&edge.score<=1))continue
    const key=pair(edge.from,edge.to)
    if((unique.get(key)?.score??0)<edge.score)unique.set(key,edge)
  }
  const degree=new Map<string,number>(),peak=new Map<string,number>()
  const keep:Segment[]=[]
  for(const e of [...unique.values()].sort(ordered)){
    const a=degree.get(e.from)??0,b=degree.get(e.to)??0
    if(a>=7||b>=7||e.score<.76*Math.max(peak.get(e.from)??0,peak.get(e.to)??0))continue
    peak.set(e.from,peak.get(e.from)??e.score)
    peak.set(e.to,peak.get(e.to)??e.score)
    degree.set(e.from,a+1);degree.set(e.to,b+1)
    keep.push(e)
  }
  return keep
}

function communities(points:MapPoint[],edges:Segment[]){
  const graph=new Map<string,{id:string;weight:number}[]>()
  const degree=new Map<string,number>()
  const ids=new Map<string,string>()
  let sum=0
  function add(a:string,b:string,weight:number){
    const row=graph.get(a)??[]
    row.push({id:b,weight})
    graph.set(a,row)
    degree.set(a,(degree.get(a)??0)+weight)
    sum+=weight
    ids.set(a,a)
  }
  for(const e of edges){
    const weight=e.score**4
    add(e.from,e.to,weight);add(e.to,e.from,weight)
  }
  // Local modularity moves on the display graph. Stable input order
  // keeps the layout still when a user opens the inspector or switches tabs.
  const volume=new Map(degree)
  for(let step=0;step<12;step++){
    let changed=0
    for(const [id,near] of graph){
      const old=ids.get(id)!,k=degree.get(id)!
      volume.set(old,volume.get(old)!-k)
      const totals=new Map<string,number>()
      for(const edge of near){
        const group=ids.get(edge.id)!
        totals.set(group,(totals.get(group)??0)+edge.weight)
      }
      let next=old,gain=0
      for(const [group,score] of totals){
        const value=score-k*volume.get(group)!/sum
        if(value>gain+1e-8||Math.abs(value-gain)<1e-8&&group===old){gain=value;next=group}
      }
      ids.set(id,next);volume.set(next,volume.get(next)!+k)
      if(old!==next)changed++
    }
    if(!changed)break
  }
  const clusters=new Map<string,MapPoint[]>(),loose:MapPoint[]=[]
  for(const p of points){
    const g=ids.get(p.id)
    if(!g){loose.push(p);continue}
    const bucket=clusters.get(g)??[]
    bucket.push(p);clusters.set(g,bucket)
  }
  // A long connected topic can stop at many tiny local communities. Merge
  // neighboring groups in two passes when it increases modularity. Each
  // merge requires actual evidence and each group merges once per pass.
  for(let pass=0;pass<2&&clusters.size>1;pass++){
    const between=new Map<string,{a:string;b:string;weight:number}>()
    for(const e of edges){
      const a=ids.get(e.from)!,b=ids.get(e.to)!
      if(a===b)continue
      const key=pair(a,b),connection=between.get(key)??{a,b,weight:0}
      connection.weight+=e.score**4
      between.set(key,connection)
    }
    const merged=new Set<string>()
    const gains=[...between.values()].map(e=>({...e,gain:e.weight-volume.get(e.a)!*volume.get(e.b)!/sum}))
    for(const {a,b,gain} of gains.sort((l,r)=>r.gain-l.gain)){
      if(gain<=0||merged.has(a)||merged.has(b))continue
      const left=clusters.get(a)!,right=clusters.get(b)!
      for(const p of right){ids.set(p.id,a);left.push(p)}
      volume.set(a,volume.get(a)!+volume.get(b)!)
      clusters.delete(b)
      merged.add(a);merged.add(b)
    }
    if(!merged.size)break
  }
  const sorted=[...clusters.values()].sort((a,b)=>b.length-a.length||a[0]!.id.localeCompare(b[0]!.id))
  return {sorted,loose,degree}
}

function separate(groups:Cluster[],edges:Segment[],points:Map<string,MapPoint>){
  if(groups.length<2)return
  const links:{a:Cluster;b:Cluster;score:number}[]=[]
  const degree=new Float64Array(groups.length)
  for(const e of edges){
    const a=points.get(e.from)!.group,b=points.get(e.to)!.group
    if(a===b)continue
    links.push({a:groups[a]!,b:groups[b]!,score:e.score})
    degree[a]=degree[a]!+e.score;degree[b]=degree[b]!+e.score
  }
  const span=Math.max(70,groups[Math.floor(groups.length/2)]!.radius*2)
  const seen=new Int32Array(groups.length)
  for(let step=0;step<22;step++){
    const pull=.18*(1-step/22)
    for(const {a,b,score} of links){
      const x=b.x-a.x,y=b.y-a.y,d=Math.hypot(x,y)||1
      const strength=pull*score*Math.max(0,d-a.radius-b.radius-16)/d
      a.x+=x*strength/degree[a.id]!;a.y+=y*strength/degree[a.id]!
      b.x-=x*strength/degree[b.id]!;b.y-=y*strength/degree[b.id]!
    }
    const grid=new Map<number,Cluster[]>()
    seen.fill(-1)
    for(const a of groups){
      const r=a.radius+5
      const x1=Math.floor((a.x-r)/span),x2=Math.floor((a.x+r)/span)
      const y1=Math.floor((a.y-r)/span),y2=Math.floor((a.y+r)/span)
      for(let x=x1;x<=x2;x++)for(let y=y1;y<=y2;y++){
        const cell=x+1_000_000*y,list=grid.get(cell)??[]
        for(const b of list){
          if(seen[b.id]===a.id)continue
          seen[b.id]=a.id
          const dx=b.x-a.x,dy=b.y-a.y,dist=Math.hypot(dx,dy)||1
          const overlap=a.radius+b.radius+10-dist
          if(overlap<=0)continue
          const f=.85*overlap/dist/(a.radius+b.radius)
          a.x-=dx*f*b.radius;a.y-=dy*f*b.radius
          b.x+=dx*f*a.radius;b.y+=dy*f*a.radius
        }
        list.push(a);grid.set(cell,list)
      }
    }
  }
}

// Deterministic sub-pixel variations break up the regular packing lattice.
// No edge, membership or similarity depends on this value.
function jitter(id:string){
  let value=17
  for(let i=0;i<id.length;i++)value=Math.imul(value,31)+id.charCodeAt(i)|0
  return value/2147483648
}

// Representative labels are excerpts of real titles. Labels, spread and
// colors are presentation only and never supply evidence to the clusterer.
function arrange(points:MapPoint[],input:Segment[],recorded:Line[]):MemoryLayout{
  const edges=sparseEdges(input)
  // Stored relationships are unit springs, never similarity results. When
  // both layers connect a pair, use one spring and draw both line styles.
  const explicit=new Set(recorded.map(e=>pair(e.from,e.to)))
  const springs=recorded.length?[...recorded.map(e=>({...e,score:1})),
    ...edges.filter(e=>!explicit.has(pair(e.from,e.to)))]:edges
  const {sorted,loose,degree}=communities(points,springs)
  const groups:Cluster[]=[]
  const byID=new Map(points.map(p=>[p.id,p]))
  function place(members:MapPoint[],id:number,x:number,y:number,radius:number){
    const label=id<0?'Ungrouped':members[0]!.title
    groups.push({id,x,y,radius,label,members:members.map(p=>p.id)})
    for(const [i,p] of members.entries()){
      const distance=members.length===1?0:radius*.94*Math.sqrt(i/members.length)
      const rotate=angle*i+(id<0?0:id*1.1)
      const noise=members.length>40?Math.min(5,radius/Math.sqrt(members.length)*.32):0
      p.x=x+Math.cos(rotate)*distance+noise*jitter(p.id)
      p.y=y+Math.sin(rotate)*distance+noise*jitter(p.id+'y')
      p.group=id
    }
  }
  // Start with area-proportional spacing, then pull groups together along
  // cross-topic matches. Disconnected groups never exert an attraction.
  let area=0
  for(const [i,members] of sorted.entries()){
    const radius=Math.max(23,Math.sqrt(members.length)*14)
    const d=Math.sqrt(area)*1.12,theta=i*angle+jitter(members[0]!.id)*.28
    place(members.sort((a,b)=>degree.get(b.id)!-degree.get(a.id)!),i,d*Math.cos(theta)*1.42,d*Math.sin(theta),radius)
    area+=(radius+7)**2
  }
  const initial=groups.map(({x,y})=>({x,y}))
  separate(groups,springs,byID)
  for(const g of groups){
    const start=initial[g.id]!
    for(const member of g.members){
      const p=byID.get(member)!
      p.x+=g.x-start.x;p.y+=g.y-start.y
    }
  }
  if(loose.length){
    const radius=Math.max(34,Math.sqrt(loose.length)*12)
    const right=groups.reduce((n,g)=>Math.max(n,g.x+g.radius),0)
    place(loose,-1,groups.length?right+radius+55:0,0,radius)
  }
  // Pull only along verified connections. Repel very close points using
  // a spatial grid, never apply a topic force to ungrouped conversations.
  const linked=points.filter(p=>p.group>=0)
  const large=linked.length>600
  const spacing=large?26:19
  const local=new Map<string,number>()
  for(const e of springs){
    local.set(e.from,1+(local.get(e.from)??0))
    local.set(e.to,1+(local.get(e.to)??0))
  }
  for(let cycle=0;cycle<18&&linked.length;cycle++){
    for(const e of springs){
      const a=byID.get(e.from)!,b=byID.get(e.to)!
      const x=b.x-a.x,y=b.y-a.y,d=Math.hypot(x,y)||1
      // Cross-group links pull the relevant dots toward their neighbors.
      // Bound each step so a hub cannot drag the entire cluster across
      // the map, even when it has thousands of explicit relationships.
      const distance=d-spacing-(1-e.score)*55
      const pull=a.group===b.group?(large ? .055 : .085)*distance:
        .05*Math.max(0,Math.min(distance,groups[a.group]!.radius+groups[b.group]!.radius))*(1-cycle/18)
      const force=pull*e.score/d
      const fa=force/Math.max(1,local.get(a.id)!/4),fb=force/Math.max(1,local.get(b.id)!/4)
      a.x+=x*fa;a.y+=y*fa;b.x-=x*fb;b.y-=y*fb
    }
    const grid=new Map<number,MapPoint[]>()
    for(const p of linked){
      const cell=Math.floor(p.x/spacing)+1_000_000*Math.floor(p.y/spacing)
      for(let j=-1;j<=1;j++)for(let k=-1;k<=1;k++){
        const near=grid.get(cell+j*1_000_000+k)
        if(!near)continue
        for(const q of near){
          const x=p.x-q.x,y=p.y-q.y,d=Math.hypot(x,y)||1
          if(d>=spacing)continue
          const f=.49*(spacing-d)/d
          p.x+=x*f;p.y+=y*f;q.x-=x*f;q.y-=y*f
        }
      }
      const list=grid.get(cell)??[]
      list.push(p);grid.set(cell,list)
    }
  }
  return {points,groups,edges,recorded,ungrouped:loose.length}
}

// Fold parallel or reverse links to a single visible line. The inspector
// keeps the original directions and relationship types for navigation.
function recordedLines(points:MapPoint[],chats:ConversationPoint[],links:StoredLink[],detail:boolean){
  if(!links.length)return []
  const allowed=new Map(chats.map(c=>[c.id,c.connection]))
  const visible=new Map(points.map(p=>[p.id,p.chat]))
  const lines=new Map<string,Line>()
  for(const e of links){
    const from=detail?e.from:e.fromChat,to=detail?e.to:e.toChat
    if(from===to||!allowed.has(e.fromChat)||allowed.get(e.fromChat)!==allowed.get(e.toChat)||
      visible.get(from)!==e.fromChat||visible.get(to)!==e.toChat)continue
    lines.set(pair(from,to),{from,to})
  }
  return [...lines.values()]
}
export function overviewLayout(chats:ConversationPoint[],neighbors:Neighbor[],links:StoredLink[]=[]):MemoryLayout{
  const points=chats.map(c=>({id:c.id,chat:c.id,title:c.title,count:c.count,at:c.at,x:0,y:0,group:-1}))
  return arrange(points,conversationEdges(chats,neighbors),recordedLines(points,chats,links,false))
}
export function detailLayout(chat:string,messages:MemoryMessage[],byReply:boolean,neighbors:Neighbor[],chats:ConversationPoint[],links:StoredLink[]=[]):MemoryLayout{
  const points:MapPoint[]=messages.map(m=>({id:m.id,chat,title:m.text,count:1,ordinal:m.ordinal,x:0,y:0,group:-1}))
  const visible=new Map(points.map(p=>[p.id,p]))
  if(!byReply){
    const owners=new Map(chats.map(c=>[c.id,c]))
    const edges:Segment[]=[]
    // Sample in rounds so one message with dozens of near-duplicates
    // cannot crowd out a weaker match for every other reply in the chat.
    const byMessage=new Map<string,{id:string;owner:ConversationPoint}[]>()
    const nearby=neighbors.filter(e=>e.score>=.4&&e.score<=1&&
      (visible.has(e.from)&&e.fromChat===chat||visible.has(e.to)&&e.toChat===chat)).sort(ordered)
    const records=links.filter(e=>visible.has(e.from)&&e.fromChat===chat||visible.has(e.to)&&e.toChat===chat)
    for(const e of [...records,...nearby]){
      const outgoing=visible.has(e.from)
      const id=outgoing?e.to:e.from,owner=owners.get(outgoing?e.toChat:e.fromChat)
      if(visible.has(id)||!owner||owner.id===chat||owner.connection!==owners.get(chat)?.connection)continue
      const key=outgoing?e.from:e.to
      const list=byMessage.get(key)??[]
      if(list.length<12&&!list.some(entry=>entry.id===id))list.push({id,owner})
      byMessage.set(key,list)
    }
    for(let i=0;i<12&&points.length<messages.length+12;i++){
      for(const candidates of byMessage.values()){
        const next=candidates[i]
        if(!next||visible.has(next.id))continue
        const {id,owner}=next
        const p={id,chat:owner.id,title:owner.title,other:true,count:1,x:0,y:0,group:-1}
        visible.set(id,p);points.push(p)
        if(points.length===messages.length+12)break
      }
    }
    for(const e of nearby)if(visible.get(e.to)?.chat===e.toChat&&visible.get(e.from)?.chat===e.fromChat)edges.push(e)
    return arrange(points,edges,recordedLines(points,chats,records,true))
  }
  const children=new Map<string,string[]>(),edges:Segment[]=[]
  const depths=new Map<string,number>()
  for(const m of messages){
    const parent=m.parent&&visible.has(m.parent)&&depths.has(m.parent)?m.parent:''
    const siblings=children.get(parent)??[]
    siblings.push(m.id);children.set(parent,siblings)
    depths.set(m.id,parent?depths.get(parent)!+1:0)
    if(parent)edges.push({from:parent,to:m.id,score:1})
  }
  let lane=0
  function branch(id:string){
    const p=visible.get(id)!
    const next=children.get(id)??[]
    next.forEach(branch)
    p.group=0
    p.x=depths.get(id)!*85
    p.y=next.length?(visible.get(next[0]!)!.y+visible.get(next.at(-1)!)!.y)/2:lane++*67
  }
  children.get('')?.forEach(branch)
  return {points,groups:[],edges,recorded:recordedLines(points,chats,links,true),ungrouped:0,reply:true}
}
