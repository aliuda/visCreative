import { NodeToolbar, useViewport } from '@xyflow/react'
import { type ComponentProps, type RefObject, useLayoutEffect, useRef } from 'react'
import { placeFloatingToolbar } from './toolbar'
import { visibleArea } from './visible-area'

/** Keep node actions reachable when their anchor is panned behind fixed canvas controls. */
export function FloatingNodeToolbar({ children, beside, ...props }: ComponentProps<typeof NodeToolbar> & {
  /** The control this opened from. It stays uncovered and the card does not have to: with no room outside, the content opens over the card */
  beside?: RefObject<HTMLElement | null>
}) {
  const content = useRef<HTMLDivElement>(null)
  const { x, y, zoom } = useViewport()
  useLayoutEffect(() => {
    const element = content.current
    if (!element) return
    const canvas = element.closest('.react-flow')
    if (!canvas) return
    const host = canvas.closest('[data-canvas-surface]') ?? canvas.parentElement
    const visible = visibleArea(canvas)
    const update = () => {
      element.style.translate = '0px 0px'
      const bounds = element.getBoundingClientRect()
      const area = visible.getBoundingClientRect()
      const nodeId = element.closest('.react-flow__node-toolbar')?.getAttribute('data-id')
      // This runs on every pan and zoom frame while a toolbar is open; a native attribute match avoids copying every card.
      const anchor = nodeId ? canvas.querySelector(`.react-flow__node[data-id="${CSS.escape(nodeId)}"]`) : null
      const obstacles = [
        ...(host?.querySelectorAll('[data-canvas-obstacle]') ?? []),
        ...(beside ? beside.current ? [beside.current] : [] : anchor ? [anchor, ...anchor.querySelectorAll('.vis-node-label')] : []),
        ...canvas.querySelectorAll('.vis-node-version-strip'),
      ].filter(target => !element.contains(target)).map(target => target.getBoundingClientRect())
        // A control the current layout hides has an empty box at the origin
        .filter(rect => rect.width > 0 && rect.height > 0)
      const { x: dx, y: dy } = placeFloatingToolbar(bounds, area, obstacles)
      element.style.translate = `${dx}px ${dy}px`
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    observer.observe(canvas)
    observer.observe(visible)
    for (const obstacle of host?.querySelectorAll('[data-canvas-obstacle]') ?? []) observer.observe(obstacle)
    return () => observer.disconnect()
  }, [x, y, zoom, children, beside])
  return <NodeToolbar {...props}><div ref={content}>{children}</div></NodeToolbar>
}
