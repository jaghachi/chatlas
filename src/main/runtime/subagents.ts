import { object } from '../guards'
import { check } from '../../core/errors'
import type { Notification } from './stdio'

export const runtimeId=(s:unknown):s is string=>typeof s==='string' && /^[A-Za-z0-9_.:-]{1,180}$/.test(s)

// A server may stream a worker's own thread alongside the parent. Only
// accept an explicit parent relationship from this run, never a matching
// nickname, tool call ID or directory alone.
export class Subagents {
  private readonly children=new Map<string,{turn?:string}>()
  constructor(private readonly root:string,private readonly workspace:string){}
  has(thread:unknown){return runtimeId(thread) && this.children.has(thread)}
  start(params:Notification['params']){
    const {threadId,parent,workspace,provider}=params
    if(!runtimeId(threadId) || threadId===this.root || parent==null)return
    check((parent===this.root || this.has(parent)) && workspace===this.workspace && provider==='openai' &&
      !this.children.has(threadId) && this.children.size<64,'runtimeProtocol')
    this.children.set(threadId,{})
    return 'Codex subagent started'
  }
  active(thread:unknown,turn:unknown){
    return runtimeId(thread) && runtimeId(turn) && this.children.get(thread)?.turn===turn
  }
  activity({method,params:p}:Notification){
    const child=runtimeId(p.threadId) && this.children.get(p.threadId)
    check(child,'runtimeProtocol')
    if(method==='turn/started' || method==='turn/completed'){
      check(object(p.turn) && runtimeId(p.turn.id),'runtimeProtocol')
      if(method==='turn/started'){
        check(!child.turn && p.turn.status==='inProgress' && p.turn.clean,'runtimeProtocol')
        child.turn=p.turn.id
        return 'Codex subagent working'
      }
      check(child.turn===p.turn.id,'runtimeProtocol')
      child.turn=undefined
      return p.turn.status==='completed' && p.turn.clean?'Codex subagent finished':'Codex subagent stopped'
    }
    if(method==='hook/started'||method==='hook/completed')return 'Codex subagent hook'
    if(!this.active(p.threadId,p.turnId))return
    if(method==='error'||method==='model/rerouted')return 'Codex subagent reported a change'
    // No worker messages, intermediate files, private reasoning or tool
    // results are part of the parent answer.
    if(method==='item/started' && object(p.item)){
      switch(p.item.type){
        case 'commandExecution':return 'Subagent · Terminal command'
        case 'fileChange':return 'Subagent · File change'
        case 'mcpToolCall':return 'Subagent · MCP connector'
        case 'webSearch':return 'Subagent · Web search'
        case 'imageGeneration':return 'Subagent · Image generation'
      }
    }
  }
}
