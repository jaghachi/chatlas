import {useEffect,useState} from 'react'
import type {TransferStatus} from '../../../core/transfers'
import {publicIssue} from '../../../core/errors'
import {issues} from '../../../core/contracts'
import {unwrap} from '../workspace'

// Mounted once by the workspace, independently of the selected chat, project
// and sidebar visibility. Only request individual jobs' rollups in Details.
export function useTransfers(enabled:boolean,view:string|undefined,settingsOpen:boolean){
  const [status,set]=useState<TransferStatus>()
  const [error,fail]=useState('')
  const [revision,change]=useState(0)
  useEffect(()=>{
    if(!enabled){set(undefined);return}
    let live=true,timer:ReturnType<typeof setTimeout>|undefined
    const refresh=async()=>{
      let delay=0
      try{
        const next=unwrap(await window.chatlas.transferStatus({details:view==='Transfers'}))
        if(!live)return
        set(next);fail('')
        if(next.moves?.delivery.pending||next.moves?.removal.pending||next.repair?.done===false||next.headline?.active||view==='Transfers'||view==='Import'||settingsOpen)delay=1800
        else if(next.headline?.blocked||next.moves?.delivery.blocked||next.moves?.removal.blocked)delay=6000
      }catch(e){
        if(live){fail(issues[publicIssue(e)]);delay=5000}
      }
      if(live&&delay)timer=setTimeout(refresh,delay)
    }
    void refresh()
    const focus=()=>change(v=>v+1)
    window.addEventListener('focus',focus)
    return ()=>{live=false;clearTimeout(timer);window.removeEventListener('focus',focus)}
  },[enabled,view,settingsOpen,revision])
  return {status,error,refresh:()=>change(v=>v+1)}
}
