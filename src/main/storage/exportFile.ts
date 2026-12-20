import { createReadStream } from 'node:fs'
import { createRequire } from 'node:module'
import type { Readable } from 'node:stream'
import { check, Fault } from '../../core/errors'

interface Entry { path: string; uncompressedSize: number; stream(): Readable }
const zip: { Open: { file(file: string): Promise<{ files: Entry[] }> } } = createRequire(import.meta.url)('unzipper')
const max = 256 * 1024 ** 2

async function parse(stream: Readable) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.length
    check(size <= max, 'importFailed')
    chunks.push(chunk)
  }
  const rows: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''))
  check(Array.isArray(rows), 'importFailed')
  return rows
}

export async function* readExport(file: string) {
  try {
    if (/\.json$/i.test(file)) {
      yield await parse(createReadStream(file))
      return
    }
    // Only stream conversation data. Never extract archive paths to disk.
    const { files } = await zip.Open.file(file)
    const parts = files.filter(f => /(^|\/)conversations(?:[-_]\d+)?\.json$/i.test(f.path))
    check(parts.length > 0 && parts.length <= 1024, 'importFailed')
    for (const part of parts) {
      check(part.uncompressedSize <= max, 'importFailed')
      yield await parse(part.stream())
    }
  } catch { throw new Fault('importFailed') }
}
