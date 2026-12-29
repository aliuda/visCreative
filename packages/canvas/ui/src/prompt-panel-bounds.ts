import { useLayoutEffect, type RefObject } from 'react'
import { visibleArea } from './visible-area'

type Point = { left: number; top: number }
type Rect = Point & { right: number; bottom: number }
/** `fixed` canvas controls and the card's `own` parts must stay clear; the minimap can step aside; other cards may be covered. */
export type PanelObstacle = { rect: Rect; kind: 'fixed' | 'minimap' | 'own' | 'card' | 'neighbor' }

const WEIGHT = { fixed: 100, minimap: 0, own: 100, card: 4, neighbor: 2 }

/** Bubbles from a prompt panel after each placement: its popovers size themselves from where the panel sits, and it moves after the window's own resize event. */
export const PANEL_PLACED = 'vis-prompt-panel-placed'

/** Picks where a prompt panel goes, given its natural spot `bounds` under the card, and whether the minimap has to make room. */
export function placePromptPanel(bounds: Rect, area: Rect, anchor: Rect | undefined, avoid: readonly PanelObstacle[]): Point & { coversMinimap: boolean } {
  const width = bounds.right - bounds.left
  const height = bounds.bottom - bounds.top
  const clamp = (left: number, top: number): Point => ({
    left: Math.max(area.left + 8, Math.min(left, area.right - width - 8)),
    top: Math.max(area.top + 8, Math.min(top, area.bottom - height - 8)),
  })
  const overlap = ({ left, top }: Point, rect: Rect) => Math.max(0, Math.min(left + width, rect.right + 8) - Math.max(left, rect.left - 8))
    * Math.max(0, Math.min(top + height, rect.bottom + 8) - Math.max(top, rect.top - 8))
  const clearOf = (...kinds: PanelObstacle['kind'][]) => (point: Point) => !avoid.some(item => kinds.includes(item.kind) && overlap(point, item.rect) > 0)
  const distance = (point: Point) => Math.hypot(point.left - bounds.left, point.top - bounds.top)
  const score = (point: Point) => avoid.reduce((sum, item) => sum + overlap(point, item.rect) * WEIGHT[item.kind], 0) + distance(point)
  // Equal costs keep the earlier candidate.
  const least = (points: Point[], cost: (point: Point) => number) => points.map(point => ({ point, cost: cost(point) })).reduce((best, item) => item.cost < best.cost ? item : best).point
  const settle = (point: Point) => ({ ...point, coversMinimap: !clearOf('minimap')(point) })

  // Docked below, above, then beside the card. Stay attached whenever a side keeps the card, its controls and fixed canvas
  // controls clear, choosing the side that covers the least of neighbouring cards; the minimap yields before the panel leaves the card.
  const attached = [clamp(bounds.left, bounds.top)]
  if (anchor) attached.push(clamp(bounds.left, anchor.top - height - 16), clamp(anchor.left - width - 16, anchor.top), clamp(anchor.right + 16, anchor.top))
  const free = attached.filter(clearOf('fixed', 'own', 'card'))
  const beside = free.filter(clearOf('minimap'))
  if (free.length) return settle(least(beside.length ? beside : free, score))

  // Otherwise slide along the card, the canvas edges and the fixed controls, and take the nearest clear spot.
  const fixed = avoid.filter(item => item.kind === 'fixed').map(item => item.rect)
  const lefts = [...attached.map(point => point.left), area.left + 8, area.right - width - 8, ...fixed.flatMap(rect => [rect.left - width - 8, rect.right + 8])]
  const tops = [...attached.map(point => point.top), area.top + 8, area.bottom - height - 8, ...fixed.flatMap(rect => [rect.top - height - 8, rect.bottom + 8])]
  const candidates = lefts.flatMap(left => tops.map(top => clamp(left, top)))
  const clear = candidates.filter(clearOf('fixed', 'own', 'card'))
  if (clear.length) return settle(least(clear, distance))
  // Covering part of the card is better than putting the send button under a fixed control.
  const reachable = candidates.filter(clearOf('fixed'))
  return settle(least(reachable.length ? reachable : candidates, score))
}

/** Keep a prompt panel next to its card, inside the canvas and clear of fixed canvas controls while either moves or grows. */
export function usePromptPanelBounds(root: RefObject<HTMLElement | null>, enabled: boolean): void {
  useLayoutEffect(() => {
    const element = root.current
    if (!element) return
    element.style.translate = ''
    if (!enabled) return
    const canvas = element.closest<HTMLElement>('.react-flow')
    const toolbar = element.closest('.react-flow__node-toolbar')
    if (!canvas || !toolbar) return
    const host = canvas.closest('[data-canvas-surface]') ?? canvas.parentElement ?? canvas
    const panel = element.matches('.vis-prompt-panel') ? element : element.querySelector('.vis-prompt-panel')
    const visible = visibleArea(canvas)
    let observed = new Set<Element>()
    const update = () => {
      // Controls come and go while the panel is open, so look them up on every pass.
      const obstacles = [...host.querySelectorAll('[data-canvas-obstacle]')]
      const targets = new Set<Element>([element, canvas, visible, ...obstacles])
      for (const target of observed) if (!targets.has(target)) resize.unobserve(target)
      for (const target of targets) if (!observed.has(target)) resize.observe(target)
      observed = targets
      const area = visible.getBoundingClientRect()
      element.style.setProperty('--vis-prompt-max-height', `${Math.min(360, area.height - 24)}px`)
      // An open popover turns clipping off and may lift the height cap, so keep the answer from before it opened.
      if (panel && getComputedStyle(panel).overflowY !== 'visible') panel.toggleAttribute('data-scrolls', panel.scrollHeight > panel.clientHeight + 1)
      element.style.translate = '0px 0px'
      const bounds = element.getBoundingClientRect()
      const nodeId = toolbar.getAttribute('data-id')
      const cards = [...canvas.querySelectorAll<HTMLElement>('.react-flow__node:not(.react-flow__node-frame)')]
      const anchor = cards.find(card => card.getAttribute('data-id') === nodeId)?.getBoundingClientRect()
      const controls = [...canvas.querySelectorAll('.vis-node-version-strip, .vis-operations-toolbar, .vis-node-label, .vis-node-extend')]
      // Labels and handles of other cards are covered along with their card; only this node's controls and fixed canvas controls must stay clear.
      const ownControl = (target: Element) => { const card = target.closest('.react-flow__node'); return !card || card.getAttribute('data-id') === nodeId }
      const avoid: PanelObstacle[] = [
        ...obstacles.map(target => ({ rect: target.getBoundingClientRect(), kind: target.getAttribute('data-canvas-obstacle') === 'minimap' ? 'minimap' as const : 'fixed' as const })),
        ...controls.map(target => ({ rect: target.getBoundingClientRect(), kind: ownControl(target) ? 'own' as const : 'neighbor' as const })),
      ]
      // Off-screen cards can never overlap a candidate, which is always clamped inside the canvas.
      for (const card of cards) {
        const rect = card.getBoundingClientRect()
        if (rect.right > area.left && rect.left < area.right && rect.bottom > area.top && rect.top < area.bottom) avoid.push({ rect, kind: card.getAttribute('data-id') === nodeId ? 'card' : 'neighbor' })
      }
      // A control in a hidden layout has an empty box at the origin.
      const best = placePromptPanel(bounds, area, anchor, avoid.filter(item => item.rect.right > item.rect.left && item.rect.bottom > item.rect.top))
      element.style.translate = `${best.left - bounds.left}px ${best.top - bounds.top}px`
      canvas.toggleAttribute('data-minimap-yields', best.coversMinimap)
      element.dispatchEvent(new Event(PANEL_PLACED, { bubbles: true }))
    }
    // React Flow rewrites the toolbar style on every pan or zoom frame; coalesce those into one layout pass per frame.
    let frame = 0
    const schedule = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; update() }) }
    // Resize callbacks run before paint; waiting for the next frame would show a grown panel over the toolbar first.
    const resize = new ResizeObserver(() => update())
    const movement = new MutationObserver(schedule)
    movement.observe(toolbar, { attributes: true, attributeFilter: ['style'] })
    const nodeLayer = canvas.querySelector('.react-flow__nodes')
    if (nodeLayer) movement.observe(nodeLayer, { childList: true })
    // Fixed controls are children of the canvas, its wrapper or the surface; watching whole subtrees would react to every card edit.
    for (const parent of new Set([canvas, canvas.parentElement ?? canvas, host])) movement.observe(parent, { childList: true })
    const marks = new MutationObserver(schedule)
    marks.observe(host, { subtree: true, attributes: true, attributeFilter: ['data-canvas-obstacle'] })
    update()
    return () => {
      cancelAnimationFrame(frame)
      resize.disconnect()
      movement.disconnect()
      marks.disconnect()
      element.style.translate = ''
      element.style.removeProperty('--vis-prompt-max-height')
      canvas.removeAttribute('data-minimap-yields')
    }
  }, [root, enabled])
}
