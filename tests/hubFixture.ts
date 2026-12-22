import { type TestContext } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Lease, type Mode } from '../src/main/workspace'
import { pending } from './helpers'

const resources=new WeakMap<TestContext,{ leases:Lease[];roots:string[];hosts:(()=>void)[] }>()
export function cleanup(t:TestContext) {
  const current=resources.get(t)
  if (current) return current
  const leases:Lease[]=[],roots:string[]=[],hosts:(()=>void)[]=[]
  t.after(()=>{
    for (const close of hosts.reverse()) close()
    for (const owner of leases) owner.close()
    for (const dir of roots) rmSync(dir,{ recursive:true,force:true,maxRetries:3 })
  })
  resources.set(t,{ leases,roots,hosts })
  return { leases,roots,hosts }
}
export function temporaryRoot(t:TestContext) {
  const root=mkdtempSync(join(tmpdir(),'chatlas-isolated-'))
  cleanup(t).roots.push(root)
  return root
}

export async function localLease(t:TestContext,root=temporaryRoot(t)) {
  const owner=await Lease.acquire(root)
  cleanup(t).leases.push(owner)
  return owner
}

export async function localOwner(t:TestContext,root?:string,mode:Mode='standalone') {
  const lease=await localLease(t,root)
  const store=lease.open(mode)
  return { root:lease.root,store,lease,db:store.library.db,workspace:lease.state()!.workspace }
}
export async function sample(t:TestContext) {
  const owner=await localOwner(t)
  const { store }=owner
  const projectId=store.library.change({ op:'create',name:'Orchard' })
  const id=store.create(projectId)
  const attempt=pending(id)
  store.commit({ attempt,selectionAtStart:null,newPrompt:{ text:'Storage plan',parentId:null } })
  store.save({ ...attempt,status:'completed',text:'LOCAL_BRANCH field alpha marker' })
  const memory=store.library.memory({ op:'remember',conversationId:id,text:'Orchard storage field',kind:'decision',
    scope:'project',sources:[],accepted:true })!
  const agent=store.definitions.change({ op:'save',data:{ name:'Witness',kind:'agent',expertise:'Read the evidence.',memory:'project',tools:[] } })
  return { ...owner,agent,id,projectId,attempt,memory }
}
export async function storagePlan(t:TestContext) {
  const { generateIdentity,identityToRecipient }=await import('age-encryption')
  const identity=await generateIdentity()
  const recipient=await identityToRecipient(identity)
  return { plan:{ recipient,destination:temporaryRoot(t),retain:3,maxBytes:67108864 },identity }
}
