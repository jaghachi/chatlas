import { readFileSync,statSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { check,Fault } from '../core/errors'
import { toolAdmin } from '../core/tools'
import { enroll } from '../main/approvals'
import { Ollama } from '../main/providers/ollama'
import { Lease,loadState,localDirectory } from '../main/workspace'
import { accept,activate,prepare,recover } from './handoff'
import { Hub } from './owner'
import { PrivateAccess,invitation } from './private'
import { deletionLedger,reserve,restore } from './restore'
import { backupHealth,maxSize,snapshot,type BackupPlan } from './snapshot'

const print=(value:unknown)=>process.stdout.write(JSON.stringify(value)+'\n')
const mode=z.enum(['standalone','hub'])
const planSchema=z.strictObject({ destination:z.string().min(1),recipient:z.string().min(16).max(4096),
  retain:z.int().min(1).max(100),maxBytes:z.int().positive().max(maxSize),
  intervalHours:z.int().min(1).max(8760).optional() })
const loadPlan=(file?:string)=>{
  check(file && statSync(file).size<=16384,'invalid')
  return planSchema.parse(JSON.parse(readFileSync(file,'utf8')))
}
async function privateInput() {
  check(!process.stdin.isTTY,'consent')
  let text=''
  for await (const part of process.stdin) {
    text+=part.toString()
    check(text.length<=8192,'invalid')
  }
  return text.trim()
}
function failure(error:unknown) {
  const code=(error as NodeJS.ErrnoException)?.code
  if (code==='EADDRINUSE' || code==='EEXIST' || code==='ENOTEMPTY') return 'Ownership conflict. Close the active owner before maintenance.'
  if (error instanceof Fault) return error.message
  if (error instanceof z.ZodError) return 'Invalid command or incompatible file. Check the source guide.'
  return 'Operation failed. Verify local access, workspace state, recovery material and free space.'
}

// The console belongs to the operator's foreground process. No administrative
// verb is exposed on the desktop RPC or paired network interface.
async function run(lease:Lease,plan?:BackupPlan,site?:string,port?:string) {
  const hub=new Hub(lease,new Ollama())
  let access:PrivateAccess|undefined
  let next:NodeJS.Timeout|undefined,backup:Promise<void>|undefined
  const stop=Promise.withResolvers<void>()
  let stopping=false
  const health=()=>print({ ...hub.health(),backup:backupHealth(lease.root,plan),backingUp:!!backup })
  function schedule(failed=false) {
    if (!plan?.intervalHours || stopping) return
    const { age }=backupHealth(lease.root,plan)
    const wait=failed ? 3600000 : age===null ? 0 : Math.max(0,plan.intervalHours*3600000-age)
    clearTimeout(next)
    next=setTimeout(()=>{ if (wait>2147483646) schedule();else startBackup() },Math.min(2147483646,wait))
  }
  function startBackup() {
    check(plan && !backup && !stopping,'busy')
    clearTimeout(next)
    backup=snapshot(hub.runtime.store.library.db,lease.root,plan).then(result=>{
      print({ verified:result });schedule()
    }).catch(error=>{ print({ backupError:failure(error) });schedule(true) }).finally(()=>{ backup=undefined })
  }
  const shutdown=()=>{ stopping=true;stop.resolve() }
  const input=createInterface({ input:process.stdin,terminal:false })
  async function command(line:string) {
    check(!stopping && line.length<65536)
    if (line==='stop') return shutdown()
    if (line==='health') return health()
    if (line==='backup') return startBackup()
    if(line==='memory'){
      const {connections}=hub.runtime.memory.settings.info()
      return print({memory:connections.map(({id,name,state})=>({id,name,state}))})
    }
    if(line.startsWith('memory-unlock ')){
      // Private supervisor pipe only. An interactive terminal would echo the
      // secret. Never accept it as a CLI argument or in the environment.
      check(!process.stdin.isTTY,'consent')
      const grant=z.strictObject({id:z.uuid(),secret:z.string().min(1).max(8192).regex(/^[^\r\n]+$/)}).parse(JSON.parse(line.slice(14)))
      await hub.runtime.memory.settings.unlock(grant.id,grant.secret,true)
      return print({unlocked:grant.id})
    }
    if (access && line.startsWith('invite ')) {
      const approval=invitation.parse(JSON.parse(line.slice(7)))
      return print(access.invite(approval))
    }
    if (access && line==='pending') return print(access.pending())
    if (access && line.startsWith('confirm ')) {
      const [id,proof]=line.slice(8).split(' ')
      return print({ subject:access.confirm(z.uuid().parse(id),z.hash('sha256').parse(proof)) })
    }
    if (line.startsWith('revoke ')) {
      hub.revoke(z.uuid().parse(line.slice(7)))
      return print({ revoked:true })
    }
    if (line.startsWith('approvals ')) {
      const projectId=z.uuid().parse(line.slice(10))
      return print({ approvals:hub.runtime.gateway.state({ projectId }).approvals })
    }
    if (line.startsWith('tool ')) {
      const action=toolAdmin.parse(JSON.parse(line.slice(5)))
      check(['revoke','approve','reconcile','grant','share','policy'].includes(action.op),'restricted')
      await hub.runtime.gateway.admin(action)
      await hub.runtime.bridge.sync()
      return print({ applied:action.op })
    }
    throw new Fault('invalid')
  }
  try {
    check(!!site===!!port)
    if (site && port) {
      access=new PrivateAccess(hub.runtime.gateway,site)
      await access.listen(z.coerce.number().int().min(1024).max(65535).parse(port))
    }
    await hub.start()
    process.once('SIGINT',shutdown)
    process.once('SIGTERM',shutdown)
    input.on('line',line=>{ void command(line.trim()).catch(error=>print({ error:failure(error) })) })
    input.once('close',shutdown)
    health()
    schedule()
    await stop.promise
  } finally {
    stopping=true
    clearTimeout(next)
    input.close()
    process.off('SIGINT',shutdown)
    process.off('SIGTERM',shutdown)
    // The backup API still holds a reference to this connection while it runs.
    access?.close()
    await backup
    hub.close()
    print({ status:'stopped' })
  }
}

async function main() {
  const [major,minor]=process.versions.node.split('.').map(Number)
  check(major===24 && minor!>=15,'invalid')
  const string={ type:'string' } as const
  const { values:v,positionals }=parseArgs({ allowPositionals:true,strict:true,options:{
    workspace:string,plan:string,'private-origin':string,'loopback-port':string,to:string,checkpoint:string,source:string,file:string,confirm:string,
    'destination-id':string,'review-deletions':{ type:'boolean' },'isolated-owner':string,
    'public-key':string,role:string,project:string,help:{ type:'boolean' }
  } })
  if (v.help) return print({ usage:'npm run hub -- [command] --workspace <absolute private directory>',
    commands:['run','status','backup','prepare','accept','recover','reserve','restore','activate','enroll'],
    guide:'docs/chatlas/HUB.md' })
  const dir=v.workspace ?? process.env.CHATLAS_WORKSPACE
  check(dir && positionals.length<=1,'invalid')
  const op=positionals[0] ?? 'run'
  if (op==='status') {
    const root=localDirectory(dir)
    const state=loadState(root)
    return print({ workspace:state?.workspace,mode:state?.mode,phase:state?.phase ?? 'uninitialized',
      generation:state?.generation,checkpoint:state?.checkpoint,backup:backupHealth(root,v.plan?loadPlan(v.plan):undefined) })
  }
  const lease=await Lease.acquire(dir)
  try {
    if (op==='run') return await run(lease,v.plan ? loadPlan(v.plan) : undefined,v['private-origin'],v['loopback-port'])
    const state=lease.state()
    switch (op) {
      case 'reserve': return print({ destination:reserve(lease) })
      case 'restore': {
        check(v.file && v.checkpoint)
        let ledger
        if (v.source) {
          const owner=await Lease.acquire(v.source)
          try { ledger=owner.inspect(deletionLedger) } finally { owner.close() }
        }
        return print(await restore(lease,v.file,v.checkpoint,await privateInput(),ledger))
      }
      case 'activate': {
        const id=z.uuid().parse(v.confirm)
        const authority=v['isolated-owner'] ? { isolated:v['isolated-owner'] } : { ticket:await privateInput() }
        return print(activate(lease,mode.parse(v.to),id,v['review-deletions']===true,authority))
      }
      case 'prepare': {
        check(state && state.workspace===v.confirm,'consent')
        const result=await prepare(lease,mode.parse(v.to),loadPlan(v.plan),v['destination-id'] && z.uuid().parse(v['destination-id']))
        return print(result)
      }
      case 'accept': return print(accept(lease,z.hash('sha256').parse(v.checkpoint)))
      case 'recover': return print(recover(lease,z.uuid().parse(v.confirm)))
      case 'backup': {
        check(state?.phase==='active','busy')
        const store=lease.open(state.mode)
        return print(await snapshot(store.library.db,lease.root,loadPlan(v.plan)))
      }
      case 'enroll': {
        check(state?.phase==='active' && v.confirm===state.workspace && v['public-key'],'consent')
        const store=lease.open(state.mode)
        const id=enroll(store.library.db,v['public-key'],z.enum(['editor','observer']).parse(v.role),
          Date.now()+30*86400000,v.project)
        return print({ id })
      }
      default:throw new Fault('invalid')
    }
  } finally { lease.close() }
}

void main().catch(error=>{ process.stderr.write(failure(error)+'\n');process.exitCode=1 })
