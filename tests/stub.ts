import { createServer } from 'node:http'
import type { TestContext } from 'node:test'
import type { Input } from '../src/core/contracts'

interface StubRequest {
  model: string
  options: { num_ctx: number; num_predict?: number }
  think?: string | boolean
  messages: Input[]
  stream: boolean
  shift: boolean
  truncate: boolean
}

export let stubPort: number | undefined

export function pointFixtureAtStub(db:import('node:sqlite').DatabaseSync){
  if(process.env.CHATLAS_TEST_EPHEMERAL_PORT!=='1'||!stubPort||stubPort===11434)return
  db.prepare("UPDATE profiles SET destination=? WHERE id='ollama' AND destination='http://127.0.0.1:11434'")
    .run('http://127.0.0.1:'+stubPort)
}

// Only bind a free loopback port. Never stop or replace a user's Ollama service.
export function stub(t: TestContext, port = process.env.CHATLAS_TEST_EPHEMERAL_PORT==='1'?0:11434) {
  const sockets=new WeakSet<object>()
  const state = {
    tools:false,callBrowser:undefined as string|undefined,
    metadataRequests:0, metadataSockets:0, reusedChatSockets:0,
    release:undefined as Promise<void>|undefined,
    respond:undefined as ((messages:Input[])=>string|undefined)|undefined,
    suspended:undefined as ((messages:Input[])=>boolean)|undefined,
    requests: [] as StubRequest[], aborts: 0, redirect: false, redirected: 0, missing: false, tags: 0,
    offline: false, shows: 0, pause: undefined as Promise<void> | undefined, digest: '0',
    context: 8192 as number | null, names: ['test:1','test:2','test:cloud'],
    efforts: new Map<string, (string | boolean)[]>(), rejectEffort: false
  }
  const server = createServer(async (req, res) => {
    if (req.url==='/api/chat') {
      if (sockets.has(req.socket)) state.reusedChatSockets++
    } else {
      state.metadataRequests++
      if (!sockets.has(req.socket)) state.metadataSockets++
    }
    sockets.add(req.socket)
    const parts = []
    for await (const chunk of req) parts.push(chunk)
    const body = parts.length ? JSON.parse(Buffer.concat(parts).toString()) : null
    if (req.url === '/api/tags' && req.method === 'GET') {
      state.tags++
      if (state.offline) { req.socket.destroy(); return }
      if (state.redirect) {
        res.writeHead(307, { Location: 'http://127.0.0.1:11434/forbidden' }).end()
        return
      }
      res.end(JSON.stringify({ models: state.missing ? [] : state.names.map((name, i) => ({
        name, model: name, digest: (i === 0 ? state.digest : String(i)).repeat(64), size: 56789012, capabilities: ['completion']
      })) }))
    } else if (req.url === '/api/ps' && req.method === 'GET') {
      res.end(JSON.stringify({ models: [] }))
    } else if (req.url === '/api/show' && req.method === 'POST') {
      state.shows++
      if (state.pause) await state.pause
      const values = state.efforts.get(body.model)
      res.end(JSON.stringify({ capabilities: state.tools ? ['completion','tools']:['completion'], model_info: { 'general.architecture': 'test', 'test.context_length': state.context },
        ...(values && { thinking: { values, default: values[0] } }) }))
    } else if (req.url === '/api/chat' && req.method === 'POST') {
      const request: StubRequest = body
      state.requests.push(request)
      if (state.rejectEffort && request.think !== undefined) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid think value' }))
        return
      }
      const prompt = request.messages.at(-1)!.content
      const record = (content: string) => JSON.stringify({ model: body.model, done: false,
        message: { role: 'assistant', content, thinking: 'INTERNAL_ONLY' } }) + '\n'
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      if (state.callBrowser && Array.isArray(body.tools) && body.tools.some((tool:{function?:{name?:string}})=>tool.function?.name==='chatlas_browser')) {
        const index=body.messages.filter((m:{role:string})=>m.role==='tool').length
        if(index<2){
          const args=index===0?{action:'open',url:state.callBrowser}:{action:'read'}
          res.end(JSON.stringify({model:body.model,done:false,message:{role:'assistant',content:'',
            tool_calls:[{function:{name:'chatlas_browser',arguments:args}}]}})+'\n'+JSON.stringify({done:true,done_reason:'stop',model:body.model}))
          return
        }
      }
      if (prompt.includes('[slow]') || state.suspended?.(request.messages)) {
        const timer = setInterval(() => res.write(record('Partial ')), 25)
        res.on('close', () => { clearInterval(timer); state.aborts++ })
        return
      }
      let answer = state.respond?.(request.messages) ?? 'Reply ' + state.requests.length + ' · Two alternatives\n\n1. The original branch.\n2. A different path.'
      if (prompt.includes('[hostile]')) {
        answer = [
          '# Markdown heading', '![blocked](http://127.0.0.1:11434/forbidden)',
          '<img src="http://127.0.0.1:11434/forbidden" onerror="window.unsafe=true">',
          '<script>window.unsafe = true</script>', '[danger](javascript:alert(1))',
          '[external](https://example.invalid/)', '<iframe src="https://example.invalid"></iframe>',
          '```js\nconst selected = true\n```', 'Long text. '.repeat(2000)
        ].join('\n\n')
      }
      const bytes = Buffer.from(record(answer))
      const split = Math.max(1, bytes.indexOf('·') + 1)
      res.write(bytes.subarray(0, split))
      if (state.release) await state.release
      setTimeout(() => {
        res.write(bytes.subarray(split))
        res.end(JSON.stringify({ done: true, done_reason: 'stop', model: body.model }))
      }, 80)
    } else {
      state.redirected++
      res.writeHead(404).end()
    }
  })
  return new Promise<typeof state>((resolve, reject) => {
    server.on('error', reject)
    server.listen(port, '127.0.0.1', () => {
      const address = server.address()
      if (address && typeof address !== 'string') stubPort = address.port
      t.after(() => { stubPort = undefined; server.closeAllConnections(); server.close() })
      resolve(state)
    })
  })
}
