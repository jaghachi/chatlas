import type { Graph, MaterialRef, SentInput } from './graph'
import type { ContextInput } from './contracts'
import type {
  Archive, AttemptRef, Catalog, Conversation, Issue, Profile, Route, Status, View
} from './contracts'

export interface Attempt extends AttemptRef {
  operationId: string
  requestHash: string
  promptId: string
  inputIds: string[]
  route: Route
  status: Status
  failure: Issue | null
  reportedModel: string | null
  createdAt: number
  updatedAt: number
}

export interface Prepared {
  sent?: SentInput
  attempt: Attempt
  newPrompt: { parentId: string | null; text: string; placement?:import('./contracts').TurnRequest['placement'] } | null
  selectionAtStart: string | null
}

export interface Progress extends AttemptRef {
  grounded?:boolean
  results?:import('./results').ResultMeta
  fileBytes?:import('./resultBuffer').ResultBytes[]
  status: Status
  text: string
  reportedModel: string | null
  failure: Issue | null
}

export interface Repository {
  bindRuntime?(run:import('./runtime').RuntimeBinding):void
  identity?(request:import('./contracts').TurnRequest):import('./agents').Identity|undefined
  policy(chat:string):string
  recall(query:import('./library').RecallQuery, route:Route):import('./library').RecallPlan
  canRetry(chat:string,answerId:string):boolean
  graphState(id: string): Graph
  materials(id: string, refs: MaterialRef[]): ContextInput[]
  list(): { currentId: string | null; conversations: Conversation[] }
  create(): string
  read(id: string): Archive
  displayAnswers?(id:string,archive:Archive):void
  view(id: string): View
  activate(id: string): void
  select(conversationId: string, messageId: string | null): void
  saveView(conversationId: string, view: View): void
  profiles(): Profile[]
  recordCatalog(catalog: Catalog): Catalog
  localReasoning(route: Route): Route
  rejectEffort(route: Route): void
  setAvailability(profileId: string, available: boolean): void
  byOperation(operationId: string): Attempt | null
  hasOpen(conversationId: string): boolean
  commit(prepared: Prepared): void
  save(progress: Progress): boolean
}
