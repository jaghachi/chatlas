import { createHash } from 'node:crypto'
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

export interface SavedSummary {
  key: string
  text: string
  messageId: string
}

export function summaryKey(messageId: string, role: string, text: string) {
  return createHash('sha256').update(JSON.stringify(['message-summary-v1', messageId, role, text])).digest('hex')
}

export interface Repository {
  bindRuntime?(run:import('./runtime').RuntimeBinding):void
  identity?(request:import('./contracts').TurnRequest):import('./agents').Identity|undefined
  policy(chat:string):string
  contextAccess?(chat:string,ids:string[],projectOnly:boolean,memoryOff?:boolean,offline?:boolean):boolean
  prepareMemory?(input:import('./memory').MemoryPreparation):Promise<import('./memory').PreparedMemory>
  recall(query:import('./library').RecallQuery, route:Route):import('./library').RecallPlan
  canRetry(chat:string,answerId:string):boolean
  graphState(id: string): Graph
  materials(id: string, refs: MaterialRef[]): ContextInput[]
  list(): { currentId: string | null; conversations: Conversation[] }
  create(): string
  read(id: string): Archive
  displayAnswers?(id:string,archive:Archive):void
  view(id: string): View
  readSummaries(conversationId: string, keys: string[]): Map<string, string>
  saveSummaries(conversationId: string, entries: SavedSummary[]): void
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
