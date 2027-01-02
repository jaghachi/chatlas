import {useEffect,useState} from 'react'
import type {TransferStatus} from '../../../core/transfers'
import {publicIssue} from '../../../core/errors'
import {issues} from '../../../core/contracts'
import {unwrap,type Workspace} from '../workspace'

// Mounted once by the workspace, independently of the selected chat, project
// and sidebar visibility. Only request individual jobs' rollups in Details.
export function useTransfers(workspace:Workspace,view:string|undefined,settingsOpen:boolean){
  const enabled=workspace.host?.mode==='standalone'
  const graphRevision=workspace.snapshot?.graph?.revision
  const [status,set]=useState<TransferStatus>()
  const [error,fail]=useState('')
  const [revision,change]=useState(0)
  useEffect(()=>{
    if(!enabled){set(undefined);return}
    let live=true,timer:ReturnType<typeof setTimeout>|undefined
    let captureDelay=750
    const refresh=async()=>{
      let delay=0
      try{
        const next=unwrap(await window.chatlas.transferStatus({details:view==='Transfers'}))
        if(!live)return
        set(next);fail('')
        if(next.moves?.delivery.pending||next.moves?.removal.pending||next.repair?.done===false||next.headline?.active||view==='Transfers'||view==='Import'||settingsOpen)delay=1800
        else if(next.saved.pending){
          // Usually the next read has both receipts. Back off for an
          // offline or locked source instead of polling it at chat speed.
          delay=captureDelay
          captureDelay=Math.min(12000,captureDelay*2)
        }
        else if(next.headline?.blocked||next.moves?.delivery.blocked||next.moves?.removal.blocked)delay=6000
      }catch(e){
        if(live){fail(issues[publicIssue(e)]);delay=5000}
      }
      if(live&&delay)timer=setTimeout(refresh,delay)
    }
    void refresh()
    return ()=>{live=false;clearTimeout(timer)}
  },[enabled,view,settingsOpen,revision,graphRevision,workspace.captureRevision,workspace.organizer])
  useEffect(()=>{
    if(!enabled)return
    const refresh=()=>change(v=>v+1)
    window.addEventListener('focus',refresh)
    return ()=>window.removeEventListener('focus',refresh)
  },[enabled])
  return {status,error,refresh:()=>change(v=>v+1)}
}
