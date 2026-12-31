import { useEffect, useLayoutEffect, useRef, useState, type HTMLAttributes, type KeyboardEvent, type PointerEvent } from 'react'

const KEY_STEP = 20

type Drag = { x: number; start: number; width: number | null; owner: string | undefined; pointer: number; handle: Element }
export type EdgeBounds = {
  /** The width now, as the author sees it */
  width: number
  min: number
  max: number
  /** Panes that share the change, so the divider between them stays under the pointer */
  share?: number
}

/**
 * Resizes a panel by one of its edges. A drag stays in here until it ends, so it never renders the host, and it saves once.
 * Release, a lost pointer and a window that loses focus end it with the last width. Another owner or a closed panel drops it.
 */
export function useEdgeResize({ edge, open, owner, onCommit }: {
  /** The edge the handle is on. Pulling it away from the panel makes the panel wider. */
  edge: 'left' | 'right'
  open: boolean
  /** The project the width belongs to; a drag never outlives it */
  owner: string | undefined
  /** null asks for the default width again */
  onCommit(width: number | null): void
}) {
  const [width, setWidth] = useState<number | null>(null)
  const drag = useRef<Drag | null>(null)
  const outward = edge === 'right' ? 1 : -1

  const finish = useRef(() => {})
  finish.current = () => {
    const current = drag.current
    if (!current) return
    drag.current = null
    setWidth(null)
    if (current.handle.hasPointerCapture(current.pointer)) current.handle.releasePointerCapture(current.pointer)
    if (current.width !== null) onCommit(current.width)
  }

  // Another project can open under a held pointer, and closing the panel takes the handle away without an event. Either ends the
  // drag before anything is drawn. A drag from before any project was known goes to the first one, like every early change.
  useLayoutEffect(() => {
    const from = drag.current?.owner
    if (!drag.current || (open && (from === undefined || from === owner))) return
    drag.current = null
    setWidth(null)
  }, [owner, open])

  useEffect(() => {
    // The release goes to whichever window took the focus, and would leave the edge on the pointer
    const onBlur = () => finish.current()
    window.addEventListener('blur', onBlur)
    return () => window.removeEventListener('blur', onBlur)
  }, [])

  const handle = ({ width: start, min, max, share = 1 }: EdgeBounds): HTMLAttributes<HTMLElement> => {
    const clamp = (value: number) => Math.max(min, Math.min(max, value))
    const endPointer = (event: PointerEvent) => {
      if (drag.current?.pointer === event.pointerId) finish.current()
    }
    return {
      onPointerDown: (event: PointerEvent) => {
        if (drag.current || event.button !== 0) return
        event.preventDefault()
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { x: event.clientX, start, width: null, owner, pointer: event.pointerId, handle: event.currentTarget }
      },
      onPointerMove: (event: PointerEvent) => {
        const current = drag.current
        if (!current || current.pointer !== event.pointerId) return
        // Released where no event could reach the page
        if (event.buttons === 0) { finish.current(); return }
        if (current.width === null && event.clientX === current.x) return
        current.width = clamp(Math.round(current.start + outward * (event.clientX - current.x) / share))
        setWidth(current.width)
      },
      onPointerUp: endPointer,
      onPointerCancel: endPointer,
      onLostPointerCapture: endPointer,
      onDoubleClick: () => onCommit(null),
      onKeyDown: (event: KeyboardEvent) => {
        if (event.key === 'Enter') { event.preventDefault(); onCommit(null); return }
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault()
        onCommit(clamp(start + outward * (event.key === 'ArrowRight' ? KEY_STEP : -KEY_STEP)))
      },
    }
  }
  return { width, handle }
}
