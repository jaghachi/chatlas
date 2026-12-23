import { createServer } from 'node:http'
import type { TestContext } from 'node:test'
import type { Input } from '../src/core/contracts'

export const fixtureKey = 'sk-unsloth-fixture-only'

export async function studioStub(t: TestContext) {
  const state = {
    frames:undefined as ((body:Record<string,unknown>)=>object[]) | undefined,
    reply: 'Hello 🌱', port: 0, health: true, denied: false, context: 8192 as number | null, model: 'studio-a' as string | null,
    loaded: undefined as string | undefined, loading: false, fail: false, cached: false, redirect: false,
    requests: [] as { model: string; messages: Input[]; stream: boolean; max_tokens: number; enable_tools: boolean }[],
    loads: [] as string[], auth: [] as string[], aborts: 0, progress: null as number | null,
    holdLoad: undefined as Promise<void> | undefined, localFolder: false, variant: null as string | null,
    extraStatus: {} as Record<string, unknown>, holdStatus: undefined as Promise<void> | undefined,
    chatError: undefined as { status: number; body: object } | undefined
  }
  const server = createServer(async (req, res) => {
    const parts: Buffer[] = []
    for await (const chunk of req) parts.push(chunk)
    const body = parts.length ? JSON.parse(Buffer.concat(parts).toString()) : null
    const send = (data: object, code = 200) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
    if (req.url === '/api/health' && !req.headers.authorization) {
      if (state.redirect) return res.writeHead(307, { Location: '/elsewhere' }).end()
      return send({ status: 'healthy', service: state.health ? 'Unsloth UI Backend' : 'other' })
    }
    state.auth.push(req.url!)
    if (state.denied || req.headers.authorization !== 'Bearer ' + fixtureKey) return send({ error: fixtureKey }, 401)
    if (req.url === '/api/models/local') return send({ models: [
      { id: 'studio-a', display_name: 'Alpha' }, { id: 'studio-b', display_name: 'Bravo' },
      { id: 'placeholder', source: 'hf_cache' },
      ...(state.localFolder ? [{ id: 'C:\\private\\studio', display_name: 'Local', source: 'lmstudio' }] : [])
    ] })
    if (req.url === '/api/models/cached-gguf') return send({ cached: state.cached ?
      [{ repo_id: 'demo/Cached', cache_path: 'C:\\private\\models' }] : [] })
    if (req.url === '/api/models/cached-models') return send({ cached: [] })
    if (req.url?.startsWith('/api/models/gguf-variants?')) return send({ variants: [
      { downloaded: true, quant: 'Q4', filename: 'snapshots/only-Q4.gguf' },
      { downloaded: false, quant: 'Q8', filename: 'absent.gguf' },
      { downloaded: true, quant: 'Q6', filename: '../other.gguf' }
    ] })
    if (req.url === '/v1/models') return send({ data: state.model ?
      [{ id: state.loaded ?? state.model, owned_by: 'local', object: 'model' }] : [] })
    if (req.url === '/api/inference/status' && state.holdStatus) await state.holdStatus
    if (req.url === '/api/inference/status') return send({
      active_model: state.model, gguf_variant: state.variant, loading: state.loading ? ['pending'] : [], context_length: state.context,
      supports_reasoning: true, reasoning_style: 'reasoning_effort', ...state.extraStatus
    })
    if (req.url === '/api/inference/load-progress') return send({
      phase: state.progress === null ? null : 'mmap', fraction: state.progress
    })
    if (req.url === '/api/inference/load' && req.method === 'POST') {
      state.loads.push(body.model_path)
      if (state.holdLoad) await state.holdLoad
      if (state.fail) return send({ error: fixtureKey }, 500)
      state.model = body.model_path
      state.variant = body.model_path.endsWith('.gguf') ? 'Q4' : null
      return send({ status: 'loaded' })
    }
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      state.requests.push(body)
      if (state.chatError) return send(state.chatError.body, state.chatError.status)
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      if(state.frames){
        for(const row of state.frames(body))res.write('data: '+JSON.stringify(row)+'\n\n')
        return res.end('data: [DONE]\n\n')
      }
      const event = (content: string, finish_reason: string | null = null) => 'data: ' + JSON.stringify({
        model: state.model, choices: [{ delta: { content }, finish_reason }]
      }) + '\n\n'
      const first = Buffer.from(event(state.reply))
      const offset = first.indexOf('🌱') + 1
      res.write(first.subarray(0, offset))
      res.write(first.subarray(offset))
      if (body.messages.at(-1).content.includes('[slow]')) {
        const timer = setInterval(() => res.write(event(' · more text')), 40)
        res.on('close', () => { clearInterval(timer); state.aborts++ })
        return
      }
      res.end(event(' from Studio') + event('', 'stop') + 'data: [DONE]\n\n')
      return
    }
    send({}, 404)
  })
  await new Promise<void>((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing test port')
  state.port = address.port
  const closeServer = () => {
    server.closeAllConnections()
    server.close()
  }
  t.after(closeServer)
  return Object.assign(state, { closeServer })
}
