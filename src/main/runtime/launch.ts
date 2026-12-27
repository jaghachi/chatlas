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

const packages=String.raw`HKEY_CURRENT_USER\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages`

// The registry supplies names only. Never execute a path stored in the user's
// registry or follow a junction out of the system's installed desktop package.
export function registeredCodex(programFiles:string,listing:string,arch=process.arch) {
  if(!isAbsolute(programFiles) || programFiles.startsWith('\\\\'))return
  const prefix=packages+'\\'
  const candidates=listing.split(/\r?\n/).filter(line=>line.startsWith(prefix)).map(line=>line.slice(prefix.length))
    .filter(name=>/^OpenAI\.Codex_\d{1,5}(?:\.\d{1,5}){3}_(x64|arm64)__2p2nqsd0c76g0$/i.exec(name)?.[1]?.toLowerCase()===arch)
    .sort((a,b)=>b.localeCompare(a,'en',{numeric:true}))
  for(const name of candidates) {
    const candidate=join(programFiles,'WindowsApps',name,'app','resources','codex.exe')
    try {
      const file=realpathSync.native(candidate)
      if(relative(candidate,file)!=='' || !statSync(file).isFile())continue
      accessSync(file,constants.X_OK)
      return file
    }catch{/* A previous desktop version can remain registered during an update. */}
  }
}

function desktopCodex() {
  const {SystemRoot,ProgramFiles}=process.env
  if(!SystemRoot || !ProgramFiles || !/^[a-z]:\\/i.test(SystemRoot) || !/^[a-z]:\\/i.test(ProgramFiles))return
  // WindowsApps is not listable as a standard user. Query the current user's
  // package registration without a shell, PATH lookup or project working directory.
  const system=join(SystemRoot,'System32')
  try {
    const listing=childProcess.execFileSync(join(system,'reg.exe'),['query',packages,'/f','OpenAI.Codex_*','/k'],{
      cwd:system,env:{SystemRoot},shell:false,windowsHide:true,encoding:'utf8',stdio:['ignore','pipe','ignore'],
      timeout:1000,maxBuffer:64*1024
    })
    return registeredCodex(ProgramFiles,listing)
  }catch{/* No installed package or registry access. Try the standalone CLI. */}
}

// Do not resolve from the open project, a relative PATH entry, cmd.exe or a
// script shim. Standard Unix npm installs have a native binary in vendor/.
export function locateCodex():string|undefined {
  const win=process.platform==='win32'
  if(win){
    const desktop=desktopCodex()
    if(desktop)return desktop
  }
  const local=process.env.LOCALAPPDATA,roaming=process.env.APPDATA
  const home=homedir()
  // Linux's standalone installer links ~/.local/bin/codex here. Check the
  // install directly too, since a 0002 umask can leave ~/.local/bin group-writable.
  const standalone=join('.codex','packages','standalone')
  const standaloneBin=join(home,standalone,'current','bin')
  const roots=win?[
    ...(local?[join(local,'Programs','OpenAI','Codex','bin')]:[]),
    join(home,'AppData','Local','Programs','OpenAI','Codex','bin'),
    ...(process.env.ProgramFiles?[join(process.env.ProgramFiles,'OpenAI','Codex','bin')]:[]),
    ...(roaming?[join(roaming,'npm')]:[])
  ]:[join(home,'.local','bin'),...(process.platform==='linux'?[standaloneBin]:[]),
    join(home,'.cargo','bin'),join(home,'.npm-global','bin'),
    '/usr/local/bin','/usr/bin','/opt/homebrew/bin','/Applications/Codex.app/Contents/Resources']
  const exe=win?'codex.exe':'codex'
  const platform=win?'pc-windows-msvc':process.platform==='darwin'?'apple-darwin':'unknown-linux-musl'
  const triple=(process.arch==='arm64'?'aarch64':'x86_64')+'-'+platform
  const optional='codex-'+process.platform+'-'+process.arch
  const uid=process.getuid?.()
  for (const root of roots) {
    if(!isAbsolute(root))continue
    const npm=join(win?root:join(dirname(root),'lib'),'node_modules','@openai','codex')
    // Linux npm releases now put the native executable in bin/ instead of
    // codex/. Resolve both layouts directly, never the npm JavaScript shim.
    const layouts=process.platform==='linux'?['bin','codex']:['codex']
    const binaries=root===standaloneBin?[]:layouts.flatMap(dir=>{
      const native=join('vendor',triple,dir,exe)
      return [join(npm,'node_modules','@openai',optional,native),join(npm,native)]
    })
    for (const candidate of [join(root,exe),...binaries]) {
      try {
        const file=realpathSync.native(candidate)
        if(!statSync(file).isFile() || file.startsWith('\\\\')) continue
        if(win) {
          if(!file.toLowerCase().endsWith('\\codex.exe') || !within(realpathSync.native(dirname(candidate)),file)) continue
        } else {
          if(root===standaloneBin){
            // The current link must resolve to releases/<version>/bin/codex.
            const release=dirname(dirname(file))
            if(dirname(release)!==join(realpathSync.native(home),standalone,'releases') || file!==join(release,'bin',exe))continue
          }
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
function launchCodex(file:string,cwd:string,args:string[],launch:Launch=childProcess.spawn,references:string[]=[]) {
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
  return launch(file,args,{cwd,env,shell:false,windowsHide:true,stdio:'pipe'})
}

export function launchServer(file:string,cwd:string,launch?:Launch,references?:string[]) {
  return launchCodex(file,cwd,['app-server','--listen','stdio://'],launch,references)
}

// Read-only metadata from the same CLI and project. No MCP secrets are
// needed for this command. Never log the catalog, instructions or stderr.
export function modelMetadata(file:string,cwd:string,launch?:Launch):Promise<unknown> {
  return new Promise((resolve,reject)=>{
    const child=launchCodex(file,cwd,['debug','models'],launch)
    const chunks:Buffer[]=[]
    let length=0,stopped=false
    const stop=()=>{
      if(stopped)return
      stopped=true
      clearTimeout(timer)
      if(child.pid && child.exitCode===null && !child.signalCode)child.kill('SIGKILL')
      resolve(null)
    }
    const timer=setTimeout(stop,6000)
    child.on('error',stop)
    child.stdin.on('error',stop)
    child.stdout.on('error',stop)
    child.stderr.on('error',stop)
    child.stdin.end()
    child.stderr.resume()
    child.stdout.on('data',(part:Buffer)=>{
      length+=part.length
      if(length>8*1024*1024)stop()
      else chunks.push(part)
    })
    child.once('close',code=>{
      clearTimeout(timer)
      if(stopped || code!==0)return resolve(null)
      try{resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))}
      catch(error){reject(error)}
    })
  })
}
