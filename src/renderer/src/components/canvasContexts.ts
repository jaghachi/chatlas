import { createContext, type ReactNode } from 'react'
import type { Message, TurnRequest } from '../../../core/contracts'
import type { Organization } from '../organization'
import type { Selection } from './ContextPicker'
import type { Canvas } from './useCanvas'

// Keep text, context and the reply target independent of camera navigation.
export const DraftContent = createContext<ReactNode>(null)

export const MaterialContent = createContext<Canvas|null>(null)

export type NodeActions = {
  busy: boolean
  edit: (message: Message) => void
  answer: (id: string) => void
  focusInput: () => void
}

// Streamed text and the draft checklist change much more frequently than
// geometry. Only mounted cards need a fresh copy of these values.
export const MessageContent = createContext<(NodeActions & {
  messages: ReadonlyMap<string,Message>
  path: ReadonlySet<string>
  selectedId: string | null
  selection: Selection
}) | null>(null)

type Environment={
  org:Organization;openSettings:()=>void
  send:(turn:TurnRequest,mode:'preview'|'send')=>Promise<void>
}
export const FloatingEnvironment=createContext<Environment|null>(null)
