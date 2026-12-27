import { join } from 'node:path'
import { Connections, type Provider } from '../core/connections'
import { Accounts } from './credentials/accounts'
import { OAuth } from './credentials/oauth'
import type { Vault } from './credentials/vault'
import { CloudRoutes, DeveloperConnections } from './providers/developer'
import { LocalProfiles } from './providers/localProfiles'
import { OpenAIConnections } from './providers/openai'
import { Responses } from './providers/responses'
import type { SQLiteStore } from './storage'
import { PairedBridge } from './tools/bridge'
import { ToolGateway } from './tools/gateway'
import { MemoryService } from './memory/service'

export function services(root:string,store:SQLiteStore,provider:Provider,vault:Vault,open:(url:string)=>Promise<void>,notify:()=>void,ask?:import('../core/reviews').Ask) {
  const accounts=new Accounts(store,vault,new OAuth(open))
  const cloud=new CloudRoutes(new OpenAIConnections(store,vault,new Responses(fetch,ask),accounts),new DeveloperConnections(store,vault))
  const connections=new Connections(store,undefined,cloud)
  const locals=new LocalProfiles(store,vault,connections,provider)
  const gateway=new ToolGateway(store,notify)
  const memory=new MemoryService(store,vault)
  const bridge=new PairedBridge(gateway,root)
  return { store,connections,cloud,locals,gateway,bridge,memory,close(){
    memory.close()
    bridge.close()
    gateway.close()
    cloud.close()
  } }
}

export const clientPath=(root:string)=>join(root,'chatlas-hub.json')
