import { execFileSync } from 'node:child_process'
import { mkdirSync,readdirSync,readFileSync,writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { arch,cpus,release,totalmem,version } from 'node:os'
import assert from 'node:assert/strict'
import { seed } from './samples'
import { testEnvironment } from '../harness'

const cases=['tree1000','tree10000','archive','clients','review','selection','providers','access']
const [label='local',iterations='3',...filter]=process.argv.slice(2)
const runs=Number(iterations)
assert.ok(!testEnvironment().exe && /^[a-z0-9-]{1,50}$/.test(label) && Number.isInteger(runs) && runs>=1 && runs<=10)
const selected=filter.length ? filter:cases
assert.ok(selected.every(c=>cases.includes(c) || c==='maintenance' || c==='soak' || c==='locate' || c==='transfers'))
const digest=createHash('sha256')
for (const file of readdirSync('out',{recursive:true,withFileTypes:true}).filter(f=>f.isFile()).map(f=>join(f.parentPath,f.name)).sort()) {
  digest.update(file).update(readFileSync(file))
}
const root=join('docs','chatlas','benchmarks',label)
mkdirSync(root,{recursive:true})
const environment={revision:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),bundleSha256:digest.digest('hex'),
  dirty:!!execFileSync('git',['status','--porcelain'],{encoding:'utf8'}).trim(),at:new Date().toISOString(),arch:arch(),
  os:version()+' '+release(),cpu:cpus()[0]?.model,logical:cpus().length,ramGiB:Math.round(totalmem()/2**30),
  virtualization:'unverified',driver:process.version,sqlite:process.versions.sqlite,seed,selected,runs,
  mode:'compiled source, GPU disabled, disposable profiles, loopback fixtures only'}
writeFileSync(join(root,'environment.json'),JSON.stringify(environment,null,2)+'\n',{flag:'wx'})
for(let i=1;i<=runs;i++) {
  const dir=join(root,String(i))
  mkdirSync(dir)
  for (const task of selected) {
    console.log('Batch',i,task)
    const file=task.startsWith('tree') || task==='locate'?'tree':task==='soak'?'clients':task
    execFileSync(process.execPath,[...task==='soak'?['--expose-gc']:[],'--import','tsx','tests/bench/'+file+'.ts'],{stdio:'inherit',timeout:15*60_000,
      env:{...process.env,CHATLAS_BENCH_DIR:dir,CHATLAS_BENCH_CASE:task}})
  }
}
