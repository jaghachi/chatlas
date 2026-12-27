import {useState} from 'react'
import {issues,type Preview} from '../../../core/contracts'
import {check,publicIssue} from '../../../core/errors'
import type {ImportDestination} from '../../../core/importMemory'
import {unwrap} from '../workspace'
import type {LibraryPanel} from './useLibrary'
import {Records} from './MemoryTransfer'
import {SemanticFields} from './GBrainConnections'
import {PreviewDialog} from './PreviewDialog'

export function ImportVerification({destination:d,operation,title,library,disabled,refresh}:{
  destination:ImportDestination;operation:string;title:(chat:string)=>string;library:LibraryPanel;disabled:boolean;refresh:()=>void
}){
  const source=d.source!,api=window.chatlas
  const [records,toggle]=useState(false),[slug,expect]=useState(''),[question,ask]=useState('')
  const [preview,show]=useState<Preview>()
  const [busy,wait]=useState(false),[result,tell]=useState(''),[error,fail]=useState('')
  const locked=busy||disabled||source.state==='locked'
  async function run(mode:'test'|'diagnose'|'preview'|'search'){
    wait(true);fail('');tell('')
    try{
      const state=unwrap(await api.importMemory({op:'status',operation}))
      const live=state?.destinations.find(item=>item.project===d.project)
      check(live&&live.source?.id===source.id&&live.example===d.example,'changed')
      if(mode==='search'){
        check(d.example,'restricted')
        library.searchKnowledge(d.example)
      }else if(mode==='preview'){
        check(d.example&&library.model,'changed')
        const plan=unwrap(await api.preview({conversationId:d.example,targetId:null,action:'continue',
          text:question.trim(),profileId:library.workspace.profileId,model:library.model}))
        // Use the normal context planner, revoke its send token immediately
        // and display the exact plan without touching the open draft.
        unwrap(await api.decline(plan.stamp))
        show(plan)
      }else{
        const response=unwrap(await api.memoryAdmin(mode==='test'?{op:mode,id:source.id}:
          {op:mode,id:source.id,slug:slug.trim(),question:question.trim(),confirmed:true}))
        const verified=response.connections.find(c=>c.id===source.id)?.capabilities?.semantic==='verified'
        tell(mode==='test'?'Connection and source verified.':verified?'Semantic retrieval verified.':
          'Inconclusive. Check the page, wording, indexing and embedding configuration.')
      }
    }catch(e){fail(issues[publicIssue(e)])}
    finally{wait(false);refresh()}
  }
  return <div className="memory-form import-run" aria-label={'Verify '+d.name}>
    <div className="settings-actions">
      <button disabled={locked} onClick={()=>void run('test')}>Test connection</button>
      <button disabled={busy} onClick={()=>toggle(!records)}>{records?'Hide records':'Review synchronized records'}</button>
      <button disabled={locked||!d.example} onClick={()=>void run('search')}>Search GBrain knowledge</button>
    </div>
    {records&&<>
      <p>Showing this location’s synchronized records across transfers. Choose an active message to verify its page.</p>
      <Records project={{id:d.project}} config={{connections:[{id:source.id,name:source.sourceId}]}} title={title}
        busy={busy} verify={{connection:source.id,pick:value=>{expect(value);tell('');toggle(false)}}}/>
    </>}
    <h3>Verify semantic retrieval</h3>
    <SemanticFields slug={slug} expect={v=>{expect(v);tell('')}} question={question} ask={v=>{ask(v);tell('')}}
      busy={locked} run={()=>void run('diagnose')}/>
    {d.example&&<>
      <p>Preview the question as a new root prompt in “{title(d.example)}” using {library.model||'a configured model'}.
        {' '}{d.automatic?'Your recall settings may send a query to permitted sources.':'Automatic recall is off. Enable it separately in Preferences to test inclusion.'}
        {' '}This won’t send a model prompt or save a message.</p>
      <button disabled={locked||!question.trim()||!library.model} onClick={()=>void run('preview')}>Preview context</button>
    </>}
    {busy&&<p role="status">Checking…</p>}
    {result&&<p role="status">{result}</p>}
    {error&&<p role="alert">{error}</p>}
    {preview&&<PreviewDialog inspectOnly preview={preview} messages={[]} close={()=>show(undefined)}/>}
  </div>
}
