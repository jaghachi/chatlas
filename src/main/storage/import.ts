import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Role } from '../../core/contracts'
import { object } from '../providers/http'

function clean(value: unknown) {
  return typeof value === 'string' ? value.replaceAll('\0', '').toWellFormed() : ''
}
function time(value: unknown, fallback: number) {
  return typeof value === 'number' && value > 0 && value < 1e11 ? Math.round(value * 1000) : fallback
}

interface Parent { id: string; role: Role; parent: Parent | null }

export function importBatch(db: DatabaseSync, rows: unknown[]) {
  const report = { added: 0, updated: 0, skipped: 0, omitted: 0 }
  const find = db.prepare('SELECT id,nextOrdinal FROM conversations WHERE source=?')
  const create = db.prepare('INSERT INTO conversations(id,title,createdAt,updatedAt,source,importedArchive,importedProject) VALUES (?,?,?,?,?,?,?)')
  const insert = db.prepare("INSERT INTO messages VALUES (?,?,?,?,?,?,'completed',?,?)")
  const link = db.prepare('INSERT INTO imported_nodes VALUES (?,?,?,?)')
  const links = db.prepare('SELECT source,messageId FROM imported_nodes WHERE conversationId=?')
  const finish = db.prepare('UPDATE conversations SET nextOrdinal=?,selectedId=coalesce(selectedId,?),updatedAt=max(updatedAt,?) WHERE id=?')
  for (const row of rows) {
    if (!object(row) || !object(row.mapping)) { report.skipped++; continue }
    const source = clean(row.conversation_id) || clean(row.id)
    if (!source) { report.skipped++; continue }
    const prior = find.get(source)
    const id = prior ? String(prior.id) : randomUUID()
    const known = new Map(links.all(id).map(n => [n.source, String(n.messageId)]))
    const created = time(row.create_time, Date.now())
    const updated = time(row.update_time, created)
    const project = clean(row.project_name) || clean(row.project_id) || clean(row.gizmo_id)
    let ordinal = Number(prior?.nextOrdinal ?? 1)
    let count = 0
    const children = new Map<string, string[]>()
    for (const [key, node] of Object.entries(row.mapping)) {
      if (!object(node) || !key) continue
      const parent = clean(node.parent)
      if (!children.has(parent)) children.set(parent, [])
      children.get(parent)!.push(key)
    }
    // Follow parent links even if mapping keys are unordered or children arrays are missing.
    const queue: [string, Parent | null][] = []
    for (const root of children.get('') ?? []) queue.push([root, null])
    let selected = ''
    let last = ''
    for (let i = 0; i < queue.length; i++) {
      const [key, ancestor] = queue[i]!
      let parent = ancestor
      const node = row.mapping[key]
      const msg = object(node) ? node.message : null
      if (object(msg) && object(msg.author) && object(msg.content)) {
        const meta = object(msg.metadata) ? msg.metadata : {}
        const role = msg.author.role
        const parts = Array.isArray(msg.content.parts) ? msg.content.parts : []
        const files = Array.isArray(meta.attachments) ? meta.attachments.filter(object).map(a => clean(a.name)).filter(Boolean) : []
        const text = [...parts.map(clean).filter(Boolean), ...files.map(name => '[Attachment: ' + name + ']')].join('\n')
        if ((role === 'user' || role === 'assistant') && !meta.is_visually_hidden_from_conversation &&
            (!msg.recipient || msg.recipient === 'all') && ['text','multimodal_text',undefined].includes(msg.content.content_type as string)) {
          if (parent?.role === role) { parent = parent.parent; report.omitted++ }
          if (text.trim() && (role === 'user' || parent)) {
            const saved = known.get(key)
            const messageId = saved ?? randomUUID()
            if (!saved) {
              if (!prior && !count) create.run(id, clean(row.title).trim() || 'Imported conversation',
                created, updated, source, Number(row.is_archived === true), project || null)
              const at = time(msg.create_time, created)
              insert.run(messageId, id, parent?.id ?? null, role, text, ordinal++, at, time(msg.update_time, at))
              link.run(id, key, messageId, role === 'assistant' ? clean(meta.model_slug) || clean(row.default_model_slug) || 'ChatGPT' : null)
              count++
            }
            last = messageId
            parent = { id: messageId, role, parent }
          } else { parent = ancestor; report.omitted++ }
        }
      }
      if (key === row.current_node) selected = parent?.id ?? ''
      for (const child of children.get(key) ?? []) queue.push([child, parent])
    }
    report.omitted += Object.keys(row.mapping).length - queue.length
    if (!count) { report.skipped++; continue }
    finish.run(ordinal, selected || last, updated, id)
    if (prior) report.updated++
    else report.added++
  }
  return report
}
