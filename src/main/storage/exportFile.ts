import { Worker } from 'node:worker_threads'
import { join } from 'node:path'
import { check, Fault } from '../../core/errors'

export type ArchiveChunk = { rows:unknown[] } | { portable:unknown }

// No paths are extracted. The worker waits for the previous batch to be
// consumed before cloning more data across the boundary.
export async function* readExport(files:string|string[],root = process.cwd(),signal?:AbortSignal):AsyncGenerator<ArchiveChunk> {
  const worker = new Worker(join(root,'src/main/storage/archiveWorker.mjs'),{
    workerData:typeof files === 'string' ? [files] : files, resourceLimits:{ maxOldGenerationSizeMb:512 },
    stdout:true, stderr:true
  })
  const stop = () => { void worker.terminate() }
  const timer = setTimeout(stop,60000)
  signal?.addEventListener('abort',stop,{ once:true })
  type Event = ArchiveChunk | { done:true } | { failed:true }
  let next = Promise.withResolvers<Event>()
  let failed = false
  const fail = () => { failed = true; next.resolve({ failed:true }) }
  worker.on('message',(result:Event) => next.resolve(result))
  worker.on('error',fail)
  worker.on('exit',code => { if (code) fail() })
  try {
    for (;;) {
      check(!signal?.aborted && !failed,'importFailed')
      const part = await next.promise
      check(!('failed' in part),'importFailed')
      if ('done' in part) return
      yield part
      next = Promise.withResolvers<Event>()
      worker.postMessage(true)
    }
  } catch { throw new Fault('importFailed') }
  finally {
    signal?.removeEventListener('abort',stop)
    clearTimeout(timer)
    await worker.terminate()
  }
}
