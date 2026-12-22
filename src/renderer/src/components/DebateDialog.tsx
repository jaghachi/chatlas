import { useEffect,useRef,useState } from 'react'
import { X } from 'lucide-react'
import { issues } from '../../../core/contracts'
import type { Debate,RunSummary } from '../../../core/debate'
import type { Organization } from '../organization'
import { unwrap } from '../workspace'
import type { AgentPicker } from './AgentUse'
import { Modal } from './Controls'
import { DebateSetup } from './DebateSetup'
import { DebateTree } from './DebateTree'
import type { Discussion,DiscussionView } from './Discussion'
import type { LibraryPanel } from './useLibrary'
import './Debate.css'

interface Props {
  view:DiscussionView;actions:Discussion;library:LibraryPanel;agents:AgentPicker;org:Organization
}
export function DebateDialog({ view,actions,library:l,agents,org }:Props) {
  const [busy,lock]=useState(false)
  const [list,show]=useState<RunSummary[]>([])
  const [run,load]=useState<Debate>()
  const w=l.workspace,c=l.canvas
  const version=useRef(0)
  const id=view.tab==='run'?view.id:undefined
  async function refresh() {
    const now=++version.current
    try {
      if (id) {
        const result=unwrap(await window.chatlas.debate({ id,conversationId:c.chat }))
        if (now===version.current) load(result)
      } else if (view.tab==='list') {
        const results=unwrap(await window.chatlas.debates(c.chat))
        if (now===version.current) show(results)
      }
    } catch (e) { if (now===version.current) { load(undefined);show([]);w.report(e) } }
  }
  useEffect(()=>{
    w.setIssue(null)
    void refresh()
    const stop=window.chatlas.subscribeDebates(chat=>{
      if (chat===c.chat) void refresh()
    })
    return ()=>{ version.current++;stop() }
  },[view,c.chat])
  const close=()=>{ if (!busy) actions.close() }
  return <Modal className="work-dialog materials data-dialog debate-dialog" label="Debates" close={close}>
    <header><h2>Debates</h2>
      {view.tab!=='list' && <button disabled={busy} onClick={actions.list}>All runs</button>}
      {view.tab!=='setup' && <button disabled={busy} onClick={()=>actions.start({})}>New debate</button>}
      <button className="icon" aria-label="Close debates" disabled={busy} onClick={close}><X/></button>
    </header>
    {w.issue && <button role="alert" onClick={()=>w.setIssue(null)}>{issues[w.issue]}<X/></button>}
    {view.tab==='setup' && <DebateSetup draft={view.draft} library={l} agents={agents} actions={actions} busy={busy} lock={lock}/>}
    {view.tab==='run' && run?.id===view.id && <DebateTree key={run.id} run={run} library={l} actions={actions} org={org}
      busy={busy} lock={lock} refresh={refresh}/>}
    {view.tab==='list' && <div className="work-body">
      <strong>{w.snapshot?.conversation.title}</strong>
      {!list.length && <p>Open a completed message or a saved summary and choose Start debate. A group needs at least two resolved participants.</p>}
      {list.map(row=><button key={row.id} onClick={()=>actions.show(row.id)} className="debate-row">
        <strong>{row.group}</strong><span>Round {row.round} · {row.state} · {new Date(row.created).toLocaleString()}</span>
      </button>)}
    </div>}
  </Modal>
}
