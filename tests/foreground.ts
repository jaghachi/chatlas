import { isolatedHome } from './home'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { resolve } from 'node:path'
import { once } from 'node:events'
import assert from 'node:assert/strict'

export async function until(test:()=>boolean|Promise<boolean>,ms=12000) {
  const start=Date.now()
  while (!await test()) {
    assert.ok(Date.now()-start<ms,'Timed out waiting for controlled process')
    await delay(35)
  }
}

export async function foreground(root:string,options:string[]=[],expectReady=true) {
  const child=spawn(process.execPath,['--import','tsx',resolve('src/hub/run.ts'),'--workspace',root,...options],
    { windowsHide:true,stdio:'pipe',env:isolatedHome(root) })
  const exit=once(child,'close')
  const lines:string[]=[],errors:string[]=[]
  createInterface({ input:child.stdout }).on('line',line=>lines.push(line))
  createInterface({ input:child.stderr }).on('line',line=>errors.push(line))
  // A crashed host can close stdin before the parent observes its exit.
  // Surface its actual diagnostic and exit status instead of an uncaught EPIPE.
  let pipeError:Error|undefined
  child.stdin.on('error',error=>{ pipeError=error })
  const running=()=>child.exitCode===null && child.signalCode===null
  async function stop(hard=false) {
    const wasRunning=running()
    if (wasRunning) {
      if (hard) child.kill('SIGKILL')
      else child.stdin.write('stop\n')
    }
    try { await until(()=>!running(),8000) }
    finally { if (running()) child.kill('SIGKILL') }
    await exit
    if (hard && !wasRunning) assert.fail('Foreground exited early · '+child.exitCode+' '+errors.join(' '))
    if (!hard) {
      const reason=errors.join(' ')+' '+(pipeError?.message ?? '')
      assert.equal(child.exitCode,0,reason)
      assert.ok(wasRunning && !pipeError && JSON.parse(lines.at(-1) ?? '{}').status==='stopped',reason)
    }
  }
  try {
    await until(()=>lines.length>0 || !running())
    if (expectReady) {
      assert.equal(JSON.parse(lines[0] ?? '{}').status,'ready',errors.join(' '))
    } else {
      await exit
      assert.equal(child.exitCode,1)
      assert.match(errors.join(' '),/Ownership conflict/)
    }
  } catch (error) { await stop(true);throw error }
  return { stop,running,lines,errors,send:(input:string)=>child.stdin.write(input+'\n') }
}
