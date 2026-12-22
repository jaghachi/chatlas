import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { TestContext } from 'node:test'
import { LOCAL } from '../src/core/connections'
import type { Route, TurnRequest } from '../src/core/contracts'
import { SQLiteStore } from '../src/main/storage'
import type { Attempt } from '../src/core/repository'

export const route: Route = {
  profile: { ...LOCAL, available: true }, model: 'fixture:local', digest: 'abc',
  context: 8192, reserve: 1024, overhead: 100
}

export function temporary(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'chatlas-test-'))
  const filename = join(dir, 'tree.sqlite')
  let store = new SQLiteStore(filename)
  t.after(() => {
    store.close()
    rmSync(dir, { force: true, recursive: true })
  })
  return {
    filename, store, id: store.create(),
    reopen() { store.close(); return (store = new SQLiteStore(filename)) }
  }
}

export function request(conversationId: string, targetId: string | null = null, text = 'First',
                        action: TurnRequest['action'] = 'continue'): TurnRequest {
  return { conversationId, targetId, text, action, model: route.model, profileId: LOCAL.id }
}

export function pending(conversationId: string, inputIds: string[] = []): Attempt {
  const promptId = randomUUID()
  return {
    conversationId, promptId, answerId: randomUUID(), attemptId: randomUUID(), operationId: randomUUID(),
    requestHash: 'stub', inputIds: [...inputIds, promptId], route, status: 'pending',
    reportedModel: null, failure: null, createdAt: Date.now(), updatedAt: Date.now()
  }
}
