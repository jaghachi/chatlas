import { useRef,useState } from 'react'
import { FileText,FolderClosed,FolderTree,Check,Layers3 } from 'lucide-react'
import { contentLabels,contentTypes,estimateTypes,type ContentType,type GroupChoice,type ImportGroup,type ImportMapping,
  type ImportOptions,type ImportPreview,type MappingGuide } from '../../../core/archives'
import type { Folder } from '../../../core/contracts'
import type { Project } from '../../../core/library'
import transcript from '../../../../docs/chatlas/imports/transcript.json?raw'
import tree from '../../../../docs/chatlas/imports/tree.json?raw'

export const bytes=(n:number)=>n>=1024**3?(n/1024**3).toFixed(2)+' GiB':
  n>=1024**2?(n/1024**2).toFixed(1)+' MiB':n>=1024?Math.ceil(n/1024)+' KiB':n+' B'
export const number=(n:number)=>n.toLocaleString()
export const count=(n:number,unit:string)=>number(n)+' '+unit+(n===1?'':'s')
export function TemplateExamples() {
  const [branching,choose]=useState(false)
  const example=useRef<HTMLTextAreaElement>(null)
  return <details className="import-details">
    <summary>Use a universal JSON template</summary>
    <p>Copy an example into a UTF-8 JSON file. Replace the provider, IDs and messages. Keep the same IDs on later imports.</p>
    <div className="time-buttons">
      <button aria-pressed={!branching} onClick={()=>choose(false)}>Ordered transcript</button>
      <button aria-pressed={branching} onClick={()=>choose(true)}>Branching chat</button>
      <button onClick={()=>{example.current?.focus();example.current?.select()}}>Select JSON</button>
    </div>
    <textarea className="import-example" aria-label="Universal JSON example" readOnly ref={example} value={branching?tree:transcript}/>
    <p>{branching?'Give each message a parent ID or use null for an opening. Set selected to the branch you want to open.':
      'List messages in reading order. Leave out the parent field.'}</p>
  </details>
}
export function ImportCounts({plan}:{plan:ImportPreview}) {
  return <div className="import-counts">
    {[[plan.conversations,'Conversations'],[plan.types.text.count,'Text messages'],[plan.types.transcripts.count,'Transcripts'],
      [plan.archivedChats,'Archived chats']].map(([count,title])=>
      <div key={title}><strong>{number(Number(count))}</strong><span>{title}</span></div>)}
  </div>
}
export function ContentPicker({plan,selected,choices,change}:{plan:ImportPreview;selected:ContentType[];choices:GroupChoice[];change:(types:ContentType[])=>void}) {
  const types=estimateTypes(plan,choices)
  const total=selected.reduce((n,k)=>n+types[k].bytes,0)
  const all=selected.length===contentTypes.length
  return <section className="import-section">
    <div className="import-heading"><h3>Choose content</h3>
      <button type="button" onClick={()=>change(all?[]:contentTypes)}>{all?'Clear selection':'Select all'}</button></div>
    <div className="import-grid">
      {contentTypes.map(k=>{
        const info=types[k]
        return <label key={k} className="import-type" data-selected={selected.includes(k)}>
          <input type="checkbox" checked={selected.includes(k)} onChange={e=>change(e.target.checked?[...selected,k]:selected.filter(t=>t!==k))}/>
          <span>{contentLabels[k]} <small>{number(info.count)}{info.missing?' · '+number(info.missing)+' missing':''}
            {info.unverified?' · '+number(info.unverified)+' to check':''}</small></span>
          <b>{bytes(info.bytes)}</b>
        </label>
      })}
    </div>
    <p aria-live="polite">About <strong>{bytes(total)}</strong> before verification and indexing. Transcripts work without recordings.
      Unavailable files appear as placeholders.</p>
  </section>
}

type GroupProps={groups:ImportGroup[];method:ImportOptions['organization'];choices:GroupChoice[];projects:Project[];
  folders:Record<string,Folder>;scope:string;change:(method:ImportOptions['organization'],choices:GroupChoice[])=>void}
export function ProjectPicker({groups,method,choices,projects,folders,scope,change}:GroupProps) {
  const [query,search]=useState('')
  const [filter,setFilter]=useState('all')
  const [page,move]=useState(0)
  if(!groups.length)return null
  const auto=method==='folders'||method==='projects'
  const confirmed=groups.filter(g=>g.evidence==='confirmed').length
  const possible=groups.filter(g=>g.evidence==='possible').length
  const rows=groups.filter(g=>(filter==='all'||g.evidence===filter)&&
    [g.label,...g.examples].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
  const choiceFor=(g:ImportGroup):GroupChoice=>choices.find(c=>c.key===g.key)??(g.saved?
    {key:g.key,action:g.action,target:g.target}:{key:g.key,action:'folder',name:g.label})
  const set=(choice:GroupChoice)=>change('review',[...choices.filter(c=>c.key!==choice.key),choice])
  const saved=groups.filter(g=>g.saved).length
  const list=Object.entries(folders).filter(([,f])=>!f.projectId||f.projectId===scope)
  return <section className="import-section">
    <h3>Organize {count(groups.length,'detected group')}</h3>
    <p>{count(groups.reduce((n,g)=>n+g.count,0),'chat')} in groups.
      {!!(possible+confirmed)&&' '+count(confirmed,'confirmed project')+' · '+number(possible)+' possible. Numbered names are placeholders.'}
      {' '}Chats without a group stay in your destination. {saved>0&&count(saved,'previous choice')+' will be reused.'}</p>
    <div className="import-actions">
      <button aria-pressed={method!=='review'} onClick={()=>change(method==='review'?undefined:method,[])}
        data-choice="auto"><Layers3/> Auto import</button>
      <button aria-pressed={method==='review'} onClick={()=>change('review',choices)}><FolderTree/> Review detected projects</button>
    </div>
    {method!=='review'?<>
      <p>Choose one method for all new groups.</p>
      <div className="import-options">
        <button aria-pressed={method==='folders'} onClick={()=>change('folders',[])}><FolderClosed/>
          <span><strong>Folders in one project</strong>Keep one search and recall scope.</span>{method==='folders'&&<Check/>}</button>
        <button aria-pressed={method==='projects'} onClick={()=>change('projects',[])}><FolderTree/>
          <span><strong>Separate Chatlas projects</strong>Keep each group’s search and recall separate.</span>{method==='projects'&&<Check/>}</button>
      </div>
      {auto&&<p>New {method} use editable names. Automatic recall stays off for imported history.</p>}
      {groups.some(g=>g.conflict)&&<p role="alert">A saved destination has changed. Review detected projects to choose where those chats go.</p>}
    </>:<>
      <div className="time-buttons">
        <input type="search" aria-label="Filter detected projects" placeholder="Find a group or sample chat" value={query}
          onChange={e=>{search(e.target.value);move(0)}}/>
        <select aria-label="Project evidence" value={filter} onChange={e=>{setFilter(e.target.value);move(0)}}>
          <option value="all">All groups</option><option value="confirmed">Confirmed</option>
          <option value="possible">Possible</option><option value="explicit">Named by source</option>
        </select>
        <button onClick={()=>change('review',groups.map(g=>rows.includes(g)?{key:g.key,action:'skip'}:choiceFor(g)))}>Skip filtered</button>
        <button onClick={()=>change('review',[])}>Reset choices</button>
      </div>
      {rows.slice(page*8,page*8+8).map(g=>{
        const choice=choiceFor(g)
        return <div key={g.key} className="import-group">
          <div><strong>{g.label}</strong><small>{count(g.count,'chat')} · {g.evidence}{g.saved?' · saved':''}</small>
            <details><summary>Sample titles</summary>{g.examples.map((title,i)=><p key={i}>{title}</p>)}</details>
            {g.conflict&&<p role="alert">{g.conflict}</p>}</div>
          <select aria-label={'Destination for '+g.label} value={choice.action}
            onChange={e=>set({key:g.key,action:e.target.value as GroupChoice['action']})}>
            <option value="folder">New folder</option><option value="project">New project</option>
            <option value="existingFolder" disabled={!list.length}>Existing folder</option>
            <option value="existingProject">Existing project</option>
            <option value="unfiled">Leave unfiled</option><option value="skip">Skip this group</option>
          </select>
          {(choice.action==='folder'||choice.action==='project')&&<input aria-label={'Name for '+g.label} value={choice.name??g.label}
            maxLength={100} onChange={e=>set({...choice,name:e.target.value})}/>}
          {(choice.action==='existingFolder'||choice.action==='existingProject')&&
            <select aria-label={'Map '+g.label+' to'} value={choice.target??''} onChange={e=>set({...choice,target:e.target.value})}>
              <option value="" disabled>Choose destination</option>
              {choice.action==='existingFolder'?list.map(([id,f])=><option key={id} value={id}>{f.name}</option>):
                projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
            </select>}
        </div>
      })}
      <div className="time-buttons"><button disabled={!page} onClick={()=>move(page-1)}>Previous</button>
        <span>{rows.length?page*8+1:0}–{Math.min(rows.length,page*8+8)} of {rows.length}</span>
        <button disabled={(page+1)*8>=rows.length} onClick={()=>move(page+1)}>Next</button></div>
    </>}
  </section>
}

type StringField=Exclude<keyof ImportMapping,'save'|'order'|'confirmOrder'>
export function MappingEditor({guide,value,change}:{guide:MappingGuide;value:ImportMapping;change:(m:ImportMapping)=>void}) {
  function field(key:StringField,label:string,fields?:string[]) {
    return <label key={key}>{label}<input list={fields?'mapping-'+key:undefined} value={value[key]} maxLength={key==='provider'?100:256}
      onChange={e=>change({...value,[key]:e.target.value})}/>
      {fields&&<datalist id={'mapping-'+key}>{fields.map(k=><option key={k} value={k}/>)}</datalist>}</label>
  }
  return <section className="import-section">
    <h3><FileText/> Map an unfamiliar JSON export</h3>
    <p>{guide.saved?'A saved mapping matches these fields. Check the preview before importing.':
      'Choose fields from your file or enter a nested path such as author.name. Leave optional fields blank when absent.'}</p>
    <div className="mapping-grid">
      {field('provider','Source name')}
      {field('conversations','Conversation list · blank for root',guide.lists)}
      {field('messages','Message list · blank for one transcript',guide.chatFields)}
      {field('id','Conversation ID',guide.chatFields)}{field('title','Title',guide.chatFields)}{field('project','Project',guide.chatFields)}
      {field('messageId','Message ID',guide.messageFields)}{field('speaker','Speaker',guide.messageFields)}
      {field('text','Message text',guide.messageFields)}{field('time','Timestamp',guide.messageFields)}
      {field('parent','Parent ID',guide.messageFields)}{field('attachments','File references',guide.messageFields)}
    </div>
    <p>Speakers found in sample · {guide.speakers.join(', ')||'None yet'}. Separate multiple labels with commas.</p>
    <div className="mapping-grid">{field('user','User labels')}{field('assistant','Assistant labels')}
      <label>Reading order<select value={value.order} onChange={e=>change({...value,order:e.target.value as ImportMapping['order'],
        parent:e.target.value==='parents'?value.parent:'',confirmOrder:false})}>
        <option value="forward">First to last</option><option value="reverse">Last to first</option>
        <option value="parents">Use reply links</option></select></label></div>
    {guide.example&&<p>Sample message · {guide.example}</p>}
    {value.order!=='parents'&&<label><input type="checkbox" checked={!!value.confirmOrder}
      onChange={e=>change({...value,confirmOrder:e.target.checked})}/>I verified this reading order. Use it even if dates disagree.</label>}
    <label><input type="checkbox" checked={value.save} onChange={e=>change({...value,save:e.target.checked})}/>
      Save mapping rules locally after import</label>
  </section>
}
