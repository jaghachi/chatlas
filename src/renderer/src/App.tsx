import { BrowserPanel,useBrowserPanel } from './components/BrowserPanel'
import { RunContext,useRunPicker } from './components/useRunPicker'
import { BrainCircuit, MessagesSquare } from 'lucide-react'
import { DiscussionContext,useDiscussion } from './components/Discussion'
import { DebateDialog } from './components/DebateDialog'
import { useAgents,AgentBadge,AgentContext } from './components/AgentUse'
import { AgentsDialog } from './components/AgentsDialog'
import { useTools,ToolButton,ActivityContext } from './components/ToolActivity'
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { ArrowLeft, ArrowRight, GitFork, History, Layers, PanelLeft, Plus, Workflow, Settings as SettingsIcon } from 'lucide-react'
import { isOpen, type Message, type TurnRequest, issues } from '../../core/contracts'
import { ancestry } from '../../core/conversations'
import { useWorkspace, type PreparedPreview } from './workspace'
import type { ExternalPin, RecallOptions } from '../../core/library'
import { refOf, type CardRevision } from '../../core/graph'
import { usePendingImport } from './components/ImportReview'
import { TransferIndicator } from './components/TransferCenter'
import { useLibrary } from './components/useLibrary'
import { ProjectRemoval } from './components/ProjectRemoval'
import { MemoryMap } from './components/MemoryMap'
import { useCanvas } from './components/useCanvas'
import { Attachments, CanvasDialog } from './components/CanvasDialog'
import { contextWires } from './components/contextWires'
import { themes, type Theme } from './themes'
import { useOrganization } from './organization'
import Sidebar, { useSidebarVisibility } from './components/Sidebar'
import Composer from './components/Composer'
import { useBudget } from './components/useDraftPlan'
import { DecisionDialog } from './components/DecisionDialog'
import { Modal } from './components/Controls'
import { PreviewDialog } from './components/PreviewDialog'
import Tree from './components/Tree'
import { DraftContent, FloatingEnvironment } from './components/canvasContexts'
import { draftId } from './components/layout'
import { DraftBody } from './components/ContextPicker'
import { FirstConnection, Settings, type SettingsPage } from './components/Settings'

function App() {
  const workspace = useWorkspace()
  const { snapshot, issue, submit, preview, closePreview, working, profileId, open, select, saveView } = workspace
  const failure=workspace.memoryFailure
  function dismissFailure(){workspace.setIssue(null);workspace.setMemoryFailure(undefined)}
  function retryMemory(without:boolean) {
    if(!failure)return
    const {reuse:_stamp,...options}=failure.request.recall??{}
    dismissFailure()
    void send({...failure.request,recall:without?{...options,external:[],skipExternal:true}:options},'preview')
  }
  const [theme, setTheme] = useState<Theme>(() => {
    const saved = localStorage.getItem('chatvas.theme')
    return saved && Object.hasOwn(themes, saved) ? saved as Theme : 'light'
  })
  const { sidebar, toggleSidebar } = useSidebarVisibility()
  const [timeline, setTimeline] = useState(false)
  const [overlay, setOverlay] = useState(false)
  const [tree, setTree] = useState(true)
  const [section, setSection] = useState<Exclude<SettingsPage, 'Data'>>()
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [runsInFlight,track]=useState<Record<string,{scope:string;key:string;answer:string;text:string;target:string|null}>>({})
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
  const promptId=action==='answer'?targetId:null
  const inherited=useMemo(()=>path.filter(m=>m.status==='completed' && m.contentKind!=='attachment' && m.contentKind!=='omitted' && (action==='continue' || m.id!==targetId))
    .map(m=>m.id),[path,action,targetId])
  const canvas=useCanvas(workspace,scope,inherited,promptId,{profileId,model,tuning:org.promptTuning(profileId,model),
    binding:workspace.catalog?.scope},()=>setTree(true))
  const runs=useRunPicker(workspace,org,canvas.drafts.board.prompts)
  const {selection}=canvas.main
  const library = useLibrary(workspace,canvas,model,!!section)
  const tools=useTools(library)
  const settingsPage = library.tab ? 'Data' : section ?? (tools.view && 'Tools')
  const pendingImport = usePendingImport(workspace.host?.mode === 'standalone' && !settingsPage)
  function showSettings(page?: SettingsPage) {
    // Direct shortcuts and the Settings navigation share the same dialog.
    if (page !== 'Tools') tools.open(undefined)
    if (page === 'Data') {
      setSection(undefined)
      if (!library.tab) library.open('Import')
    } else {
      library.close()
      setSection(page)
    }
  }
  const discussion=useDiscussion(library)
  const [recalls,setRecalls] = useState<Record<string,{options:RecallOptions;version?:string}>>({})
  const project = library.info?.projects.find(p => p.id===library.active)
  const memory=library.info?.activeMemory
  const automatic=memory?.automatic??project?.recall
  // A draft survives refiling. Pins and selections belong to the exact
  // permission snapshot in which they were chosen, including a round trip.
  const selectionForDraft=recalls[scope]
  const recall=selectionForDraft?.version===library.version?selectionForDraft?.options:
    selectionForDraft?.options.disabled||selectionForDraft?.options.skipExternal||selectionForDraft?.options.exclude?.length?
      {disabled:true}:undefined
  const pins=recall?.external??[]
  function pin(ref:ExternalPin){
    const filtered=pins.filter(p=>p.id!==ref.id)
    const remove=pins.some(p=>p.id===ref.id && p.revision===ref.revision)
    setRecall({...recall,disabled:false,external:remove?filtered:[...filtered,ref],exclude:recall?.exclude?.filter(id=>id!==ref.id)})
  }
  function setRecall(options?:RecallOptions) {
    setRecalls(previous => {
      const next = { ...previous }
      if (options) next[scope]={options,version:library.version}
      else delete next[scope]
      return next
    })
  }
  function contextFor(promptId: string | null) {
    return {...canvas.main.context(promptId),...(recall && {recall})}
  }

  const parent = editing || retry ? path.at(-2) : selected
  const base: TurnRequest = {
    ...settings, ...contextFor(selection.promptId), conversationId: id, targetId, action,
    text: answering ? '' : editing ? drafts[key] ?? '' :
      canvas.drafts.primary.kind==='chat' ? canvas.drafts.primary.text : '', model, profileId
  }

  const agents=useAgents(library,scope,base,org)
  const { request }=agents
  const mainRun=runs.forPrompt(request)
  const browser=useBrowserPanel(id,workspace.host?.mode==='standalone')
  const inspection=useBudget(mainRun.enabled?undefined:workspace.catalogs[request.profileId],request.model,snapshot?.live ? -1 : snapshot?.sequence,request.tuning)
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
    canvas.drafts.activateBranch()
    canvas.drafts.reset(id+'/continue')
    canvas.main.change([refOf(card)],id+'/continue')
    select(null)
    canvas.close()
    setTree(true)
    focusInput()
  }
  function answer(targetId: string) {
    // Node shortcuts reuse a custom selection. The question being
    // answered is always the final prompt, never a second copy in history.
    const reply:TurnRequest={...settings,conversationId:id,targetId,action:'answer',text:'',model,profileId,...contextFor(targetId)}
    const run=runs.forPrompt(reply)
    if(!run.enabled)void send(run.scoped.request,'send')
    else if(run.request)void send(run.request,'send')
  }

  function dismissDraft(key: string) {
    setDrafts(previous => {
      const edited = { ...previous }
      delete edited[key]
      return edited
    })
  }

  async function send(turn: TurnRequest, mode: 'preview' | 'send', prepared?: PreparedPreview) {
    const accepted = await submit(turn, mode, prepared)
    if(accepted)runs.preferences.used(turn)
    if(accepted && turn.placement) canvas.drafts.started(turn.placement.id,accepted.answerId)
    else if (accepted && turn.runtime && turn.action!=='answer') {
      setTree(true)
      track(prev=>({...prev,[id]:{scope,key,answer:accepted.answerId,text:turn.text,target:turn.targetId}}))
    } else if (accepted) used(turn,accepted.answerId)
  }

  // A committed attempt is not a successful runtime turn. Keep the original
  // draft and its source selection until a terminal success has been saved.
  const pending=runsInFlight[id]
  useEffect(()=>{
    if(!pending || snapshot?.live?.saveFailed)return
    const result=messages?.find(m=>m.id===pending.answer)
    if(!result || isOpen(result.status))return
    track(prev=>{const next={...prev};delete next[id];return next})
    if(result.status==='completed') {
      if((canvas.drafts.board.primary[pending.scope]?.text ?? drafts[pending.key])===pending.text){
        dismissDraft(pending.key)
        canvas.drafts.reset(pending.scope,true,pending.answer)
        setRecalls(prev=>{const next={...prev};delete next[pending.scope];return next})
      }
    } else if(selectedId===pending.answer) {
      select(pending.target)
      focusInput()
      workspace.setIssue(result.generation?.failure ?? 'runtimeFailed')
    }
  },[pending,messages,snapshot?.live?.saveFailed,selectedId,id])

  function used(turn:TurnRequest,answerId:string) {
    setTree(true)
    if (discussion.view?.tab==='run' && turn.materials?.some(s=>canvas.graph?.materials.find(m=>m.id===s.id)?.debate)) {
      discussion.actions.close()
      return
    }
    if (turn.action !== 'answer') dismissDraft(turn.targetId ?? turn.conversationId)
    canvas.drafts.reset(scope,turn.action!=='answer',answerId)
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

  return <RunContext value={runs}><DiscussionContext value={discussion.actions}><AgentContext value={agents}><ActivityContext value={tools}><div className="workspace" data-theme={theme} style={styles}>
    <div className="chat-area">
    {sidebar && <Sidebar org={org} library={library} conversations={workspace.allConversations} current={id}
      review={pendingImport} open={open} theme={theme} setTheme={setTheme}/>}
    <main>
      <header className="chat-header">
        <button className="icon" aria-label="Toggle conversations" title="Toggle conversations" aria-expanded={sidebar}
          onClick={toggleSidebar}><PanelLeft/></button>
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
        <button className="tree-switch memory-launch" aria-label="Memory map" title="Memory map"
          onClick={() => library.showMap({ tab:memory?.provider==='gbrain'?'Knowledge':'Project' })}><BrainCircuit/><span className="optional-label">Memory map</span></button>
        <button className="icon" title="Show context connections" aria-label="Context connections" aria-pressed={overlay}
          onClick={() => setOverlay(!overlay)}><Workflow/></button>
        {!!snapshot.messages.length && <button className="tree-switch" onClick={() => { if (tree) setTimeline(false); setTree(!tree) }}
          aria-label={tree ? 'Hide tree' : 'Show tree'} aria-expanded={tree}>
          <GitFork/>{tree ? 'Hide tree' : 'Show tree'}<span className="count">{snapshot.messages.length}</span>
        </button>}
        {browser.button}
        <ToolButton tools={tools}/>
        <button className="icon" aria-label="Debates" title="Debates" onClick={discussion.actions.list}><MessagesSquare/></button>
        <button className="tree-switch" onClick={()=>agents.launch()}>Agents</button>
        <button className="icon" title="Settings" aria-label="Settings" disabled={working}
          onClick={() => showSettings('Connections')}><SettingsIcon/></button>
      </header>
      <FloatingEnvironment value={{org,send,openSettings:()=>showSettings('Connections')}}>
      <DraftContent value={<Composer unresolved={canvas.main.unresolved} recallActive={automatic ? project?.revision : undefined} org={org} input={input} workspace={workspace} request={request} retry={!!retry}
        memory={memory} memoryVersion={library.version}
        budget={inspection?.ok ? inspection.value : undefined} budgetIssue={budgetIssue}
        openSettings={() => showSettings('Connections')}
        setText={text => editing ? setDrafts(previous => ({ ...previous, [key]: text })) : canvas.drafts.changeEntry(draftId,{text})}
        cancelEdit={() => { dismissDraft(key); selection.change(null) }} submit={send}>
        <DraftBody key={scope} messages={snapshot.messages} selection={selection} parent={parent}
          action={action} instructions={!!tuning.instructions}/>
        <Attachments canvas={canvas} draft={canvas.main}/>
        <AgentBadge/>
        {project && (automatic||memory?.provider==='gbrain'||!!pins.length) && <div className="recall-toggle">
          {(automatic||memory?.capture) && <label title={memory?.capture?
            memory.captureMode==='complete'?'Save this prompt and eligible main-path reply as unverified evidence':'Save only the prompt after an eligible main-path reply':project.name}>
          <input type="checkbox" checked={!recall?.disabled} disabled={working} onChange={() => setRecall({...recall,disabled:!recall?.disabled})}/>
          {memory?.capture?automatic?'Recall and capture':'Capture':'Recall'} · {memory?.global&&memory.sharing?'Global':project.name}</label>}
          {memory?.provider==='gbrain' && <button title={memory.destinations.join(', ')} onClick={()=>showSettings('Memory')}>GBrain · {memory.pending?'Setup pending':memory.online}</button>}
          {!!pins.length && <button onClick={()=>setRecall({...recall,external:[]})}>Clear {pins.length} memory pins</button>}
          <button onClick={() => library.showMap({tab:'Draft'})}>Map draft</button>
          <button onClick={() => library.open('Memory')}>Memory</button></div>}
      </Composer>}>
        <Tree key={id} work={canvas} timeline={timeline} graph={snapshot.graph} hideTimeline={() => setTimeline(false)}
          mark={(id,label) => { void workspace.editGraph({ op:'label', id, label }).catch(workspace.report) }}
          wires={overlay ? contextWires(snapshot.messages, mainRun.request ?? agents.estimate, snapshot.view,
          mainRun.enabled?mainRun.budget:inspection?.ok ? inspection.value : undefined, canvas.versions) : undefined} conversationId={id} messages={snapshot.messages} selectedId={selectedId}
          view={snapshot.view} saveView={saveView} select={navigate} showTree={tree} defaults={workspace.prefs.canvas}
          parentId={parent?.id ?? null} selection={canvas.selection} edit={edit} answer={answer} focusInput={focusInput}
          busy={!!snapshot.live || working || (mainRun.enabled?!mainRun.ready:!org.ready || !!budgetIssue)}/>
      </DraftContent></FloatingEnvironment>
      <TransferIndicator library={library} review={pendingImport}/>
    </main>
    </div>
    {browser.open && <BrowserPanel chat={id} messages={snapshot.messages} selected={selectedId} run={mainRun} close={browser.close}/>}
    {library.deleting && <ProjectRemoval library={library} projects={library.deleting}/>}
    <CanvasDialog library={library} canvas={canvas} workspace={workspace} org={org} request={request} root={root}/>
    {!workspace.prefs.provider && <FirstConnection workspace={workspace}/>}
    {discussion.view && <DebateDialog actions={discussion.actions} view={discussion.view} library={library} agents={agents} org={org}/>}
    {agents.show && <AgentsDialog agents={agents} library={library} used={answerId=>used(request,answerId)}/>}
    {workspace.host?.mode==='standalone' && <DecisionDialog/>}
    {settingsPage && <Settings workspace={workspace} library={library} run={mainRun} page={settingsPage} setPage={showSettings}
      tools={tools.view} org={org} pins={pins} pin={pin}/>}
    {failure && failure.request.conversationId===id && <Modal className="first-provider" label="Check memory connection" close={dismissFailure}>
      <h2>Check memory connection</h2><p role="alert">{issues[failure.issue]}</p>
      <p>Your draft is intact. Continue without external results, pins or automatic capture for this turn, or change the provider in Memory settings.</p>
      <div className="settings-actions">
        <button className="primary" onClick={()=>retryMemory(false)}>Retry</button>
        <button onClick={()=>retryMemory(true)}>Continue without external memory</button>
        <button onClick={()=>{dismissFailure();showSettings('Memory')}}>Memory settings</button>
        <button onClick={dismissFailure}>Back to draft</button>
      </div>
    </Modal>}
    {preview && <PreviewDialog key={preview.data.stamp} preview={preview.data} messages={snapshot.messages}
      map={() => library.showMap({tab:'Preview'})}
      options={preview.request.recall} locate={source => { closePreview(); library.locate(source) }}
      correct={source => { closePreview(); library.open('Memory',source) }}
      revise={options => {
        if(!options.reuse)closePreview()
        const {reuse:_stamp,...selection}=options
        setRecall(selection)
        void send({ ...preview.request,recall:options },'preview')
      }}
      close={closePreview} update={workspace.updatePreview}
      disabled={!!snapshot.live || working} send={() => void send(preview.request, 'send', {from:'dialog',data:preview.data})}/>}
    {library.map && <MemoryMap key={id + '/' + library.active + '/' + library.version}
      library={library} view={library.map} snapshot={snapshot} preview={preview?.data} pins={pins} pin={pin}
      request={mainRun.request ?? agents.estimate} projectOnly={!mainRun.enabled && agents.active?.identity.memory==='project'}
      budget={mainRun.enabled ? (mainRun.ready ? mainRun.budget : undefined) : inspection?.ok ? inspection.value : undefined}/>}
  </div></ActivityContext></AgentContext></DiscussionContext></RunContext>
}
export default App
