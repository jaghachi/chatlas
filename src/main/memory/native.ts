import type { Citation, MemoryEdit, RecallQuery } from '../../core/library'
import { features, type Capabilities, type MemoryBrowse } from '../../core/memory'
import { check } from '../../core/errors'
import type { Library } from '../storage/library'
import { nativeCandidates } from '../storage/recall'
import type { LocalProvider } from './provider'

export class NativeMemory implements LocalProvider {
  constructor(private library:Library,private chat:string,private automatic=true,private projectOnly=false) {}
  capabilities() {
    const supported=['keyword','facts','writes','corrections','withdrawals']
    return Object.fromEntries(features.map(key=>[key,supported.includes(key)?'enabled':'unavailable'])) as Capabilities
  }
  async retrieve(q:RecallQuery) {
    check(q.conversationId===this.chat,'restricted')
    return nativeCandidates(this.library.db,{...q,projectOnly:this.projectOnly||q.projectOnly},undefined,this.automatic)
  }
  async validate(sources:{source:Citation;text:string}[]) {
    const result=await this.retrieve({conversationId:this.chat,represented:[],options:{include:sources.map(s=>s.source)},query:'',room:Number.MAX_SAFE_INTEGER})
    check(sources.every(({source,text})=>result.candidates.some(row=>!row.priority && row.source.id===source.id && row.text===text)),'changed')
  }
  async list(input:MemoryBrowse) {
    check(this.chat===input.conversationId,'restricted')
    return this.library.info(this.chat).memories
  }
  async mutate(edit:MemoryEdit) {
    check(edit.conversationId===this.chat,'restricted')
    return this.library.memory(edit)
  }
}
