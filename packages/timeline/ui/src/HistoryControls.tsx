import { useMessages } from '@vis/ui-kit'
import { useCallback, useLayoutEffect, useRef } from 'react'
import { historyKeys, historyMessages } from './history-messages'
import type { TimelineDraft, TimelineEditorHost } from './types'
import './history-controls.css'

/** What the draft's own undo stack allows now: both false during a save conflict and while a read-only snapshot is on screen */
export type UndoRedoState = { canUndo: boolean; canRedo: boolean }

type Direction = 'undo' | 'redo'
type Live = { draft: TimelineDraft; onHistory: TimelineEditorHost['onHistory'] }

export function undoRedoState(draft: TimelineDraft): UndoRedoState {
  const open = !draft.conflict && !draft.readOnly
  return { canUndo: open && draft.canUndo, canRedo: open && draft.canRedo }
}

// Quick presses arrive before the next render. A read-only copy must not reach the draft underneath it.
const newest = (draft: TimelineDraft) => draft.readOnly ? draft : draft.latest?.() ?? draft

/**
 * One step through the draft's own stack, reported to the host only when the document changed. The way back works only
 * while the document is still the one this step left: after another edit it would revert that edit instead. `current`
 * answers null once the editor closed.
 */
export function stepHistory(direction: Direction, current: () => Live | null): void {
  const live = current()
  if (!live) return
  const before = newest(live.draft)
  if (!undoRedoState(before)[direction === 'undo' ? 'canUndo' : 'canRedo']) return
  before[direction]()
  const after = newest(live.draft).doc
  if (after === before.doc) return
  live.onHistory?.(direction, () => {
    const now = current()
    if (now && newest(now.draft).doc === after) stepHistory(direction === 'undo' ? 'redo' : 'undo', current)
  })
}

/** The same step for the toolbar buttons and the keyboard */
export function useTimelineHistory(draft: TimelineDraft, onHistory: TimelineEditorHost['onHistory']): (direction: Direction) => void {
  const live = useRef<Live | null>(null)
  useLayoutEffect(() => {
    live.current = { draft, onHistory }
    return () => { live.current = null }
  }, [draft, onHistory])
  return useCallback(direction => stepHistory(direction, () => live.current), [])
}

const Icon = ({ path }: { path: string }) => <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d={path} /></svg>

/**
 * Undo and redo as the first group of the timeline toolbar. aria-disabled instead of disabled: a button that disables
 * itself on the last undo would drop the keyboard focus.
 */
export function HistoryControls({ draft, onHistory }: { draft: TimelineDraft; onHistory: TimelineEditorHost['onHistory'] }) {
  const m = useMessages(historyMessages)
  const step = useTimelineHistory(draft, onHistory)
  const { canUndo, canRedo } = undoRedoState(draft)
  const keys = historyKeys()
  return <>
    <div className="vis-tl-history" role="group" aria-label={m.history}>
      <button type="button" aria-label={m.undo} title={m.undoTitle(keys.undo)} aria-keyshortcuts={keys.undoAria} aria-disabled={!canUndo} onClick={() => step('undo')}><Icon path="M6 3 3 6l3 3M3 6h6.5a3.5 3.5 0 0 1 0 7H6" /></button>
      <button type="button" aria-label={m.redo} title={m.redoTitle(keys.redo)} aria-keyshortcuts={keys.redoAria} aria-disabled={!canRedo} onClick={() => step('redo')}><Icon path="m10 3 3 3-3 3m3-3H6.5a3.5 3.5 0 0 0 0 7H10" /></button>
    </div>
    <span className="vis-tl-toolbar-divider" />
  </>
}
