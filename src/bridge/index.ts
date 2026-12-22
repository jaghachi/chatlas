import { Server,type Tool as McpTool } from '@modelcontextprotocol/server'
import { serveStdio,StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { bridgeInput,type BridgeInput,type Outcome } from '../core/tools'
import { identity,localRequest,publicId } from './local'
import { PairedClient } from './remote'

const key=()=>identity(process.env.CHATLAS_CLIENT_KEY ?? '')
function paired() {
  if (process.env.CHATLAS_OWNER_FILE) throw new Error('Choose one owner')
  return new PairedClient(process.env.CHATLAS_HUB_ORIGIN ?? '',process.env.CHATLAS_WORKSPACE_ID ?? '',
    identity(process.env.CHATLAS_DEVICE_KEY ?? ''),key())
}
const send=<T>(input:BridgeInput,signal:AbortSignal)=>process.env.CHATLAS_HUB_ORIGIN!==undefined || process.env.CHATLAS_DEVICE_KEY!==undefined
  ? paired().bridge<T>(input,signal)
  : localRequest<T>(process.env.CHATLAS_OWNER_FILE ?? '',key(),input,signal)

async function enroll() {
  if (process.stdin.isTTY) throw new Error('Supply the one-time secret through protected input')
  let input=''
  for await (const part of process.stdin) {
    input+=part.toString()
    if (input.length>128) throw new Error('Invalid secret')
  }
  const pending=await paired().send({ op:'pair',secret:input.trim(),client:process.env.CHATLAS_CLIENT_NAME ?? '',
    device:process.env.CHATLAS_DEVICE_NAME ?? '' })
  process.stdout.write(JSON.stringify(pending)+'\\n')
}
function serve() {
  const server=new Server({ name:'chatlas-bridge',version:'1' },{ capabilities:{ tools:{} } })
  server.setRequestHandler('tools/list',async (_req,ctx)=>{
    try { return { tools:await send<McpTool[]>({ op:'list' },ctx.mcpReq.signal) } }
    catch { throw new Error('Chatlas owner or client authorization unavailable') }
  })
  server.setRequestHandler('tools/call',async ({ params },ctx)=>{
    try {
      const { chatlas_operation_id:operation,...args }=params.arguments ?? {}
      const request=bridgeInput.parse({ op:'call',name:params.name,operation,args })
      const result=await send<Outcome>(request,ctx.mcpReq.signal)
      return { isError:result.status!=='success',content:[{ type:'text' as const,
        text:result.text ?? ('Chatlas operation '+result.id+' · '+result.status) }] }
    } catch {
      return { isError:true,content:[{ type:'text' as const,text:'Chatlas unavailable or permission denied.' }] }
    }
  })
  return server
}
if (process.argv.includes('--public')) {
  try { process.stdout.write(publicId(key())+'\n') } catch { process.stderr.write('Supply an Ed25519 identity through the secure environment.\n'); process.exitCode=1 }
} else if (process.argv.includes('--pair')) {
  void enroll().catch(()=>{ process.stderr.write('Private enrollment failed. Check the host, trust and invitation.\\n');process.exitCode=1 })
} else {
  serveStdio(serve,{ transport:new StdioServerTransport(process.stdin,process.stdout,{ maxBufferSize:65536 }) })
}
