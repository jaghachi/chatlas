import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { ArrowLeft, ArrowRight, GitFork, PanelLeft, Plus } from 'lucide-react'
import { type Message, type Preview, type TurnRequest, issues } from '../../core/contracts'
import { ancestry } from '../../core/conversations'
import { useWorkspace } from './workspace'
import { themes, type Theme } from './themes'
import { useOrganization } from './organization'
import Sidebar from './components/Sidebar'
import Transcript from './components/Transcript'
import Composer from './components/Composer'
import { PreviewDialog } from './components/PreviewDialog'
import Tree from './components/Tree'

function App() {
  const workspace = useWorkspace()
  const { snapshot, issue, submit, preview, closePreview, working, profileId, open, select, saveView } = workspace
  const [theme, setTheme] = useState<Theme>(() => {
    const saved = localStorage.getItem('chatvas.theme')
    return saved && Object.hasOwn(themes, saved) ? saved as Theme : 'light'
  })
  const [sidebar, setSidebar] = useState(window.innerWidth >= 1100)
  const [tree, setTree] = useState(true)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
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
  const retry = selected?.role === 'assistant' && selected.status !== 'completed'
  const answering = (selected?.role === 'user' && !editing) || retry
  // Every message has a globally unique ID. For the logical root use the
  // conversation ID. Selection changes can never retarget an existing draft.
  const key = selectedId ?? id
  const targetId = retry ? selected.parentId : selectedId
  const request: TurnRequest = {
    ...settings, conversationId: id, targetId, action: answering ? 'answer' : editing ? 'edit' : 'continue',
    text: answering ? '' : drafts[key] ?? '', model, profileId
  }

  useEffect(() => {
    localStorage.setItem('chatvas.theme', theme)
  }, [theme])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'n' && !document.querySelector('dialog[open]')) {
        e.preventDefault()
        void open()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  const hideTree = useCallback(() => setTree(false), [])
  const focusInput = useCallback(() => input.current?.focus(), [])

  const navigate = useCallback((messageId: string) => {
    if (selectedId && messageId !== selectedId) {
      setHistory(previous => ({ id, back: [...(previous.id === id ? previous.back : []), selectedId], next: [] }))
      select(messageId)
    }
  }, [id, select, selectedId])

  const edit = useCallback((message: Message) => {
    navigate(message.id)
    setDrafts(previous => ({ ...previous, [message.id]: previous[message.id] ?? message.text }))
    requestAnimationFrame(() => input.current?.focus())
  }, [navigate])

  const answer = useCallback((targetId: string) => {
    void submit({ ...settings, conversationId: id, targetId, action: 'answer', text: '', model, profileId }, 'send')
  }, [id, model, profileId, submit, tuning])

  function dismissDraft(key: string) {
    setDrafts(previous => {
      const edited = { ...previous }
      delete edited[key]
      return edited
    })
  }

  async function send(turn: TurnRequest, mode: 'preview' | 'send', reviewed?: Preview) {
    const accepted = await submit(turn, mode, reviewed)
    if (accepted && turn.action !== 'answer') dismissDraft(turn.targetId ?? turn.conversationId)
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

  return <div className="workspace" data-theme={theme} style={styles}>
    {sidebar && <Sidebar org={org} reload={workspace.reload} conversations={workspace.conversations} current={id} open={open} theme={theme} setTheme={setTheme}/>}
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
        {!tree && <button className="secondary" onClick={() => setTree(true)}><GitFork/>Show tree</button>}
      </header>
      <Transcript key={id} path={path} select={navigate} edit={edit} answer={answer}
        focusInput={focusInput} hasChildren={!!selectedId && snapshot.messages.some(m => m.parentId === selectedId)}
        busy={!!snapshot.live || working || !org.ready}/>
      <Composer org={org} input={input} workspace={workspace} request={request} live={snapshot.live} retry={!!retry}
        setText={text => setDrafts(previous => ({ ...previous, [key]: text }))}
        cancelEdit={() => dismissDraft(key)} submit={mode => void send(request, mode)}/>
    </main>
    {tree && <Tree key={id} conversationId={id} messages={snapshot.messages} selectedId={selectedId}
      view={snapshot.view} saveView={saveView} select={navigate} hide={hideTree} />}
    {preview && <PreviewDialog preview={preview.data} close={closePreview}
      disabled={!!snapshot.live || working} send={() => void send(preview.request, 'send', preview.data)}/>}
  </div>
}
export default App
