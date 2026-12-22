import { Worker } from 'node:worker_threads'
import { basename, join } from 'node:path'
import { createHash } from 'node:crypto'
import { Fault } from '../../core/errors'

export async function readLocalDocument(file: string, root = process.cwd()) {
  const body = await new Promise<string>((resolve,reject) => {
    const worker = new Worker(join(root,'src/main/storage/documentWorker.mjs'), {
      workerData:file, resourceLimits:{ maxOldGenerationSizeMb:256 }, stdout:true, stderr:true
    })
    const fail = () => reject(new Fault('document'))
    const timer = setTimeout(() => { void worker.terminate(); fail() },15000)
    worker.once('message', value => {
      if (typeof value === 'string') resolve(value)
      else fail()
      void worker.terminate()
    })
    worker.once('error',fail)
    worker.once('exit',() => { clearTimeout(timer); fail() })
  })
  return { title:basename(file).slice(0,160).toWellFormed(), body, kind:'document' as const,
    sources:[], digest:createHash('sha256').update(body).digest('hex') }
}
