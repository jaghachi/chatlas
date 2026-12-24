import { Worker } from 'node:worker_threads'
import { join } from 'node:path'
import { check, Fault } from '../../core/errors'

export type AssetEntry = { id:string; bundle:number; path:string; name:string; size:number; modified?:number; crc?:number }
export type Catalog = { bundle:number; assets:AssetEntry[]; sidecars:Record<string,unknown>; warnings:string[]; parts:number }
export type ArchiveChunk = { rows:unknown[] } | { portable:unknown } | { document:unknown } |
  {catalog:Catalog} | {file:string;data:Uint8Array;end?:true}

// No paths are extracted. The worker waits for the previous batch to be
// consumed before cloning more data across the boundary.
export async function* readExport(files:string|string[],root = process.cwd(),signal?:AbortSignal,
  requested?:AssetEntry[]):AsyncGenerator<ArchiveChunk> {
  const worker = new Worker(join(root,'src/main/storage/archiveWorker.mjs'),{
    workerData:{files:typeof files === 'string' ? [files] : files,requested}, resourceLimits:{ maxOldGenerationSizeMb:512 },
    stdout:true, stderr:true
  })
  const stop = () => { void worker.terminate() }
  signal?.addEventListener('abort',stop,{ once:true })
  type Event = ArchiveChunk | { done:true } | { failed:true;issue?:'importDuplicate'|'importEncrypted'|'importDocument'|'importFailed' }
  let next = Promise.withResolvers<Event>()
  let failed = false
  const fail = () => { failed = true; next.resolve({ failed:true }) }
  worker.on('message',(result:Event) => next.resolve(result))
  worker.on('error',fail)
  // The done message is the only successful end. An exit without it must
  // unblock the reader even when the worker's exit code was zero.
  worker.on('exit',fail)
  try {
    for (;;) {
      check(!signal?.aborted && !failed,'importFailed')
      const part = await next.promise
      if('failed' in part)throw new Fault(part.issue??'importFailed')
      if ('done' in part) return
      yield part
      next = Promise.withResolvers<Event>()
      worker.postMessage(true)
    }
  } catch(e) { throw e instanceof Fault?e:new Fault('importFailed') }
  finally {
    signal?.removeEventListener('abort',stop)
    await worker.terminate()
  }
}
