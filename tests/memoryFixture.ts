// A scripted MCP peer for deterministic failure tests. It has no search or
// embedding engine. Real GBrain checks live in gbrainLive.ts.
import type { TestContext } from 'node:test'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import type { ConnectionInput } from '../src/core/memory'
import { inherited } from '../src/core/memory'
import type { MemoryService } from '../src/main/memory/service'

const definitions:Record<string,string[]>={
  whoami:[],sources_list:[],recall:['question','grep','entity','source_id','source_ids','limit','budget_tokens','include_meta'],
  remember:['fact','replaces','kind','provenance','valid_from','entity','content_origin','request_id'],
  forget:['fact_id','reason','request_id'],search:['query','match','limit','source_id','source_ids','include_meta'],
  query:['query','source_id','source_ids','include_meta','limit','expand'],get_page:['slug','include_content','source_id','body'],
  put_page:['slug','content','content_origin','source_id','expected_revision','request_id'],
  delete_page:['slug','source_id','expected_revision','request_id'],get_write_request:['request_id'],
  traverse_graph:['slug','source_id','depth','direction'],get_backlinks:['slug','source_id','limit'],list_link_sources:[],
  entity:['name','source_id'],find_conflicts:['slug','source_id'],entity_timeline:['slug','source_id'],
  delta:['cursor','since','source_id'],context_pack:['entities','budget_tokens','source_id'],
  synthesize:['question'],extract_facts:['source_slug','turn_text','request_id']
}

export async function simulatedMemory(t:TestContext,sourceId='orchard'){
  const secret='synthetic-'+randomUUID()
  const tools=Object.entries(definitions).map(([name,keys])=>({name,inputSchema:{type:'object',
    properties:Object.fromEntries(keys.map(k=>[k,{type:'string'}]))}}))
  const who={transport:'legacy',token_name:'fixture',client_id:undefined as string|undefined,source_id:sourceId,scopes:['read','write'],
    read_sources:[sourceId],read_shared:false,write_source:sourceId,grant_revision:1,
    readiness:[{capability:'embeddings',state:'disabled_by_choice'}]}
  const facts=new Map<string,{fact:string;provenance?:string;kind?:string;visibility?:string;valid_from?:string;valid_until?:string;superseded_by?:string;
    source_id?:string;unconfirmed?:boolean;contested?:boolean;expired_at?:string}>()
  const pages=new Map<string,{content:string;revision:string}>()
  const receipts=new Map<string,Record<string,unknown>>()
  const calls:{name:string;args:Record<string,string>}[]=[]
  const peers=new Map<string,{secret:string;who:typeof who;pages:typeof pages}>()
  const oauth=new Map<string,string>()
  function oauthPeer(source:string){
    const row=peer(source),client_id='client-'+randomUUID(),client_secret='secret-'+randomUUID()
    row.who.client_id=client_id
    row.who.transport='oauth'
    oauth.set('Basic '+Buffer.from(client_id+':'+client_secret).toString('base64'),row.secret)
    return {credential:{type:'oauth',client_id,client_secret},pages:row.pages}
  }
  function peer(source:string){
    const key='synthetic-'+randomUUID()
    const record={secret:key,who:{...who,source_id:source,token_name:source,write_source:source,read_sources:[source]},
      pages:new Map<string,{content:string;revision:string}>()}
    peers.set(source,record)
    return record
  }
  const manifests=new Map<string,{slug:string;revision:string}[]>()
  const state={offline:false,federated:false,omit:'',malformed:'',delay:undefined as undefined|Promise<void>,
    filtered:false,neighbors:false,embedded:Infinity,degraded:[] as unknown[],
    drop:'',beforeWrite:false,requests:0,wrongAuth:0,hidden:false,foreignEdge:false,redirect:false,delayOp:'recall',
    embedding:'queued',index:undefined as string|undefined,semanticPage:''}
  const server=createServer(async(req,res)=>{
    state.requests++
    if(state.offline){res.writeHead(503).end();return}
    if(state.redirect){res.writeHead(307,{location:'/other'}).end();return}
    if(oauth.size){
      const origin=new URL(endpoint).origin
      const reply=(data:unknown)=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(data))
      if(req.url?.startsWith('/.well-known/oauth-protected-resource'))return reply({resource:endpoint,authorization_servers:[origin]})
      if(req.url?.startsWith('/.well-known/oauth-authorization-server'))return reply({issuer:origin,
        authorization_endpoint:origin+'/authorize',token_endpoint:origin+'/token',token_endpoint_auth_methods_supported:['client_secret_basic'],
        response_types_supported:['code'],grant_types_supported:['client_credentials']})
      if(req.method==='POST'&&req.url==='/token'){
        let form=''
        for await(const chunk of req)form+=chunk
        const token=oauth.get(req.headers.authorization||'')
        if(!token||new URLSearchParams(form).get('grant_type')!=='client_credentials')return res.writeHead(401).end()
        return reply({token_type:'Bearer',access_token:token,expires_in:300})
      }
      if(!req.headers.authorization)return res.writeHead(401,{'www-authenticate':'Bearer resource_metadata="'+origin+'/.well-known/oauth-protected-resource/mcp"'}).end()
    }
    if(req.method!=='POST'){res.writeHead(405).end();return}
    const authorized=[...peers.values()].find(c=>req.headers.authorization==='Bearer '+c.secret)
    if(!authorized && req.headers.authorization!=='Bearer '+secret){state.wrongAuth++;res.writeHead(401).end();return}
    let body=''
    for await(const chunk of req)body+=chunk
    const {id,method,params}=JSON.parse(body)
    function send(result:unknown){
      if(res.destroyed)return
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({id,jsonrpc:'2.0',result}))
    }
    if(method==='initialize')return send({protocolVersion:params.protocolVersion,capabilities:{tools:{}},
      serverInfo:{name:'gbrain',version:'fixture'}})
    if(!id&&id!==0){res.writeHead(202).end();return}
    if(method==='tools/list')return send({tools:state.hidden?[{name:'request_tools',inputSchema:{type:'object',properties:{tools:{}}}}]:
      [...tools.filter(t=>t.name!==state.omit),...(state.neighbors?[{name:'chatlas_neighbors',inputSchema:{type:'object',
        properties:{source_id:{},session:{},phase:{},offset:{},total:{},pages:{}}}}]:[])]})
    const name=String(params.name),a=params.arguments
    calls.push({name,args:a})
    if(state.delay && name===state.delayOp)await state.delay
    function result(data:unknown,isError=false){
      send({content:[{type:'text',text:JSON.stringify(data)}],isError})
    }
    if(state.malformed===name)return result({unexpected:true})
    if(name==='request_tools')return result({tools:tools.filter(t=>a.tools.includes(t.name))})
    const identity=authorized?.who??who
    if(name==='whoami')return result(identity)
    if(name==='sources_list')return result({sources:identity.read_sources.map(id=>({id,federated:state.federated}))})
    const requested:string[]=a.source_ids??[a.source_id??identity.source_id]
    if(!requested.length||requested.some(id=>!identity.read_sources.includes(id)))return result({code:'scope_denied'},true)
    if(name==='chatlas_neighbors'&&state.neighbors){
      const manifest=manifests.get(a.session)??[]
      if(a.phase==='stage'){manifest.push(...a.pages);manifests.set(a.session,manifest)}
      const rows=manifest.slice(a.offset,a.offset+a.pages.length).map((ref,i)=>{
        const index=a.offset+i,embedded=index<state.embedded
        // Deterministic display data only. Actual cosine and permission
        // checks run separately in the isolated GBrain server suite.
        const neighbors=a.phase==='rank'&&embedded?[1,2,4,6,10,14].flatMap((delta,k)=>{
          const n=index+delta,candidate=manifest[n]
          return candidate&&n<state.embedded&&Math.floor(n/40)===Math.floor(index/40)?[{...candidate,score:.96-.05*k}]:[]
        }):[]
        return {...ref,embedded,neighbors}
      })
      const {source_id,session,phase,offset,total}=a
      return result({protocol_version:1,source_id,session,phase,offset,total,index:'simulated',rows})
    }
    const pageHits=()=>requested.flatMap(id=>[...(peers.get(id)?.pages??pages)]
      .filter(([,page])=>!state.filtered||!a.query||page.content.toLowerCase().includes(a.query.toLowerCase())).map(([slug,{content}])=>{
      const term=a.question??a.query
      const at=term?content.indexOf(term):-1
      return {source_id:id,slug,...(at>=0&&content.length>2400&&{chunk:content.slice(Math.max(0,at-70),at+100)})}
    }))
    if(name==='recall')return result({protocol_version:1,facts_order:'relevance',
      facts:[...facts].map(([fact_id,values])=>({fact_id,source_id:sourceId,visibility:'world',...values})),
      results:a.question?pageHits():[]})
    const visible=authorized?.pages??pages
    if(name==='get_page')return visible.has(a.slug)?result({slug:a.slug,source_id:identity.source_id,...visible.get(a.slug),
      ...(a.body==='none'&&{content:undefined})}):
      result({code:'not_found'},true)
    if(state.semanticPage&&name==='search')return result([])
    if(state.semanticPage&&name==='query'){
      const hits=pageHits().filter(hit=>hit.slug===state.semanticPage)
      return send({content:[{type:'text',text:JSON.stringify(hits)}],_meta:{retrieval:{vector_enabled:true,degraded:state.degraded}}})
    }
    if(name==='search'||name==='query')return result(pageHits())
    if(name==='list_link_sources')return result(pages.size<2?[]:[{link_source:'manual',count:pages.size}])
    if(name==='get_backlinks'||name==='traverse_graph')return result([...pages.keys()].filter(s=>s!==a.slug)
      .map(slug=>({from_source_id:sourceId,to_source_id:state.foreignEdge?'other':sourceId,from_slug:a.slug,to_slug:slug,link_type:'mentions'})))
    if(name==='entity')return result({found:true})
    if(name==='find_conflicts')return result({conflicts:[{}]})
    if(name==='entity_timeline')return result({events:[{type:'superseded'}]})
    if(name==='synthesize')return result({answer:'Simulated answer',protocol_version:1,synthesis_status:'ok',
      citations:[...pages.keys()].map(slug=>({slug,source_id:state.foreignEdge?'outside':sourceId}))})
    if(name==='extract_facts')return result({inserted:0,skipped:'extraction_disabled'})
    if(name==='get_write_request'){
      const outcome=receipts.get(a.request_id)
      if(!outcome)return result({code:'not_found'},true)
      return result({state:'committed',request_id:a.request_id,outcome})
    }
    if(state.beforeWrite){state.beforeWrite=false;res.destroy();return}
    if(receipts.has(a.request_id))return result(receipts.get(a.request_id))
    let outcome:Record<string,unknown>
    if(name==='remember'){
      const key=randomUUID()
      if(a.replaces)facts.delete(a.replaces)
      facts.set(key,{fact:a.fact,kind:a.kind,provenance:a.provenance})
      outcome={id:key,status:a.replaces?'superseded':'inserted',superseded_fact_id:a.replaces}
    }else if(name==='forget')outcome={id:a.fact_id,expired:facts.delete(a.fact_id)}
    else if(name==='put_page'){
      if(visible.get(a.slug)?.revision!==a.expected_revision)return result({code:'revision_conflict'},true)
      const revision=randomUUID()
      visible.set(a.slug,{content:a.content,revision})
      outcome={slug:a.slug,revision,status:'created_or_updated',embedding_state:state.embedding,index_state:state.index}
    }else if(name==='delete_page'){
      if(visible.get(a.slug)?.revision!==a.expected_revision)return result({code:'revision_conflict'},true)
      visible.delete(a.slug)
      outcome={slug:a.slug,status:'soft_deleted'}
    }else return result({code:'tool_not_found'},true)
    receipts.set(a.request_id,outcome)
    if(state.drop===name){state.drop='';res.destroy();return}
    result(outcome)
  })
  await new Promise<void>((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
  t.after(()=>{server.close();server.closeAllConnections()})
  const address=server.address()
  if(!address||typeof address==='string')throw Error('Expected a loopback port')
  const endpoint='http://127.0.0.1:'+address.port+'/mcp'
  const connection=(owner:string):ConnectionInput=>({name:'Test '+sourceId,endpoint,sourceId,owner,auth:'bearer',clientId:''})
  async function connect(service:MemoryService,owner:string){
    const saved=await service.admin({op:'connect',connection:connection(owner),secret,confirmed:true})
    return saved.connections.find(c=>c.endpoint===endpoint)!.id
  }
  async function enable(service:MemoryService,project:string,capture=false){
    const id=await connect(service,project)
    await service.admin({op:'bind',project,binding:{...inherited,connection:id,provider:'gbrain',capture},confirmed:true})
    return id
  }
  return {secret,endpoint,who,facts,pages,receipts,calls,state,connection,connect,enable,peer,oauthPeer}
}
