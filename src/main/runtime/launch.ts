import childProcess, { type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, parse, relative, sep } from 'node:path'
import { object } from '../guards'
import { check } from '../../core/errors'
import { type Stdio } from './stdio'

export type Launch=(file:string,args:string[],options:SpawnOptionsWithoutStdio)=>ChildProcessWithoutNullStreams
export type Approval={path:string;workspace:string;model:string;signal:AbortSignal}
export interface Options {
  locate?:()=>string|undefined
  launch?:Launch
  approve?:(question:Approval)=>Promise<boolean>
  rpcMs?:number
  turnMs?:number
}

export function within(root:string,path:string) {
  const child=relative(root,path)
  return !isAbsolute(child) && child!=='..' && !child.startsWith('..'+sep)
}
export function project(path:string) {
  check(isAbsolute(path) && !/[\u0000-\u001f]/.test(path),'runtimePolicy')
  const cwd=realpathSync.native(path)
  check(statSync(cwd).isDirectory() && cwd!==parse(cwd).root && !cwd.startsWith('\\\\'),'runtimePolicy')
  return cwd
}

// Do not resolve from the open project, a relative PATH entry, cmd.exe or a
// script shim. Standard Unix npm installs have a native binary in vendor/.
export function locateCodex():string|undefined {
  const win=process.platform==='win32'
  const local=process.env.LOCALAPPDATA,roaming=process.env.APPDATA
  const home=homedir()
  const roots=win?[
    ...(local?[join(local,'Programs','OpenAI','Codex','bin')]:[]),
    join(home,'AppData','Local','Programs','OpenAI','Codex','bin'),
    ...(process.env.ProgramFiles?[join(process.env.ProgramFiles,'OpenAI','Codex','bin')]:[]),
    ...(roaming?[join(roaming,'npm')]:[])
  ]:[join(home,'.local','bin'),join(home,'.cargo','bin'),join(home,'.npm-global','bin'),
    '/usr/local/bin','/usr/bin','/opt/homebrew/bin','/Applications/Codex.app/Contents/Resources']
  const exe=win?'codex.exe':'codex'
  const platform=win?'pc-windows-msvc':process.platform==='darwin'?'apple-darwin':'unknown-linux-musl'
  const triple=(process.arch==='arm64'?'aarch64':'x86_64')+'-'+platform
  const optional='codex-'+process.platform+'-'+process.arch
  const uid=process.getuid?.()
  for (const root of roots) {
    if(!isAbsolute(root))continue
    const npm=join(win?root:join(dirname(root),'lib'),'node_modules','@openai','codex')
    const native=join('vendor',triple,'codex',exe)
    for (const candidate of [join(root,exe),join(npm,'node_modules','@openai',optional,native),join(npm,native)]) {
      try {
        const file=realpathSync.native(candidate)
        if(!statSync(file).isFile() || file.startsWith('\\\\')) continue
        if(win) {
          if(!file.toLowerCase().endsWith('\\codex.exe') || !within(realpathSync.native(dirname(candidate)),file)) continue
        } else {
          // Allow a system install or the invoking user's own install, never
          // a group/world-writable executable or installation directory.
          if(file.endsWith('.js') || [file,dirname(file),root].some(item=>{
            const stat=statSync(item)
            return stat.uid!==0 && stat.uid!==uid || !!(stat.mode & 0o022)
          }))continue
        }
        accessSync(file,constants.X_OK)
        return file
      } catch { /* Try the next fixed install location. */ }
    }
  }
}

const disabled=['hooks','plugins','apps','memories','multi_agent','multi_agent_v2','code_mode','code_mode_host',
  'computer_use','in_app_browser','shell_tool','unified_exec','shell_snapshot','image_generation','skill_search','skill_mcp_dependency_install']
const args=['app-server','--listen','stdio://',...[
  'model_provider="openai"','approval_policy="untrusted"','approvals_reviewer="user"','web_search="disabled"',
  'project_doc_max_bytes=0','notify=[]','mcp_servers={}','analytics.enabled=false',
  'permissions={chatlas={filesystem={":workspace_roots"={"."="read",".git"="deny",".env"="deny",".codex"="deny"}},network={enabled=false}}}',
  'default_permissions="chatlas"',...disabled.map(name=>'features.'+name+'=false')
].flatMap(setting=>['-c',setting])]

export function launchServer(file:string,cwd:string,launch:Launch=childProcess.spawn) {
  check(!within(cwd,file),'runtimePolicy')
  const env:NodeJS.ProcessEnv={}
  for(const [name,value] of Object.entries(process.env)) {
    if(value && /^(HOME|USERPROFILE|APPDATA|LOCALAPPDATA|CODEX_HOME|XDG_CONFIG_HOME|XDG_CACHE_HOME|XDG_DATA_HOME|XDG_STATE_HOME|SystemRoot|windir|SystemDrive|TEMP|TMP|TMPDIR|LANG|LC_ALL|TZ)$/i.test(name))env[name]=value
  }
  env.PATH=[dirname(file),...(process.platform==='win32'?[join(env.SystemRoot ?? process.env.SystemRoot ?? 'C:\\Windows','System32')]:['/usr/bin','/bin'])].join(delimiter)
  return launch(file,[...args],{cwd,env,shell:false,windowsHide:true,stdio:'pipe'})
}

export async function configuration(io:Stdio,cwd:string) {
  const {config:c}=await io.call('config/read',{cwd,includeLayers:false})
  check(object(c) && c.model_provider==='openai' && c.approval_policy==='untrusted' && c.approvals_reviewer==='user' &&
    c.web_search==='disabled' && c.project_doc_max_bytes===0 && c.default_permissions==='chatlas' &&
    !c.sandbox_mode && !c.model_instructions_file && !c.developer_instructions && !c.instructions &&
    !c.chatgpt_base_url && !c.openai_base_url && !c.model_catalog_json && !c.experimental_thread_store_endpoint &&
    !c.compact_prompt && !c.experimental_compact_prompt_file && (!c.forced_login_method || c.forced_login_method==='chatgpt') &&
    !(object(c.model_providers) && c.model_providers.openai) && (!c.notify || Array.isArray(c.notify) && !c.notify.length),'runtimePolicy')
  const features=c.features
  check(object(features) && disabled.every(key=>features[key]===false),'runtimePolicy')
  // CLI overrides merge tables. An empty mcp_servers override alone does
  // not guarantee that user/project MCP processes have been disabled.
  check(c.mcp_servers==null || object(c.mcp_servers) && Object.values(c.mcp_servers).every(v=>object(v)&&v.enabled===false),'runtimePolicy')
  const p=object(c.permissions) && c.permissions.chatlas
  check(object(p) && !p.extends && !p.workspace_roots && object(p.network) && p.network.enabled===false &&
    object(p.filesystem) && Object.keys(p.filesystem).every(key=>[':workspace_roots','glob_scan_max_depth'].includes(key)),'runtimePolicy')
  const roots=p.filesystem[':workspace_roots']
  check(object(roots) && roots['.']==='read' && roots['.env']==='deny' && roots['.codex']==='deny' && roots['.git']==='deny' &&
    Object.entries(roots).every(([key,value])=>key==='.'||value==='deny'),'runtimePolicy')
  return c.forced_chatgpt_workspace_id ?? null
}
