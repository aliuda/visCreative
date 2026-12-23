import { useLayoutEffect, useRef, useState } from 'react'
import { useMessages } from '@vis/ui-kit'
import { useZoomTrackers } from './canvas-detail'
import { messages } from './messages'
import { useForgetNodeState, useNodeState } from './node-state'

function FrameTitleEditor({ title, onSave, onCancel }: { title: string; onSave(title: string): Promise<void>; onCancel(): void }) {
  const m = useMessages(messages)
  // A typed title outlives the frame leaving the viewport; closing the editor forgets it.
  const [draft, setDraft, restored] = useNodeState('frame-title', title)
  const forget = useForgetNodeState()
  const [busy, setBusy] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const finished = useRef(false)
  useLayoutEffect(() => { if (restored) return; input.current?.focus(); input.current?.select() }, [])
  const cancel = () => {
    finished.current = true
    forget('frame-title')
    onCancel()
  }
  const save = async () => {
    if (finished.current) return
    const value = draft.trim()
    if (!value || value === title) { cancel(); return }
    if (value.length > 60) return
    finished.current = true
    setBusy(true)
    try {
      await onSave(value)
      forget('frame-title')
    } catch { finished.current = false; setBusy(false) }
  }
  return <input ref={input} className="vis-frame-title-input nodrag nopan" aria-label={m.frameTitle} value={draft} maxLength={60} disabled={busy}
    onChange={event => setDraft(event.target.value)} onPointerDown={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}
    onBlur={() => void save()} onKeyDown={event => {
      event.stopPropagation()
      if (event.nativeEvent.isComposing) return
      if (event.key === 'Escape') { event.preventDefault(); cancel() }
      if (event.key === 'Enter') { event.preventDefault(); void save() }
      if (event.key === 'Escape' || event.key === 'Enter') event.currentTarget.closest<HTMLElement>('.vis-canvas-wrap')?.focus()
    }} />
}

export function FrameHeader({ title, editing, canRename, onEdit, onSave }: {
  title: string
  editing: boolean
  canRename: boolean
  onEdit(open: boolean): void
  onSave(title: string): Promise<void>
}) {
  // canvas.css scales the header from the --vis-zoom this ref keeps current, so a zoom tick never renders it.
  const { frame } = useZoomTrackers()
  return <div ref={frame} className="vis-frame-header">
    {editing ? <FrameTitleEditor title={title} onSave={onSave} onCancel={() => onEdit(false)} />
      : <strong onDoubleClick={event => { if (!canRename) return; event.stopPropagation(); onEdit(true) }}>{title}</strong>}
  </div>
}
