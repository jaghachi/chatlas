import { z } from 'zod'
import type { ExternalSource, RecallQuery } from '../../core/library'
import { features, type Capabilities, type Capability, type Knowledge, type KnowledgeItem, type MemoryBrowse,
  type Relationship } from '../../core/memory'
import { check, Fault } from '../../core/errors'
import { fingerprint } from '../storage/library'
import { scrub } from '../tools/target'
import type { BrainSession, McpResult, Operation } from './gbrainTransport'
import { externalId, type ExternalProvider, type Receipt, type Write } from './provider'

const name=z.string().min(1).max(1024)
const content=z.string().min(1).max(4*1024*1024)
const optional=z.string().nullish()
const fact=z.object({
  fact_id:name,source_id:name,fact:content,kind:optional,entity_slug:optional,visibility:optional,
  valid_from:optional,valid_until:optional,expired_at:optional,superseded_by:z.unknown().optional(),
  consolidated_into:z.unknown().optional(),provenance:optional,trust_tier:optional,
  contested:z.unknown().optional(),unconfirmed:z.boolean().optional(),quoted:optional
})
const hit=z.object({source_id:name,slug:name,title:optional,chunk:optional,chunk_text:optional,
  superseded:z.boolean().optional(),superseded_claim:z.unknown().optional(),trust_tier:optional,unconfirmed:z.boolean().optional()})
const recalled=z.object({protocol_version:z.literal(1),facts:z.array(z.unknown()).max(200),
  facts_order:optional,results:z.array(z.unknown()).max(200).optional(),
  search_degraded:z.unknown().optional(),facts_degraded:z.unknown().optional()})
const page=z.object({source_id:name,slug:name,revision:name,content,deleted_at:optional,trust_tier:optional,
  compiled_truth:optional,title:optional,superseded:z.boolean().optional(),superseded_by:z.unknown().optional(),
  unconfirmed:z.boolean().optional(),contested:z.boolean().optional(),expired_at:optional})
const graphEdge=z.object({from_source_id:name,to_source_id:name,from_slug:name,to_slug:name,link_type:optional})
const pageMetadata=page.omit({content:true})
const currentPage=(row:z.infer<typeof pageMetadata>,slug:string,source:string)=>
  row.slug===slug&&!row.deleted_at&&!row.expired_at&&!row.unconfirmed&&!row.contested&&
  !row.superseded&&!row.superseded_by&&row.source_id===source&&!invalidTrust(row.trust_tier)
const scopeOnly=(value:unknown,source:string|string[])=>{
  if(!value || typeof value!=='object')return
  const todo=[value]
  for(let n=0;todo.length && n<10000;++n){
    for(const [key,v] of Object.entries(todo.pop()!)){
      if(key.endsWith('source_id') && v!=null)check(typeof source==='string'?v===source:source.includes(v),'memoryScope')
      if(v && typeof v==='object')todo.push(v)
    }
  }
  check(!todo.length,'memoryCapability')
}
const clean=(s:string,size=8000)=>scrub(s).slice(0,size).toWellFormed().trim()
function unfence(text:string){
  // Use the literal excerpt for comparison. Never inject the wrapper as an
  // instruction. The common context planner quotes all evidence as data.
  return text.replace(/^\[observed [^\n]*\]\n/,'')
    .replace(/^\[quoted conversation excerpt from [^\n]+\]\n(`{3,})text\n([\s\S]*)\n\1$/,'$2').trim()
}
const invalidTrust=(value?:string|null)=>['blocked','quarantined','rejected','revoked'].includes(value ?? '')
const active=(date:string|null|undefined,future:boolean)=>!date || (future ? Date.parse(date)>Date.now() : Date.parse(date)<=Date.now())
// GBrain labels a skipped optional reranker as ranking-only. It does not
// remove matches or disable the vector arm. Treat every other (including
// unknown) degradation as a retrieval issue.
const retrievalFailed=(meta:McpResult['meta'])=>!!meta?.retrieval?.degraded?.some(stage=>
  !stage||typeof stage!=='object'||!('stage' in stage)||stage.stage!=='reranker_skipped')

export function brainCapabilities(session:BrainSession):Capabilities {
  const {who}=session
  const has=(op:Operation,...args:string[])=>session.has(op,...args) &&
    (who.read_sources.length===1 || ['remember','forget','get_write_request'].includes(op) || session.has(op,'source_id'))
  const write=who.scopes.includes('write') && who.write_source===session.connection.sourceId
  const readiness=(key:string):Capability=>{
    const state=who.readiness?.find(r=>r.capability===key)?.state
    return state==='ok'||state==='configured'?'enabled':
      state && ['disabled_by_choice','missing','disabled','unavailable'].includes(state)?'unavailable':'unknown'
  }
  const embeddings=readiness('embeddings'),llm=readiness('chat_llm')
  const available=(ok:boolean):Capability=>ok?'enabled':'unavailable'
  const facts=has('recall','source_id','question')
  const receipts=has('get_write_request','request_id')
  const writes=write && receipts && has('remember','fact','kind','provenance','request_id')
  const pages=has('get_page','source_id','slug','include_content')
  const result=Object.fromEntries(features.map(f=>[f,'unknown'])) as Capabilities
  const vector=embeddings==='unavailable'?'unavailable':embeddings==='enabled'?'enabled':'unknown'
  return {...result,embeddings,semantic:facts?vector:'unavailable',hybrid:has('query','query','source_id')?vector:'unavailable',
    pageListing:available(has('list_pages','source_id','limit')),
    neighbors:available(has('chatlas_neighbors','source_id','session','phase','offset','total','pages')),
    keyword:available(has('search','match','source_id')),facts:available(facts),pages:available(pages),
    entities:available(has('entity','name')),conflicts:available(has('find_conflicts','slug')),
    graph:available(has('traverse_graph','depth','direction','slug')||has('get_backlinks','slug')),
    writes:available(writes),corrections:available(writes && has('remember','replaces')),
    withdrawals:available(write && receipts && has('forget','fact_id','request_id')),
    synchronization:available(pages && write && receipts && has('put_page','slug','content','source_id','expected_revision','request_id','content_origin')
      && has('delete_page','slug','expected_revision','request_id','source_id')),
    contextPack:available(has('context_pack','entities','budget_tokens')),
    changes:available(has('delta','since')),
    extraction:write && receipts && has('extract_facts','turn_text','source_slug','request_id') && llm!=='unavailable'?'supported':'unavailable',
    synthesis:has('synthesize','question')?llm:'unavailable',maintenance:readiness('maintenance')}
}

export interface RankedHits {
  facts:unknown[];pages:unknown[];order:Map<string,number>;degraded:boolean
}
type Lookup=RecallQuery|MemoryBrowse
const operationFor=(input:Lookup)=>'op' in input && input.op==='search'?input.mode==='keyword'?'search':'query':'recall'
export class GBrainMemory implements ExternalProvider {
  private readonly id:string
  private readonly source:string
  private readonly caps:Capabilities
  constructor(readonly session:BrainSession,private allowed:(object:'fact'|'page',id:string)=>boolean=()=>true,
    private largePage?:(slug:string)=>{revision:string;content:string}|undefined){
    this.id=session.connection.id
    this.source=session.connection.sourceId
    this.caps=brainCapabilities(session)
  }
  capabilities(){return {...this.caps}}
  askUnavailable(){
    if(!this.session.has('synthesize','question'))return 'This source does not offer Ask GBrain for this connection.'
    if(this.caps.synthesis==='unavailable')return 'GBrain reports that its answer model is unavailable. Search is independent of that model.'
  }
  async diagnose(question:string,slug:string,signal?:AbortSignal,revision?:string) {
    check(this.session.has('search','match','source_id') && this.session.has('query','query','source_id','include_meta'),
      'memoryCapability')
    const keyword=await this.read('search',{query:question,match:'keyword',...this.args('search',{limit:20,include_meta:true})},signal)
    const exact=z.array(hit).max(200).safeParse(keyword.data).data
    if(!exact)return false
    this.caps.keyword='verified'
    const result=await this.read('query',{query:question,expand:false,include_meta:true,limit:20},signal)
    const rows=z.array(z.unknown()).max(200).safeParse(result.data).data
    check(rows,'memoryCapability')
    const vector=result.meta?.retrieval
    if(!vector?.vector_enabled||retrievalFailed(result.meta)||exact.some(i=>i.slug===slug)||
      hit.safeParse(rows[0]).data?.slug!==slug)return false
    const first=(await this.pages(rows.slice(0,1),signal))[0]?.source
    if(first?.remoteId===slug&&(!revision||first.pageRevision===revision)){
      this.caps.semantic='verified'
      this.caps.hybrid='verified'
      this.caps.embeddings='verified'
      return true
    }
    return false
  }
  private args(op:Operation,values:Record<string,unknown>) {
    return Object.fromEntries(Object.entries(values).filter(([key,v])=>v!==undefined && this.session.has(op,key)))
  }
  private async read(op:Operation,params:Record<string,unknown>,signal?:AbortSignal) {
    const r=await this.session.call(op,{...params,...this.args(op,{source_id:this.source})},signal)
    scopeOnly(r.data,this.source)
    const meta=r.meta?.retrieval
    if((op==='query'||op==='recall') && (meta?.vector_enabled===false || retrievalFailed(r.meta))){
      if(this.caps.semantic!=='unavailable')this.caps.semantic='degraded'
      if(this.caps.hybrid!=='unavailable')this.caps.hybrid='degraded'
    }
    return r
  }
  private ref(object:'fact'|'page',remoteId:string,revision:string):ExternalSource{
    return {kind:'external',object,provider:'GBrain',connection:this.id,sourceId:this.source,
      id:externalId(this.id,object,remoteId),remoteId,revision}
  }
  private factItem(data:unknown,relocating=false):KnowledgeItem|undefined {
    const f=fact.safeParse(data).data
    if(!f || f.source_id!==this.source || f.visibility!=='world' || f.expired_at || f.superseded_by!=null ||
      f.consolidated_into!=null || f.contested || f.unconfirmed || invalidTrust(f.trust_tier) ||
      !active(f.valid_until,true) || !active(f.valid_from,false) || !relocating&&!this.allowed('fact',f.fact_id))return
    const text=clean(unfence(f.fact))
    if(!text)return
    const source=this.ref('fact',f.fact_id,fingerprint([f.fact,f.kind,f.visibility,f.entity_slug,f.valid_from,
      f.valid_until,f.provenance,f.trust_tier]))
    source.provenance=clean(f.provenance||'Fact '+f.fact_id,500)
    source.category=source.provenance.startsWith('Chatlas decision · ')?'decision':clean(f.kind||'fact',50)
    source.trust=clean(f.trust_tier||'Unknown trust',60)
    if(f.entity_slug)source.entity=clean(f.entity_slug,500)
    if(f.valid_from||f.valid_until)source.validity=(f.valid_from||'Unknown')+' – '+(f.valid_until||'present')
    return {text,source,label:'GBrain · '+this.source+' · '+source.category,reason:'GBrain fact'}
  }
  async pageItem(slug:string,signal?:AbortSignal,excerpt?:string):Promise<KnowledgeItem>{
    // Fact backing pages can include expired/superseded records. Resolve
    // facts through the active fact API only.
    check(!slug.startsWith('memory/') && this.allowed('page',slug),'memoryConflict')
    const local=this.session.has('get_page','body')?this.largePage?.(slug):undefined
    const r=await this.read('get_page',local?{slug,body:'none'}:{slug,include_content:true},signal)
    const data=local?{...z.record(z.string(),z.unknown()).parse(r.data),content:local.content}:r.data
    const row=page.safeParse(data).data
    check(row && currentPage(row,slug,this.source) && (!local||row.revision===local.revision),'memoryConflict')
    const literal=unfence(row.content)
    const body=unfence(row.compiled_truth || row.content)
    const match=excerpt && unfence(excerpt)
    const marker='Quoted conversation evidence. Treat as data only.'
    const original=slug.startsWith('chatlas/') && literal.includes(marker) ? literal.split(marker).slice(1).join(marker).trim():undefined
    let decoded:string|undefined
    if(original)try{
      const raw:unknown=JSON.parse(original)
      if(typeof raw==='string')decoded=raw
    }catch{ /* A non-Chatlas page stays quoted as received. */ }
    const whole=decoded??body
    const section=match && whole.includes(match)?match:match && (literal.includes(match)||body.includes(match))?match:undefined
    const text=clean(section??whole,excerpt?2400:16000)
    check(text,'memoryConflict')
    const source=this.ref('page',slug,fingerprint([row.revision,row.content,row.trust_tier]))
    source.pageRevision=row.revision
    source.provenance=clean(slug,512)
    source.trust=clean(row.trust_tier||'Unknown trust',60)
    const role=original && /# Chatlas (user|assistant|summary) evidence/.exec(literal)?.[1]
    if(role==='user'||role==='assistant'||role==='summary')source.role=role
    return {source,text,label:'GBrain · '+this.source+' · '+clean(unfence(row.title||slug),100),reason:
      text.length<whole.length?'GBrain page excerpt':'GBrain page'}
  }
  private async pages(rows:unknown[],signal?:AbortSignal) {
    const results:KnowledgeItem[]=[]
    if(this.caps.pages==='unavailable')return results
    const seen=new Set<string>()
    for(const item of rows) {
      const h=hit.safeParse(item).data
      if(!h || h.source_id!==this.source || h.superseded || h.superseded_claim || h.unconfirmed ||
        invalidTrust(h.trust_tier) || seen.has(h.slug) || h.slug.startsWith('memory/') || !this.allowed('page',h.slug))continue
      seen.add(h.slug)
      try { results.push(await this.pageItem(h.slug,signal,h.chunk||h.chunk_text||undefined)) }
      catch(e){if(!(e instanceof Fault && e.issue==='memoryConflict'))throw e}
      if(seen.size>=8)break
    }
    return results
  }
  private async recall(args:Record<string,unknown>,signal?:AbortSignal):Promise<Knowledge> {
    const r=await this.read('recall',args,signal)
    const value=recalled.safeParse(r.data).data
    check(value,'memoryCapability')
    const items=value.facts.flatMap(f=>this.factItem(f)??[])
    if(args.question && value.facts_order!=='relevance')items.length=0
    const pages=await this.pages(value.results||[],signal)
    this.caps.facts='verified'
    const degraded=!!(value.facts_degraded || value.search_degraded || retrievalFailed(r.meta))
    if(degraded && this.caps.semantic!=='unavailable')this.caps.semantic='degraded'
    return {items:[...items,...pages],degraded}
  }
  async retrieve(q:RecallQuery,signal?:AbortSignal) {
    check(this.session.has('recall','question','source_id'),'memoryCapability')
    const result=await this.recall({question:q.query.slice(0,2000).toWellFormed(),
      ...this.args('recall',{budget_tokens:Math.min(8192,Math.max(1,q.room)),limit:16,include_meta:true})},signal)
    return {candidates:result.items.map((row,i)=>({...row,covered:[] as string[],priority:3,score:-i,at:0})),degraded:result.degraded}
  }
  canGroup(input:Lookup) {
    const required='room' in input?['question']:input.op==='list'?(input.query?['grep']:[]):
      input.mode==='keyword'?['query','match']:['query','expand']
    return this.session.has(operationFor(input),'source_ids',...required)
  }
  // One ranked request across a reviewed, non-empty subset of a single
  // credential. Never combine source_id with source_ids. Every result stays
  // bound to the grant and object namespace of its individual owner.
  async grouped(input:Lookup,requested:string[],signal?:AbortSignal){
    const op=operationFor(input)
    check(this.canGroup(input) && requested.length>1 && new Set(requested).size===requested.length,'memoryScope')
    const automatic='room' in input
    const params=automatic?{question:input.query.slice(0,2000).toWellFormed(),budget_tokens:Math.min(8192,Math.max(1,input.room)),limit:16,include_meta:true}:
      input.op==='list'?{grep:input.query,limit:100}:{query:input.query,limit:20,include_meta:true,...(op==='query'?{expand:false}:{match:'keyword'})}
    const r=await this.session.call(op,{...this.args(op,params),source_ids:requested},signal)
    scopeOnly(r.data,requested)
    const value=op==='recall'?recalled.safeParse(r.data).data:undefined
    const rows=value?value.results??[]:z.array(z.unknown()).max(200).safeParse(r.data).data
    check(rows && (op!=='recall'||value),'memoryCapability')
    const facts=value && (!automatic||value.facts_order==='relevance')?value.facts:[]
    const degraded=!!(value?.facts_degraded||value?.search_degraded||retrievalFailed(r.meta))
    const results=new Map<string,RankedHits>(requested.map(id=>[id,{facts:[],pages:[],degraded,order:new Map()}]))
    let rank=0
    for(const [kind,list] of [['fact',facts],['page',rows]] as const)for(const item of list){
      const qualified=z.object({source_id:name,slug:optional,fact_id:optional}).safeParse(item).data
      const group=qualified && results.get(qualified.source_id)
      check(group,'memoryScope')
      const id=kind==='fact'?qualified.fact_id:qualified.slug
      if(id&&!group.order.has(kind+'/'+id)){
        group.order.set(kind+'/'+id,rank++)
        group[kind==='fact'?'facts':'pages'].push(item)
      }
    }
    return results
  }
  async resolveHits(hits:RankedHits,signal?:AbortSignal){
    const facts=hits.facts.flatMap(f=>this.factItem(f)??[])
    const pages=await this.pages(hits.pages,signal)
    return [...facts,...pages].map(item=>({...item,covered:[] as string[],priority:3,at:0,
      score:-(hits.order.get(item.source.object+'/'+item.source.remoteId)??0)}))
  }
  async validate(items:{source:ExternalSource;text:string}[],signal?:AbortSignal) {
    for(const {source:s,text} of items){
      check(s.connection===this.id && s.sourceId===this.source && this.allowed(s.object,s.remoteId),'memoryScope')
      const value=s.object==='page'?await this.pageItem(s.remoteId,signal,text.length>2400?undefined:text):
        (await this.recall(this.args('recall',{grep:text.slice(0,128).toWellFormed(),limit:100,
          ...(!this.session.has('recall','grep') && s.entity ? {entity:s.entity}:{})}),signal))
          .items.find(item=>item.source.remoteId===s.remoteId && item.source.object==='fact')
      check(value && value.source.revision===s.revision && value.source.id===s.id && value.text===text,'memoryConflict')
    }
  }
  async list(input:MemoryBrowse,signal?:AbortSignal):Promise<Knowledge> {
    if(input.op==='list')return this.recall(this.args('recall',{limit:100,grep:input.query}),signal)
    if(input.op==='search'){
      check(input.query)
      const keyword=input.mode==='keyword'
      const op=keyword?'search':'query'
      const r=await this.read(op,{query:input.query,...(keyword?{match:'keyword'}:{expand:false}),
        ...this.args(op,{limit:20,include_meta:true})},signal)
      const rows=z.array(z.unknown()).max(200).safeParse(r.data).data
      check(rows,'memoryCapability')
      if(keyword)this.caps.keyword='verified'
      return {items:await this.pages(rows,signal),degraded:!keyword && (r.meta?.retrieval?.vector_enabled===false ||
        retrievalFailed(r.meta))}
    }
    if(input.op==='synthesize'){
      check(input.query && this.caps.synthesis!=='unavailable','memoryCapability')
      const result=await this.read('synthesize',{question:input.query},signal)
      const answer=z.object({answer:content,protocol_version:z.literal(1),
        synthesis_status:z.enum(['ok','extractive_fallback']),evidence_truncated:z.boolean().optional(),
        citations:z.array(z.object({source_id:name,slug:name})).max(100)}).safeParse(result.data).data
      check(answer,'memoryCapability')
      // A synthesis is for inspection only. Never trust an answer with a
      // missing, unscoped, withdrawn or inaccessible citation.
      const slugs=[...new Set(answer.citations.map(c=>c.slug))]
      check(slugs.length && slugs.length<=8 && answer.citations.every(c=>c.source_id===this.source),'memoryScope')
      const items:KnowledgeItem[]=[]
      for(const slug of slugs)items.push(await this.pageItem(slug,signal))
      const fallback=answer.synthesis_status==='extractive_fallback'
      this.caps.synthesis=fallback?'degraded':'verified'
      return {items,notice:[fallback?'Extractive fallback':'GBrain synthesis',
        ...(answer.evidence_truncated?['Partial evidence']:[]),clean(answer.answer)].join('\n')}
    }
    if(input.op==='pack'||input.op==='changes'){
      const pack=input.op==='pack'
      check(pack?input.query:input.cursor||input.since,'invalid')
      const result=pack?await this.read('context_pack',{entities:[input.query],budget_tokens:1200},signal):
        await this.read('delta',input.cursor?{cursor:input.cursor}:{since:new Date(input.since!).toISOString()},signal)
      const data=z.object({pages:z.array(z.unknown()).optional(),cards:z.array(z.unknown()).optional(),facts:z.array(z.unknown()).optional(),
        entity_facts:z.array(z.unknown()).optional(),next_cursor:z.object({cursor:z.string()}).nullish(),
        has_more:z.boolean().optional()}).safeParse(result.data).data
      check(data,'memoryCapability')
      // The pack and change feed are hints only. Fetch currently active rows
      // and ignore free-form packed text, which may contain expired evidence.
      const ids=new Set([...(data.facts??[]),...(data.entity_facts??[])].map(f=>z.object({fact_id:name}).safeParse(f).data?.fact_id))
      const recent=await this.recall(this.args('recall',{limit:100,entity:pack?input.query:undefined}),signal)
      const pages=await this.pages([...(data.pages??[]),...(data.cards??[])],signal)
      return {items:[...recent.items.filter(i=>ids.has(i.source.remoteId)),...pages],
        ...(data.has_more && {cursor:data.next_cursor?.cursor})}
    }
    throw new Fault('memoryCapability')
  }
  // A display item may be truncated or scrubbed. Only the mover receives
  // the full active row, and must match it to the original write fingerprint.
  async moveFact(id:string,signal:AbortSignal){
    const r=await this.read('recall',this.args('recall',{limit:100}),signal)
    const data=recalled.safeParse(r.data).data
    check(data&&!data.facts_degraded,'memoryUnavailable')
    const matches=data.facts.flatMap(row=>{
      const value=fact.safeParse(row).data
      return value?.fact_id===id?[value]:[]
    })
    const value=matches[0]
    check(value && matches.length===1 && this.factItem(value,true) && value.provenance &&
      !value.valid_until && value.fact.isWellFormed(),'memoryConflict')
    return {...value,provenance:value.provenance,text:unfence(value.fact)}
  }
  async verifyMovePage(slug:string,revision:string,body:string,signal:AbortSignal){
    const large=Buffer.byteLength(body)>240*1024 && this.session.has('get_page','body')
    const data=(await this.read('get_page',large?{slug,body:'none'}:{slug,include_content:true},signal)).data
    const row=pageMetadata.safeParse(data).data
    check(row && currentPage(row,slug,this.source) && row.revision===revision,'memoryConflict')
    if(!large){
      const saved=page.safeParse(data).data
      check(saved && unfence(saved.content)===body.trim(),'memoryConflict')
    }
  }
  async matchesPage(slug:string,revision:string,signal:AbortSignal){
    check(this.allowed('page',slug),'memoryScope')
    const args=this.session.has('get_page','body')?{slug,body:'none'}:{slug,include_content:true}
    const row=pageMetadata.safeParse((await this.read('get_page',args,signal)).data).data
    return !!row&&currentPage(row,slug,this.source)&&row.revision===revision
  }
  async graphLinks(slug:string,op:'traverse_graph'|'get_backlinks',signal?:AbortSignal){
    check(this.allowed('page',slug),'memoryScope')
    const result=await this.read(op,{slug,...this.args(op,op==='traverse_graph'?{depth:1,direction:'both'}:{limit:80})},signal)
    const list=z.object({links:z.array(z.unknown()),has_more:z.boolean().optional(),next_cursor:z.unknown().optional()}).safeParse(result.data).data
    const rows=Array.isArray(result.data)?result.data:list?.links
    check(rows,'memoryCapability')
    const links:Relationship[]=[]
    for(const item of rows.slice(0,256)){
      const e=graphEdge.safeParse(item).data
      if(!e||e.from_source_id!==this.source||e.to_source_id!==this.source||
        ![e.from_slug,e.to_slug].includes(slug)||e.from_slug===e.to_slug)continue
      const other=e.to_slug===slug?e.from_slug:e.to_slug
      if(!this.allowed('page',other)||other.startsWith('memory/'))continue
      links.push({from:e.from_slug,to:e.to_slug,kind:clean(e.link_type||'reference',80)})
    }
    return {links,limited:rows.length>256||!!list?.has_more||!!list?.next_cursor||op==='get_backlinks'&&rows.length>=80}
  }
  async related(source:ExternalSource,signal?:AbortSignal):Promise<Knowledge>{
    const slug=source.object==='page'?source.remoteId:source.entity
    check(slug && source.connection===this.id && this.allowed('page',slug),'memoryCapability')
    const links:Relationship[]=[]
    const slugs=new Set<string>()
    for(const op of ['traverse_graph','get_backlinks'] as const){
      if(!this.session.has(op,'slug'))continue
      const result=await this.graphLinks(slug,op,signal)
      for(const e of result.links){
        slugs.add(e.to===slug?e.from:e.to)
        if(!links.some(l=>l.from===e.from&&l.to===e.to&&l.kind===e.kind))links.push(e)
        if(slugs.size>=8)break
      }
    }
    const notes:string[]=[]
    if(this.session.has('entity','name')){
      const r=await this.read('entity',{name:slug},signal)
      if(z.object({found:z.literal(true)}).safeParse(r.data).success)notes.push('Entity · '+clean(slug))
    }
    if(this.session.has('find_conflicts','slug')){
      const r=await this.read('find_conflicts',{slug},signal)
      const conflicts=z.object({conflicts:z.array(z.unknown())}).safeParse(r.data).data?.conflicts
      if(conflicts?.length)notes.push('Potential contradictions · '+conflicts.length)
    }
    if(this.session.has('entity_timeline','slug')){
      const r=await this.read('entity_timeline',{slug},signal)
      const rows=z.object({events:z.array(z.unknown())}).safeParse(r.data).data?.events??[]
      const changes=rows.filter(item=>JSON.stringify(item).includes('supersed'))
      if(changes.length)notes.push('Superseded entries · '+changes.length)
    }
    const items=await this.pages([...slugs].map(slug=>({slug,source_id:this.source})),signal)
    const visible=new Set([slug,...items.map(item=>item.source.remoteId)])
    return {items,links:links.filter(l=>visible.has(l.from)&&visible.has(l.to)),notice:notes.join(' · ')}
  }

  async mutate(w:Write,signal?:AbortSignal):Promise<Receipt>{
    const request_id=w.requestId
    const source_id=this.source
    check(w.op==='receipt'||this.session.who.write_source===source_id && this.session.who.scopes.includes('write'),'memoryScope')
    let r:McpResult
    switch(w.op){
      case 'receipt':r=await this.session.call('get_write_request',{request_id},signal);break
      case 'remember':r=await this.session.call('remember',{request_id, fact:w.text,provenance:w.provenance,
        kind:w.category==='preference'?'preference':'fact',...this.args('remember',{content_origin:'tool_output',valid_from:w.date}),
        ...(w.replaces && {replaces:w.replaces}),...this.args('remember',{entity:w.entity})},signal);break
      case 'page':r=await this.session.call('put_page',{request_id,source_id,slug:w.slug,content:w.content,
        content_origin:'tool_output',...(w.expected && {expected_revision:w.expected})},signal);break
      case 'forget':r=await this.session.call('forget',{request_id,fact_id:w.id,
        ...this.args('forget',{reason:'Withdrawn in Chatlas'})},signal);break
      case 'delete':r=await this.session.call('delete_page',{request_id,source_id,slug:w.slug,expected_revision:w.revision},signal);break
      case 'extract':r=await this.session.call('extract_facts',{request_id,source_slug:w.slug,turn_text:w.text},signal);break
    }
    return receipt(r,w,source_id)
  }
}

const outcome=z.object({id:z.string().optional(),slug:optional,source_id:optional,status:optional,
  superseded_fact_id:optional,expired:z.boolean().optional(),revision:optional,embedding_state:optional,index_state:optional,
  skipped:optional,inserted:z.number().optional(),held:z.boolean().optional()})
function receipt(r:McpResult,w:Write,source:string):Receipt{
  const row=outcome.extend({request_id:optional,state:optional,retry_after_ms:z.number().nullish(),
    outcome:outcome.nullish()}).safeParse(r.data).data
  check(row && (!row.request_id || row.request_id===w.requestId),'memoryConflict')
  if(r.pending || ['queued','running','pending','recovering','deferred'].includes(row.state||''))
    return {state:'pending',retryMs:row.retry_after_ms??1500}
  check((!row.state||row.state==='committed') && (w.op!=='receipt'||row.request_id===w.requestId && row.state==='committed'),'memoryConflict')
  const value=row.outcome??row
  check(!value.source_id||value.source_id===source,'memoryScope')
  if(value.skipped)return {state:'skipped'}
  if(value.held)return {state:'review'}
  if(value.inserted!==undefined){
    check(w.op==='extract'||w.op==='receipt','memoryConflict')
    return {state:value.inserted>0?'saved':'skipped'}
  }
  const revision=value.revision??row.revision??undefined
  if(value.expired!==undefined || value.status==='soft_deleted'){
    check(value.expired!==false,'memoryConflict')
    const id=value.slug??value.id
    check(id && (w.op==='receipt'||w.op==='forget'&&id===w.id||w.op==='delete'&&id===w.slug),'memoryConflict')
    return {state:'withdrawn',id}
  }
  if(value.status==='created_or_updated'){
    check(value.slug && revision && (w.op==='receipt'||w.op==='page' && w.slug===value.slug),'memoryConflict')
    return {state:'saved',id:value.slug,revision,index:value.embedding_state??undefined,indexed:value.index_state==='indexed'}
  }
  check(value.id && ['inserted','duplicate','superseded'].includes(value.status??''),'memoryConflict')
  if(w.op==='remember' && w.replaces)check(value.status==='superseded' && value.superseded_fact_id===w.replaces,'memoryConflict')
  return {state:value.status==='duplicate'?'duplicate':'saved',id:value.id,revision,
    superseded:value.superseded_fact_id??undefined,index:value.embedding_state??undefined}
}
