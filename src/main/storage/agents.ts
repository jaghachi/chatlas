import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { check } from '../../core/errors'
import { definitionChange,findDefinitions,narrow,renderStyle,starterStyles,versionOf,
  type Agent,type Definition,type DefinitionChange,type FindDefinitions,type Identity,type Personality,
  type SlotSettings,type Version,type VersionRef } from '../../core/agents'
import type { TurnRequest } from '../../core/contracts'

export function initializeAgents(db:DatabaseSync) {
  db.exec(`
    CREATE TABLE definitions (
      id TEXT NOT NULL,revision INTEGER NOT NULL,kind TEXT NOT NULL,at INTEGER NOT NULL,
      parent TEXT CHECK(json_valid(parent)),data TEXT NOT NULL CHECK(json_valid(data)),
      PRIMARY KEY(id,revision)
    ) STRICT;
    CREATE TABLE current_definitions (
      id TEXT PRIMARY KEY,revision INTEGER NOT NULL,archived INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY(id,revision) REFERENCES definitions(id,revision)
    ) STRICT;
    CREATE TABLE personality_imports (hash TEXT PRIMARY KEY,origin TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,
      FOREIGN KEY(id,revision) REFERENCES definitions(id,revision)) STRICT;
    CREATE INDEX prompt_lineage ON personality_imports(origin);
    PRAGMA user_version=8;
  `)
  const repo=new Definitions(db,run=>run())
  for (const [name,body] of starterStyles) repo.add({ kind:'personality',name,body,origin:'Chatlas',author:'Chatlas',
    reviewed:true,license:'original',language:'English',tags:['Starter'] })
}
function unpack(row:Record<string,unknown>):Version {
  return { id:String(row.id),revision:Number(row.revision),archived:!!row.archived,at:Number(row.at),
    data:JSON.parse(String(row.data)),...(row.parent ? { parent:JSON.parse(String(row.parent)) } : {}) }
}
const select='SELECT d.*,c.archived FROM definitions d JOIN current_definitions c ON d.id=c.id'
export class Definitions {
  constructor(readonly db:DatabaseSync,private readonly transaction:<T>(run:()=>T)=>T) {}
  list(query:FindDefinitions) {
    check(findDefinitions.safeParse(query).success)
    const { kind,history,query:text='',archived,reviewed,offset=0 }=query
    return this.db.prepare(select+` WHERE ((? IS NULL AND d.revision=c.revision) OR d.id=?)
      AND (? IS NULL OR d.kind=?) AND (? IS NULL OR c.archived=?) AND
      (? IS NULL OR json_extract(d.data,'$.reviewed')=?) AND instr(lower(d.data),lower(?))>0
      ORDER BY d.at DESC,d.revision DESC,d.id LIMIT 100 OFFSET ?`)
      .all(history ?? null,history ?? null,kind ?? null,kind ?? null,archived===undefined?null:+archived,Number(!!archived),
        reviewed===undefined?null:+reviewed,Number(!!reviewed),text,offset).map(unpack)
  }
  read(ref:VersionRef,active=false) {
    const row=this.db.prepare(select+' WHERE d.id=? AND d.revision=?').get(ref.id,ref.revision)
    check(row && !(active && row.archived),'identity')
    return unpack(row)
  }
  require<T extends Definition>(ref:VersionRef,kind:T['kind']):T {
    const { data }=this.read(ref,true)
    check(data.kind===kind,'identity')
    if (data.kind==='personality') check(data.reviewed,'identity')
    return data as T
  }
  // Only the owner and the validated import path call add inside a transaction.
  add(data:Definition,prior?:VersionRef,parent=prior) {
    if (prior) check(this.read(prior,true).data.kind===data.kind,'identity')
    if (data.kind==='agent' && data.personality) this.require(data.personality,'personality')
    if (data.kind==='group') for (const slot of data.slots) if (slot.agent) this.require(slot.agent,'agent')
    const id=prior?.id ?? randomUUID(),revision=(prior?.revision ?? 0)+1
    if (prior) this.expect(prior)
    this.db.prepare('INSERT INTO definitions VALUES(?,?,?,?,?,?)').run(id,revision,data.kind,Date.now(),
      parent ? JSON.stringify(versionOf(parent)):null,JSON.stringify(data))
    this.db.prepare('INSERT OR REPLACE INTO current_definitions VALUES(?,?,0)').run(id,revision)
    return this.read({ id,revision })
  }
  private expect(ref:VersionRef) {
    check(this.db.prepare('SELECT 1 FROM current_definitions WHERE id=? AND revision=?').get(ref.id,ref.revision),'changed')
  }
  change(input:DefinitionChange) {
    const request=definitionChange.safeParse(input)
    check(request.success,'identity')
    const edit=request.data
    return this.transaction(()=>{
      switch (edit.op) {
        case 'archive':
          this.expect(edit.source)
          this.db.prepare('UPDATE current_definitions SET archived=? WHERE id=?').run(+edit.archived,edit.source.id)
          return this.read(edit.source)
        case 'restore': {
          check(edit.source.id===edit.head.id,'identity')
          return this.add(this.read(edit.source).data,edit.head,edit.source)
        }
        case 'duplicate': {
          const { data }=this.read(edit.source)
          if (data.kind==='group') data.slots=data.slots.map(s=>({ ...s,id:randomUUID() }))
          return this.add({ ...data,name:edit.name },undefined,edit.source)
        }
        case 'save': {
          const { data,prior }=edit
          if (data.kind==='personality') {
            const old=prior && this.read(prior).data
            if (old?.kind==='personality') {
              data.license=old.license
              data.origin=old.origin
              if (old.origin!=='Local') data.author=old.author
            } else { data.license='original';data.origin='Local' }
          }
          return this.add(data,prior)
        }
      }
    })
  }
  resolve(defaults:SlotSettings,ref?:VersionRef,slot?:SlotSettings,override?:SlotSettings,alias?:string,review=false):Identity {
    const agent=ref && this.require<Agent>(ref,'agent')
    const style=agent?.personality && this.require<Personality>(agent.personality,'personality')
    const profileId=override?.profileId ?? slot?.profileId ?? agent?.profileId ?? defaults.profileId
    const model=override?.model ?? slot?.model ?? agent?.model ?? defaults.model
    check(profileId && model,'identity')
    const tools=(agent?.tools ?? []).filter(t=>(!slot?.tools || slot.tools.includes(t)) && (!override?.tools || override.tools.includes(t)))
    return { agent:ref,personality:agent?.personality,alias:alias ?? agent?.name ?? 'Model default',style:style?.name,
      instructions:renderStyle(style,agent?.expertise,review),role:review?'review':'answer',profileId,model,
      memory:narrow(agent?.memory ?? 'project',slot?.memory,override?.memory),tools }
  }
  identity(request:TurnRequest) {
    const use=request.agent
    if (!use) return
    const identity=this.resolve(request,use.ref,undefined,use.override,undefined,use.role==='review')
    check(identity.profileId===request.profileId && identity.model===request.model,'identity')
    return identity
  }
}
