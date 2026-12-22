import { randomUUID } from 'node:crypto'
import { check } from '../core/errors'
import { Lease, canary, ownerRow, type Mode, type OwnerState } from '../main/workspace'
import { snapshot, sha, type BackupPlan } from './snapshot'

type Point='preparing'|'snapshot'|'pending'|'accepting'|'switched'
type Observe=(point:Point)=>void
const active=(s:OwnerState,mode:Mode,generation:number):OwnerState=>({
  version:1,workspace:s.workspace,mode,generation,phase:'active',at:Date.now()
})

// An offline transition must start with the owner stopped. This condition
// is enforced by the same kernel lease, including during every backup step.
export async function prepare(lease:Lease,target:Mode,plan:BackupPlan,destinationId?:string,observe?:Observe) {
  const prior=lease.state()
  check(prior?.phase==='active' && (target!==prior.mode || destinationId),'busy')
  const store=lease.open(prior.mode)
  canary(store.library.db,prior,prior.mode)
  const ticket=randomUUID()
  const pending=lease.write({ ...prior,phase:'preparing',target,at:Date.now() })
  observe?.('preparing')
  const transfer=destinationId ? { destination:destinationId,proof:sha(ticket) } : undefined
  const checkpoint=await snapshot(store.library.db,lease.root,plan,{ transfer })
  observe?.('snapshot')
  if (destinationId) {
    // No transferable confirmation is issued before the source is fenced.
    store.atomic(db=>db.exec("UPDATE owner_state SET mode='fenced'"))
    lease.write({ ...pending,phase:'fenced',checkpoint:checkpoint.digest,ticket })
    return { checkpoint,ticket }
  }
  lease.write({ ...pending,phase:'pending',checkpoint:checkpoint.digest })
  observe?.('pending')
  return { checkpoint }
}

export function accept(lease:Lease,digest:string,observe?:Observe) {
  const transition=lease.state()
  check(transition?.phase==='pending' && transition.target && transition.checkpoint===digest,'consent')
  const { mode,target,generation }=transition
  lease.write({ ...transition,phase:'accepting' })
  observe?.('accepting')
  lease.setMode(transition,mode,target,generation+1)
  observe?.('switched')
  const next=active(transition,target,generation+1)
  lease.inspect(db=>canary(db,next,target))
  return lease.write(next)
}

// Abort to the prior owner. A fenced installation or a restored copy cannot
// enter either writable mode by using this interrupted-handoff command.
export function recover(lease:Lease,id:string) {
  const state=lease.state()
  check(state && state.workspace===id && ['preparing','pending','accepting'].includes(state.phase),'consent')
  const row=lease.inspect(db=>ownerRow(db))
  check(row.workspace===id,'storage')
  const { mode,generation }=state
  if (row.storedMode==='unclaimed' && generation===1 && row.generation===0 && mode==='standalone') {
    lease.setMode(row,'unclaimed',mode,1)
  } else if (state.target && row.storedMode===state.target && row.generation===generation+1) {
    lease.setMode(row,state.target,mode,generation+2)
  }
  const next=active(state,mode,lease.inspect(db=>ownerRow(db)).generation)
  check(next.generation===generation || next.generation===generation+2,'storage')
  lease.inspect(db=>canary(db,next,mode))
  return lease.write(next)
}

export function activate(lease:Lease,mode:Mode,id:string,reviewed:boolean,
  authority:{ ticket:string }|{ isolated:string }) {
  const state=lease.state()
  check(state?.phase==='quarantine' && reviewed && state.workspace===id && state.checkpoint,'consent')
  if ('ticket' in authority) check(state.ticket && sha(authority.ticket)===state.ticket,'restricted')
  else check(authority.isolated==='I isolated the missing owner '+id,'consent')
  const row=lease.inspect(db=>ownerRow(db))
  const next=active(state,mode,state.generation+1)
  if (row.storedMode==='quarantine') lease.setMode(state,'quarantine',mode,next.generation)
  lease.inspect(db=>canary(db,next,mode))
  return lease.write(next)
}
