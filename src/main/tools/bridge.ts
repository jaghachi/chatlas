import { join } from 'node:path'
import { LocalOwner } from '../../bridge/local'
import { bridgeInput } from '../../core/tools'
import type { ToolGateway } from './gateway'

export class PairedBridge {
  private owner?:LocalOwner
  private pending?:Promise<void>
  private timer?:NodeJS.Timeout
  readonly filename:string
  constructor(private readonly gateway:ToolGateway,dir:string) {
    this.filename=join(dir,'chatlas-owner.json')
  }
  async sync() {
    clearTimeout(this.timer)
    const enabled=this.gateway.rows('client').filter(c=>c.enabled && c.expires>Date.now() && c.transport==='stdio')
    if (!enabled.length) { this.close(); return }
    this.timer=setTimeout(()=>void this.sync().catch(()=>this.close()),Math.min(2147483646,
      Math.max(1,Math.min(...enabled.map(c=>c.expires))-Date.now()))).unref()
    if (this.owner) return this.pending
    const server=new LocalOwner(this.filename,async (key,value,signal)=>{
      const client=this.gateway.client(key)
      if (client.transport!=='stdio') throw new Error('Unavailable')
      return this.gateway.bridge(key,bridgeInput.parse(value),signal)
    })
    this.owner=server
    this.pending=server.start()
    try { await this.pending } catch (error) { this.close(); throw error }
    finally { this.pending=undefined }
  }
  close() { clearTimeout(this.timer); this.owner?.close(); this.owner=undefined }
}
