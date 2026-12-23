import type { CanvasHistoryActions } from '@vis/canvas-ui'
import { describeError, messagesFor, useLocale, type Locale } from '@vis/ui-kit'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Notice } from './actions'
import { messages } from './messages'
import type { SpaceConnection } from './space'

type Direction = 'undo' | 'redo'
type Notify = (notice: Omit<Notice, 'id'>) => void

/** One subject for both histories, so quick steps leave a single notice */
const HISTORY_NOTICE = { kind: 'info', key: 'history', durationMs: 2400 } as const

/** "Undone" with Redo beside it, or the reverse. The canvas and the timeline share the wording, never the history. */
export function historyNotice(direction: Direction, reverse: () => void, locale: Locale): Omit<Notice, 'id'> {
  const m = messagesFor(messages, locale)
  return { ...HISTORY_NOTICE, text: direction === 'undo' ? m.undone : m.redone, action: { label: direction === 'undo' ? m.redo : m.undo, run: reverse } }
}

/** Mod+Z, Mod+Shift+Z and Ctrl+Y; anything else is not a history key */
export function historyKey(event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>): Direction | null {
  if (event.altKey) return null
  const key = event.key.toLowerCase()
  if ((event.metaKey || event.ctrlKey) && key === 'z') return event.shiftKey ? 'redo' : 'undo'
  return event.ctrlKey && key === 'y' && !event.shiftKey ? 'redo' : null
}

export type CanvasHistoryOptions = {
  conn: SpaceConnection
  /** Off while the author cannot write or another editor owns the keys; steps asked for then are dropped */
  enabled: boolean
  /** Targets whose keys belong to another panel of this host; text fields are always left alone */
  ignores(target: EventTarget | null): boolean
  notify: Notify
}

/**
 * Runs canvas.undo and canvas.redo one at a time, so notices appear in the order of the results. `current` answers null
 * once the host is gone. The server's description of a step is always Chinese and is never shown.
 */
export function createCanvasHistory(current: () => (CanvasHistoryOptions & { locale: Locale }) | null): CanvasHistoryActions {
  let queue = Promise.resolve()
  const step = (direction: Direction, onlyIn?: string) => {
    const asked = current()
    if (!asked?.enabled) return
    const { conn } = asked
    const projectId = conn.getView().space?.spaceId
    // The connection follows the open project: a step meant for one project must never reach the next.
    const sameProject = () => conn.getView().space?.spaceId === projectId
    if (onlyIn !== undefined && onlyIn !== projectId) return
    queue = queue.then(async () => {
      if (!current() || !sameProject()) return
      try {
        const result = await conn.rpc.call<{ operationId: string } | { nothing: true }>(`canvas.${direction}`, { requestId: `web-${crypto.randomUUID()}` })
        const now = current()
        if (!now || !sameProject()) return
        const m = messagesFor(messages, now.locale)
        now.notify('nothing' in result
          ? { ...HISTORY_NOTICE, text: m.nothingTo(m[direction]) }
          : historyNotice(direction, () => step(direction === 'undo' ? 'redo' : 'undo', projectId), now.locale))
      } catch (error) {
        const now = current()
        if (!now) return
        const m = messagesFor(messages, now.locale)
        now.notify({ kind: 'error', text: m.failed(m[direction], describeError(error, now.locale)) })
      }
    })
  }
  return { undo: () => step('undo'), redo: () => step('redo') }
}

/**
 * The canvas history of a local or cloud project for the keyboard, the canvas buttons and the notice. The returned object
 * never changes, so passing it to the memoized canvas costs no render.
 */
export function useCanvasHistory(options: CanvasHistoryOptions): CanvasHistoryActions {
  const { locale } = useLocale()
  const live = useRef<(CanvasHistoryOptions & { locale: Locale }) | null>(null)
  useLayoutEffect(() => {
    live.current = { ...options, locale }
    return () => { live.current = null }
  })
  const [history] = useState(() => createCanvasHistory(() => live.current))
  const { enabled } = options
  useEffect(() => {
    if (!enabled) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return
      const target = event.target
      if (target instanceof HTMLElement && (target.isContentEditable || target.matches('input, textarea'))) return
      if (live.current?.ignores(target)) return
      const direction = historyKey(event)
      if (!direction) return
      event.preventDefault()
      history[direction]()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [enabled, history])
  return history
}
