import { parentPort, workerData } from 'node:worker_threads'
import { open } from 'node:fs/promises'
import { extname } from 'node:path'

// Read only the selected local file. Keep the PDF parser and its allocations
// outside the archive owner. Only visible text leaves this worker.
async function read() {
  const ext = extname(workerData).toLowerCase()
  if (!['.txt','.md','.markdown','.pdf'].includes(ext)) throw Error()
  const file = await open(workerData,'r')
  let data
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > 16 * 1024 ** 2) throw Error()
    data = new Uint8Array(stat.size)
    const { bytesRead } = await file.read(data,0,data.length,0)
    if (bytesRead !== stat.size) throw Error()
  } finally { await file.close() }
  let body = ''
  if (ext === '.pdf') {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const loading = pdfjs.getDocument({ data, stopAtErrors:true, disableFontFace:true, useSystemFonts:false,
      isOffscreenCanvasSupported:false, useWorkerFetch:false, verbosity:0 })
    try {
      const doc = await loading.promise
      if (doc.numPages > 200) throw Error()
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i)
        const items = (await page.getTextContent()).items
        if (i > 1) body += '\f'
        for (const item of items) if ('str' in item) {
          body += item.str.replaceAll('\f',' ') + (item.hasEOL ? '\n' : '')
          if (body.length > 2000000) throw Error()
        }
        page.cleanup()
      }
    } finally { await loading.destroy() }
  } else body = new TextDecoder('utf-8',{ fatal:true }).decode(data)
  if (!body.trim() || body.length > 2000000 || body.includes('\0') || body.split('\f').length > 200) throw Error()
  parentPort.postMessage(body)
}
read().catch(() => parentPort.postMessage(null))
