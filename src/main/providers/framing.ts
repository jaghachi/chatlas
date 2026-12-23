import type { StreamEvent } from '../../core/connections'
import { createParser,type EventSourceMessage } from 'eventsource-parser'
import { check,Fault } from '../../core/errors'
import { object } from '../guards'

export async function* sse(body: ReadableStream<Uint8Array>,typed=true) {
  const queue: (EventSourceMessage | null)[] = []
  const parser = createParser({
    maxBufferSize: 20 * 1024 * 1024,
    onEvent: event => queue.push(event),
    onError: () => queue.push(null)
  })
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const reader = body.getReader()
  try {
    while (true) {
      // Network/read errors are interruptions. A well-framed but invalid
      // provider event is a failure. Preserve text preceding either one.
      const { value, done } = await reader.read()
      try { parser.feed(decoder.decode(value, { stream: !done })) }
      catch { queue.push(null) }
      for (const event of queue) {
        check(event, 'cloudStream')
        if (event.data === '[DONE]') return
        let data: unknown
        try { data = JSON.parse(event.data) } catch { throw new Fault('cloudStream') }
        check(object(data) && (!typed || typeof data.type === 'string') &&
          (!event.event || event.event === 'message' || event.event === data.type), 'cloudStream')
        yield data
      }
      queue.length = 0
      if (done) return
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

// An untrusted response may reflect its authorization header over multiple
// deltas, including the suffix supplied by a final snapshot. Hold back only
// the suffix that could still match. Never publish the reflected credential.
export async function* protectCredential(events:AsyncIterable<StreamEvent>,secret:string,
  issue:'cloudStream'|'studioStream'='cloudStream'):AsyncGenerator<StreamEvent> {
  check(secret.length>0,issue)
  let pending=''
  for await (const event of events) {
    if(event.result)check(!JSON.stringify(event.result).includes(secret),issue)
    if (event.kind==='end') {
      if(event.calls || event.continuation)check(!JSON.stringify([event.calls,event.continuation]).includes(secret),issue)
      if (pending) yield { kind:'text',text:pending,reportedModel:event.reportedModel }
      yield event
      return
    }
    const text=pending+event.text
    check(!text.includes(secret),issue)
    let start=text.indexOf(secret[0]!,Math.max(0,text.length-secret.length+1))
    while (start!==-1 && !secret.startsWith(text.slice(start))) start=text.indexOf(secret[0]!,start+1)
    pending=start<0?'':text.slice(start)
    const ready=start<0?text:text.slice(0,start)
    if (ready || event.queued!==undefined || event.result) yield { ...event,text:ready }
  }
}
