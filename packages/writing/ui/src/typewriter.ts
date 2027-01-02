import type { Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'

/**
 * Compute the scrollTop needed to center the caret line vertically inside the editor scroller.
 */
export function typewriterScrollTop(caretTop: number, caretHeight: number, scrollerTop: number, scrollerHeight: number, currentScrollTop: number): number {
  const offsetInScroller = caretTop - scrollerTop + currentScrollTop
  return Math.max(0, Math.round(offsetInScroller + caretHeight / 2 - scrollerHeight / 2))
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** Scroll `view` so the main selection head sits vertically centered in the scroller, respecting reduced motion. */
export function centerCaretInView(view: EditorView): void {
  const head = view.state.selection.main.head
  const coords = view.coordsAtPos(head)
  if (!coords) return
  const scroller = view.scrollDOM
  const rect = scroller.getBoundingClientRect()
  if (!rect.height) return
  const target = typewriterScrollTop(coords.top, Math.max(1, coords.bottom - coords.top), rect.top, rect.height, scroller.scrollTop)
  if (Math.abs(scroller.scrollTop - target) <= 2) return
  if (prefersReducedMotion() || typeof scroller.scrollTo !== 'function') {
    scroller.scrollTop = target
  } else {
    scroller.scrollTo({ top: target, behavior: 'smooth' })
  }
}

/**
 * CodeMirror extension for Typewriter mode (RFC 0059 Phase 2): keeps the active caret line vertically centered
 * whenever the author types or moves the cursor, without fighting manual wheel scrolling.
 */
export function typewriterExtension(enabled: boolean): Extension {
  if (!enabled) return []
  return EditorView.updateListener.of(update => {
    if (!update.docChanged && !update.selectionSet) return
    requestAnimationFrame(() => {
      if (update.view.dom.isConnected) centerCaretInView(update.view)
    })
  })
}
