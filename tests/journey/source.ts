import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { copyFileSync,readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { TestContext } from 'node:test'
import type { Page } from 'playwright-core'
import type { Method,Organizer,Requests,Result } from '../../src/core/contracts'
import { inputBudget,modelBudget } from '../../src/core/capabilities'
import { measureContext } from '../../src/core/conversations'
import { migrate } from '../../src/main/storage/schema'
import { schemaVersion,verifyDatabase } from '../../src/main/storage/migrations'
import { desktop,temporaryProfile } from '../harness'
import { pending } from '../helpers'
import { fixture } from './fixture'

export type Session=Awaited<ReturnType<typeof desktop>>
export async function call<M extends Method>(page:Page,method:M,input:Requests[M]['input']) {
  const result=await page.evaluate(async ({method,input})=>{
    const api=window.chatlas[method] as (input:unknown)=>Promise<Result<unknown>>
    return api(input)
  },{method,input})
  if(!result.ok) throw Object.assign(new Error(method+' · '+result.issue),{issue:result.issue})
  return result.value as Requests[M]['output']
}

export function legacy(t:TestContext,version:number) {
  // Start from a separate file in the exact historical schema. Never point
  // the development runtime at the original, or at an existing profile.
  const original=join(temporaryProfile(t),'snapshot.sqlite')
  const folder=randomUUID(),id=randomUUID(),profile=randomUUID()
  const a=pending(id)
  const root=temporaryProfile(t)
  const file=join(root,'chatvas.sqlite')
  const host='urn:uuid:'+randomUUID()
  const organizer:Organizer={folders:{[folder]:{name:'Legacy',parent:'',color:'#467b77',icon:'',instructions:'',notes:'',isolated:false}},
    chats:{[id]:{folder,tags:'offline',favorite:true}}}
  const view={collapsed:[],positions:{[a.answerId]:{x:24,y:242}},viewport:null}
  {
    using db=new DatabaseSync(original)
    migrate(db,version)
    db.prepare('INSERT INTO conversations(id,title,nextOrdinal,createdAt,updatedAt) VALUES (?,?,3,?,?)').run(id,'Original',a.createdAt,a.createdAt)
    const insert=db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?)')
    insert.run(a.promptId,id,null,'user','Earlier question',1,'completed',a.createdAt,a.createdAt)
    insert.run(a.answerId,id,a.promptId,'assistant','',2,'pending',a.createdAt,a.createdAt)
    db.prepare(`INSERT INTO attempts (attemptId,operationId,requestHash,conversationId,promptId,answerId,
      inputIds,route,status,createdAt,updatedAt) VALUES (?,?,?,?,?,?,?,?,'pending',?,?)`)
      .run(a.attemptId,a.operationId,a.requestHash,id,a.promptId,a.answerId,JSON.stringify(a.inputIds),
        JSON.stringify(a.route),a.createdAt,a.createdAt)
    db.exec("UPDATE attempts SET status='completed'; UPDATE messages SET status='completed',text='Earlier answer' WHERE role='assistant'")
    db.prepare('UPDATE conversations SET selectedId=? WHERE id=?').run(a.answerId,id)
    db.prepare('UPDATE workspace SET currentId=?').run(id)
    db.prepare('INSERT INTO views VALUES (?,?)').run(id,JSON.stringify(view))
    if(version>=3) {
      db.prepare('UPDATE workspace SET hostId=?,organizer=?').run(host,JSON.stringify(organizer))
      db.prepare("INSERT INTO profiles VALUES (?,?,'openai','https://api.openai.com/v1','oauth','Using ChatGPT plan','Account 1',NULL,0)").run(profile,'Inactive')
      db.prepare("INSERT INTO registrations VALUES (?,'test-client','synthetic','disconnected',1)").run(profile)
    }
    verifyDatabase(db,version)
  }
  copyFileSync(original,file)
  async function verify({page,db}:Session) {
    verifyDatabase(db,schemaVersion)
    assert.equal(await page.title(),'Chatlas')
    assert.deepEqual(readdirSync(root).filter(name=>name.endsWith('.sqlite')),['chatvas.sqlite'])
    const app=await call(page,'list',undefined)
    assert.equal(app.currentId,id)
    assert.equal(app.conversations.length,1)
    const chat=await call(page,'open',id)
    assert.equal(chat.conversation.selectedId,a.answerId)
    assert.deepEqual(chat.messages.map(m=>[m.id,m.parentId,m.text]),[[a.promptId,null,'Earlier question'],[a.answerId,a.promptId,'Earlier answer']])
    assert.deepEqual(chat.view.positions,view.positions)
    assert.deepEqual(JSON.parse(String(db.prepare('SELECT route FROM attempts').get()!.route)),a.route)
    if(version>=3) {
      assert.deepEqual(await call(page,'organizer',undefined),organizer)
      assert.equal(db.prepare('SELECT hostId FROM workspace').get()!.hostId,host)
      assert.equal(db.prepare('SELECT clientId FROM registrations WHERE profileId=?').get(profile)!.clientId,'test-client')
    }
    if(version<schemaVersion) {
      const folder=join(root,'migration-recovery')
      const copies=readdirSync(folder)
      assert.equal(copies.length,1)
      using backup=new DatabaseSync(join(folder,copies[0]!),{readOnly:true})
      verifyDatabase(backup,version)
      assert.equal(backup.prepare('SELECT selectedId FROM conversations').get()!.selectedId,a.answerId)
    }
    const catalog=await call(page,'models','ollama')
    assert.deepEqual(catalog.models,['test:1','test:2'])
    assert.equal(catalog.profile.authorization,'none')
  }
  return {root,file,id,verify}
}

export function checkBudgets() {
  const {observedWindow,reserve,overhead,estimatedInput,remaining}=fixture.budget
  for(const context of [observedWindow,96000,64000]) {
    const budget={...modelBudget({providerContext:context},false,undefined,reserve),overhead}
    const cost=measureContext([{role:'user',content:'a'.repeat(19680)}],budget)
    assert.equal(cost-overhead,estimatedInput)
    assert.equal(inputBudget(budget)-cost,remaining-(observedWindow-context))
  }
}
