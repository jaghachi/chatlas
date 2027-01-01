import { randomUUID } from 'node:crypto'
import { captureSummary, revokeProjections } from './memorySync'
import type { DatabaseSync } from 'node:sqlite'
import { ownership,recordSources,restricted,visibleDebate } from './policy'
import { check } from '../../core/errors'
import { checkRemoval, dependencyOrder, frameGeometry, geometry, graphRequest, quotedMaterial, staleSources, type Activity, type CardRevision,
  type MergeRemoval, type Geometry, type Graph, type GraphHead, type GraphRequest, type Link, type MaterialRef, type SentInput,
  type SourceRef, type TransferInput, transferInput, type SynthesisInput, type SynthesisReview } from '../../core/graph'
import { contextDependencies } from '../../core/frameLinks'
import { fitFrame, frameAround } from '../../core/frames'

const empty = (): GraphHead => ({ cards: {}, links: [], labels: {} })
type Head = { data: GraphHead; revision: number; cursor: number }
type NewCard = Omit<CardRevision, 'id' | 'revision' | 'previous' | 'createdAt' | 'updatedAt' | 'author'>
type Transaction = <T>(run: () => T) => T

// Older snapshots used an independent card as a drag handle and allowed
// overlapping membership. Keep the most recently created owner on read,
// and wrap detached groups without moving their children or editing history.
function fitFrames({cards}:GraphHead, legacy=false) {
  const edges:[string,string][]=[]
  const owned=new Set<string>()
  for (const [id,view] of Object.entries(cards).reverse()) {
    if (!view.members?.length) continue
    if (legacy) view.members=view.members.filter(member=>!owned.has(member))
    for (const member of view.members) {
      check(cards[member],'history')
      check(!owned.has(member),'duplicate')
      owned.add(member)
      edges.push([id,member])
    }
  }
  // Visit nested frames before their parents, even for very deep groups.
  for (const id of dependencyOrder(edges).reverse()) {
    const view=cards[id]!
    if (!view.members?.length) continue
    const members=view.members.map(member=>cards[member]!.box)
    const fitted=fitFrame(view.box,members)
    view.box=legacy && fitted!==view.box ? frameAround(members) : fitted
  }
}

function readHead(json:string):GraphHead {
  const data:GraphHead=JSON.parse(json)
  fitFrames(data,true)
  return data
}

function setMembers(data:GraphHead,id:string,members:string[]) {
  const view=data.cards[id]!
  const selected=new Set(members)
  check(selected.size===members.length,'duplicate')
  if (view.members?.length===members.length && view.members.every(key=>selected.has(key))) return
  const boxes=members.map(key=>{
    check(data.cards[key],'history')
    return data.cards[key]!.box
  })
  const previous=new Map<string,string>()
  for (const [owner,card] of Object.entries(data.cards)) {
    if (!card.members?.length) continue
    for (const child of card.members) previous.set(child,owner)
    if (owner!==id) card.members=card.members.filter(child=>!selected.has(child))
  }
  view.members=members
  if (boxes.length) view.box=frameAround(boxes)
  // Never silently turn a published result into an input (or a pull into
  // an external output) when a member leaves or joins a frame.
  function changed(child:string,owner:string) {
    const before=previous.get(child)
    const after=selected.has(child) ? id : before===id ? undefined : before
    return before!==after && (owner===before || owner===after)
  }
  data.links=data.links.filter(l=>l.kind!=='context' || !changed(l.source,l.target) && !changed(l.target,l.source))
}

export class GraphStore {
  constructor(private readonly db: DatabaseSync, private readonly transaction: Transaction,
    private readonly allowed:(from:string,to:string) => boolean = () => true,
    private readonly materialAllowed:(chat:string,id:string)=>boolean=()=>true,
    private readonly editor:()=>string|undefined=()=>undefined) {}

  policy(chat:string) { return JSON.stringify(ownership(this.db,chat)) }

  revisionAt(chat:string) { return this.head(chat).revision }

  head(id: string): Head {
    const row = this.db.prepare('SELECT * FROM graph_states WHERE conversationId=?').get(id)
    if (!row) {
      check(this.db.prepare('SELECT 1 FROM conversations WHERE id=?').get(id), 'history')
      return { data: empty(), revision: 0, cursor: 0 }
    }
    return { data: readHead(String(row.data)), revision: Number(row.revision), cursor: Number(row.cursor) }
  }

  private readCard(chat: string, id: string, revision: number): CardRevision {
    const row = this.db.prepare('SELECT data FROM card_revisions WHERE conversationId=? AND cardId=? AND revision=?')
      .get(chat, id, revision)
    check(row, 'unavailable')
    const card:CardRevision = JSON.parse(String(row.data))
    if (restricted(this.db,id) || card.debate && !visibleDebate(this.db,chat,card.debate) ||
      (card.sources.length||card.origin)&&!this.materialAllowed(chat,id)) return { id, revision, kind:card.kind, createdAt:card.createdAt,updatedAt:card.updatedAt,
      author:'Owner',title:'Source unavailable',body:'',sources:[],unavailable:true }
    // Transfers retain only a scoped range. Resolve the actual text from
    // the source on each read so archives and permission changes take effect.
    if (card.origin) {
      const { conversationId,source,start,end } = card.origin
      try {
        const shared=!this.allowed(conversationId,chat)
        if(shared)check(!source.revision&&!card.origin.archive&&this.db.prepare(`SELECT 1 FROM dependent_sources d
          JOIN memory_move_items i ON i.id=d.id WHERE d.id=? AND d.conversationId=? AND d.sourceChat=? AND d.sourceId=?`)
          .get(id,chat,conversationId,source.id),'denied')
        const original = card.origin.archive ? this.archived(conversationId,source.id) : this.source(conversationId,{ ...source,fixed:true })
        card.body = original.text.slice(start,end)
        card.title = shared?'Shared excerpt':('From ' + original.label).slice(0,160).toWellFormed()
        if(shared){
          delete card.origin
          card.shared=true
        }
      } catch {
        card.body = ''
        delete card.origin
        card.title = 'Source unavailable'
        card.unavailable = true
      }
    }
    return card
  }

  private archived(chat:string,id:string) {
    const row = this.db.prepare(`SELECT text FROM import_archive WHERE conversationId=? AND id=?
      AND id NOT IN (SELECT id FROM restricted_items)
      UNION ALL SELECT m.text FROM import_history h JOIN messages m ON h.messageId=m.id
      WHERE m.conversationId=? AND h.resolvedFrom=? AND m.id NOT IN (SELECT id FROM restricted_items)`).get(chat,id,chat,id)
    check(row && row.text,'unavailable')
    return { text:String(row.text),label:'Reviewed import excerpt' }
  }

  transfer(input:TransferInput,activate?:(id:string)=>void) {
    check(transferInput.safeParse(input).success)
    return this.transaction(() => {
      const { conversationId,source,start,end } = input
      const original = source.revision ? this.revision(conversationId,source) : undefined
      check(!original?.origin && !original?.shared && !source.fixed,'denied')
      const { text } = input.archive ? this.archived(conversationId,source.id) : this.source(conversationId,source)
      const quote = text.slice(start,end)
      check(start < end && end <= text.length && quote.trim() && quote.length <= 200000 && quote.isWellFormed(),'draft')
      const chat = randomUUID()
      const now = Date.now()
      this.db.prepare('INSERT INTO conversations (id,title,createdAt,updatedAt) VALUES (?,?,?,?)').run(chat,'New conversation',now,now)
      this.db.prepare('UPDATE conversations SET projectId=? WHERE id=?').run(ownership(this.db,conversationId).projectId,chat)
      check(this.allowed(conversationId,chat),'denied')
      const state = this.head(chat)
      const id = this.put(chat,state.data,{ kind:original?.kind === 'summary' ? 'summary':'excerpt',
        title:'Transferred material',body:'',sources:[],origin:input },{ x:620,y:0,width:364,height:244 })
      this.commit(chat,state,'Transfer',[id])
      if (activate) activate(chat)
      else this.db.prepare('UPDATE workspace SET currentId=? WHERE singleton=1').run(chat)
      return { conversationId:chat,source:{ id,revision:1 } }
    })
  }

  revision(chat: string, ref: SourceRef) {
    check(this.head(chat).data.cards[ref.id], 'unavailable')
    const card = this.readCard(chat, ref.id, ref.revision)
    check(!card.unavailable,'restricted')
    return card
  }

  source(chat: string, ref: SourceRef, data = this.head(chat).data) {
    check(!restricted(this.db,ref.id) && this.materialAllowed(chat,ref.id),'restricted')
    if (ref.revision === 0) {
      const row = this.db.prepare("SELECT ordinal,role,text FROM messages WHERE conversationId=? AND id=? AND status='completed'")
        .get(chat, ref.id)
      check(row, 'unavailable')
      return { label: '#' + row.ordinal + ' · ' + row.role, text: String(row.text) }
    }
    const head = data.cards[ref.id]
    check(head && (ref.fixed || head.revision === ref.revision), 'changed')
    const card = this.readCard(chat, ref.id, ref.revision)
    check(!card.unavailable && !['frame','reviewer','agent','debate'].includes(card.kind), 'unavailable')
    return { label: card.title + ' · v' + card.revision, text: card.body }
  }

  reviewCriteria(input:SynthesisInput) {
    const { conversationId:chat,reviewer,operation,sources } = input
    if (operation !== 'Review now') { check(!reviewer); return '' }
    // A watch is read-only. A review cannot watch or consume a review card.
    check(sources.every(ref => ref.revision === 0),'denied')
    if (!reviewer) return ''
    const graph = this.head(chat).data
    check(graph.cards[reviewer.id]?.revision === reviewer.revision,'changed')
    const card = this.readCard(chat,reviewer.id,reviewer.revision)
    check(card.kind === 'reviewer' && card.body.length <= 4000,'denied')
    const path = new Set<string>()
    const parents = new Map(this.db.prepare("SELECT id,parentId FROM messages WHERE conversationId=? AND status='completed'")
      .all(chat).map(row => [String(row.id),row.parentId ? String(row.parentId) : null]))
    let id:string|null = sources.at(-1)!.id
    while (id && !path.has(id)) { path.add(id); id = parents.get(id) ?? null }
    check(sources.every(ref => path.has(ref.id)) && graph.links.some(l => l.kind === 'reviewer' &&
      l.enabled && l.target === reviewer.id && path.has(l.source)),'denied')
    return '\nReview criteria · v' + card.revision + '\n' + card.body
  }

  materials(chat: string, refs: MaterialRef[]) {
    if (!refs.length) return []
    const { data } = this.head(chat)
    const seen = new Set<string>()
    return refs.map(ref => {
      check(!seen.has(ref.id) && ref.revision > 0, 'duplicate')
      seen.add(ref.id)
      const active = data.cards[ref.id]
      check(active && (ref.fixed || ref.revision === active.revision), 'changed')
      return quotedMaterial(this.readCard(chat, ref.id, ref.revision), ref)
    })
  }

  sent(chat: string, answerId: string): SentInput | null {
    check(!restricted(this.db,answerId),'restricted')
    const row = this.db.prepare(`SELECT i.data, a.route, a.attemptId, a.promptId, r.threadId, r.turnId, r.branch
      FROM attempts a LEFT JOIN effective_inputs i ON i.attemptId=a.attemptId AND i.conversationId=a.conversationId
      LEFT JOIN runtime_runs r ON r.attemptId=a.attemptId WHERE a.answerId=? AND a.conversationId=?`).get(answerId, chat)
    check(row, 'history')
    if(!row.data)return null
    const route=JSON.parse(String(row.route))
    if(row.threadId)route.runtime={threadId:row.threadId,turnId:row.turnId,branch:row.branch,
      conversationId:chat,answerId,attemptId:row.attemptId,promptId:row.promptId}
    return { ...JSON.parse(String(row.data)),route }
  }

  activity(chat: string, action: string, affected: string[], actor = 'Owner') {
    this.db.prepare('INSERT INTO activity(conversationId,at,actor,action,affected) VALUES (?,?,?,?,?)')
      .run(chat, Date.now(), actor, action, JSON.stringify(affected))
  }

  private materialsFor(chat: string, data: GraphHead) {
    return Object.entries(data.cards).map(([id, view]) => this.readCard(chat, id, view.revision))
  }

  load(chat: string): Graph {
    const { data, revision, cursor } = this.head(chat)
    const materials = this.materialsFor(chat, data)
    const uses = new Map<string, SourceRef[]>(materials.map(c => {
      const retired = new Set(c.retiredSources)
      const current = c.sources.filter(s=>!retired.has(s.id))
      return [c.id, c.recipe?.reviewer ? [...current,c.recipe.reviewer] : current]
    }))
    if (materials.length || revision) {
      for (const row of this.db.prepare(`SELECT a.answerId, i.sources FROM effective_inputs i JOIN attempts a ON i.attemptId=a.attemptId
        WHERE i.conversationId=? AND i.sources != '[]'`).all(chat)) uses.set(String(row.answerId), JSON.parse(String(row.sources)))
    }
    const activity = this.db.prepare('SELECT seq,at,actor,action,affected FROM activity WHERE conversationId=? ORDER BY seq DESC LIMIT 500')
      .all(chat).map(row => ({ ...row, affected: JSON.parse(String(row.affected)) }) as unknown as Activity)
    const step = (n: number) => !!this.db.prepare('SELECT 1 FROM graph_history WHERE conversationId=? AND step=?').get(chat,n)
    return { ...data, revision, cursor, materials, activity, stale: staleSources(data, uses), undo: step(cursor - 1), redo: step(cursor + 1) }
  }

  private validate(chat: string, data: GraphHead) {
    const messages = this.db.prepare("SELECT id, parentId FROM messages WHERE conversationId=? AND status='completed'").all(chat)
    const cards = this.materialsFor(chat, data)
    const kinds = new Map<string,string>(cards.map(c => [c.id, c.kind]))
    const nodes = new Set([...messages.map(m => String(m.id)), ...kinds.keys()])
    const consuming: [string,string][] = []
    const frames=new Map<string,string[]>()
    fitFrames(data)
    for (const m of messages) if (m.parentId) consuming.push([String(m.parentId), String(m.id)])
    for (const c of cards) {
      const view = data.cards[c.id]!
      const frame=c.kind==='frame'
      check((frame ? frameGeometry : geometry).safeParse(view.box).success)
      if (frame) frames.set(c.id,view.members ?? [])
      else check(!view.members)
      for (const ref of c.sources) if (nodes.has(ref.id) && !ref.fixed) consuming.push([ref.id,c.id])
    }
    for (const id of Object.keys(data.labels)) check(nodes.has(id), 'history')
    const pairs = new Set<string>()
    for (const link of data.links) {
      const { source, target, kind } = link
      check(nodes.has(source) && nodes.has(target) && source !== target, 'history')
      const pair = [source,target,kind].join('/')
      check(!pairs.has(pair), 'duplicate')
      pairs.add(pair)
      if (kind === 'reference') continue
      if (kind === 'reviewer') {
        check(kinds.get(target) === 'reviewer' && !kinds.has(source), 'history')
        consuming.push([source,target])
      }
      else {
        check([source,target].every(id=>!['reviewer','agent','debate'].includes(kinds.get(id) ?? '')), 'history')
        if (link.fixed !== undefined) {
          if (kinds.has(source)) this.readCard(chat, source, link.fixed)
          else check(link.fixed === 0, 'history')
        }
      }
    }
    dependencyOrder(consuming.concat(contextDependencies(data.links,frames)))
  }

  private put(chat: string, head: GraphHead, card: NewCard, box: Geometry, replace?: SourceRef) {
    const id = replace?.id ?? randomUUID()
    const previous = head.cards[id]?.revision
    check(previous === replace?.revision, 'changed')
    const old = previous ? this.readCard(chat, id, previous) : undefined
    check(!old || old.kind === card.kind)
    const revision = Number(this.db.prepare('SELECT coalesce(max(revision),0)+1 AS n FROM card_revisions WHERE cardId=?').get(id)!.n)
    const now = Date.now()
    const next: CardRevision = { ...card, id, revision, previous, createdAt: old?.createdAt ?? now,
      updatedAt: now, author: 'Owner' }
    this.db.prepare('INSERT INTO card_revisions VALUES (?,?,?,?,?)').run(chat,id,revision,now,JSON.stringify(next))
    recordSources(this.db,chat,id,card.origin ? [{ id:card.origin.source.id,conversationId:card.origin.conversationId }] : card.sources)
    head.cards[id] = { ...head.cards[id], revision, box }
    return id
  }

  private commit(chat: string, state: Head, action: string, affected: string[]) {
    const { data, revision } = state
    this.validate(chat, data)
    const json = JSON.stringify(data)
    if (!['undo','redo'].includes(action)) {
      if (!state.cursor) this.db.prepare('INSERT OR IGNORE INTO graph_history VALUES (?,0,?)').run(chat,JSON.stringify(empty()))
      this.db.prepare('DELETE FROM graph_history WHERE conversationId=? AND (step>? OR step<?)')
        .run(chat,state.cursor,state.cursor - 49)
      this.db.prepare('INSERT INTO graph_history VALUES (?,?,?)').run(chat, ++state.cursor, json)
    }
    this.db.prepare('INSERT OR REPLACE INTO graph_states VALUES (?,?,?,?)').run(chat,revision + 1,state.cursor,json)
    if(action==='Create summary'||action==='Revise summary'||action==='revise')
      for(const id of affected)captureSummary(this.db,chat,id,this.editor())
    if(data.hiddenMessages?.length && ['messageVisibility','undo','redo'].includes(action))
      revokeProjections(this.db,chat,'path')
    else if(this.db.prepare("SELECT 1 FROM memory_projections WHERE chat=? AND kind IN ('summary','manual','memory') AND state='active'").get(chat))
      revokeProjections(this.db,chat,'stale')
    this.activity(chat, action, affected)
    return this.load(chat)
  }

  // The archive importer owns the enclosing transaction. Validate the
  // remapped graph using the same ownership and dependency rules as edits.
  restoreNew(chat:string,data:GraphHead,versions:CardRevision[]) {
    const state = this.head(chat)
    check(!state.revision,'changed')
    const insert = this.db.prepare('INSERT INTO card_revisions VALUES (?,?,?,?,?)')
    for (const version of versions) {
      check(!version.trusted && !version.origin && !version.recipe && !version.route,'denied')
      insert.run(chat,version.id,version.revision,version.updatedAt,JSON.stringify(version))
      recordSources(this.db,chat,version.id,version.sources)
    }
    fitFrames(data,true)
    state.data = data
    this.commit(chat,state,'Import materials',Object.keys(data.cards))
  }

  // Trusted producers (reader, approved synthesis, agent or debate) supply
  // provenance themselves. The generic renderer edit cannot forge a result.
  insert(chat: string, expected: number, card: NewCard, box: Geometry, replace?: SourceRef, register?:(id:string)=>void) {
    return this.transaction(() => {
      const state = this.head(chat)
      check(state.revision === expected, 'changed')
      for (const source of card.sources) this.source(chat, source, state.data)
      const id = this.put(chat, state.data, card, box, replace)
      register?.(id)
      return this.commit(chat,state, (replace ? 'Revise ' : 'Create ') + card.kind,[id])
    })
  }

  private remove(data:GraphHead,ids:Set<string>) {
    for (const id of ids) {
      check(data.cards[id], 'history')
      delete data.cards[id]
      delete data.labels[id]
    }
    for (const card of Object.values(data.cards)) if (card.members) card.members=card.members.filter(id=>!ids.has(id))
    data.links=data.links.filter(l=>!ids.has(l.source) && !ids.has(l.target))
  }

  save(review: SynthesisReview, title: string, body: string, box: Geometry, digest: string,remove?:MergeRemoval) {
    const { input, result, route } = review
    const chat=input.conversationId
    return this.transaction(()=>{
      const state=this.head(chat)
      const {data}=state
      for(const ref of input.sources) this.source(chat,ref,data)
      if (remove) checkRemoval(input,remove,state.revision)
      // A reviewed result may quote a draft. Never archive the underlying
      // session text as a recipe, original or a new material on its own.
      const card:NewCard={ kind:'summary',title,body,sources:input.sources,route,digest,template:1,
        ...(input.drafts || remove ? {sourceLabels:review.originals.map(s=>s.label)} : {}),
        ...(remove?.ids.length && {retiredSources:remove.ids}),
        ...(!input.drafts && !remove && {recipe:input,original:result}) }
      const id=this.put(chat,data,card,input.replace ? data.cards[input.replace.id]!.box : box,input.replace)
      if (remove) this.remove(data,new Set(remove.ids))
      return this.commit(chat,state,remove ? 'Merge and delete' : input.replace ? 'Revise summary':'Create summary',[id,...remove?.ids ?? []])
    })
  }

  edit(input: GraphRequest, moveMessages?:()=>void) {
    check(graphRequest.safeParse(input).success)
    const { conversationId: chat, edit } = input
    return this.transaction(() => {
      const state = this.head(chat)
      check(state.revision === input.expected, 'changed')
      const { data } = state
      let affected: string[] = []
      switch (edit.op) {
        case 'undo':
        case 'redo': {
          state.cursor += edit.op === 'undo' ? -1 : 1
          const row = this.db.prepare('SELECT data FROM graph_history WHERE conversationId=? AND step=?').get(chat, state.cursor)
          check(row, 'changed')
          state.data = readHead(String(row.data))
          break
        }
        case 'create': {
          const { kind, title, body, box, members } = edit
          check(kind === 'frame' || body, 'draft')
          if (kind === 'reviewer') check(body && body.length <= 4000,'draft')
          const id = this.put(chat,data,{ title, kind, body: body ?? '', sources: [],
            ...(kind === 'instruction' && { trusted: true as const }) }, box)
          if (kind==='frame') setMembers(data,id,members ?? [])
          else check(!members)
          affected.push(id)
          break
        }
        case 'revise': {
          const view = data.cards[edit.id]
          check(view, 'history')
          const old = this.readCard(chat, edit.id, view.revision)
          if (old.kind === 'reviewer') check(edit.body.length <= 4000,'draft')
          check(!old.unavailable && !old.origin && !old.shared && ['note','text','link','instruction','reviewer','summary','frame'].includes(old.kind), 'denied')
          this.put(chat,data,{ ...old, title: edit.title, body: edit.body },view.box,old)
          affected.push(edit.id)
          break
        }
        case 'excerpt': {
          const { source, page, start, end } = edit
          check(data.cards[source.id]?.revision === source.revision, 'changed')
          const doc = this.readCard(chat,source.id,source.revision)
          const text = doc.body.split('\f')[page - 1]
          check(doc.kind === 'document' && text && start < end && end <= text.length, 'document')
          const body = text.slice(start,end)
          check(body.trim() && body.isWellFormed() && body.length <= 200000, 'document')
          affected.push(this.put(chat,data,{ title: edit.title, kind: 'excerpt', body,
            sources: [source], anchor: { source, page, start, end } },edit.box))
          break
        }
        case 'remove': {
          this.remove(data,new Set([edit.id]))
          affected.push(edit.id)
          break
        }
        case 'messageVisibility': {
          // Failed and interrupted replies have canvas nodes too.
          check(this.db.prepare('SELECT 1 FROM messages WHERE conversationId=? AND id=?').get(chat,edit.id),'history')
          const hidden = new Set(data.hiddenMessages)
          if (hidden.has(edit.id) === edit.hidden) return this.load(chat)
          if (edit.hidden) hidden.add(edit.id)
          else hidden.delete(edit.id)
          if (hidden.size) data.hiddenMessages = [...hidden]
          else delete data.hiddenMessages
          affected.push(edit.id)
          break
        }
        case 'batch': {
          const ids=new Set(edit.ids)
          check(ids.size===edit.ids.length,'duplicate')
          if (edit.action==='delete') {
            check(edit.confirmed,'consent')
            this.remove(data,ids)
          } else for (const id of ids) {
            const view=data.cards[id]
            check(view,'history')
            if (edit.action==='archive') view.archived=true
            else if (edit.action==='restore') delete view.archived
            else {
              const old=this.readCard(chat,id,view.revision)
              check(!old.unavailable && !old.origin && !old.shared && ['note','text','link','instruction','summary','excerpt'].includes(old.kind),'denied')
              // Copy only the visible content. No trust, runnable recipe or linked permissions.
              const kind=old.kind==='note' || old.kind==='link' ? old.kind : 'text'
              const copy=this.put(chat,data,{kind,title:(old.title+' · Copy').slice(0,160).toWellFormed(),body:old.body,
                sources:[{id,revision:view.revision,fixed:true}]},{ ...view.box,x:view.box.x+42,y:view.box.y+42 })
              affected.push(copy)
            }
          }
          affected.push(...ids)
          break
        }
        case 'compress': {
          const view = data.cards[edit.id]
          check(view && this.readCard(chat,edit.id,view.revision).recipe?.operation === 'Compress branch','history')
          view.collapsed = edit.collapsed
          affected.push(edit.id)
          break
        }
        case 'frame': {
          const view = data.cards[edit.id]
          check(view, 'history')
          setMembers(data,edit.id,edit.members)
          view.collapsed = edit.collapsed
          affected.push(edit.id)
          break
        }
        case 'arrange':
          for (const move of edit.moves) {
            const view = data.cards[move.id]
            check(view, 'history')
            view.box = move.box
            affected.push(move.id)
          }
          break
        case 'wire': {
          const old = data.links.find(link => link.id === edit.id)
          check(!edit.id || old, 'history')
          for(const key of [edit.link.source,edit.link.target]) {
            const card=data.cards[key]
            check(!restricted(this.db,key) && (!card || !this.readCard(chat,key,card.revision).unavailable),'restricted')
          }
          if (edit.link.kind!=='context') check(edit.link.fixed===undefined,'history')
          const link: Link = { ...edit.link, id: old?.id ?? randomUUID(), createdAt: old?.createdAt ?? Date.now() }
          if (old) data.links[data.links.indexOf(old)] = link
          else data.links.push(link)
          data.links.sort((a,b) => a.order - b.order || a.createdAt - b.createdAt || a.id.localeCompare(b.id))
          affected.push(link.source, link.target)
          break
        }
        case 'cut': {
          const ids = new Set(edit.ids)
          const removed = data.links.filter(l => ids.has(l.id))
          check(removed.length === edit.ids.length, 'changed')
          affected = removed.flatMap(l => [l.source,l.target])
          data.links = data.links.filter(l => !ids.has(l.id))
          break
        }
        case 'label':
          if (edit.label) data.labels[edit.id] = edit.label
          else delete data.labels[edit.id]
          affected.push(edit.id)
      }
      if(input.positions) {
        check(moveMessages,'history')
        moveMessages()
      }
      return this.commit(chat,state,edit.op,affected)
    })
  }
}
