import { parentPort, workerData } from 'node:worker_threads'
import { once } from 'node:events'
import { createReadStream } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { crc32 } from 'node:zlib'
import unzipper from 'unzipper'

const decoder = new TextDecoder('utf-8',{ fatal:true })
const requireSafe = value => { if (!value) throw Error('Invalid import') }
function validateTree(value,depth = 0) {
  const pending = [[value,depth]]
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

async function* decoded(stream,expected,checksum) {
  const utf8 = new TextDecoder('utf-8',{ fatal:true })
  let size = 0,crc = 0
  for await (const chunk of stream) {
    size += chunk.length
    requireSafe(size <= expected)
    crc = crc32(chunk,crc)
    yield utf8.decode(chunk,{ stream:true })
  }
  utf8.decode() // Reject a truncated final UTF-8 sequence.
  requireSafe(size === expected && (checksum === undefined || crc === checksum))
}

// Frame only the outer ChatGPT array. JSON.parse still validates every value.
// Keep string/escape state across reads, including escaped quotes at a boundary.
const nonSpace = /[^ \t\r\n]/
async function parse(stream,expected,checksum) {
  let root,done = false,afterComma = false
  let quoted = false,escaped = false,depth = 0
  let value = '',rows = [],chars = 0
  for await (const text of decoded(stream,expected,checksum)) {
    let start = 0
    if (!root) {
      start = text.search(nonSpace)
      if (start < 0) continue
      root = text[start]
      requireSafe(root === '[' || root === '{')
      if (root === '[') start++
      // Native Chatlas exports are one object with a separate format limit.
      else requireSafe(expected <= 64*1024**2)
    }
    if (root === '{') {
      value += text.slice(start)
      continue
    }
    for (let i=start; i<text.length && !done; i++) {
      const c = text[i]
      if (quoted) {
        if (escaped) escaped = false
        else if (c === '\\') escaped = true
        else if (c === '"') quoted = false
      } else if (c === '"') quoted = true
      else if (c === '{' || c === '[') requireSafe(++depth < 80)
      else if (depth === 0 && (c === ',' || c === ']')) {
        value += text.slice(start,i)
        start = i+1
        done = c === ']'
        if (done && !afterComma && !nonSpace.test(value)) break // []
        const row = JSON.parse(value)
        validateTree(row,1)
        rows.push(row)
        chars += value.length
        value = ''
        afterComma = true
        if (rows.length >= 32 || chars >= 1024**2) {
          await emit({ rows })
          rows = []
          chars = 0
        }
      } else if (c === '}' || c === ']') requireSafe(--depth >= 0)
    }
    const rest = text.slice(start)
    if (done) requireSafe(!nonSpace.test(rest))
    else if (depth || quoted || nonSpace.test(rest)) value += rest
    // Discard unbounded padding between rows without joining adjacent tokens.
    else if (value && rest && !value.endsWith(' ')) value += ' '
  }
  if (root === '{') {
    const portable = JSON.parse(value)
    validateTree(portable)
    requireSafe(portable.format === 'Chatlas')
    await emit({ portable })
  } else {
    requireSafe(done)
    if (rows.length) await emit({ rows })
  }
}

async function archive(file) {
  const stat = await lstat(file)
  requireSafe(stat.isFile() && !stat.isSymbolicLink() && Number.isSafeInteger(stat.size))
  if (/\.json$/i.test(file)) return parse(createReadStream(file),stat.size)
  requireSafe(/\.zip$/i.test(file))
  const { files } = await unzipper.Open.file(file)
  const paths = new Set()
  const parts = []
  for (const entry of files) {
    const path = decoder.decode(entry.pathBuffer).normalize('NFKC').toLowerCase()
    const components = path.replace(/\/$/,'').split('/')
    const mode = (entry.externalFileAttributes >>> 16) & 0xf000
    requireSafe(path.length <= 1024 && components.length <= 24 && !paths.has(path) &&
      !/[\\:\x00-\x1f]/.test(path) && components.every(p => p && !/[. ]$/.test(p)) &&
      !/\.(exe|dll|com|bat|cmd|lnk|sh|ps1|vbs|msi|hta|jar|js|mjs|cjs|scr|app)$/i.test(path) &&
      (mode === 0 || mode === 0x8000 || mode === 0x4000) && !(entry.flags & 1) &&
      Number.isSafeInteger(entry.offsetToLocalFileHeader) && entry.offsetToLocalFileHeader >= 0 &&
      Number.isSafeInteger(entry.compressedSize) && entry.compressedSize >= 0 &&
      entry.offsetToLocalFileHeader + 30 + entry.compressedSize <= stat.size &&
      Number.isSafeInteger(entry.uncompressedSize) && entry.uncompressedSize >= 0)
    paths.add(path)
    if (/(^|\/)conversations(?:[-_]\d+)?\.json$/.test(path)) {
      requireSafe([0,8].includes(entry.compressionMethod) && mode !== 0x4000)
      parts.push(entry)
    }
  }
  requireSafe(parts.length)
  const order = new Intl.Collator('en',{ numeric:true })
  for (const part of parts.sort((a,b) => order.compare(a.path,b.path))) {
    await parse(part.stream(),part.uncompressedSize,part.crc32)
  }
}

async function run() {
  requireSafe(workerData.length)
  for (const file of workerData) await archive(file)
  parentPort.postMessage({ done:true })
}
run().catch(() => parentPort.postMessage({ failed:true }))
