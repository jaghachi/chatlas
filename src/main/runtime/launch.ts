import childProcess, { type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, parse, relative, sep } from 'node:path'
import { check } from '../../core/errors'

export type Launch=(file:string,args:string[],options:SpawnOptionsWithoutStdio)=>ChildProcessWithoutNullStreams
export type Approval={path:string;workspace:string;model:string;signal:AbortSignal}
export interface Options {
  locate?:()=>string|undefined
  launch?:Launch
  approve?:(question:Approval)=>Promise<boolean>
  review?:import('../../core/reviews').Ask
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

// Use the CLI's own config layers. All overrides go on an individual thread.
// Keep command discovery functional without exporting the desktop's entire
// environment to every tool or searching the selected project for binaries.
export function launchServer(file:string,cwd:string,launch:Launch=childProcess.spawn,references:string[]=[]) {
  check(!within(cwd,file),'runtimePolicy')
  const env:NodeJS.ProcessEnv={}
  for(const [name,value] of Object.entries(process.env)) {
    if(value && /^(HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|ProgramData|ProgramFiles(\(x86\))?|ProgramW6432|CODEX_HOME|XDG_CONFIG_HOME|XDG_CACHE_HOME|XDG_DATA_HOME|XDG_STATE_HOME|SystemRoot|windir|SystemDrive|COMSPEC|PATHEXT|TEMP|TMP|TMPDIR|LANG|LC_ALL|TZ|SHELL|USER|USERNAME|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i.test(name))env[name]=value
  }
  for(const name of references){
    if(/^[a-z_][a-z_0-9]{0,127}$/i.test(name) &&
      !/^(path|node_options|node_path|electron_.*|dyld_.*|ld_.*|openai_.*|codex_.*|comspec|shell|bash_env|env|pythonpath|pythonstartup)$/i.test(name) &&
      process.env[name])env[name]=process.env[name]
  }
  const paths=new Set([dirname(file),...(process.platform==='win32'?[join(process.env.SystemRoot ?? 'C:\\Windows','System32')]:['/usr/bin','/bin'])])
  for(const entry of (process.env.PATH ?? '').split(delimiter)){
    if(!isAbsolute(entry)||entry.startsWith('\\\\')||within(cwd,entry))continue
    try{
      const dir=realpathSync.native(entry)
      if(!within(cwd,dir) && statSync(dir).isDirectory())paths.add(dir)
    }catch{/* Skip missing directories and unresolved links. */}
  }
  env.PATH=[...paths].join(delimiter)
  return launch(file,['app-server','--listen','stdio://'],{cwd,env,shell:false,windowsHide:true,stdio:'pipe'})
}
