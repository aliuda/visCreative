import { useMessages } from '@vis/ui-kit'
import { Panel } from '@xyflow/react'
import { historyKeys, historyMessages } from './history-messages'
import './history-controls.css'

/**
 * The host runs these against its own server-side history, one at a time, and reports the result in a notice. The client
 * cannot know whether anything is left to undo, so both are always callable. The timeline has a history of its own.
 */
export type CanvasHistoryActions = { undo(): void; redo(): void }

const Icon = ({ path }: { path: string }) => <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d={path} /></svg>

/** Undo and redo in their own panel at the top left of the canvas, clear of the tool and zoom bars. */
export function CanvasHistoryControls({ history }: { history: CanvasHistoryActions }) {
  const m = useMessages(historyMessages)
  const keys = historyKeys()
  return <Panel position="top-left" className="vis-canvas-history" role="group" aria-label={m.history} data-canvas-obstacle="top">
    <button type="button" aria-label={m.undo} title={m.undoTitle(keys.undo)} aria-keyshortcuts={keys.undoAria} onClick={() => history.undo()}><Icon path="M6 3 3 6l3 3M3 6h6.5a3.5 3.5 0 0 1 0 7H6" /></button>
    <button type="button" aria-label={m.redo} title={m.redoTitle(keys.redo)} aria-keyshortcuts={keys.redoAria} onClick={() => history.redo()}><Icon path="m10 3 3 3-3 3m3-3H6.5a3.5 3.5 0 0 0 0 7H10" /></button>
  </Panel>
}
