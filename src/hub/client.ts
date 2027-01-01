import { randomUUID,type KeyObject } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { localRequest } from '../bridge/local'
import type { Method,Requests,Result,StartRequest } from '../core/contracts'
import { check,Fault } from '../core/errors'
import { clientPath } from '../main/services'
import type { OwnerState } from '../main/workspace'
import { hubMethods,type Command,type Event,type Events,type HubMethod,type HubResult,type Welcome } from './protocol'

// Each request uses its own signed challenge. No offline submission queue
// and no implicit replay, even after a lost response to a write.
export class HubClient {
  private welcome?:Welcome
  private readonly lifetime=new AbortController()
  constructor(private readonly root:string,private readonly target:Pick<OwnerState,'workspace'|'generation'>,private readonly key:KeyObject) {}
  private async send<T>(value:Command):Promise<T> {
    const reply=await localRequest<Result<T>>(clientPath(this.root),this.key,value,this.lifetime.signal,96*1024**2)
      .catch(()=>{ throw new Fault('hubUnavailable') })
    if (!reply.ok) throw new Fault(reply.issue)
    return reply.value
  }
  async attach() {
    const { workspace,generation }=this.target
    this.welcome=await this.send<Welcome>({ version:1,workspace,generation,op:'attach' })
    return this.welcome
  }
  events(after:number) {
    check(this.welcome,'hubUnavailable')
    return this.send<Events>({ ...this.welcome.session,op:'events',after })
  }
  invoke<K extends HubMethod>(method:K,input:Requests[K]['input'],operation:string=randomUUID()):Promise<HubResult<K>> {
    check(this.welcome && !this.lifetime.signal.aborted,'hubUnavailable')
    return this.send({ ...this.welcome.session,op:'command',method,input,
      operation:method==='start' ? (input as StartRequest).operationId : operation })
  }
  close(){ this.lifetime.abort();this.welcome=undefined }
}

// Bind the complete preload API so a restricted action always returns a typed
// issue. Native configuration and file operations never cross the wire.
const hostOnly:Method[]=['browser','toolSettings','resultResource','review','exportSelection','runtime','authorizeDesktop','applyImport','discardArchive','unsupported','planExport','writeExport','project',
  'reviseImport','importTitles','importActivity','recovery','importResource','memoryCredential','importMemory','transferStatus','transferSearch',
  'memory','memoryAdmin','memoryPaths','memoryRecords','memoryBrowse','memoryExplore','memoryAnalysis','memoryAction','rebuild','previewRemoval','removeChat','previewTrash','emptyTrash','openSource','toolAdmin','toolCall','toolCard','promptFile',
  'importStyles','exportStyles','saveDeveloper','proposeDebateAction','readDocument','organize','importChats',
  'protection','saveLocal','removeLocal','startStudio','connectStudio','forgetStudio','switchStudio','studioProgress','saveKey','removeKey',
  'signIn','cancelSignIn','signOut','manageUsage']

export class AttachedDesktop {
  private closed=false
  private online=false
  constructor(private readonly client:HubClient,private readonly publish:(event:Event|boolean)=>void) {}
  keys(){ return [...hubMethods,...hostOnly] }
  async start() {
    const joined=await this.client.attach()
    this.online=true
    void this.listen(joined.cursor)
  }
  private async listen(after:number) {
    while (!this.closed) {
      try {
        if (!this.online) {
          const welcome=await this.client.attach()
          if (this.closed) break
          this.online=true
          after=welcome.cursor
          this.publish(true)
        }
        const batch=await this.client.events(after)
        if (this.closed) break
        if (batch.gap) this.publish(true)
        else for (const event of batch.events) this.publish(event)
        after=batch.cursor
      } catch {
        if (this.closed) break
        if (this.online) this.publish(false)
        this.online=false
        await sleep(1500,undefined,{ ref:false })
      }
    }
  }
  async call(method:Method,input:unknown) {
    check(this.online && !this.closed,'hubUnavailable')
    if (method==='protection') return 'session'
    if (method==='runtime') return {state:'hub'}
    if (method==='start'||method==='preview') check(!(input as StartRequest).runtime && !(input as StartRequest).nodeSettings,'hubLocal')
    check(!hostOnly.includes(method),'hubLocal')
    return this.client.invoke(method as HubMethod,input as Requests[HubMethod]['input'])
  }
  close() { this.closed=true;this.client.close() }
}
