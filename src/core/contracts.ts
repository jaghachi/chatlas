// Data crossing the preload bridge. No provider clients, SQL or credentials.
export type Role = 'user' | 'assistant'
export type Terminal = 'completed' | 'cancelled' | 'failed' | 'incomplete' | 'interrupted'
export type Status = 'pending' | 'streaming' | Terminal
export const isOpen = (status: Status) => status === 'pending' || status === 'streaming'

export interface Profile {
  id: string
  label: string
  provider: string
  destination: string
  authorization: 'none' | 'apiKey'
  usage: string
  account: string | null
  available: boolean
}

export interface Route {
  profile: Profile
  model: string
  digest: string
  context: number
  reserve: number
  overhead: number
}

export interface Message {
  id: string
  conversationId: string
  parentId: string | null
  role: Role
  text: string
  ordinal: number
  status: Status
  createdAt: number
  updatedAt: number
  generation: {
    attemptId: string
    provider: string
    label: string
    usage: string
    model: string
    reportedModel: string | null
    failure: Issue | null
  } | null
}

export interface Conversation {
  id: string
  title: string
  selectedId: string | null
  createdAt: number
  updatedAt: number
}

export interface View {
  collapsed: string[]
  positions: Record<string, { x: number; y: number }>
  viewport: { x: number; y: number; zoom: number } | null
}

export interface Archive {
  conversation: Conversation
  messages: Message[]
  view: View
}

export interface TurnRequest {
  conversationId: string
  targetId: string | null
  action: 'continue' | 'answer' | 'edit'
  text: string
  profileId: string
  model: string
}

export interface Input {
  role: Role
  content: string
}

export interface Preview {
  messages: (Input & { id: string | null })[]
  route: Route
  estimate: number
  stamp: string
}

export interface StartRequest extends TurnRequest {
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
  sequence: number
  text: string
  status: Status
  reportedModel: string | null
  failure: Issue | null
  saveFailed: boolean
}

export interface Snapshot extends Archive {
  sequence: number
  live: Change | null
}

export interface Catalog {
  profile: Profile
  models: string[]
  names?: Record<string, string>
  issue: Issue | null
}

export interface KeyInput {
  profileId: string | null
  label: string
  key: string
}

export type Requests = {
  list: { input: undefined; output: { currentId: string | null; conversations: Conversation[] } }
  create: { input: undefined; output: Snapshot }
  open: { input: string; output: Snapshot }
  select: { input: { conversationId: string; messageId: string }; output: void }
  saveView: { input: { conversationId: string; view: View }; output: void }
  profiles: { input: undefined; output: Profile[] }
  protection: { input: undefined; output: 'protected' | 'session' }
  saveKey: { input: KeyInput; output: Profile }
  removeKey: { input: string; output: void }
  models: { input: string; output: Catalog }
  preview: { input: TurnRequest; output: Preview }
  decline: { input: string; output: void }
  start: { input: StartRequest; output: AttemptRef }
  cancel: { input: AttemptRef; output: void }
  recover: { input: AttemptRef; output: void }
}
export type Method = keyof Requests
export type Result<T> = { ok: true; value: T } | { ok: false; issue: Issue }
export type Bridge = {
  [K in Method]: (input: Requests[K]['input']) => Promise<Result<Requests[K]['output']>>
} & { subscribe: (listener: (event: Change) => void) => () => void }

// Only these public diagnostics may leave the trusted side or enter the archive.
export const issues = {
  invalid: 'This request is invalid. Reopen the conversation and try again.',
  history: 'This branch has an invalid or missing parent. Select a different branch.',
  unfinished: 'Only a complete reply can be continued. Retry the prompt instead.',
  draft: 'Enter a message before sending.',
  budget: 'This path is too long for the model. Shorten the draft, choose an earlier branch or use a larger context model.',
  unknownBudget: 'The context limit could not be verified. Choose a model with a known context size.',
  changed: 'The preview has changed. Review the context again before sending.',
  busy: 'A reply is already in progress in this conversation.',
  conflict: 'This operation was already used for another request.',
  storage: 'Could not save the change. Check disk space and permissions, then try again.',
  recovery: 'The reply has not been saved. Retry saving before starting another reply.',
  profile: 'This connection is unavailable. Check your connection settings.',
  consent: 'Review the messages and confirm sharing before sending.',
  keyRequired: 'Add a key for this profile in Manage connections.',
  keyInvalid: 'OpenAI rejected the API key. Replace it in Manage connections.',
  keyFormat: 'Enter a valid profile name and API key. Keep the key out of the name.',
  duplicateLabel: 'Choose a unique name for this API profile.',
  vault: 'Could not access secure credential storage. Check your system keyring and try again.',
  apiDenied: 'This API key lacks permission. Check the project and key permissions.',
  quota: 'The API project has no available quota. Check API billing or project limits.',
  rate: 'Too many requests. Wait before retrying.',
  cloudModel: 'This model is unavailable to this connection. Refresh models and choose another.',
  catalog: 'No compatible text models are available. Check access and refresh models.',
  cloudOffline: 'Can’t reach OpenAI. Check your connection and try again.',
  cloudBusy: 'OpenAI is temporarily unavailable. Try again later.',
  cloudError: 'OpenAI rejected the request. Check the model and prompt before retrying.',
  cloudStream: 'OpenAI returned an invalid or inconsistent response stream.',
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
  tool: 'The model requested a tool. This workspace only supports text replies.',
  refused: 'The model declined this request.'
} as const
export type Issue = keyof typeof issues
