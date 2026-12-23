import { useState } from 'react'
import { createPortal } from 'react-dom'
import { Trash2 } from 'lucide-react'
import { Modal } from './Controls'
import './NodeTrash.css'

type Props = {
  label: string
  onDelete: () => void | Promise<void>
  disabled?: boolean
  description?: string
  action?: string
  immediate?: boolean
}

export function NodeTrash({ label, onDelete, disabled, description, action = 'Delete', immediate }: Props) {
  const [host, setHost] = useState<Element | null>(null)
  const [busy, setBusy] = useState(false)
  function close() { if (!busy) setHost(null) }
  async function remove() {
    if (busy || disabled) return
    setBusy(true)
    try { await onDelete() }
    finally { setBusy(false); setHost(null) }
  }
  return <>
    <button type="button" className="node-trash nodrag nopan" title={label} aria-label={label}
      aria-haspopup={immediate ? undefined : 'dialog'} disabled={disabled || busy} onClick={event => {
        if (immediate) void remove()
        else setHost(event.currentTarget.closest('.workspace') ?? document.body)
      }}><Trash2 aria-hidden="true"/></button>
    {host && createPortal(<Modal className="node-delete-dialog" label={label} close={close}>
      <header><h2>{label}?</h2></header>
      <p>{description ?? 'This detaches the node’s connections. You can undo this action.'}</p>
      <footer>
        <button type="button" autoFocus disabled={busy} onClick={close}>Cancel</button>
        <button type="button" className="confirm-delete" disabled={disabled || busy}
          onClick={() => void remove()}><Trash2 aria-hidden="true"/>{action}</button>
      </footer>
    </Modal>, host)}
  </>
}
