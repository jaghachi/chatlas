import {useState} from 'react'
import {issues} from '../../../core/contracts'
import {publicIssue} from '../../../core/errors'
import {unwrap} from '../workspace'
import type {LibraryPanel} from './useLibrary'

export function MissingMessages({library,leave,disabled=false}:{library:LibraryPanel;leave?:()=>void;disabled?:boolean}){
  const [busy,wait]=useState(false),[error,fail]=useState('')
  async function scan(){
    wait(true);fail('')
    try{
      const review=unwrap(await window.chatlas.importMemory({op:'missing'}))
      if(review){
        leave?.()
        library.openReview(review)
      }
    }catch(e){fail(issues[publicIssue(e)])}
    finally{wait(false)}
  }
  return <div className="import-next">
    <div><strong>Earlier imports</strong><p>Check completed imports and source access for unsent messages.
      Review the results before sending. Current transfers keep running.</p>
      {error&&<p role="alert">{error}</p>}</div>
    <button disabled={disabled||busy} onClick={()=>void scan()}>{busy?'Checking imports…':'Transfer missing messages'}</button>
  </div>
}
