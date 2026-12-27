import { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync,existsSync,mkdirSync,readFileSync,realpathSync,writeFileSync } from 'node:fs'
import { dirname,join,resolve } from 'node:path'
import type { Locator,Page } from 'playwright-core'
import { desktop,temporaryProfile } from './harness'
import { stub } from './stub'

export async function environment(t:TestContext,localEfforts?:string[],folder='Design studio') {
  const dir=realpathSync.native(temporaryProfile(t)),project=join(dir,folder)
  mkdirSync(project)
  writeFileSync(join(project,'public.txt'),'Synthetic test note')
  const scenario=(name:string)=>writeFileSync(join(project,'scenario.txt'),name)
  const log=()=>existsSync(join(project,'protocol.ndjson'))?readFileSync(join(project,'protocol.ndjson'),'utf8').trim().split('\n').map(s=>JSON.parse(s)):[]
  const exe=process.platform==='win32'?join(dir,'Programs','OpenAI','Codex','bin','codex.exe'):join(dir,'.local','bin','codex')
  mkdirSync(dirname(exe),{recursive:true,mode:0o700})
  writeFileSync(exe,'Only for the isolated test launcher')
  chmodSync(exe,0o700)
  const service=await stub(t)
  if(localEfforts) service.efforts.set('test:1:local',localEfforts)
  const session=await desktop(dir)
  try {
    // Replace the child process in the test-owned Electron main process.
    // The web page uses the production picker, preload, validated IPC, owner,
    // adapter, and a real pipe. There is no renderer launch override.
    await session.app.evaluate(({dialog},{project,node,server,exe})=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[project]})
      dialog.showMessageBox=async()=>({response:0,checkboxChecked:false})
      const cp=process.getBuiltinModule('child_process')!
      const spawn=cp.spawn
      cp.spawn=((file:string,args:string[],opts:import('node:child_process').SpawnOptionsWithoutStdio)=>{
        if(args?.[0]!=='app-server' && !(file===exe && args?.[0]==='debug' && args[1]==='models'))return spawn(file,args,opts)
        if(file!==exe || opts.cwd!==project || opts.shell!==false)throw Error('Unexpected launcher')
        return spawn(node,[server,...args],opts)
      }) as typeof spawn
      process.getBuiltinModule('module')!.syncBuiltinESMExports()
    },{project,node:process.execPath,server:resolve('tests/fixtures/codex.cjs'),exe})
    return {...session,service,log,scenario,project,dir}
  }catch(error){await session.close();throw error}
}
export const field=(base:Page|Locator,label:string)=>base.getByLabel(label,{exact:true})
export const direct=(page:Page)=>page.locator('.draft-node:not(.floating-prompt)')
export async function choose(base:Locator,chooseDirectory=true) {
  await field(base,'Model').selectOption({label:'Codex'})
  if(chooseDirectory)await base.getByRole('button',{name:'Choose project'}).click()
  await field(base,'Codex model').waitFor()
  await field(base,'Codex model').selectOption('atlas-v2')
  await field(base,'Reasoning effort').selectOption('xhigh')
  await field(base,'Context window').fill('32000')
}
export async function review(page:Page,mode:string,base=direct(page)){
  await base.getByRole('button',{name:'Preview context',exact:true}).click()
  const dialog=page.getByRole('dialog',{name:'Preview context'})
  await dialog.waitFor()
  assert.match(await dialog.innerText(),new RegExp(mode))
  assert.match(await dialog.innerText(),/Approvals untrusted/)
  assert.match(await dialog.innerText(),/Signed-in Codex plan usage/)
  assert.match(await dialog.innerText(),/New input/)
  if(!mode.includes('Fresh'))assert.match(await dialog.innerText(),/Retained in Codex/)
  await dialog.getByRole('button',{name:'Run Codex'}).click()
}
