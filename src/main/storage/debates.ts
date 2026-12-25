import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Issue } from '../../core/contracts'
import type { Contribution,Debate,Member,ProposedAction,RunRef,RunState,RunSummary,Setup,SlotLimit } from '../../core/debate'
import { check } from '../../core/errors'
import { validateContribution } from '../../core/rounds'
import { digest } from '../tools/target'
import type { SQLiteStore } from './index'
import { recordSources,visibleDebate } from './policy'

interface RunRow extends RunSummary { setup:string;problem:string|null;seal:string;projectId:string }
const parse=<T>(s:unknown):T=>JSON.parse(String(s)) as T
const summary=(r:RunRow):RunSummary=>({
  id:r.id,conversationId:r.conversationId,cardId:r.cardId,group:r.group,state:r.state,origin:r.origin,
  created:r.created,updated:r.updated,round:r.round,...(r.predecessor && { predecessor:r.predecessor })
})
const fields='SELECT *,groupName AS "group" FROM debate_runs'
const closed:RunState[]=['sealed','revoked','cancelled']
export type Finish=Pick<Contribution,'id'|'text'|'status'|'failure'|'reportedModel'|'uncertain'>
export class Debates {
  readonly db:DatabaseSync
  constructor(private readonly store:SQLiteStore) { this.db=store.library.db }
  private event(id:string,action:string,attempt?:string) {
    this.db.prepare('INSERT INTO debate_events(run,at,action,attemptId) VALUES(?,?,?,?)').run(id,Date.now(),action,attempt ?? null)
  }
  // Runs are registered inside the graph insertion transaction so an
  // interrupted launch cannot leave either a dangling card or a hidden job.
  register(id:string,card:string,setup:Setup,seal:string) {
    const now=Date.now()
    const { conversationId:chat,origin,predecessor }=setup.input
    this.db.prepare('INSERT INTO debate_runs VALUES(?,?,?,?,?,?,?,?,?,1,?,?,?,NULL)')
      .run(id,chat,setup.projectId,card,origin,predecessor ?? null,setup.group,JSON.stringify(setup),seal,'running',now,now)
    const member=this.db.prepare('INSERT INTO debate_members VALUES(?,?,?,?)')
    setup.members.forEach((p,i)=>member.run(id,p.participantId,i,p.slotId))
    recordSources(this.db,chat,card,setup.context.flatMap<{id:string;conversationId?:string}>(q=>q.external?
      [{id:q.external.id},...(q.external.origin?[q.external.origin]:[])]: 'revision' in q.source?[q.memory ?? q.source]:[]))
    this.open(id,1,setup,now)
    this.event(id,predecessor?'Fork authorized':'Run authorized')
  }
  private open(id:string,n:number,setup:Setup,now:number) {
    const ids=setup.members.map(m=>m.participantId)
    this.db.prepare('INSERT INTO debate_rounds VALUES(?,?,?,?,?,NULL)').run(id,n,setup.template,JSON.stringify(ids),now)
    const slot=this.db.prepare('INSERT INTO debate_slots VALUES(?,?,?,NULL)')
    const delivery=this.db.prepare('INSERT INTO peer_deliveries VALUES(?,?,?,?,?,?)')
    const prior=this.db.prepare('SELECT accepted FROM debate_slots WHERE run=? AND round=? AND participantId=?')
    for (const recipient of ids) {
      slot.run(id,n,recipient)
      if (n>1) for (let i=0;i<ids.length;i++) {
        const other=ids[i]!
        if (other===recipient) continue
        const accepted=prior.get(id,n-1,other)?.accepted
        check(accepted,'debateState')
        delivery.run(randomUUID(),id,n,recipient,accepted,i)
      }
    }
  }
  private visible(row:RunRow) {
    return visibleDebate(this.db,row.conversationId,row.id)
  }
  list(chat:string) {
    const rows=this.db.prepare(fields+' WHERE conversationId=? ORDER BY created DESC').all(chat) as unknown as RunRow[]
    return rows.filter(r=>this.visible(r)).map(summary)
  }
  private row({ id,conversationId }:RunRef) {
    const row=this.db.prepare(fields+' WHERE id=? AND conversationId=?').get(id,conversationId) as unknown as RunRow|undefined
    check(row && this.visible(row),'restricted')
    return row
  }
  seal(ref:RunRef) { return this.row(ref).seal }
  state(id:string) {
    return this.db.prepare('SELECT state FROM debate_runs WHERE id=?').get(id)?.state as RunState|undefined
  }
  read(ref:RunRef):Debate {
    const row=this.row(ref)
    const { id }=row
    const all=(sql:string)=>this.db.prepare(sql).all(id)
    const attempts=all(`SELECT a.*,s.accepted=a.id AS accepted FROM debate_attempts a JOIN debate_slots s
      USING(run,round,participantId) WHERE a.run=? ORDER BY a.rowid`).map(r=>({
      ...r,accepted:!!r.accepted,queued:!!r.queued,uncertain:!!r.uncertain,
      parsed:r.parsed?parse(r.parsed):undefined,correction:r.correction?parse(r.correction):undefined,
      reportedModel:r.reportedModel ?? undefined,failure:r.failure ?? undefined,validation:r.validation ?? undefined
    })) as unknown as Contribution[]
    const positions=all('SELECT item,participantId,attemptId,position,reason FROM debate_positions WHERE run=? ORDER BY rowid')
    const deliveries=all('SELECT id,round,recipient,source FROM peer_deliveries WHERE run=? ORDER BY round,ordinal')
    const items=all('SELECT * FROM debate_items WHERE run=? ORDER BY rowid').map(r=>({
      ...parse<object>(r.item),label:r.label,attemptId:r.attemptId,participantId:r.participantId
    }))
    return { ...summary(row),setup:parse<Setup>(row.setup),attempts,
      rounds:all('SELECT * FROM debate_rounds WHERE run=? ORDER BY number').map(r=>({
        number:Number(r.number),closed:r.closed?Number(r.closed):undefined,opened:Number(r.opened),
        template:Number(r.template),participants:parse<string[]>(r.participants)
      })),items:items as unknown as Debate['items'],positions:positions as unknown as Debate['positions'],
      deliveries:deliveries as unknown as Debate['deliveries'],
      actions:all('SELECT data FROM debate_actions WHERE run=? ORDER BY rowid').map(r=>parse<ProposedAction>(r.data)),
      audit:all('SELECT at,action,attemptId FROM debate_events WHERE run=? ORDER BY seq') as unknown as Debate['audit'],
      problem:row.problem?parse(row.problem):undefined }
  }
  private set(id:string,state:RunState,problem?:Debate['problem']) {
    check(this.db.prepare(`UPDATE debate_runs SET state=?,updated=?,problem=? WHERE id=?
      AND state NOT IN ('sealed','revoked','cancelled')`).run(state,Date.now(),problem?JSON.stringify(problem):null,id).changes,'debateState')
  }
  change(ref:RunRef,state:'running'|'paused'|'cancelled',retry?:string) {
    this.store.atomic(()=>{
      const row=this.row(ref)
      check(!closed.includes(row.state) && row.state!==state,'debateState')
      if (state==='running') {
        check(!this.db.prepare("SELECT 1 FROM debate_attempts WHERE run=? AND status='streaming'").get(ref.id),'busy')
        const failures=this.db.prepare(`SELECT a.id FROM debate_attempts a JOIN debate_slots s USING(run,round,participantId)
          WHERE a.run=? AND a.round=? AND s.accepted IS NULL AND a.attempt=(SELECT MAX(b.attempt) FROM debate_attempts b
          WHERE b.run=a.run AND b.round=a.round AND b.participantId=a.participantId)`).all(ref.id,row.round)
        check(retry ? failures.some(f=>f.id===retry) : !failures.length,'debateState')
      }
      this.set(ref.id,state)
      if (state==='cancelled') this.stop(ref.id,'cancelled')
      this.event(ref.id,retry?'Fresh attempt authorized':state,retry)
    })
  }
  private stop(id:string,status:'cancelled'|'interrupted') {
    this.db.prepare(`UPDATE debate_attempts SET status=?,ended=?,queued=0,uncertain=1 WHERE run=? AND status='streaming'`)
      .run(status,Date.now(),id)
  }
  block(id:string,issue:Issue,participantId?:string,limit?:SlotLimit) {
    const state=this.state(id)
    if (!state || closed.includes(state)) return
    this.store.atomic(()=>{
      const revoked=['debatePermission','toolAccess','restricted'].includes(issue)
      this.set(id,revoked?'revoked':'blocked',{ issue,participantId,limit })
      if (revoked) this.stop(id,'interrupted')
      this.event(id,revoked?'Access revoked':'Run blocked')
    })
  }
  interrupt() {
    this.store.atomic(()=>{
      for (const row of this.db.prepare(`SELECT id FROM debate_runs WHERE state='running'
        OR id IN (SELECT run FROM debate_attempts WHERE status='streaming')`).all()) {
        const id=String(row.id)
        this.stop(id,'interrupted')
        this.set(id,'interrupted',{ issue:'restarted' })
        this.event(id,'Owner interrupted')
      }
    })
  }
  claim(ref:RunRef,n:number,member:Member,proof:string,estimate:number,retry?:string) {
    return this.store.atomic(db=>{
      const run=this.row(ref)
      check(run.round===n && run.state==='running','debateState')
      const args=[run.id,n,member.participantId] as const
      check(db.prepare('SELECT 1 FROM debate_slots WHERE run=? AND round=? AND participantId=? AND accepted IS NULL').get(...args),'debateState')
      const last=db.prepare('SELECT * FROM debate_attempts WHERE run=? AND round=? AND participantId=? ORDER BY attempt DESC LIMIT 1').get(...args)
      check(last?.id===retry && last?.status!=='streaming' && (!last || last.digest===proof),'debateState')
      const id=randomUUID()
      db.prepare(`INSERT INTO debate_attempts(id,run,round,participantId,attempt,started,status,text,digest,estimate)
        VALUES(?,?,?,?,?,?,'streaming','',?,?)`).run(id,...args,Number(last?.attempt ?? 0)+1,Date.now(),proof,estimate)
      return id
    })
  }
  progress(id:string,text:string,queued:boolean) {
    return !!this.db.prepare("UPDATE debate_attempts SET text=?,queued=? WHERE id=? AND status='streaming'").run(text,+queued,id).changes
  }
  finish(ref:RunRef,result:Finish) {
    return this.store.atomic(db=>{
      const row=this.row(ref)
      const attempt=db.prepare("SELECT * FROM debate_attempts WHERE id=? AND run=? AND round=? AND status='streaming'")
        .get(result.id,row.id,row.round)
      if (!attempt || closed.includes(row.state)) return false
      const setup=parse<Setup>(row.setup)
      const member=setup.members.find(m=>m.participantId===attempt.participantId)!
      const labels=db.prepare('SELECT label FROM debate_items WHERE run=?').all(row.id).map(r=>String(r.label))
      const parsed=result.status==='completed'?validateContribution(row.round,result.text,member,setup,labels):{}
      const status=parsed.validation?'invalid':result.status
      const failure=parsed.validation?'debateValidation':result.failure
      const now=Date.now()
      check(status!=='streaming','debateState')
      db.prepare(`UPDATE debate_attempts SET status=?,ended=?,text=?,parsed=?,correction=?,validation=?,failure=?,
        reportedModel=?,queued=0,uncertain=? WHERE id=? AND status='streaming'`).run(status,now,result.text,
        parsed.parsed?JSON.stringify(parsed.parsed):null,parsed.correction?JSON.stringify(parsed.correction):null,
        parsed.validation ?? null,failure ?? null,result.reportedModel ?? null,+result.uncertain,result.id)
      if (status==='completed') this.accept(row,member.participantId,result.id)
      else this.set(row.id,'blocked',{ issue:failure ?? 'debateState',participantId:member.participantId })
      this.event(row.id,'Attempt '+status,result.id)
      return true
    })
  }
  private accept(row:RunRow,participant:string,attempt:string) {
    check(this.db.prepare('UPDATE debate_slots SET accepted=? WHERE run=? AND round=? AND participantId=? AND accepted IS NULL')
      .run(attempt,row.id,row.round,participant).changes,'debateState')
  }
  correct(ref:RunRef,id:string) {
    this.store.atomic(db=>{
      const row=this.row(ref)
      check(!closed.includes(row.state) && row.state!=='running','debateState')
      const attempt=db.prepare(`SELECT a.participantId FROM debate_attempts a WHERE a.run=? AND a.round=? AND a.id=?
        AND a.status='invalid' AND a.correction IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM debate_attempts b WHERE a.run=b.run AND b.round=a.round AND b.participantId=a.participantId AND b.attempt>a.attempt)`)
        .get(row.id,row.round,id)
      check(attempt,'debateState')
      db.prepare("UPDATE debate_attempts SET status='completed',parsed=correction,correction=NULL,failure=NULL WHERE id=?").run(id)
      this.accept(row,String(attempt.participantId),id)
      this.set(row.id,'paused')
      this.event(row.id,'Owner accepted parsing correction · surrounding code fence removed',id)
    })
  }
  private publish(run:Debate,slots:Contribution[]) {
    const { id,round,setup }=run
    const grouped=new Map<string,ProposedAction>()
    for (const [index,slot] of slots.entries()) {
      const { participantId,parsed }=slot
      const author=setup.members[index]!
      check(author.participantId===participantId && parsed,'debateState')
      if (round===4) {
        check('items' in parsed,'debateState')
        const item=this.db.prepare('INSERT INTO debate_items VALUES(?,?,?,?,?)')
        for (const q of parsed.items) item.run(id,author.letter+q.order,participantId,slot.id,JSON.stringify(q))
      }
      if (round!==5) continue
      check('positions' in parsed && parsed.positions.length===run.items.length,'debateState')
      const position=this.db.prepare('INSERT INTO debate_positions VALUES(?,?,?,?,?,?)')
      for (const p of parsed.positions) position.run(id,p.item,participantId,slot.id,p.position,p.reason)
      for (const proposal of parsed.proposals ?? []) {
        const hash=digest(proposal)
        const action=grouped.get(hash) ?? { ...proposal,operation:randomUUID(),authors:[] }
        if (!action.authors.includes(participantId)) action.authors.push(participantId)
        grouped.set(hash,action)
      }
    }
    const save=this.db.prepare('INSERT INTO debate_actions VALUES(?,?,?,?)')
    for (const [hash,data] of grouped) save.run(id,data.operation,hash,JSON.stringify(data))
  }
  advance(ref:RunRef,n:number) {
    this.store.atomic(db=>{
      const run=this.read(ref)
      check(run.state==='running' && run.round===n,'debateState')
      const slots=run.setup.members.map(m=>{
        const slot=run.attempts.find(a=>a.round===n && a.participantId===m.participantId && a.accepted)
        check(slot?.status==='completed' && slot.parsed,'debateState')
        return slot
      })
      const now=Date.now()
      check(db.prepare('UPDATE debate_rounds SET closed=? WHERE run=? AND number=? AND closed IS NULL')
        .run(now,run.id,n).changes,'debateState')
      this.publish(run,slots)
      this.event(run.id,'Round '+n+' closed')
      if (n===5) {
        this.set(run.id,'sealed')
        this.store.graph.activity(run.conversationId,'Debate completed',[run.cardId],'Coordinator')
      } else {
        this.open(run.id,n+1,run.setup,now)
        db.prepare('UPDATE debate_runs SET round=?,updated=? WHERE id=?').run(n+1,now,run.id)
      }
    })
  }
}
