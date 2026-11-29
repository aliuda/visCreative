import type { ScriptAsset } from '@vis/protocol'
import { useLayoutEffect, useRef, useState } from 'react'
import { AssetText, ScriptAssetInput } from './ScriptAssetInput'
import { conflictRows } from './script-table'
import { DraftConflictNotice } from './DraftConflictNotice'

export function ScriptCell({ value, rev, assets, label, disabled, writer, onSave, onResolved }: {
  value: string
  rev: number
  assets: readonly ScriptAsset[]
  label: string
  disabled: boolean
  writer?: string | undefined
  onSave(value: string, rev: number): Promise<void>
  /** Called when the author overwrites with or discards a conflicted draft; never on Escape */
  onResolved?(): void
}) {
  const [draft, setDraft] = useState<{ text: string; rev: number } | null>(null)
  // RFC 0053: a row changed underneath keeps the typed text until the author overwrites with it or discards it.
  const [conflict, setConflict] = useState(false)
  const [saving, setSaving] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const finishing = useRef(false)
  const focusRequest = useRef<number | null>(null)
  const focus = (direction = 0) => { focusRequest.current = direction }
  useLayoutEffect(() => {
    if (draft || disabled || !root.current || focusRequest.current === null) return
    const direction = focusRequest.current
    const cells = [...(root.current.closest('[role=tabpanel]')?.querySelectorAll<HTMLElement>('[data-script-cell]') ?? [])]
      .filter(cell => cell === root.current || cell.querySelector('button:not(:disabled), input:not(:disabled), select:not(:disabled)'))
    const target = direction ? cells[cells.indexOf(root.current) + direction] : root.current
    target?.querySelector<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled)')?.focus()
    focusRequest.current = null
  }, [draft, disabled])
  const save = (next: { text: string; rev: number }, direction?: number) => {
    finishing.current = true
    setSaving(true)
    // Keep the revision from edit start, even if an Agent delivered a new row while the user was typing.
    const finish = () => {
      setConflict(false)
      setDraft(null)
      if (direction !== undefined || root.current?.contains(document.activeElement)) focus(direction)
    }
    void onSave(next.text, next.rev).then(finish, error => {
      if (conflictRows(error)) setConflict(true)
      setDraft({ ...next })
    }).finally(() => { finishing.current = false; setSaving(false) })
  }
  const commit = (direction?: number) => {
    if (!draft || finishing.current || conflict) return
    save(draft, direction)
  }
  const keepMine = () => {
    if (!draft || finishing.current) return
    // Until the newer row arrives, overwriting would only send the same stale revision again.
    if (rev <= draft.rev) return
    setConflict(false)
    onResolved?.()
    save({ text: draft.text, rev })
  }
  const discard = () => { setConflict(false); setDraft(null); onResolved?.(); focus() }
  return <div ref={root} data-script-cell className={`vis-script-cell${draft ? ' is-editing' : ''}`}>
    {draft && conflict ? <DraftConflictNotice writer={writer} latest={value} onKeepMine={keepMine} onDiscard={discard} /> : null}
    {draft ? <ScriptAssetInput value={draft.text} assets={assets} label={label} disabled={disabled || saving}
      onChange={text => setDraft(current => current ? { ...current, text } : null)} onCommit={commit}
      onCancel={() => {
        // Escape must not drop a draft that is waiting on the author's conflict choice.
        if (conflict) return
        finishing.current = true; setDraft(null); focus(); requestAnimationFrame(() => { finishing.current = false })
      }} />
      : <button className="vis-script-cell-value" aria-label={label} disabled={disabled} onClick={() => { finishing.current = false; setDraft({ text: value, rev }) }}><span><AssetText text={value} assets={assets} /></span></button>}
  </div>
}
