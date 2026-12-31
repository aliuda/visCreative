import { Panel } from '@xyflow/react'
import { type ReactNode, useLayoutEffect, useRef } from 'react'

const GAP = 8

/**
 * The lower left corner, for one small display of the host. It gives way to everything else: a narrow canvas moves the tools here and
 * a floating dock covers part of them (both in canvas.css), and any other fixed control may stand in its place (measured here).
 * Its own box stays mounted without a size while hidden. A toolbar that is already open observes only the obstacles it found then.
 */
export function CanvasHud({ children }: { children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = panel.current
    const inner = content.current
    const canvas = element?.closest('.react-flow')
    if (!element || !inner || !canvas) return
    const host = canvas.closest('[data-canvas-surface]') ?? canvas.parentElement ?? canvas
    let observed = new Set<Element>()
    const update = () => {
      // Controls come and go, so look them up on every pass. Selected cards are the author's content, not a control that needs the corner.
      const obstacles = [...host.querySelectorAll('[data-canvas-obstacle]')].filter(target => target !== element && target.getAttribute('data-canvas-obstacle') !== 'selection')
      const targets = new Set<Element>([canvas, inner, ...obstacles])
      if (targets.size !== observed.size || [...targets].some(target => !observed.has(target))) {
        for (const target of observed) if (!targets.has(target)) resize.unobserve(target)
        for (const target of targets) if (!observed.has(target)) resize.observe(target)
        observed = targets
        // A control can also move without a new size. Observing the same target again only replaces its options
        moves.disconnect()
        for (const target of obstacles) moves.observe(target, { attributes: true, attributeFilter: ['style', 'class'] })
      }
      // Hidden, the panel keeps its corner, so where the display would stand follows from its own size
      const { left, bottom } = element.getBoundingClientRect()
      const right = left + inner.offsetWidth, top = bottom - inner.offsetHeight
      element.toggleAttribute('data-yields', obstacles.some(target => {
        const rect = target.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0 && rect.left < right + GAP && rect.right > left - GAP && rect.top < bottom + GAP && rect.bottom > top - GAP
      }))
    }
    // Resize callbacks run before paint, so a new display is never drawn over a control first
    const resize = new ResizeObserver(update)
    const moves = new MutationObserver(update)
    const controls = new MutationObserver(update)
    for (const parent of new Set([canvas, canvas.parentElement ?? canvas, host])) controls.observe(parent, { childList: true })
    const marks = new MutationObserver(update)
    marks.observe(host, { subtree: true, attributes: true, attributeFilter: ['data-canvas-obstacle'] })
    update()
    return () => {
      resize.disconnect()
      moves.disconnect()
      controls.disconnect()
      marks.disconnect()
    }
  }, [])
  return <Panel ref={panel} position="bottom-left" className="vis-canvas-hud" data-canvas-obstacle="bottom"><div ref={content} className="vis-canvas-hud-content">{children}</div></Panel>
}
