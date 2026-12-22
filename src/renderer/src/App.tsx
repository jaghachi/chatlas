import { MessagesSquare } from 'lucide-react'
import { DiscussionContext,useDiscussion } from './components/Discussion'
import { DebateDialog } from './components/DebateDialog'
import { useAgents,AgentBadge,AgentContext } from './components/AgentUse'
import { AgentsDialog } from './components/AgentsDialog'
import { useTools,ToolButton,ActivityContext } from './components/ToolActivity'
import { ToolsDialog } from './components/ToolsDialog'
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { ArrowLeft, ArrowRight, GitFork, History, Layers, PanelLeft, Plus, Workflow, Settings as SettingsIcon } from 'lucide-react'
import { isOpen, type Message, type Preview, type TurnRequest, issues } from '../../core/contracts'
import { ancestry } from '../../core/conversations'
import { useWorkspace } from './workspace'
import type { RecallOptions } from '../../core/library'
import { refOf, type CardRevision } from '../../core/graph'
import { useLibrary } from './components/useLibrary'
import { LibraryDialog } from './components/LibraryDialog'
import { useCanvas } from './components/useCanvas'
import { Attachments, CanvasDialog } from './components/CanvasDialog'
import { contextWires } from './components/contextWires'
import { themes, type Theme } from './themes'
import { useOrganization } from './organization'
import Sidebar from './components/Sidebar'
import Composer from './components/Composer'
import { useBudget } from './components/ContextMeter'
import { PreviewDialog } from './components/PreviewDialog'
import Tree, { DraftContent } from './components/Tree'
import { DraftBody, type Selection } from './components/ContextPicker'
import { FirstConnection, Settings } from './components/Settings'

function App() {
  const workspace = useWorkspace()
  const { snapshot, issue, submit, preview, closePreview, working, profileId, open, select, saveView } = workspace
  const [theme, setTheme] = useState<Theme>(() => {
    const saved = localStorage.getItem('chatvas.theme')
    return saved && Object.hasOwn(themes, saved) ? saved as Theme : 'light'
  })
  const [sidebar, setSidebar] = useState(window.innerWidth >= 1100)
  const [timeline, setTimeline] = useState(false)
  const [overlay, setOverlay] = useState(false)
  const [tree, setTree] = useState(true)
  const [showSettings, setShowSettings] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [selections, setSelections] = useState<Record<string, { ids: string[]; summaries: string[] }>>({})
  const [history, setHistory] = useState<{ id: string; back: string[]; next: string[] }>({ id: '', back: [], next: [] })
  const input = useRef<HTMLTextAreaElement>(null)
  const id = snapshot?.conversation.id ?? ''
  const selectedId = snapshot?.conversation.selectedId ?? null
  const messages = snapshot?.messages
  const path = useMemo(() => ancestry(new Map(messages?.map(m => [m.id, m])), selectedId), [messages, selectedId])
  const org = useOrganization(workspace, path.map(m => m.id))
  const { model, tuning } = org
  const settings = Object.keys(tuning).length ? { tuning } : {}
  const selected = path.at(-1)
  const editing = selected?.role === 'user' && Object.hasOwn(drafts, selected.id)
  const retry = selected?.role === 'assistant' && selected.status !== 'completed' && !isOpen(selected.status)
  const answering = (selected?.role === 'user' && !editing) || retry
  // Every message has a globally unique ID. For the logical root use the
  // conversation ID. Selection changes can never retarget an existing draft.
  const key = selectedId ?? id
  const targetId = retry ? selected.parentId : selectedId
  const action = answering ? 'answer' : editing ? 'edit' : 'continue'
  const scope = key + '/' + action
  const custom = selections[scope]
  const view = snapshot?.view
  const selection = useMemo<Selection>(() => {
    const promptId = action === 'answer' ? targetId : null
    const ids = new Set(custom?.ids ?? path.filter(m => m.status === 'completed' &&
      (action === 'continue' || m.id !== targetId)).map(m => m.id))
    const pinned = new Set(view?.pinned)
    for (const pin of pinned) if (pin !== promptId) ids.add(pin)
    const summaries = new Set(custom?.summaries.filter(key => !pinned.has(key)))
    return {
      ids, summaries, pinned, promptId, disabled: working, auto: view?.autoSummary !== false,
      setAuto: autoSummary => { if (view) saveView(id, { ...view, autoSummary }) },
      summaryMode: view?.summaryMode ?? 'extract',
      setSummaryMode: summaryMode => { if (view) saveView(id, { ...view, summaryMode }) },
      pin: key => {
        const next = new Set(pinned)
        if (next.has(key)) next.delete(key)
        else next.add(key)
        if (view) saveView(id, { ...view, pinned: [...next] })
      },
      change: (ids, summaries) => setSelections(previous => {
        const next = { ...previous }
        if (ids) next[scope] = { ids: [...ids].filter(key => !pinned.has(key)), summaries: [...summaries ?? []] }
        else delete next[scope]
        return next
      })
    }
  }, [custom, path, action, targetId, scope, working, id, view, saveView])

  const canvas = useCanvas(workspace,scope,selection,() => setTree(true))
  const library = useLibrary(workspace,canvas)
  const tools=useTools(library)
  const discussion=useDiscussion(library)
  const [recalls,setRecalls] = useState<Record<string,RecallOptions>>({})
  const project = library.info?.projects.find(p => p.id===library.active)
  const recall = recalls[scope]
  function setRecall(options?:RecallOptions) {
    setRecalls(previous => {
      const next = { ...previous }
      if (options) next[scope]=options
      else delete next[scope]
      return next
    })
  }
  function contextFor(promptId: string | null) {
    const attachments = { ...(canvas.refs.length && { materials:canvas.refs }),...(recall && { recall }) }
    if (!custom) return attachments
    const summaryIds = [...selection.summaries].filter(key => key !== promptId)
    return { ...attachments, contextIds: custom.ids.filter(key => key !== promptId), ...(summaryIds.length ? { summaryIds } : {}) }
  }

  const parent = editing || retry ? path.at(-2) : selected
  const base: TurnRequest = {
    ...settings, ...contextFor(selection.promptId), conversationId: id, targetId, action,
    text: answering ? '' : drafts[key] ?? '', model, profileId
  }

  const agents=useAgents(library,scope,base,org)
  const { request }=agents
  const inspection=useBudget(workspace.catalogs[request.profileId],request.model,snapshot?.live ? -1 : snapshot?.sequence,request.tuning)
  const budgetIssue=inspection && !inspection.ok ? inspection.issue : undefined

  useEffect(() => {
    localStorage.setItem('chatvas.theme', theme)
  }, [theme])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 't' && !document.querySelector('dialog[open]')) {
        e.preventDefault()
        setTree(true)
        setTimeline(t => !t)
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'n' && !document.querySelector('dialog[open]')) {
        e.preventDefault()
        void open()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  const focusInput = useCallback(() => requestAnimationFrame(() => input.current?.focus({ preventScroll: true })), [])

  const navigate = useCallback((messageId: string) => {
    if (messageId !== selectedId) {
      if (selectedId) setHistory(previous => ({ id, back: [...(previous.id === id ? previous.back : []), selectedId], next: [] }))
      select(messageId)
    }
  }, [id, select, selectedId])

  const edit = useCallback((message: Message) => {
    navigate(message.id)
    setDrafts(previous => ({ ...previous, [message.id]: previous[message.id] ?? message.text }))
    focusInput()
  }, [navigate, focusInput])

  function root(card:CardRevision) {
    canvas.change([refOf(card)],id + '/continue')
    setSelections(previous => ({ ...previous,[id + '/continue']:{ ids:[], summaries:[] } }))
    select(null)
    canvas.close()
    setTree(true)
    focusInput()
  }
  function answer(targetId: string) {
    // Node shortcuts reuse a custom selection. The question being
    // answered is always the final prompt, never a second copy in history.
    void send({ ...settings, conversationId: id, targetId, action: 'answer', text: '', model, profileId,
      ...contextFor(targetId) }, 'send')
  }

  function dismissDraft(key: string) {
    setDrafts(previous => {
      const edited = { ...previous }
      delete edited[key]
      return edited
    })
  }

  async function send(turn: TurnRequest, mode: 'preview' | 'send', reviewed?: Preview) {
    const accepted = await submit(turn, mode, reviewed)
    if (accepted) used(turn)
  }

  function used(turn:TurnRequest) {
    setTree(true)
    if (discussion.view?.tab==='run' && turn.materials?.some(s=>canvas.graph?.materials.find(m=>m.id===s.id)?.debate)) {
      discussion.actions.close()
      return
    }
    if (turn.action !== 'answer') dismissDraft(turn.targetId ?? turn.conversationId)
    if (turn.contextIds) selection.change(null)
    if (turn.materials) canvas.change([])
    if (turn.recall) setRecall()
    if (turn.agent) agents.clear()
  }

  function travel(from: 'back' | 'next') {
    const to = from === 'back' ? 'next' : 'back'
    const message = history[from].at(-1)
    if (!message || !selectedId || history.id !== id) return
    setHistory({ ...history, [from]: history[from].slice(0, -1), [to]: [...history[to], selectedId] })
    select(message)
  }

  const colors = Object.entries(themes[theme]).map(([k,v]) => ['--' + k, v])
  const styles = Object.fromEntries(colors) as CSSProperties
  if (!snapshot) return <div className="startup" style={styles}>{issue ? issues[issue] : 'Opening your conversations…'}</div>

  return <DiscussionContext value={discussion.actions}><AgentContext value={agents}><ActivityContext value={tools}><div className="workspace" data-theme={theme} style={styles}>
    {sidebar && <Sidebar org={org} library={library} conversations={workspace.conversations} current={id} open={open} theme={theme} setTheme={setTheme}/>}
    <main>
      <header className="chat-header">
        <button className="icon" aria-label="Toggle conversations" title="Toggle conversations" aria-expanded={sidebar}
          onClick={() => setSidebar(!sidebar)}><PanelLeft/></button>
        {!sidebar && <button className="icon" title="New conversation" aria-label="New conversation" onClick={() => open()}><Plus/></button>}
        <div className="history">
          <button className="icon" aria-label="Back" disabled={history.id !== id || !history.back.length} onClick={() => travel('back')}><ArrowLeft/></button>
          <button className="icon" aria-label="Forward" disabled={history.id !== id || !history.next.length} onClick={() => travel('next')}><ArrowRight/></button>
        </div>
        <h2 title={snapshot.conversation.title}>{snapshot.conversation.title}</h2>
        <button className="tree-switch" aria-label="Canvas cards" title="Canvas cards · New card (Ctrl+Shift+M)"
          onClick={() => canvas.setPanel('Cards')}><Layers/><span className="optional-label">Cards</span></button>
        <button className="tree-switch" title="Timeline (Ctrl+Shift+T)" aria-label="Timeline" aria-pressed={timeline}
          onClick={() => { setTree(true); setTimeline(!timeline) }}><History/><span className="optional-label">Timeline</span></button>
        <button className="icon" title="Show context connections" aria-label="Context connections" aria-pressed={overlay}
          onClick={() => setOverlay(!overlay)}><Workflow/></button>
        {!!snapshot.messages.length && <button className="tree-switch" onClick={() => { if (tree) setTimeline(false); setTree(!tree) }}
          aria-label={tree ? 'Hide tree' : 'Show tree'} aria-expanded={tree}>
          <GitFork/>{tree ? 'Hide tree' : 'Show tree'}<span className="count">{snapshot.messages.length}</span>
        </button>}
        <ToolButton tools={tools}/>
        <button className="icon" aria-label="Debates" title="Debates" onClick={discussion.actions.list}><MessagesSquare/></button>
        <button className="tree-switch" onClick={()=>agents.launch()}>Agents</button>
        <button className="icon" title="Settings" aria-label="Settings" disabled={working}
          onClick={() => setShowSettings(true)}><SettingsIcon/></button>
      </header>
      <DraftContent value={<>
        <DraftBody key={scope} messages={snapshot.messages} selection={selection} parent={parent}
          action={action} instructions={!!tuning.instructions}/>
        <Attachments canvas={canvas}/>
        <AgentBadge/>
        {!!project?.recall && <div className="recall-toggle"><label title={project.name}>
          <input type="checkbox" checked={!recall?.disabled} disabled={working} onChange={() => setRecall(recall?.disabled ? {} : { disabled:true })}/>
          Recall · {project.name}</label><button onClick={() => library.open('Memory')}>Memory</button></div>}
        <Composer recallActive={project?.recall ? project.revision : undefined} org={org} input={input} workspace={workspace} request={request} retry={!!retry}
          budget={inspection?.ok ? inspection.value : undefined} budgetIssue={budgetIssue}
          openSettings={() => setShowSettings(true)}
          setText={text => setDrafts(previous => ({ ...previous, [key]: text }))}
          cancelEdit={() => { dismissDraft(key); selection.change(null) }} submit={mode => void send(request, mode)}/>
      </>}>
        <Tree key={id} work={canvas} timeline={timeline} graph={snapshot.graph} hideTimeline={() => setTimeline(false)}
          mark={(id,label) => { void workspace.editGraph({ op:'label', id, label }).catch(workspace.report) }}
          wires={overlay || !!canvas.mode ? contextWires(snapshot.messages, agents.estimate, snapshot.view,
          inspection?.ok ? inspection.value : undefined, snapshot.graph?.materials) : undefined} conversationId={id} messages={snapshot.messages} selectedId={selectedId}
          view={snapshot.view} saveView={saveView} select={navigate} showTree={tree} defaults={workspace.prefs.canvas}
          parentId={parent?.id ?? null} selection={selection} edit={edit} answer={answer} focusInput={focusInput}
          busy={!!snapshot.live || working || !org.ready || !!budgetIssue}/>
      </DraftContent>
    </main>
    {library.tab && <LibraryDialog library={library}/>}
    <CanvasDialog library={library} canvas={canvas} workspace={workspace} org={org} request={request} root={root}/>
    {!workspace.prefs.provider && <FirstConnection workspace={workspace}/>}
    {discussion.view && <DebateDialog actions={discussion.actions} view={discussion.view} library={library} agents={agents} org={org}/>}
    {agents.show && <AgentsDialog agents={agents} library={library} used={()=>used(request)}/>}
    {tools.view && <ToolsDialog library={library} view={tools.view} version={tools.version} open={tools.open}/>}
    {showSettings && <Settings workspace={workspace} tools={()=>tools.open({ tab:'Access' })} org={org} data={() => library.open('Import')} close={() => setShowSettings(false)}/>}
    {preview && <PreviewDialog key={preview.data.stamp} preview={preview.data} messages={snapshot.messages}
      options={preview.request.recall} locate={source => { closePreview(); library.locate(source) }}
      correct={source => { closePreview(); library.open('Memory',source) }}
      revise={options => {
        closePreview()
        setRecall(options)
        void send({ ...preview.request,recall:options },'preview')
      }}
      close={closePreview} update={workspace.updatePreview}
      disabled={!!snapshot.live || working} send={() => void send(preview.request, 'send', preview.data)}/>}
  </div></ActivityContext></AgentContext></DiscussionContext>
}
export default App
