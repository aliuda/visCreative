import { useLayoutEffect, useState, type RefObject } from 'react'

// RFC 0064: where the guide may stand. It never covers undo, the tool bar or the zoom bar, so it asks where they really are:
// their place depends on the window, the dock, the language and a dozen style steps.

export type Box = { left: number; top: number; right: number; bottom: number }
export type GuideMeasure = {
  /** The canvas area of the app; the other boxes are relative to it */
  width: number; height: number
  /** What a floating dock covers of it on the right */
  inset: number
  history?: Box | undefined; toolbar?: Box | undefined; navigation?: Box | undefined
}
export type GuideLayout = {
  /** card floats over the canvas; dock means there is no room for it there, so it moves into the open dock or becomes a pill */
  place: 'card' | 'dock'
  width: number
  bottom: number
  /** Bottom edge of the pill, above every control at the lower left */
  pillBottom: number
  coach: { left: number; top: number; width: number }
}

export const GUIDE_WIDTH = 300
/** Below this a card would cover the controls that a narrow canvas stacks along its left edge */
export const GUIDE_MIN_ROOM = 360
const WIDE_ROOM = 1120
const EDGE = 16
const GAP = 12

export function guideLayout({ width, height, inset, history, toolbar, navigation }: GuideMeasure): GuideLayout {
  const room = width - inset
  const cardWidth = Math.min(GUIDE_WIDTH, room - 2 * EDGE)
  // Beside the tool bar when it leaves room, else above it
  const beside = room >= WIDE_ROOM && (!toolbar || toolbar.left >= EDGE + cardWidth + GAP)
  const lift = (box: Box | undefined, over: number) => box && box.left < over ? height - box.top + GAP : EDGE
  const bottom = beside ? EDGE : Math.max(72, lift(toolbar, EDGE + cardWidth), lift(navigation, EDGE + cardWidth))
  // Beside undo and redo while the words still get a readable width, else below them
  const left = Math.max(14, (history?.right ?? 0) + 10)
  const aside = room - left - 14 >= 260
  return {
    place: room >= GUIDE_MIN_ROOM ? 'card' : 'dock',
    width: cardWidth, bottom,
    pillBottom: Math.max(lift(toolbar, EDGE + 160), lift(navigation, EDGE + 160)),
    coach: aside ? { left, top: 8, width: Math.min(GUIDE_WIDTH, room - left - 14) }
      : { left: 14, top: (history?.bottom ?? 0) + 8, width: Math.min(GUIDE_WIDTH, room - 28) },
  }
}

const CONTROLS = { history: '.vis-canvas-history', toolbar: '.vis-canvas-toolbar', navigation: '.vis-canvas-navigation' } as const

function measure(stage: HTMLElement): GuideMeasure {
  const origin = stage.getBoundingClientRect()
  const box = (selector: string): Box | undefined => {
    const rect = stage.querySelector(selector)?.getBoundingClientRect()
    return rect && rect.width ? { left: rect.left - origin.left, top: rect.top - origin.top, right: rect.right - origin.left, bottom: rect.bottom - origin.top } : undefined
  }
  return { width: origin.width, height: origin.height, inset: parseFloat(getComputedStyle(stage).getPropertyValue('--vis-dock-inset')) || 0,
    history: box(CONTROLS.history), toolbar: box(CONTROLS.toolbar), navigation: box(CONTROLS.navigation) }
}

/** Measured again whenever the canvas area, one of its controls or the dock over it changes. null while the guide is not shown. */
export function useGuideLayout(stage: RefObject<HTMLElement | null>, active: boolean): GuideLayout | null {
  const [layout, setLayout] = useState<GuideLayout | null>(null)
  useLayoutEffect(() => {
    const element = stage.current
    if (!active || !element) { setLayout(null); return }
    let frame = 0
    const observed = new Set<Element>()
    const update = () => {
      frame = 0
      // The canvas mounts its controls after the area itself
      const controls = Object.values(CONTROLS).map(selector => element.querySelector(selector))
      for (const control of controls) if (control && !observed.has(control)) { observed.add(control); resize.observe(control) }
      const next = guideLayout(measure(element))
      setLayout(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next)
      if (controls.some(control => !control)) schedule()
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update) }
    const resize = new ResizeObserver(schedule)
    resize.observe(element)
    // The dock writes what it covers on the element around the canvas area and the dock (RightDock)
    const dock = new MutationObserver(schedule)
    const main = element.closest('.app-main')
    if (main) dock.observe(main, { attributes: true, attributeFilter: ['style', 'data-canvas-room'] })
    update()
    return () => { cancelAnimationFrame(frame); resize.disconnect(); dock.disconnect() }
  }, [stage, active])
  return layout
}
