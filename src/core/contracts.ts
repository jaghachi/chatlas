import type { DebateInput,Debate,DebatePreview,RunControl,RunSummary,RunRef,LaunchDebate,ExtractDebate,DebateExcerpt,SaveExcerpt,DebateAction } from './debate'
import type { AgentUse,Identity } from './agents'
import type { DeveloperKey } from './developer'
import type { Version,VersionRef,DefinitionChange,FindDefinitions,GroupCheck,GroupReview,CompareRequest,ComparePreview,CompareResult } from './agents'
import type { PromptStage,ImportStyles } from './prompts'
import type { ToolAdmin,ToolQuery,ToolState,Candidate,Outcome,Invocation } from './tools'
import type { MemoryMapInfo, RecallQuery } from './library'
import type { Evidence, RecallPlan, RecallOptions, LibraryInfo, ProjectEdit, Memory, MemoryEdit, SearchInput, SearchResult, Removal, TrashRemoval } from './library'
import type { TransferInput } from './graph'
import type { ReplayInput, ReplayPlan, ReplayResult } from './graph'
import type { Geometry, SynthesisInput, SynthesisReview, CardRevision, Graph, GraphRequest, MaterialRef, SentInput, SourceRef } from './graph'
// Plain data crossing the preload bridge. KeyInput is a one-way settings
// submission. No saved secret, provider client or SQL crosses back.
export type Role = 'user' | 'assistant'
export type Terminal = 'completed' | 'cancelled' | 'failed' | 'incomplete' | 'interrupted'
export type Status = 'pending' | 'streaming' | Terminal
export const isOpen = (status: Status) => status === 'pending' || status === 'streaming'
// A Studio key authenticates a loopback server. Billing/consent must be
// determined by the trusted destination, independently of credential type.
export type LocalProvider = 'ollama' | 'lmstudio' | 'unsloth' | 'compatible'
export interface LocalInput {
  id?: string
  provider: LocalProvider
  label: string
  port: number
  key?: string
  authenticated?: boolean
}

// Preserve the three original IDs. New IDs identify the protocol for input
// validation, but only a registered, host-bound adapter can make a request.
export function localProviderForId(id: unknown): LocalProvider | undefined {
  if (id === 'ollama' || id === 'unsloth' || id === 'lmstudio') return id
  if (typeof id !== 'string') return
  return /^(ollama|lmstudio|unsloth|compatible):[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.exec(id)?.[1] as LocalProvider | undefined
}
export const builtinProfileId = (id: unknown) => localProviderForId(id) !== undefined

// Called on adapter-resolved profiles. The profile ID and credential type
// identify a connection, neither establishes a local destination.
export const isLocal = (profile?: Pick<Profile, 'destination'>) =>
  !!profile && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(profile.destination)

export type PlanState = 'disconnected' | 'authorized' | 'noPlan' | 'expired' | 'denied' | 'unsupported' | 'limited'

export interface Profile {
  id: string
  label: string
  provider: string
  destination: string
  authorization: 'none' | 'apiKey' | 'oauth'
  usage: string
  account: string | null
  available: boolean
  planState?: PlanState
}

export interface Tuning {
  context?: number
  effort?: string
  temperature?: number
  topP?: number
  topK?: number
  limit?: number
  instructions?: string
}

export interface Folder {
  projectId?:string
  name: string
  parent: string
  color: string
  icon: string
  instructions: string
  notes: string
  isolated: boolean
}
export interface Filing {
  folder?: string
  favorite?: boolean
  pinned?: boolean
  pinnedAt?: number
  state?: 'archive' | 'trash' | ''
  tags?: string
}
export interface Organizer {
  folders: Record<string, Folder>
  chats: Record<string, Filing>
}
import type { ImportOptions, ImportPreview, ImportProgress, ExportOptions, ExportPreview, Unsupported } from './archives'

// Missing means unknown. Explicit false and empty lists are authoritative.
export interface Capabilities {
  endpoint?: 'responses' | 'chat' | 'ollama' | 'messages' | 'generateContent'
  routeVersion?:string
  verification?:'configured'|'unverified'|'live-verified'|'unsupported'
  nativeTools?:boolean
  quotaScope?:string
  reasoning?: 'configurable' | 'fixed' | 'unsupported' | 'unknown'
  reasoningSource?: 'catalog' | 'detail' | 'cache' | 'registry' | 'default' | 'rejected'
  reasoningIdentity?: string
  reasoningAt?: number
  booleanEfforts?: string[]
  adjustableContext?: boolean
  minOutput?: number
  maxTopK?: number
  architecture?: number
  providerContext?: number
  connectionContext?: number
  defaultContext?: number
  maxContext?: number
  runtimeContext?: number
  effectivePercent?: number
  maxInput?: number
  maxOutput?: number
  efforts?: string[]
  advertisedEfforts?: string[]
  defaultEffort?: string
  inputs?: string[]
  outputs?: string[]
  streaming?: boolean
  temperature?: boolean
  topP?: boolean
  topK?: boolean
  tools?: boolean
  hosted?:import('./routing').Family[]
  limitations?:Partial<Record<import('./routing').Family,string>>
  vision?: boolean
  structured?: boolean
  outputLimit?: boolean
  fallback?: string[]
  reference?: string
  verifiedAt?: string
}

export interface Route {
  routing?:import('./routing').Routing
  runtime?:import('./runtime').RuntimeBinding
  capabilities?: Capabilities
  catalogAt?: number
  maxInput?: number
  modelLabel?: string
  tuning?: Tuning
  efforts?: string[]
  profile: Profile
  model: string
  digest: string
  context: number
  reserve: number
  overhead: number
}

export type ContextBudget = Pick<Route, 'context' | 'reserve' | 'overhead' | 'maxInput'> & {
  measured?: { ids: string[]; tokens: number }
}

export interface Message {
  contentKind?:'text'|'transcripts'|'attachment'|'omitted'
  sourceSpeaker?:string
  sourceProvider?:string
  attachments?:import('./archives').ImportedFile[]
  results?:import('./results').ResultMeta
  restricted?:true
  imported?: true
  unknownTime?: true
  id: string
  conversationId: string
  parentId: string | null
  role: Role
  text: string
  ordinal: number
  status: Status
  createdAt: number
  updatedAt: number
  hasProviderLink?:true
  generation: {
    attemptId?: string
    profileId?: string
    legacyModelId?: string | null
    provider: string
    label: string
    account: string | null
    usage: string
    model: string
    reportedModel: string | null
    failure: Issue | null
  } | null
}

export interface Conversation {
  projectId?:string
  mainId?:string|null
  importedProject?: string | null
  importedArchive?: number
  id: string
  title: string
  selectedId: string | null
  createdAt: number
  updatedAt: number
}

export type Point = { x: number; y: number }
export type CardSize = { width?: number; height?: number }
export type SummaryMode = 'extract' | 'model'
export interface View {
  pinned?: string[]
  autoSummary?: boolean
  summaryMode?: SummaryMode
  collapsed: string[]
  positions: Record<string, Point>
  sizes?: Record<string, CardSize>
  draft?: { parentId: string | null; position?: Point; size?: CardSize }
  // Null follows the conversation. Manual views keep the canvas size so the
  // same point stays centered when a sidebar or a different window opens.
  viewport: { x: number; y: number; zoom: number; canvas?: { width: number; height: number } } | null
}

export interface Archive {
  conversation: Conversation
  messages: Message[]
  view: View
}

export interface TurnRequest {
  nodeSettings?:import('./routing').NodeSettings
  runtime?:import('./runtime').RuntimeSelection
  placement?:Point & { id:string; width:number; height:number }
  draftSources?:{ id:string; text:string }[]
  sourceOrder?:string[]
  agent?:import('./agents').AgentUse
  recall?:RecallOptions
  materials?: MaterialRef[]
  tuning?: Tuning
  // Omit for the target's ancestry. Pins are always included.
  contextIds?: string[]
  summaryIds?: string[]
  // Explicitly restored messages stay verbatim for this request, even with auto-summary on.
  fullTextIds?: string[]
  conversationId: string
  targetId: string | null
  action: 'continue' | 'answer' | 'edit'
  text: string
  profileId: string
  model: string
}

export interface Input {
  role: Role | 'system'
  content: string
}

export interface ContextInput extends Input {
  memoryOmitted?:true
  draftSource?:string
  evidence?:Evidence
  source?: MaterialRef
  id: string | null
  pinned?: true
  summaryOf?: string[]
  modelSummary?: true
}

export const previewLifetimeMs = 10 * 60_000

export interface Preview {
  runtime?:import('./runtime').RuntimePreview
  agent?:import('./agents').Execution
  tools?:import('./tools').Tool[]
  recall?:RecallPlan
  messages: ContextInput[]
  route: Route
  estimate: number
  stamp: string
  // Present only while awaiting permission to send the summary sources.
  summaryRequests?: number
  summarySources?: string[]
  summaryIssue?: Issue
  regenerate?: true
}

export interface StartRequest extends TurnRequest {
  shared?:true
  operationId: string
  stamp: string
  confirmed?: true
}

export interface AttemptRef {
  conversationId: string
  attemptId: string
  answerId: string
}

export interface Change extends AttemptRef {
  results?:import('./results').ResultMeta
  activity?:string
  restricted?:true
  queued?:boolean
  catalogAt?: number
  reasoningRejected?: { profileId: string; model: string }
  unavailable?: { profileId: string; model: string }
  invalidated?: string
  sequence: number
  text: string
  status: Status
  reportedModel: string | null
  failure: Issue | null
  saveFailed: boolean
}

export interface Snapshot extends Archive {
  graph?: Graph
  sequence: number
  live: Change | null
}

export interface Catalog {
  images?:string[]
  capabilities?: Record<string, Capabilities>
  returned?: number
  excluded?: { id: string; reason: string; malformed?: true }[]
  refreshedAt?: number
  cached?: boolean
  scope?: string
  profile: Profile
  models: string[]
  efforts?: Record<string, string[]>
  names?: Record<string, string>
  studio?: { active: string | null; loading: boolean; context: number | null }
  issue: Issue | null
}

export interface KeyInput {
  profileId: string | null
  label: string
  key: string
}

export interface ExecutionHost {
  mode:'standalone'|'hub'; label:string; workspace:string; approved:boolean
  defaults?:{ profileId:string; model?:string }
}
export type Requests = {
  execution: { input:undefined;output:ExecutionHost }
  authorizeDesktop:{ input:{ confirmed:true;profileId?:string;model?:string }; output:ExecutionHost }
  planRefresh: { input: ReplayInput; output: ReplayPlan }
  runRefresh: { input: { stamp:string; confirmed:true }; output: ReplayResult[] }
  cancelRefresh: { input: string; output: void }
  recoverRefresh: { input: string; output: Graph }
  transfer: { input: TransferInput; output: { conversationId:string;source:SourceRef } }
  applyImport: { input: import('./archives').ApplyImport; output: ImportProgress }
  reviseImport:{input:{stamp:string;options:ImportOptions};output:ImportPreview}
  importTitles:{input:import('./archives').ImportTitleQuery;output:import('./archives').ImportTitleHit[]}
  importActivity:{input:string|undefined;output:import('./archives').ImportActivity|null}
  recovery:{input:import('./archives').RecoveryQuery;output:import('./archives').RecoveryPage}
  importResource:{input:import('./archives').ImportResource;output:string|null}
  discardArchive: { input: undefined; output: void }
  unsupported: { input: string; output: Unsupported[] }
  planExport: { input: ExportOptions; output: ExportPreview }
  writeExport: { input: { stamp:string;confirmed:true }; output: boolean }
  library: { input: string; output: LibraryInfo }
  memoryMap: { input: string; output: MemoryMapInfo }
  project: { input: ProjectEdit; output: string }
  memory: { input: MemoryEdit; output: Memory|null }
  memoryAdmin:{input:import('./memory').MemoryAdmin;output:import('./memory').MemorySettings}
  transferSearch:{input:import('./transfers').TransferSearch;output:import('./transfers').SearchResult}
  transferStatus:{input:{details:boolean};output:import('./transfers').TransferStatus}
  importMemory:{input:import('./importMemory').ImportMemoryAction;output:import('./importMemory').ImportReview|null}
  memoryCredential:{input:import('./memory').MemoryCredential;output:import('./memory').MemorySettings|null}
  memoryBrowse:{input:import('./memory').MemoryBrowse;output:import('./memory').Knowledge}
  memoryExplore:{input:import('./memoryExplore').MemoryExplore;output:import('./memoryExplore').ExploreResult}
  memoryAnalysis:{input:import('./memoryAnalysis').AnalysisInput;output:import('./memoryAnalysis').AnalysisResult}
  memoryAction:{input:import('./memory').MemoryAction;output:import('./memory').MemoryResult}
  memoryPaths:{input:{project:string;chat:string;offset?:number};output:import('./memory').PathTip[]}
  memoryRecords:{input:import('./memory').RecordQuery;output:import('./memory').TransferPage}
  search: { input: SearchInput; output: SearchResult }
  rebuild: { input: undefined; output: boolean }
  previewRemoval: { input: string; output: Removal }
  removeChat: { input: { id:string;stamp:string;confirmed:true }; output: void }
  previewTrash: { input: string; output: TrashRemoval }
  emptyTrash: { input: { projectId:string;stamp:string;confirmed:true }; output: void }
  projectChat: { input: string; output: string }
  estimateRecall: { input: RecallQuery; output: RecallPlan }
  openSource: { input: { conversationId:string;id:string }; output: void }
  toolAdmin: { input: ToolAdmin; output: Candidate[] }
  toolState: { input: ToolQuery; output: ToolState }
  toolCall: { input: Invocation & { conversationId:string }; output: Outcome }
  toolCard: { input: { id:string;conversationId:string;expected:number;box:Geometry }; output: Graph }
  activityGraph: { input: string; output: Graph }
  definitions: { input: FindDefinitions; output: Version[] }
  definition: { input: VersionRef; output: Version }
  revise: { input: DefinitionChange; output: Version }
  groupReview: { input: GroupCheck; output: GroupReview }
  agentCard: { input: { conversationId:string;ref:VersionRef;expected:number;box:Geometry }; output: Graph }
  planComparison: { input: CompareRequest; output: ComparePreview }
  compare: { input: { stamp:string;confirmed:true }; output: CompareResult[] }
  stopComparison: { input: { stamp:string;index:0|1 }; output: void }
  promptFile: { input: undefined; output: PromptStage|null }
  importStyles: { input: ImportStyles; output: { imported:number;duplicates:number } }
  resultResource:{input:import('./results').ResultAction;output:string|null}
  browser:{input:import('./browser').BrowserAction;output:import('./browser').BrowserState}
  toolSettings:{input:import('./routing').SettingsAction;output:import('./routing').Preferences}
  review:{input:import('./reviews').ReviewAction;output:import('./reviews').PendingReview|null}
  runtime:{input:{conversationId:string;action:import('./runtime').RuntimeAction};output:import('./runtime').RuntimeStatus}
  exportSelection: { input:{ conversationId:string; entries:(SourceRef | {id:string;text:string})[] };output:boolean }
  exportStyles: { input: VersionRef[]; output: boolean }
  saveDeveloper: { input: DeveloperKey; output: Profile }
  resolveIdentity: { input: { conversationId:string;agent:AgentUse;profileId:string;model:string }; output: Identity }
  reviewDebate: { input: DebateInput; output: DebatePreview }
  launchDebate: { input: LaunchDebate; output: { graph:Graph;id:string } }
  declineDebate: { input: string; output: void }
  debates: { input: string; output: RunSummary[] }
  debate: { input: RunRef; output: Debate }
  controlDebate: { input: RunControl; output: void }
  debateExcerpt: { input: ExtractDebate; output: DebateExcerpt }
  saveDebateExcerpt: { input: SaveExcerpt; output: Graph }
  proposeDebateAction: { input: DebateAction; output: Outcome }
  synthesis: { input: SynthesisInput; output: SynthesisReview }
  generateCard: { input: { stamp: string; confirmed: true }; output: SynthesisReview }
  cardProgress: { input: string; output: number }
  saveCard: { input: { stamp: string; title: string; text: string; box: Geometry; remove?:import('./graph').MergeRemoval }; output: Graph }
  cancelCard: { input: string; output: void }
  readDocument: { input: { conversationId: string; expected: number; box: Geometry; replace?: SourceRef }; output: Graph | null }
  graph: { input: GraphRequest; output: Graph }
  revision: { input: { conversationId: string; source: SourceRef }; output: CardRevision }
  sent: { input: { conversationId: string; answerId: string;verifyMemory?:true }; output: SentInput | null }
  organizer: { input: undefined; output: Organizer }
  organize: { input: Organizer; output: void }
  importChats: { input: ImportOptions; output: ImportPreview | null }
  list: { input: undefined; output: { currentId: string | null; conversations: Conversation[] } }
  create: { input: undefined; output: Snapshot }
  open: { input: string; output: Snapshot }
  select: { input: { conversationId: string; messageId: string | null }; output: void }
  saveView: { input: { conversationId: string; view: View }; output: void }
  profiles: { input: undefined; output: Profile[] }
  protection: { input: undefined; output: 'protected' | 'session' }
  saveLocal: { input: LocalInput; output: Catalog }
  removeLocal: { input: string; output: void }
  startStudio: { input: number; output: 'started' | 'running' }
  connectStudio: { input: { port: number; key?: string }; output: Catalog }
  forgetStudio: { input: undefined; output: void }
  switchStudio: { input: { id?: string; model: string; active: string | null }; output: Catalog }
  studioProgress: { input: string | undefined; output: number | null }
  saveKey: { input: KeyInput; output: Profile }
  removeKey: { input: string; output: void }
  signIn: { input: { profileId: string | null; enablePlan: boolean }; output: { profile: Profile; welcome: boolean } }
  cancelSignIn: { input: undefined; output: void }
  signOut: { input: string; output: { revoked: boolean } }
  manageUsage: { input: undefined; output: void }
  models: { input: string; output: Catalog }
  budget: { input: { profileId: string; model: string; context?: number; limit?: number }; output: ContextBudget }
  preview: { input: TurnRequest; output: Preview }
  savedSummaries: { input: string; output: { messageId: string; text: string }[] }
  generateSummaries: { input: { stamp: string; confirmed: true }; output: Preview }
  reviewRegeneration: { input: { stamp: string; messageId: string }; output: Preview }
  reviseSummaries: { input: { stamp: string; texts: string[] }; output: Preview }
  decline: { input: string; output: void }
  start: { input: StartRequest; output: AttemptRef }
  cancel: { input: AttemptRef; output: void }
  recover: { input: AttemptRef; output: void }
}
export type Method = keyof Requests
export type Result<T> = { ok: true; value: T } | { ok: false; issue: Issue }
export type ChatlasBridge = {
  [K in Method]: (input: Requests[K]['input']) => Promise<Result<Requests[K]['output']>>
 } & { subscribeBrowser:(listener:(event:import('./browser').BrowserEvent)=>void)=>()=>void; subscribeReviews:(listener:()=>void)=>()=>void; subscribeHost:(listener:(online:boolean)=>void)=>()=>void; subscribeDebates:(listener:(chat:string)=>void)=>()=>void; subscribeTools:(listener:()=>void)=>()=>void; subscribe: (listener: (event: Change) => void) => () => void }

// Only these public diagnostics may leave the trusted side or enter the archive.
export const issues = {
  hubUnavailable:'The local hub is offline or this desktop is no longer authorized. Your draft stays here. Reconnect and review before sending.',
  hubLocal:'This action needs the local owner. Manage it on the host or switch back to standalone.',
  hubLocked:'This host cannot unlock the desktop credential. Reauthorize locally in standalone or choose an available local model.',
  debateState:'This debate or attempt has changed. Review the latest state before continuing.',
  debateBudget:'The full round does not fit. Fork with less material or choose a larger verified context.',
  debatePermission:'The approved participants, sources or permissions changed. Review the affected scope and start a new run.',
  debateValidation:'This contribution does not meet the round requirements. Inspect the response before retrying.',
  promptFile:'Choose valid UTF-8 prompts.chat CSV or Chatlas personality JSON up to 16 MiB with data fields only.',
  promptRights:'Choose a reviewed, shareable personality. Remove credentials or verify its source rights first.',
  memoryUnavailable:'External memory is unavailable. Retry, continue without memory, or choose Native in Settings.',
  memoryLocked:'Unlock the source in Settings → Connections → GBrain or ask the workspace owner to authorize it.',
  memoryScope:'The memory service could not verify an isolated source and the required permissions.',
  memoryCapability:'This connection does not expose the required memory operation or parameters.',
  memoryConflict:'This item changed or could not be verified. Review the current source before trying again.',
  memoryPending:'The memory write is pending confirmation. Check synchronization activity.',
  memoryReceiptMissing:'GBrain has no accessible receipt for this request. Check the saved record before submitting another change.',
  memoryCancelled:'Local memory analysis stopped. No history was sent.',
  memoryEndpoint:'The MCP URL must end in /mcp with no trailing slash, credentials, query or fragment. Use HTTPS unless the server runs on localhost.',
  memorySettingsInput:'Check the memory settings you entered and try again.',
  gbrainName:'Enter a connection name of up to 160 characters.',
  gbrainOwner:'Choose Personal or an existing project as the source owner.',
  gbrainSourceId:'Invalid GBrain source ID. IDs cannot contain spaces. Run gbrain sources list on the server and copy the ID your credential can access.',
  gbrainClientId:'Enter the OAuth client ID issued by GBrain, up to 512 characters.',
  gbrainSecret:'Enter the credential on one line, up to 8,192 characters.',
  gbrainDns:'Chatlas could not resolve the GBrain hostname. Check the spelling and connect to the private network or VPN if required.',
  gbrainRefused:'The host refused the connection. Check the port and whether GBrain or its reverse proxy is listening.',
  gbrainTimeout:'The GBrain check timed out. Check network access, firewall rules and server health.',
  gbrainNetwork:'Chatlas could not reach the GBrain host. Check the address, network connection and VPN.',
  gbrainTls:'The HTTPS connection failed. Check the certificate, its hostname and the certificate chain on the server.',
  gbrainRedirect:'The endpoint returned a redirect. Use the final HTTPS address ending in /mcp and check the reverse proxy.',
  gbrainRoute:'The server could not handle an MCP request at this path. Check the port and /mcp route on the server or proxy.',
  gbrainServer:'The server or proxy returned an HTTP 5xx error. Check that the GBrain service is running and reachable from the proxy.',
  gbrainToken:'The server rejected the bearer token. Check that you pasted only the scoped GBrain token, without the Bearer prefix.',
  gbrainOAuth:'OAuth authentication failed. Check the client ID and secret, and make sure OAuth discovery and token exchange are available on the MCP host.',
  gbrainIssuer:'The OAuth issuer does not match the expected server. Check the public HTTPS address in GBrain and its proxy configuration.',
  gbrainForbidden:'The server refused access (HTTP 403). Check the GBrain grant and any access rules on the proxy.',
  gbrainHandshake:'Chatlas could not start a GBrain MCP session. Check that the URL serves GBrain MCP and accepts the selected authentication method.',
  gbrainTools:'GBrain must expose both whoami and sources_list. Check the tools available to this credential.',
  gbrainIdentity:'Chatlas could not verify the GBrain identity returned by whoami. Check the server version and the selected credential.',
  gbrainSource:'The GBrain source ID does not match the credential’s sources. Check the exact source ID, including capitalization, and the read and write grants.',
  gbrainGrant:'Chatlas requires a scoped read grant without shared, admin or wildcard access. Check the credential’s permissions in GBrain.',
  gbrainMultiple:'The credential reads multiple sources. Use a single-source credential or explicitly allow multiple named read sources if intended.',
  gbrainSources:'GBrain must list exactly the sources in the read grant. Check sources_list and confirm that every source is non-federated.',
  provisionEndpoint:'Use the trusted provisioning service base URL, with HTTPS except for local loopback. Keep query strings, fragments and credentials out of the URL.',
  provisionDenied:'The provisioning service refused this workspace or token. Check the service grant.',
  provisionConflict:'The service reports a conflicting source or owner. Review the server mapping before retrying.',
  provisionUnavailable:'The provisioning service is unavailable or busy. Retry later. Existing assignments are unchanged.',
  provisionBusy:'The provisioning service is busy (HTTP 429). Wait before retrying the same project.',
  provisionTimeout:'The provisioning request timed out. Retry the same project to recover any assignment the host completed.',
  provisionService:'The provisioner returned HTTP 503. Check the owner service and GBrain source registration on the host. Retrying the same project reuses its assignment.',
  provisionRegistration:'GBrain did not confirm source registration (HTTP 503). Check the owner CLI and managed writer on the host. Retry this project with its original request.',
  provisionLockAddon:'GBrain could not load its native writer lock add-on (HTTP 503). Check the provisioner’s temporary directory and GBrain installation on the host. Source setup is still pending.',
  provisionPending:'GBrain reports that source registration is pending (HTTP 503). Wait for the writer, then retry this project to recover the result.',
  provisionAccess:'GBrain reported an access error during source registration (HTTP 503). Check the service account and write permissions on the host.',
  provisionBinding:'GBrain rejected the source directory or its ownership (HTTP 503). Check the registered paths and ownership markers before retrying.',
  provisionReceipt:'The owner CLI returned an unreadable source receipt (HTTP 503). Check the GBrain version and retry this project to verify the original registration.',
  provisionGrant:'The source was verified, but GBrain could not deliver its access grant (HTTP 503). Check the owner grant and credential delivery on the host.',
  provisionServer:'The provisioning service or proxy returned a server error. Check the service on the host.',
  provisionIneligible:'There are no eligible messages for this project yet. Prepare a transfer preview to check for conversations that need a completed reply selected. No source was requested.',
  provisionStopped:'Provisioning stopped. Completed assignments remain. Retry to recover a request the service may have received.',
  provisionResponse:'The service response did not match this workspace, project, GBrain server or provisioning contract.',
  comparison:'Both agents need identical authorized evidence. Align their memory scope or reduce the selected context.',
  identity:'A saved identity, revision or model is unresolved. Review the selection and choose a replacement.',
  toolDenied:'Tool permission was declined. No further requests were sent.',
  toolUncertain:'The external change may have completed. Check the destination and reconcile it in Tool activity before trying again.',
  toolUnavailable:'The selected tool service is unavailable. Check Tool services and review the prompt again.',
  toolAccess:'This tool or its resource is unavailable. Review project policy, grants, expiry and the approved destination.',
  toolChanged:'The reviewed program or its file arguments changed. Reconnect after reviewing the new version.',
  toolTarget:'Could not verify this server. Check the exact executable, arguments, working directory and permitted variables.',
  toolSchema:'This tool definition changed or has unsupported limits. Review its name, schema, effect and exact resource.',
  toolBudget:'The tool limit or available context was reached. The reply is incomplete.',
  restricted:'The source is no longer available in this project. Remove it or review access before sending.',
  project:'Choose an available project and review its sharing settings.',
  staleImport:'The archive or its destination changed. Preview the import again before applying.',
  portableSize:'A Chatlas data archive can hold 64 MiB. Choose fewer chats or exclude files. ChatGPT ZIP imports have no size limit.',
  exportFailed:'Could not write the data archive. Check the selection and destination and try again.',
  cycle: 'That connection would create a cycle. The original links are unchanged.',
  duplicate: 'That item is already connected.',
  denied: 'This source or action is outside the current permissions. Review access and try again.',
  document: 'Choose a readable text, Markdown or text-based PDF file under 16 MiB with up to 200 pages and two million characters. Image-only and password-protected files are unavailable.',
  unavailable: 'This revision is unavailable or was removed. Choose a current source.',
  importFailed: 'Could not read the import. Check the folder, JSON or ZIP for incomplete, unsafe or encrypted files.',
  importDuplicate: 'The JSON repeats a field or message ID. Check the export for duplicate keys before importing.',
  importEncrypted: 'This ZIP is password protected. Extract it locally and choose the extracted folder.',
  importDocument: 'One JSON object exceeds the separate 64 MiB document limit. ChatGPT conversation arrays stream without that limit.',
  importEdit: 'This imported question follows another question. Answer it or start a branch from an earlier reply.',
  historyOrder: 'This model rejected the order of speakers. Review the selected messages, start from a user message or choose another model.',
  attachmentPrompt: 'This entry contains only a file. Edit it to write a new prompt or select a reply to branch from. Files are never sent automatically.',
  importSpace: 'There is not enough free space for the selected content and temporary files. Free space or select fewer files.',
  importMapping: 'Check the field mapping, reading order and speaker labels before importing.',
  importFormat: 'This export version or combination of formats is unsupported. Select one format at a time.',
  tuning: 'These model settings are unavailable. Reset them or select another model.',
  runtimeSignin:'Sign in to the Codex CLI with ChatGPT, then recheck Codex.',
  runtimeUnavailable:'Codex is unavailable or the account, model or project changed. Recheck Codex and review the input.',
  runtimePolicy:'The Codex folder, service or effective permissions changed. Recheck Codex and review this turn.',
  runtimeProtocol:'Codex returned an inconsistent response. Recheck the local runtime before starting a new run.',
  runtimeTimeout:'Codex stopped responding. Review any partial output before starting a new run.',
  runtimeRerouted:'Codex reported a different model. Chatlas stopped the run. Review the partial output before trying again.',
  runtimeFailed:'Codex did not finish this turn. Review the partial response and check the runtime.',
  runtimeSummary:'Use local excerpts or shorten this selection before running Codex. Automatic model summaries would require a separate request.',
  runtimeBusy:'Another Codex run is active. Finish or stop it before starting another.',
  invalid: 'This request is invalid. Reopen the conversation and try again.',
  history: 'This branch has an invalid or missing parent. Select a different branch.',
  unfinished: 'Only a complete reply can be continued. Retry the prompt instead.',
  draft: 'Enter a message before sending.',
  budget: 'This context is too long for the model. Summarize a branch, unpin or uncheck messages, shorten the draft or choose a larger model context.',
  summaryBudget: 'There is too little room for the summary instructions. Choose a model with a larger context or use quick excerpts.',
  summaryIncomplete: 'The model did not finish the summary. Your draft is unchanged. Try a smaller selection or use quick excerpts.',
  unknownBudget: 'Context window unknown. The provider did not supply a usable window. Set one in model settings or refresh models.',
  lmOffline: 'Start LM Studio’s server and check the configured port.',
  lmEmpty: 'Load a text model in LM Studio and refresh.',
  lmChanged: 'The LM Studio instance changed. Refresh models and retry.',
  lmError: 'LM Studio rejected the request. Check the model and server configuration.',
  lmDenied: 'This LM Studio server requires authentication. Try the custom OpenAI-compatible template with an API key.',
  malformedCatalog: 'The model catalog was incomplete or malformed. Refresh models to retry.',
  expiredCatalog: 'The saved model catalog has expired. Refresh models before sending.',
  reasoningRejected: 'The provider rejected the reasoning setting. Chatlas will use the provider default. Retry when ready or refresh models to check for changes.',
  changed: 'The preview has changed. Review the context again before sending.',
  busy: 'A reply is already in progress in this conversation.',
  conflict: 'This operation was already used for another request.',
  storage: 'Could not save the change. Check disk space and permissions, then try again.',
  recovery: 'The reply has not been saved. Retry saving before starting another reply.',
  profile: 'This connection is unavailable. Check your connection settings.',
  studioKey: 'Enter a Studio API key from Unsloth Studio settings for this port.',
  studioDenied: 'Studio denied access. Check the Studio API key and its permissions in Settings.',
  studioOffline: 'Can’t reach Unsloth Studio. Check the port or start Studio in Settings.',
  studioService: 'This port did not respond as Unsloth Studio. Check the port in Settings.',
  studioStart: 'Could not start Studio. Start it from the Unsloth app, then test the connection.',
  studioRunning: 'Studio may already be running on a different port. Check the port and test the connection.',
  studioEmpty: 'No downloaded models found. Add a model in Studio, then refresh.',
  studioBusy: 'Studio is busy. Wait for the current reply or model change to finish, then refresh.',
  studioChanged: 'The active Studio model changed. Refresh models and check your selection before sending.',
  studioLoad: 'Studio could not switch models. Check Studio, refresh and try again.',
  studioStream: 'Studio returned an invalid reply. Check the active model and retry.',
  studioError: 'Studio rejected the request. Check the model and Studio settings.',
  consent: 'The send request has expired. Check the destination and send again.',
  safetyStop:'The provider stopped the response for a safety policy.',
  promptBlocked:'The provider blocked the prompt before generating a reply.',
  keyRequired: 'Add a key for this profile in Manage connections.',
  keyInvalid: 'The provider rejected the API key. Replace it in Manage connections.',
  keyFormat: 'Enter a valid profile name and API key. Keep the key out of the name.',
  duplicateLabel: 'Choose a unique name for this connection.',
  localLabel: 'Use a name of up to 40 characters starting with a letter or number. Keep keys out of the name.',
  localKey: 'Enter the API key for this local server. Changing the port requires entering the key again.',
  vault: 'Could not access secure credential storage. Check your system keyring and try again.',
  apiDenied: 'This API key lacks permission. Check the project and key permissions.',
  quota: 'The API project has no available quota. Check API billing or project limits.',
  rate: 'Too many requests. Wait before retrying.',
  cloudModel: 'This model is unavailable to this connection. Refresh models and choose another.',
  catalog: 'No compatible text models are available. Check access and refresh models.',
  cloudOffline: 'Can’t reach the provider. Check your connection and try again.',
  cloudBusy: 'The provider is temporarily unavailable. Try again later.',
  cloudError: 'The provider rejected the request. Check the model and prompt before retrying.',
  cloudStream: 'The provider returned an invalid or inconsistent response stream.',
  signIn: 'Sign in to this ChatGPT account to use its plan.',
  signInBusy: 'An account change is in progress. Finish or cancel it first.',
  signInCancelled: 'Sign-in cancelled. Your connection has not changed.',
  signInTimeout: 'Sign-in timed out. Start again from Manage connections.',
  signInDenied: 'ChatGPT authorization was declined. You can try again in Manage connections.',
  signInCode: 'The authorization code expired. Start a new ChatGPT sign-in.',
  signInInvalid: 'The ChatGPT sign-in could not be verified. Start a new sign-in.',
  signInClock: 'Your device clock differs from OpenAI’s. Sync your date and time, then reconnect.',
  signInAccount: 'This sign-in doesn’t match the selected ChatGPT registration. Choose the matching account.',
  signInExpired: 'The ChatGPT session expired or was revoked. Sign in again.',
  browserChanged:'The browser tab or control changed. Check the active branch and hand control back before trying again.',
  browserLimit:'Close an unused tab or profile before opening another.',
  browserProfile:'This browser profile is missing, in use or already exists. Check the name and try again.',
  browser: 'Could not open the system browser. Check your default browser and try again.',
  noPlan: 'Signed in without plan access. Enable ChatGPT plan usage in Manage connections.',
  planUnsupported: 'ChatGPT plan usage is unavailable for this account, workspace or region.',
  planConfiguration: 'This ChatGPT registration or route is unsupported. Check the integration.',
  planFeature: 'This ChatGPT plan connection does not support the selected model or request.',
  planLimit: 'ChatGPT usage limit reached. Review your plan or this app’s limit in ChatGPT settings.',
  revocation: 'Signed out locally. Remote revocation could not be confirmed. Disconnect this app in ChatGPT settings.',
  offline: 'Can’t reach Ollama. Start Ollama on this computer and refresh models.',
  missing: 'No matching local chat model. Install a model in Ollama and refresh.',
  remote: 'Cloud-backed models are unavailable in Local mode.',
  unsupported: 'Choose a local model that supports text chat.',
  provider: 'Ollama reported an error. Check the model and retry the prompt.',
  stream: 'Ollama returned an invalid stream. Check the model and retry.',
  disconnected: 'The connection ended before the reply finished.',
  restarted: 'The app closed before this reply finished.',
  length: 'The model reached its reply limit.',
  reason: 'The model stopped without a recognized completion reason.',
  empty: 'The model returned no visible text.',
  tool: 'This request did not authorize the model’s proposed tool call.',
  refused: 'The model declined this request.'
} as const
export type Issue = keyof typeof issues
