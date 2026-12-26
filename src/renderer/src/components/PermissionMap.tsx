import {useMemo,useState} from 'react'
import {Background,BackgroundVariant,BaseEdge,getBezierPath,Handle,MarkerType,Position,ReactFlow,useNodesState,
  type Edge,type EdgeProps,type Node,type NodeProps,type ReactFlowInstance} from '@xyflow/react'
import {ArrowRight,Check,ChevronLeft,CircleSlash,Folder,Globe2,Grid3X3,LockKeyhole,Maximize2,
  Minus,Network,Plus,RotateCcw,Shield,TriangleAlert,UserRound,X} from 'lucide-react'
import {unassigned,type Project} from '../../../core/library'
import {locationName,personalNode,policyModel,sourceName,type Decision,type MemoryNode,type PolicyModel} from '../../../core/memoryPolicy'
import {accessLabels,captureLabels,providers} from './MemoryPreferences'
import type {MemoryProps} from './MemorySettings'
import './PermissionMap.css'

type Props=MemoryProps & {initial:string;edit:(id:string)=>void}
type Pair={from:string;to:string}
type MapProps=Props & {
  model:PolicyModel;focus:string;pick:(id:string)=>void;inspect:(pair:Pair)=>void;pair?:Pair
}
const owner=(id:string)=>id===personalNode?unassigned:id
const target=(id:string)=>id===unassigned?personalNode:id
const name=(id:string,model:PolicyModel)=>id===personalNode?'Personal memory':locationName(model.nodes.get(id)!.project)
const label=(d:Pair,model:PolicyModel)=>name(d.from,model)+' → '+sourceName(model.nodes.get(d.to)!.project)
const modeName=(n:MemoryNode)=>n.mode!=='isolated'&&n.provider!=='disabled'&&
  (n.binding.requested?.length||n.binding.excluded?.length)?'Custom access':
    n.global&&n.mode==='personal'?'Personal only':n.global&&n.mode==='all'?'All permitted memories':accessLabels[n.mode]
const status=(n:MemoryNode,props:MapProps)=>{
  const c=props.config.connections.find(c=>c.id===n.primary)
  return n.provider==='disabled'?'Disabled':n.pending?'Setup pending':n.provider==='native'?'Local':c?.state??'Unassigned'
}
function unavailable(d:Decision,props:MapProps){
  if(!d.connection)return
  const primary=props.model.nodes.get(d.from)!.primary
  return props.config.connections.find(c=>(c.id===primary||c.id===d.connection) &&
    ['offline','denied','locked'].includes(c.state))?.state
}
function description(d:Decision,props:MapProps){
  const state=unavailable(d,props)
  return d.blocked??(state?'Connection '+state:d.reason)
}

function Relationship(props:MapProps & {d:Decision}){
  const {d,model,pick,focus,busy,config,admin,edit}=props
  const [both,reverse]=useState(false)
  const request=!d.requested||!d.permitted
  const other=d.from!==unassigned && d.to!==unassigned?model.decide(d.to,d.from):undefined
  const canReverse=other && (request?!other.effective&&!other.blocked&&!unavailable(other,props):other.requested)
  const changes=both&&canReverse?[d,other]:[d]
  const blocked=d.mandatory || request && !!(d.blocked||unavailable(d,props))
  return <div className="mp-inspect" aria-label="Review access">
    <button onClick={()=>pick(focus)}><ChevronLeft/>Back to source</button>
    <h3>Review access</h3>
    {changes.map(v=><div key={v.from} className="mp-note">
      <strong>{label(v,model)}</strong>
      <p>{description(v,props)}</p>
      {request && !v.permitted && !v.blocked && <p>This also lets {name(v.from,model)} read this source through an individual visibility grant.</p>}
      {!request && !v.mandatory && <p>{v.inherited?'An exclusion will override inherited access.':'An individual exclusion will stop this request.'}</p>}
    </div>)}
    {canReverse && <label className="check"><input type="checkbox" checked={both} onChange={()=>reverse(!both)}/>
      Also {request?'allow':'remove'} reverse access</label>}
    {blocked?<><p>{d.mandatory?'A project always owns its source. Change the reading mode in Preferences.':
      'Check both projects, source assignments and connection permissions before allowing access.'}</p>
      <button className="secondary" onClick={()=>edit(d.to)}>Source preferences</button></>:
      <><p>{request?'The reader can retrieve eligible knowledge from the entire source. Permissions stop at this source.':
        'Original conversations and saved memories stay in place. Other access stays unchanged.'}</p>
      <button disabled={busy} className="primary" onClick={async()=>{
        if(await admin({op:'link',from:d.from,to:d.to,enabled:request,both:!!(both&&canReverse),stamp:config.stamp,confirmed:true}))pick(focus)
      }}>{request?'Allow access':'Remove access'}</button></>}
    {request&&d.requested&&!d.mandatory&&<button disabled={busy} onClick={async()=>{
      if(await admin({op:'link',from:d.from,to:d.to,enabled:false,both:false,stamp:config.stamp,confirmed:true}))pick(focus)
    }}>Withdraw request and exclude this source</button>}
    <button onClick={()=>pick(focus)}>Cancel</button>
  </div>
}

function Inspector(props:MapProps){
  const {model,focus,config,edit,inspect}=props
  const id=owner(focus),n=model.nodes.get(id)!,personal=focus===personalNode,global=focus===unassigned
  const source=config.connections.find(c=>c.id===n.primary)
  const list=(out:boolean)=>{
    const rows=config.projects.map(p=>out?model.decide(id,p.id):model.decide(p.id,id))
      .filter(d=>(d.from!==d.to||n.global)&&d.requested)
    return <section>
      <h4>{out?'Reads from':'Available to'} · {rows.filter(d=>d.effective).length}</h4>
      {!rows.length && <p>No shared connections</p>}
      {rows.map(d=><button className="mp-path" key={d.from+d.to} onClick={()=>inspect(d)}>
        <span>{out?sourceName(model.nodes.get(d.to)!.project):name(d.from,model)}<small>{description(d,props)}</small></span>
        <ArrowRight/></button>)}
    </section>
  }
  return <div className="mp-inspect">
    <div><span className="source-tag">{global?'Reader':personal?'Personal source':'Project'}</span>
      <h3>{name(focus,model)}</h3><p>{providers[n.provider]} · {status(n,props)}</p>
      {n.pending && <p className="settings-error">{n.pending}</p>}</div>
    <dl>
      {!global && <><dt>Own source</dt><dd>{n.provider==='gbrain'?source?.sourceId??'Pending':sourceName(n.project)}</dd></>}
      {!personal && <><dt>Access</dt><dd>{modeName(n)}{!global&&n.inherited&&!n.binding.requested?.length&&!n.binding.excluded?.length?' · inherited':''}</dd>
        <dt>Recall</dt><dd>{n.automatic?'Automatic':'Manual or off'}</dd></>}
      <dt>Capture</dt><dd>{captureLabels[n.capture]}</dd>
      {!!config.pending[id]&&<><dt>Sync queue</dt><dd>{config.pending[id]} unresolved</dd></>}
    </dl>
    <button className="secondary" onClick={()=>edit(id)}>Edit preferences</button>
    {!personal&&list(true)}
    {!global&&list(false)}
  </div>
}

function Matrix(props:MapProps){
  const {config,model,inspect,pair}=props
  const [query,search]=useState(''),[axis,filter]=useState('rows')
  const match=(value:string)=>value.toLowerCase().includes(query.trim().toLowerCase())
  const rows=config.projects.filter(p=>axis!=='rows'||match(locationName(p)))
  const columns=config.projects.filter(p=>axis==='rows'||match(sourceName(p)))
  return <div className="mp-matrix">
    <div className="settings-actions">
      <select aria-label="Filter by" value={axis} onChange={e=>filter(e.target.value)}>
        <option value="rows">Readers</option><option value="columns">Sources</option>
      </select>
      <input type="search" placeholder="Filter by name" aria-label="Filter by name" value={query} onChange={e=>search(e.target.value)}/>
    </div>
    <div className="mp-scroll">
      <table aria-label="Memory access matrix">
        <thead><tr><th>Reader → Source</th>{columns.map(p=><th key={p.id} scope="col">
          <button onClick={()=>props.pick(target(p.id))}>{sourceName(p)}</button></th>)}</tr></thead>
        <tbody>{rows.map(p=><tr key={p.id}><th scope="row"><button onClick={()=>props.pick(p.id)}>{locationName(p)}</button></th>
          {columns.map(q=>{
            const d=model.decide(p.id,q.id),issue=d.blocked||unavailable(d,props)
            const locked=d.mandatory||!!issue&&!d.effective
            const text=issue?description(d,props):d.mandatory?'Own source':d.effective?d.approvedOnly?'Approved only':d.inherited?'Inherited':'Allowed':
              d.requested?'Visibility blocked':d.reason==='Explicitly excluded'?'Excluded':'Off'
            const Icon=issue?CircleSlash:d.mandatory?LockKeyhole:d.effective?Check:d.requested?TriangleAlert:X
            return <td key={q.id}><button role="checkbox" aria-label={label(d,model)}
              aria-checked={issue&&d.effective?'mixed':d.effective} aria-description={text} disabled={locked}
              title={description(d,props)} data-active={pair?.from===p.id&&pair.to===q.id}
              onClick={()=>inspect(d)}><Icon/>{text}</button></td>
          })}
        </tr>)}</tbody>
      </table>
      {(!rows.length||!columns.length)&&<p>No matching locations</p>}
    </div>
  </div>
}

type Tile=Node<{name:string;mode:string;provider:string;status:string;alert:boolean;active:boolean;count?:string;pending?:number},'location'>
function Location({id,data:d,selected}:NodeProps<Tile>){
  const global=id===unassigned,personal=id===personalNode
  const Icon=global?Globe2:personal?UserRound:d.mode==='Isolated'?Shield:d.mode==='Disabled'?CircleSlash:Folder
  return <div className="mp-tile" data-focused={selected||d.active} data-kind={global?'reader':personal?'source':'project'}>
    {!global && <Handle type="target" position={Position.Left} isConnectableStart={false} title="Memory source"/>}
    <div><Icon/><strong title={d.name}>{d.name}</strong></div>
    <span>{d.provider} · <b data-alert={d.alert}>{d.status}</b></span>
    <span>{d.mode}</span>
    <small>{d.count}{!!d.pending&&' · '+d.pending+' sync pending'}</small>
    {!personal && <Handle type="source" position={Position.Right} isConnectableEnd={false} title="Drag to a source"/>}
  </div>
}
const nodeTypes={location:Location}
// Right-to-left return paths need their own lane. A reverse Bézier would
// disappear under the nodes and capture clicks intended for the other arrow.
function Wire(p:EdgeProps){
  const {sourceX:x,sourceY:y,targetX:u,targetY:v}=p
  let path:string
  if(u>x+36) [path]=getBezierPath(p)
  else{
    const lane=Math.abs(v-y)<150?Math.min(y,v)-85:(y+v)/2+Math.sign(v-y)*15
    const a=Math.sign(lane-y)*10,b=Math.sign(v-lane)*10
    const right=x+31,left=u-31
    path=['M',x,y,'H',right-10,'Q',right,y,right,y+a,'V',lane-a,'Q',right,lane,right-10,lane,
      'H',left+10,'Q',left,lane,left,lane+b,'V',v-b,'Q',left,v,left+10,v,'H',u].join(' ')
  }
  return <BaseEdge id={p.id} path={path} markerEnd={p.markerEnd} style={p.style} interactionWidth={p.interactionWidth}/>
}
const edgeTypes={access:Wire}
const view={padding:.24,maxZoom:1.15}
const amount=(n:number|undefined,unit:string)=>n+' '+unit+(n===1?'':'s')
const positions=(projects:Project[])=>{
  const ids=[unassigned,personalNode,...projects.map(p=>p.id)]
  const cols=ids.length<7?2:Math.ceil(Math.sqrt(ids.length))
  return ids.map((id,i)=>({id,position:{x:i%cols*366,y:Math.floor(i/cols)*201}}))
}

function Diagram(props:MapProps & {collapse:boolean;focused:boolean}){
  const {config,projects,model,focus,focused,collapse,pick,inspect,pair,admin,busy}=props
  const [flow,ready]=useState<ReactFlowInstance<Tile,Edge>>()
  const [tiles,,change]=useNodesState<Tile>(positions(projects).map(({id,position})=>({
    id,position:config.positions[id]??position,type:'location',data:{
      name:name(id,model),mode:'',provider:'',status:'',active:false,alert:false}
  })))
  const data=useMemo(()=>tiles.map(t=>{
    const id=owner(t.id),n=model.nodes.get(id)!,global=t.id===unassigned,personal=t.id===personalNode
    const reads=global||projects.length<=80?model.read(id).length:undefined
    const readers=personal||projects.length<=80?config.projects.filter(p=>p.id!==id&&model.decide(p.id,id).effective).length:undefined
    const statusText=status(n,props)
    return {...t,data:{...t.data,active:t.id===focus,provider:providers[n.provider],status:statusText,
      alert:!!n.pending||['offline','denied','locked'].includes(statusText),pending:config.pending[id],
      mode:personal?'Owned memory':n.provider==='disabled'?'Disabled':modeName(n)+(n.inherited&&!global&&n.mode!=='isolated'&&!n.binding.requested?.length&&!n.binding.excluded?.length?' · inherited':''),
      count:global?amount(reads,'source'):personal?amount(readers,'project reader'):reads===undefined?'Project source':amount(reads,'source')+' · '+amount(readers,'other reader')}}
  }),[tiles,config,model,focus])
  const edges:Edge[]=[]
  for(const p of config.projects){
    if(focused&&p.id!==focus&&focus===unassigned)continue
    const sources=focused&&p.id!==focus?[model.nodes.get(owner(focus))!.project]:config.projects
    for(const q of sources){
      if(p.id===q.id&&p.id!==unassigned)continue
      const d=model.decide(p.id,q.id),excluded=d.reason==='Explicitly excluded'
      const active=pair?.from===p.id&&pair.to===q.id,selected=p.id===focus||target(q.id)===focus
      if(!active&&(!d.requested&&!excluded || collapse&&d.inherited || !selected&&(!d.effective||excluded)))continue
      const blocked=!d.effective||unavailable(d,props)
      const color=blocked?'var(--danger)':active||selected?'var(--accent)':'var(--muted)'
      edges.push({id:p.id+':'+q.id,type:'access',source:p.id,target:target(q.id),
        ariaLabel:label(d,model)+' · '+description(d,props),selected:active,
        markerEnd:{type:MarkerType.ArrowClosed,color,width:18,height:18},
        style:{stroke:color,opacity:selected||active?1:.55,strokeWidth:active?3.8:2.1,
          strokeDasharray:blocked?'2 5':d.inherited?'8 5':undefined},interactionWidth:22})
    }
  }
  return <div className="mp-canvas" onKeyDown={e=>{
    if(e.target instanceof Element && (e.key==='Enter'||e.key==='Delete'||e.key==='Backspace')){
      const id=e.target.closest<SVGElement>('.react-flow__edge')?.dataset.id
      const edge=edges.find(v=>v.id===id)
      if(edge){e.preventDefault();inspect({from:edge.source,to:owner(edge.target)})}
    }
  }}>
    <ReactFlow<Tile,Edge> nodes={data} nodeTypes={nodeTypes} edges={edges} edgeTypes={edgeTypes} onInit={ready} onNodesChange={changes=>{
      change(changes)
      const moved=changes.flatMap(c=>c.type==='position' && !c.dragging && c.position?[[c.id,c.position]]:[])
      if(moved.length)void admin({op:'layout',positions:Object.fromEntries(moved),reset:false})
    }} onNodeClick={(_,node)=>pick(node.id)} onEdgeClick={(_,edge)=>inspect({from:edge.source,to:owner(edge.target)})}
      onConnect={c=>inspect({from:c.source,to:owner(c.target)})} isValidConnection={c=>c.source!==c.target}
      nodesDraggable={!busy} nodesConnectable={!busy} deleteKeyCode={null} edgesReconnectable={false}
      fitView fitViewOptions={view} minZoom={.03} maxZoom={2.5} multiSelectionKeyCode={['Meta','Control']}
      connectionRadius={22} onPaneClick={()=>pick(focus)} proOptions={{hideAttribution:true}}>
      <Background variant={BackgroundVariant.Dots} color="var(--dot)" gap={18} size={1.25}/>
    </ReactFlow>
    <div className="mp-controls">
      <button title="Zoom in" aria-label="Zoom in" onClick={()=>void flow?.zoomIn()}><Plus/></button>
      <button title="Zoom out" aria-label="Zoom out" onClick={()=>void flow?.zoomOut()}><Minus/></button>
      <button title="Fit visible nodes" aria-label="Fit visible nodes" onClick={()=>void flow?.fitView(view)}><Maximize2/></button>
    </div>
  </div>
}

export function PermissionMap(props:Props){
  const {config,initial,admin,projects}=props
  const model=useMemo(()=>policyModel(config),[config])
  const [matrix,switchView]=useState(false),[focus,select]=useState(initial),[pair,review]=useState<Pair>()
  const [collapse,hide]=useState(false),[focused,limit]=useState(projects.length>4),[layout,reset]=useState(0)
  const pick=(id:string)=>{select(id);review(undefined)}
  const inspect=({from,to}:Pair)=>{review({from,to})}
  const input={...props,model,focus,pick,inspect,pair}
  return <section className="mp-map">
    <div className="settings-actions mp-options">
      <button aria-pressed={!matrix} onClick={()=>switchView(false)}><Network/>Graph</button>
      <button aria-pressed={matrix} onClick={()=>switchView(true)}><Grid3X3/>Matrix</button>
      {!matrix&&<>
        <label className="check"><input type="checkbox" checked={focused} onChange={()=>limit(!focused)}/>Selected connections only</label>
        <label className="check"><input type="checkbox" checked={collapse} onChange={()=>hide(!collapse)}/>Hide inherited</label>
        <button disabled={props.busy} onClick={async()=>{if(await admin({op:'layout',positions:{},reset:true}))reset(layout+1)}}><RotateCcw/>Reset layout</button>
      </>}
    </div>
    <p>{matrix?'Choose a cell to review a change. Rows read from columns.':
      'Drag from the right of a reader to the left of a source. Select an arrow to review or remove access.'}</p>
    <div className="mp-body">
      {matrix?<Matrix {...input}/>:<Diagram key={layout+'-'+projects.map(p=>p.id).join()} {...input} focused={focused} collapse={collapse}/>}
      <aside className="mp-side" aria-label="Access inspector">
        {pair?<Relationship key={pair.from+pair.to} {...input} d={model.decide(pair.from,pair.to)}/>:<Inspector {...input}/>}
      </aside>
    </div>
    {!matrix && <div className="mp-key">
      <span><ArrowRight/>Reader to source</span><span><i/>Explicit or required</span><span><i/>Inherited</span>
      <span><i/>Blocked or excluded</span><span>Ctrl + click to select several</span>
    </div>}
  </section>
}
