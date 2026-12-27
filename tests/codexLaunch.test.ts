import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { chmodSync,mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname,join } from 'node:path'
import test,{ type TestContext } from 'node:test'
import { launchServer,locateCodex,registeredCodex } from '../src/main/runtime/launch'

const key=String.raw`HKEY_CURRENT_USER\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages`
const name=(version:string,arch='x64')=>'OpenAI.Codex_'+version+'_'+arch+'__2p2nqsd0c76g0'
const listing=(...names:string[])=>names.map(n=>key+'\\'+n).join('\r\n')

function linuxInstallation(t:TestContext) {
  const home=realpathSync.native(mkdtempSync(join(tmpdir(),'chatlas-codex-')))
  const original=process.env.HOME
  t.after(()=>{
    if(original===undefined)delete process.env.HOME
    else process.env.HOME=original
    rmSync(home,{recursive:true,force:true})
  })
  process.env.HOME=home
  const install=(file:string)=>{
    mkdirSync(dirname(file),{recursive:true,mode:0o700})
    writeFileSync(file,'fixture',{mode:0o700})
    return file
  }
  return {home,install}
}

test('Linux finds the standalone Codex release even when ~/.local/bin is group-writable',
  {skip:process.platform!=='linux'},t=>{
    const {home,install}=linuxInstallation(t)
    const standalone=join(home,'.codex','packages','standalone')
    const release=join(standalone,'releases','0.180.0-x86_64-unknown-linux-musl')
    const file=install(join(release,'bin','codex'))
    const current=join(standalone,'current')
    symlinkSync(release,current)
    const bin=join(home,'.local','bin')
    mkdirSync(bin,{recursive:true})
    chmodSync(bin,0o775)
    symlinkSync(join(current,'bin','codex'),join(bin,'codex'))
    const fallback=install(join(home,'.cargo','bin','codex'))
    assert.equal(locateCodex(),file)
    chmodSync(dirname(file),0o775)
    assert.equal(locateCodex(),fallback)
    chmodSync(dirname(file),0o755)
    chmodSync(file,0o775)
    assert.equal(locateCodex(),fallback)
    const outside=join(home,'other')
    install(join(outside,'bin','codex'))
    rmSync(current)
    symlinkSync(outside,current)
    assert.equal(locateCodex(),fallback)
  })

test('Linux Codex discovery skips npm shims and unsafe installs, and supports both native layouts',
  {skip:process.platform!=='linux'},t=>{
    const {home,install}=linuxInstallation(t)
    const prefix=join(home,'.local')
    const npm=join(prefix,'lib','node_modules','@openai','codex')
    const bin=join(prefix,'bin')
    const arch=process.arch==='arm64'?'aarch64':'x86_64'
    const vendor=join(npm,'node_modules','@openai','codex-linux-'+process.arch,'vendor',arch+'-unknown-linux-musl')
    mkdirSync(bin,{recursive:true,mode:0o700})
    symlinkSync(install(join(npm,'bin','codex.js')),join(bin,'codex'))
    const legacy=install(join(vendor,'codex','codex'))
    assert.equal(locateCodex(),legacy)
    const current=install(join(vendor,'bin','codex'))
    assert.equal(locateCodex(),current)
    chmodSync(current,0o600)
    assert.equal(locateCodex(),legacy)
    chmodSync(current,0o720)
    assert.equal(locateCodex(),legacy)
    chmodSync(current,0o700)
    chmodSync(dirname(current),0o775)
    assert.equal(locateCodex(),legacy)
    assert.throws(()=>launchServer(legacy,prefix),{issue:'runtimePolicy'})
  })

function installation(t:TestContext) {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'chatlas-codex-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const programFiles=join(root,'Program Files')
  const packageDir=(id:string)=>join(programFiles,'WindowsApps',id)
  const install=(dir:string)=>{
    mkdirSync(dir,{recursive:true})
    const file=join(dir,'codex.exe')
    writeFileSync(file,'fixture',{mode:0o700})
    return file
  }
  const bundle=(id:string)=>install(join(packageDir(id),'app','resources'))
  return {root,programFiles,install,bundle}
}

test('Codex desktop picks the newest installed package for this architecture',t=>{
  const {programFiles,bundle}=installation(t)
  const old=name('26.9.1.0'),current=name('26.10.1.0'),arm=name('26.11.1.0','arm64')
  const records=listing(old,current,arm,name('27.1.0.0'))
  bundle(old)
  const x64=bundle(current),arm64=bundle(arm)
  assert.equal(registeredCodex(programFiles,records,'x64'),x64)
  assert.equal(registeredCodex(programFiles,records,'arm64'),arm64)
  assert.throws(()=>launchServer(x64,programFiles),{issue:'runtimePolicy'})
})

test('Codex desktop rejects foreign packages, registry paths and redirected installations',t=>{
  const {root,programFiles,bundle,install}=installation(t)
  const genuine=name('26.1.2.3'),foreign=genuine.replace('2p2nqsd0c76g0','123456789abcd')
  const badVersion=name('invalid'),other='Another'+genuine
  for(const id of [foreign,badVersion,other])bundle(id)
  assert.equal(registeredCodex(programFiles,listing(foreign,badVersion,other),'x64'),undefined)
  const outside=install(join(root,'project','app','resources'))
  assert.equal(registeredCodex(programFiles,listing('..\\..\\project',outside),'x64'),undefined)
  // Simulate a redirected package even on hosts that prohibit making junctions.
  bundle(genuine)
  t.mock.method(realpathSync,'native',()=>outside)
  assert.equal(registeredCodex(programFiles,listing(genuine),'x64'),undefined)
})

test('Windows prefers the registered desktop over standalone and falls back if registry access fails',
  {skip:process.platform!=='win32'},t=>{
    const {root,programFiles,bundle,install}=installation(t)
    const id=name('26.10.1.0',process.arch),desktop=bundle(id)
    const standalone=install(join(root,'Programs','OpenAI','Codex','bin'))
    const before={ProgramFiles:process.env.ProgramFiles,LOCALAPPDATA:process.env.LOCALAPPDATA}
    t.after(()=>{
      for(const [key,value] of Object.entries(before)){
        if(value===undefined)delete process.env[key]
        else process.env[key]=value
      }
    })
    process.env.ProgramFiles=programFiles
    process.env.LOCALAPPDATA=root
    let allowed=true
    const query=t.mock.method(childProcess,'execFileSync',()=>{
      if(!allowed)throw Error('registry unavailable')
      return listing(id)
    })
    assert.equal(locateCodex(),desktop)
    const [file,args,options]=query.mock.calls[0]!.arguments
    assert.equal(file,join(process.env.SystemRoot!,'System32','reg.exe'))
    assert.deepEqual(args,['query',key,'/f','OpenAI.Codex_*','/k'])
    assert.ok(options)
    assert.equal(options.shell,false)
    assert.equal(options.windowsHide,true)
    assert.equal(options.cwd,dirname(file))
    allowed=false
    assert.equal(locateCodex(),standalone)
  })
