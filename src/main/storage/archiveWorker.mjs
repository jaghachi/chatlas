import { parentPort, workerData } from 'node:worker_threads'
import { once } from 'node:events'
import { createReadStream } from 'node:fs'
import { lstat,open,readdir,realpath } from 'node:fs/promises'
import { basename,dirname,join,relative,isAbsolute } from 'node:path'
import { crc32 } from 'node:zlib'
import unzipper from 'unzipper'

const decoder = new TextDecoder('utf-8',{ fatal:true })
const requireSafe = value => { if (!value) throw Error('Invalid import') }
class ImportIssue extends Error {}

// JSON.parse silently keeps the last value for a duplicate key. A duplicated
// mapping ID or parent must not replace an earlier reply without review.
function parseJSON(json) {
  const value=JSON.parse(json)
  const stack=[]
  for(let i=0;i<json.length;i++) {
    const c=json[i]
    if(c==='{')stack.push(new Set())
    else if(c==='}')stack.pop()
    else if(c==='"') {
      const from=i
      for(;;) {
        i=json.indexOf('"',i+1)
        requireSafe(i>=0)
        let j=i-1
        while(json[j]==='\\')j--
        if((i-j)%2)break
      }
      let next=i+1
      while(next<json.length&&/\s/.test(json[next]))next++
      if(json[next]!==':')continue
      const keys=stack.at(-1)
      const key=JSON.parse(json.slice(from,i+1))
      if(keys.has(key))throw new ImportIssue('importDuplicate')
      keys.add(key)
    }
  }
  return value
}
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
async function parse(stream,expected,checksum,send=emit) {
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
      else if(expected>64*1024**2)throw new ImportIssue('importDocument')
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
        const row = parseJSON(value)
        validateTree(row,1)
        rows.push(row)
        chars += value.length
        value = ''
        afterComma = true
        if (rows.length >= 32 || chars >= 1024**2) {
          await send({ rows })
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
    const portable = parseJSON(value)
    validateTree(portable)
    if(portable.format === 'Chatlas')await send({ portable })
    else await send({ document:portable })
  } else {
    requireSafe(done)
    if (rows.length) await send({ rows })
  }
}

const order = new Intl.Collator('en',{ numeric:true })
const partsPattern = /(^|\/)conversations(?:[-_](\d+))?\.json$/i
const metadata = ['library_files.json','export_manifest.json','conversation_asset_file_names.json']
// Match the selected member to its local header and make sure compressed
// data stays within its own span, even when a data descriptor follows it.
async function zipStream(file,entry,boundary) {
  const handle=await open(file,'r')
  try {
    const position=entry.offsetToLocalFileHeader
    const header=Buffer.alloc(30+entry.pathBuffer.length)
    const {bytesRead}=await handle.read(header,0,header.length,position)
    requireSafe(bytesRead===header.length&&header.readUInt32LE()===0x04034b50&&
      header.readUInt16LE(6)===entry.flags&&header.readUInt16LE(8)===entry.compressionMethod&&
      header.readUInt16LE(26)===entry.pathBuffer.length&&header.subarray(30).equals(entry.pathBuffer)&&
      position+header.length+header.readUInt16LE(28)+entry.compressedSize<=boundary)
    if(!(entry.flags&8)){
      const compressed=header.readUInt32LE(18),original=header.readUInt32LE(22)
      requireSafe(header.readUInt32LE(14)===entry.crc32&&
        (compressed===entry.compressedSize||compressed===0xffffffff)&&
        (original===entry.uncompressedSize||original===0xffffffff))
    }
  } finally {await handle.close()}
  return entry.stream()
}
const safePath = filename => {
  const path = filename.normalize('NFKC')
  const components = path.replace(/\/$/,'').split('/')
  requireSafe(path.length <= 1024 && components.length <= 24 &&
    !/[\\:\x00-\x1f]/.test(path) && components.every(p => p && !/[. ]$/.test(p)) &&
    !/\.(exe|dll|com|bat|cmd|lnk|sh|ps1|vbs|msi|hta|jar|js|mjs|cjs|scr|app)$/i.test(path))
  return path
}

// Entries are never extracted. Only a reviewed file ID can select a byte stream.
async function index(file,stat) {
  const seen=new Set(),entries=[]
  const reserve=raw=>{
    const path=safePath(raw)
    const key=path.toLowerCase()
    requireSafe(!seen.has(key))
    seen.add(key)
    return path
  }
  if(stat.isDirectory()) {
    const base=await realpath(file)
    async function walk(dir) {
      for(const child of await readdir(dir,{withFileTypes:true})) {
        const target=join(dir,child.name)
        const path=reserve(relative(base,target).replaceAll('\\','/'))
        const current=await lstat(target)
        requireSafe(!current.isSymbolicLink())
        if(current.isDirectory()) { await walk(target); continue }
        requireSafe(current.isFile() && Number.isSafeInteger(current.size))
        entries.push({path,size:current.size,modified:current.mtimeMs,open:async()=>{
          const fresh=await lstat(target)
          const within=relative(base,await realpath(target))
          requireSafe(!isAbsolute(within)&&!within.startsWith('..')&&fresh.isFile()&&!fresh.isSymbolicLink()&&
            fresh.size===current.size&&fresh.mtimeMs===current.mtimeMs)
          return createReadStream(target)
        }})
      }
    }
    await walk(base)
  } else {
    requireSafe(/\.zip$/i.test(file))
    const {files,offsetToStartOfCentralDirectory}=await unzipper.Open.file(file)
    files.sort((a,b)=>a.offsetToLocalFileHeader-b.offsetToLocalFileHeader)
    for(const [i,entry] of files.entries()) {
      const path=reserve(decoder.decode(entry.pathBuffer))
      const boundary=files[i+1]?.offsetToLocalFileHeader??offsetToStartOfCentralDirectory
      const mode=(entry.externalFileAttributes>>>16)&0xf000
      if(entry.flags&1)throw new ImportIssue('importEncrypted')
      requireSafe(entry.signature===0x02014b50&&(mode===0||mode===0x8000||mode===0x4000)&&
        Number.isSafeInteger(entry.offsetToLocalFileHeader)&&entry.offsetToLocalFileHeader>=0&&
        Number.isSafeInteger(entry.compressedSize)&&entry.compressedSize>=0&&
        entry.offsetToLocalFileHeader+30+entry.pathBuffer.length+entry.compressedSize<=boundary&&boundary<=stat.size&&
        Number.isSafeInteger(entry.uncompressedSize)&&entry.uncompressedSize>=0)
      if(path.endsWith('/'))continue
      requireSafe(mode!==0x4000)
      entries.push({path,size:entry.uncompressedSize,crc:entry.crc32,open:()=>{
        requireSafe([0,8].includes(entry.compressionMethod))
        return zipStream(file,entry,boundary)
      }})
    }
  }
  return entries
}

async function sidecar(entry,name,warnings) {
  if(name==='library_files.json') {
    const rows=[]
    await parse(await entry.open(),entry.size,entry.crc,part=>{
      requireSafe(Array.isArray(part.rows))
      for(const row of part.rows)if(row&&typeof row==='object') {
        const {is_project,gizmo_id,origination_thread_id,origination_message_id,file_id,file_size_bytes,file_name,mime_type}=row
        rows.push({is_project,gizmo_id,origination_thread_id,origination_message_id,file_id,file_size_bytes,file_name,mime_type,
          version_provenance:{actor:row.version_provenance?.actor}})
      }
    })
    return rows
  }
  // A large optional metadata object must not reject the conversation parts.
  // Only arrays and file contents can be streamed in bounded records.
  if(entry.size>64*1024**2) {
    warnings.push('Optional '+name+' is too large to read as one object. Check the part list and file names before applying.')
    return
  }
  let json=''
  for await(const text of decoded(await entry.open(),entry.size,entry.crc))json+=text
  const value=parseJSON(json)
  validateTree(value)
  return value
}
async function readAssets(entries,requested) {
  const byPath=new Map(entries.map(e=>[e.path,e]))
  for(const item of requested) {
    const entry=byPath.get(item.path)
    requireSafe(entry&&entry.size===item.size&&entry.modified===item.modified&&entry.crc===item.crc)
    let size=0,crc=0,parts=[],buffered=0
    for await(const chunk of await entry.open()) {
      size+=chunk.length
      requireSafe(size<=entry.size)
      crc=crc32(chunk,crc)
      parts.push(chunk)
      buffered+=chunk.length
      if(buffered>=512*1024) {
        await emit({file:item.id,data:Buffer.concat(parts)})
        parts=[]
        buffered=0
      }
    }
    requireSafe(size===entry.size&&(entry.crc===undefined||entry.crc===crc))
    await emit({file:item.id,data:Buffer.concat(parts),end:true})
  }
}

function checkParts(parts,sidecars,warnings,prefix='') {
  const indices=new Set()
  for(const part of parts) {
    const n=partsPattern.exec(part.path)?.[2]
    requireSafe(part.path.slice(0,part.path.lastIndexOf('/')+1)===prefix)
    if(n!==undefined) {
      requireSafe(Number.isSafeInteger(Number(n))&&!indices.has(Number(n)))
      indices.add(Number(n))
    }
  }
  const sorted=Array.from(indices).sort((a,b)=>a-b)
  if(sorted.some((n,i)=>n!==sorted[0]+i)||sorted[0]>1)warnings.push('A numbered conversation part is missing. Check the export before applying.')
  const manifest=sidecars['export_manifest.json']
  const list=manifest?.logical_files?.['conversations.json']?.files
  if(Array.isArray(list)) {
    const found=new Set(parts.map(p=>p.path.slice(prefix.length)))
    if(list.some(p=>!found.has(p))||found.size!==list.length)warnings.push('Conversation files differ from the export manifest.')
  }
  const sizes=new Map(Array.isArray(manifest?.export_files)?manifest.export_files.map(f=>[f?.path,f?.size_bytes]):[])
  if(parts.some(p=>sizes.has(p.path.slice(prefix.length))&&sizes.get(p.path.slice(prefix.length))!==p.size))
    warnings.push('A conversation file has a different size from the export manifest.')
}
async function archive(file,number) {
  const stat=await lstat(file)
  requireSafe(!stat.isSymbolicLink()&&(stat.isFile()||stat.isDirectory())&&Number.isSafeInteger(stat.size))
  if(stat.isFile()&&/\.json$/i.test(file)) {
    if(!workerData.requested)return parse(createReadStream(file),stat.size)
    return
  }
  const entries=await index(file,stat)
  if(workerData.requested)return readAssets(entries,workerData.requested.filter(r=>r.bundle===number))
  let parts=entries.filter(e=>partsPattern.test(e.path))
  if(!parts.length) {
    const json=entries.filter(e=>/\.json$/i.test(e.path)&&!metadata.includes(e.path.split('/').at(-1)))
    requireSafe(json.length===1)
    parts=json
  }
  parts.sort((a,b)=>order.compare(a.path,b.path))
  const prefix=parts[0].path.slice(0,parts[0].path.lastIndexOf('/')+1)
  const sidecars={},warnings=[]
  for(const name of metadata) {
    const entry=entries.find(e=>e.path.toLowerCase()===prefix.toLowerCase()+name)
    if(entry)sidecars[name]=await sidecar(entry,name,warnings)
  }
  checkParts(parts,sidecars,warnings,prefix)
  const assets=entries.filter(e=>e.path.startsWith(prefix)&&!parts.includes(e)&&
    !metadata.includes(e.path.slice(prefix.length))).map(({path,size,modified,crc},i)=>({
      id:number+'-'+i,bundle:number,path,name:path.slice(prefix.length),size,modified,crc
    }))
  await emit({catalog:{bundle:number,assets,sidecars,warnings,parts:parts.length}})
  for(const part of parts)await parse(await part.open(),part.size,part.crc)
}
async function run() {
  requireSafe(workerData.files.length)
  const files=workerData.files
  const extra=files.filter(f=>metadata.includes(basename(f).toLowerCase()))
  if(extra.length||files.every(f=>/\.json$/i.test(f))) {
    requireSafe(files.length>extra.length&&files.every(f=>/\.json$/i.test(f)&&(!extra.length||dirname(f)===dirname(files[0]))))
    const sidecars={},warnings=[]
    for(const file of extra) {
      const name=basename(file).toLowerCase()
      const stat=await lstat(file)
      requireSafe(!Object.hasOwn(sidecars,name)&&stat.isFile()&&!stat.isSymbolicLink())
      sidecars[name]=await sidecar({size:stat.size,open:()=>createReadStream(file)},name,warnings)
    }
    const parts=[]
    for(const f of files)if(!extra.includes(f))parts.push({path:basename(f),size:(await lstat(f)).size})
    checkParts(parts,sidecars,warnings)
    if(extra.length||warnings.length)await emit({catalog:{bundle:0,assets:[],sidecars,warnings,parts:0}})
  }
  for(const [i,file] of files.entries())if(!extra.includes(file))await archive(file,i)
  parentPort.postMessage({ done:true })
}
run().catch(error=>parentPort.postMessage({failed:true,issue:error instanceof ImportIssue?error.message:'importFailed'}))
