import { parentPort, workerData } from 'node:worker_threads'
import { once } from 'node:events'
import { createReadStream } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { crc32 } from 'node:zlib'
import unzipper from 'unzipper'

const MiB = 1024**2
let read = 0, compressed = 0, entries = 0, records = 0
const decoder = new TextDecoder('utf-8',{ fatal:true })
const requireSafe = value => { if (!value) throw Error('Invalid import') }
function validateTree(value) {
  const pending = [[value,0]]
  let count = 0
  while (pending.length) {
    const [item,depth] = pending.pop()
    requireSafe(depth < 80 && ++count <= 3000000)
    if (!item || typeof item !== 'object') continue
    for (const key in item) {
      requireSafe(key.length <= 4096 && !['__proto__','prototype','constructor'].includes(key))
      pending.push([item[key],depth+1])
    }
  }
}
async function emit(data) {
  parentPort.postMessage(data)
  await once(parentPort,'message')
}

async function parse(stream,expected,checksum) {
  requireSafe(expected <= 64*MiB && read + expected <= 256*MiB)
  const chunks = []
  let size = 0,crc = 0
  for await (const chunk of stream) {
    size += chunk.length
    requireSafe(size <= expected && size <= 64*MiB)
    crc = crc32(chunk,crc)
    chunks.push(chunk)
  }
  requireSafe(size === expected && (checksum === undefined || crc === checksum))
  read += size
  const rows = JSON.parse(decoder.decode(Buffer.concat(chunks)))
  validateTree(rows)
  if (!Array.isArray(rows)) {
    requireSafe(rows?.format === 'Chatlas')
    await emit({ portable:rows })
    return
  }
  records += rows.length
  requireSafe(records <= 100000)
  for (let i=0; i<rows.length; i+=32) await emit({ rows:rows.slice(i,i+32) })
}

async function archive(file) {
  const stat = await lstat(file)
  compressed += stat.size
  requireSafe(stat.isFile() && !stat.isSymbolicLink() && compressed <= 256*MiB)
  if (/\.json$/i.test(file)) return parse(createReadStream(file),stat.size)
  requireSafe(/\.zip$/i.test(file))
  const { files } = await unzipper.Open.file(file)
  entries += files.length
  requireSafe(entries <= 8192)
  const paths = new Set()
  const parts = []
  let total = 0
  for (const entry of files) {
    const path = decoder.decode(entry.pathBuffer).normalize('NFKC').toLowerCase()
    const components = path.replace(/\/$/,'').split('/')
    const mode = (entry.externalFileAttributes >>> 16) & 0xf000
    requireSafe(path.length <= 1024 && components.length <= 24 && !paths.has(path) &&
      !/[\\:\x00-\x1f]/.test(path) && components.every(p => p && !/[. ]$/.test(p)) &&
      !/\.(exe|dll|com|bat|cmd|lnk|sh|ps1|vbs|msi|hta|jar|js|mjs|cjs|scr|app)$/i.test(path) &&
      (mode === 0 || mode === 0x8000 || mode === 0x4000) && !(entry.flags & 1) &&
      Number.isSafeInteger(entry.uncompressedSize) && entry.uncompressedSize >= 0)
    paths.add(path)
    total += entry.uncompressedSize
    requireSafe(total <= 1024*MiB)
    if (/(^|\/)conversations(?:[-_]\d+)?\.json$/.test(path)) {
      requireSafe([0,8].includes(entry.compressionMethod) && entry.uncompressedSize <= 64*MiB && mode !== 0x4000)
      parts.push(entry)
    }
  }
  requireSafe(parts.length && parts.length <= 1024)
  for (const part of parts.sort((a,b) => a.path.localeCompare(b.path,'en',{numeric:true}))) {
    await parse(part.stream(),part.uncompressedSize,part.crc32)
  }
}

async function run() {
  requireSafe(workerData.length && workerData.length <= 1024)
  for (const file of workerData) await archive(file)
  parentPort.postMessage({ done:true })
}
run().catch(() => parentPort.postMessage({ failed:true }))
