import type { Connections } from '../core/connections'
import type { Method,Requests } from '../core/contracts'
import { check } from '../core/errors'
import { Replay } from '../core/replay'
import { Synthesis } from '../core/synthesis'
import type { Turns } from '../core/turns'
import type { DebateCoordinator } from './debate'
import { validate } from './ipc/validate'
import { Participants,Comparisons } from './participants'
import type { SQLiteStore } from './storage'
import { ownership } from './storage/policy'
import type { ToolGateway } from './tools/gateway'

export const editorMethods=[
  'planRefresh', 'runRefresh', 'cancelRefresh', 'recoverRefresh', 'transfer',
  'library', 'memoryMap', 'search', 'projectChat', 'estimateRecall', 'activityGraph',
  'definitions', 'definition', 'revise', 'groupReview', 'agentCard',
  'planComparison', 'compare', 'stopComparison', 'resolveIdentity', 'reviewDebate',
  'launchDebate', 'declineDebate', 'debates', 'debate', 'controlDebate',
  'debateExcerpt', 'saveDebateExcerpt', 'synthesis', 'generateCard', 'saveCard',
  'cancelCard', 'cardProgress', 'graph', 'revision', 'sent',
  'organizer', 'list', 'create', 'open', 'select',
  'saveView', 'profiles', 'models', 'budget', 'preview', 'savedSummaries',
  'generateSummaries', 'reviewRegeneration', 'reviseSummaries', 'decline', 'start', 'cancel',
  'recover',
] as const satisfies readonly Method[]

export type Handler<K extends Method>=(input:Requests[K]['input'])=>Requests[K]['output']|Promise<Requests[K]['output']>
export class Operations {
  private readonly handlers=new Map<Method,(input:unknown)=>unknown>()
  constructor(private readonly gateway:ToolGateway,private readonly turns:Turns) {}
  handle=<K extends Method>(method:K,handler:Handler<K>)=>{
    check(!this.handlers.has(method))
    this.handlers.set(method,handler as (input:unknown)=>unknown)
  }
  keys() { return this.handlers.keys() }
  async call(method:Method,input:unknown) {
    const handler=this.handlers.get(method)
    check(handler,'restricted')
    validate(method,input)
    const value=await handler(input)
    if (['project','memory','memoryAction','memoryCredential','removeChat','emptyTrash','graph','organize','saveCard','readDocument'].includes(method) ||
      method==='memoryAdmin' && ['defaults','bind','link','withdraw','lock','unlock','provision'].includes((input as Requests['memoryAdmin']['input']).op)) {
      this.gateway.revalidate()
      this.turns.revalidateSources()
    }
    return value
  }
}

// Reviews and cancellation live with the authenticated editor. Only the
// dispatcher, policy, storage, and debate scheduler are workspace-wide.
export function editorOperations(store:SQLiteStore,connections:Connections,turns:Turns,gateway:ToolGateway,debates:DebateCoordinator,authorize?:(run:string)=>void) {
  const registry=new Operations(gateway,turns)
  const handle=registry.handle
  const participants=new Participants(store,connections,gateway)
  const replay=new Replay(store,connections,turns)
  const comparisons=new Comparisons(participants,turns)
  const synthesis=new Synthesis(store.graph,connections)
  handle('planRefresh', input => replay.plan(input))
  handle('runRefresh', ({ stamp,confirmed }) => replay.run(stamp,confirmed))
  handle('cancelRefresh', id => replay.cancel(id))
  handle('recoverRefresh', id => replay.recover(id))
  handle('transfer', input => store.graph.transfer(input,id=>store.activate(id)))
  handle('library', id => ({...store.library.info(id,!!authorize),activeMemory:store.activeMemory(id)}))
  handle('memoryMap', id => store.memoryMap(id))
  handle('search', input => store.library.search(input,undefined,!!authorize))
  handle('projectChat', id => store.create(id))
  handle('estimateRecall', input => store.estimateRecall(input))
  handle('activityGraph', chat => store.graphState(chat))
  handle('definitions', input=>store.definitions.list(input))
  handle('definition', input=>store.definitions.read(input))
  handle('revise', input=>store.definitions.change(input))
  handle('groupReview', input=>participants.review(input))
  handle('agentCard', input=>participants.card(input))
  handle('planComparison', input=>comparisons.preview(input))
  handle('compare', ({ stamp,confirmed })=>comparisons.run(stamp,confirmed))
  handle('stopComparison', ({ stamp,index })=>comparisons.cancel(stamp,index))
  handle('resolveIdentity', input=>{
    const request=participants.resolve({ ...input,text:'',action:'continue',targetId:null },input.agent)
    return store.identity(request)!
  })
  handle('reviewDebate', input=>{
    // Explicit external selections are resolved only by the desktop owner.
    check(!authorize || !input.external?.length,'hubLocal')
    return debates.preview(input)
  })
  handle('launchDebate', input=>debates.launch(input,authorize))
  handle('declineDebate', stamp=>debates.decline(stamp))
  handle('debates', chat=>debates.db.list(chat))
  handle('debate', ref=>{
    const result=debates.view(ref)
    delete result.setup.memoryGrants
    for(const item of result.setup.context)if(item.external){
      item.text='External evidence was verified at dispatch.'
      delete item.external
    }
    return result
  })
  handle('controlDebate', input=>debates.control(input))
  handle('debateExcerpt', input=>debates.excerpt(input))
  handle('saveDebateExcerpt', input=>debates.saveExcerpt(input))
  handle('synthesis', input => synthesis.preview(input))
  handle('generateCard', ({ stamp, confirmed }) => synthesis.generate(stamp,confirmed))
  handle('saveCard', ({ stamp,title,text,box,remove }) => synthesis.save(stamp,title,text,box,remove))
  handle('cancelCard', stamp => synthesis.cancel(stamp))
  handle('cardProgress', stamp => synthesis.progress(stamp))
  handle('graph', input => store.editGraph(input))
  handle('revision', ({ conversationId, source }) => store.graph.revision(conversationId, source))
  handle('sent', ({ conversationId, answerId,verifyMemory }) => store.sent(conversationId, answerId,verifyMemory))
  handle('organizer', () => store.organizer())
  handle('list', () => store.list())
  handle('create', () => {
    const { conversations,currentId } = store.list()
    return turns.open(store.create(conversations.find(c => c.id===currentId)?.projectId))
  })
  handle('open', id => {
    check(ownership(store.library.db,id).state!=='trash','restricted')
    return turns.open(id)
  })
  handle('select', ({ conversationId, messageId }) => store.select(conversationId, messageId))
  handle('saveView', ({ conversationId, view }) => store.saveView(conversationId, view))
  handle('profiles', () => connections.profiles())
  handle('models', id => connections.catalog(id))
  handle('budget', async ({ profileId, model, ...settings }) =>
    turns.budget(await connections.resolve(profileId, model, settings)))
  handle('preview', request => turns.preview(request))
  handle('savedSummaries', id => store.savedSummaries(id))
  handle('generateSummaries', ({ stamp, confirmed }) => turns.generateSummaries(stamp, confirmed))
  handle('reviewRegeneration', ({ stamp, messageId }) => turns.reviewRegeneration(stamp, messageId))
  handle('reviseSummaries', ({ stamp, texts }) => turns.reviseSummaries(stamp, texts))
  handle('decline', stamp => turns.decline(stamp))
  handle('start', request => turns.start(request))
  handle('cancel', ref => turns.cancel(ref))
  handle('recover', ref => turns.recover(ref))
  return { registry,synthesis,clear(){
    replay.clear()
    comparisons.clear()
    synthesis.clear()
  } }
}
