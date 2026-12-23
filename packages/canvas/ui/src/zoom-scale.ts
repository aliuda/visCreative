import { createContext } from 'react'

type Styled = { readonly style: Pick<CSSStyleDeclaration, 'setProperty' | 'removeProperty'> }

/** A ref callback with React 19 cleanup that keeps `--vis-zoom` current on the element it is attached to. */
export type ZoomScaleRef = (element: Styled | null) => (() => void) | undefined

export type ZoomScale = {
  /** The zoom to compensate for, or undefined where nothing scales and the variable is removed. */
  set(value: number | undefined): void
  readonly track: ZoomScaleRef
  readonly size: number
}

/**
 * Writes `--vis-zoom` only on the elements whose styles read it. A custom property inherits, so writing it on the canvas
 * would restyle every element of every card on each zoom frame; written here it restyles a text body, a frame header or a card label.
 */
export function createZoomScale(): ZoomScale {
  const elements = new Set<Styled>()
  let current: number | undefined
  const write = (element: Styled) => {
    if (current === undefined) element.style.removeProperty('--vis-zoom')
    else element.style.setProperty('--vis-zoom', String(current))
  }
  return {
    set(value) {
      if (value === current) return
      current = value
      for (const element of elements) write(element)
    },
    track(element) {
      if (!element) return undefined
      elements.add(element)
      if (current !== undefined) write(element)
      return () => { elements.delete(element) }
    },
    get size() { return elements.size },
  }
}

type Hideable = { hidden: boolean }

export type WidthGate = {
  set(zoom: number): void
  /** Hides the element while a card this wide, in canvas units, is too narrow on screen */
  track(element: Hideable | null, width: number): (() => void) | undefined
}

/** Hides elements by the on-screen width of their card. It touches one only when its card crosses the limit, not per zoom frame. */
export function createWidthGate(minWidth: number): WidthGate {
  const elements = new Map<Hideable, number>()
  let current = 1
  const write = (element: Hideable, width: number) => {
    const hidden = width * current < minWidth
    if (element.hidden !== hidden) element.hidden = hidden
  }
  return {
    set(zoom) {
      current = zoom
      for (const [element, width] of elements) write(element, width)
    },
    track(element, width) {
      if (!element) return undefined
      elements.set(element, width)
      write(element, width)
      return () => { elements.delete(element) }
    },
  }
}

const untracked: ZoomScaleRef = () => undefined

/** Text cards rendered outside a canvas (no provider) never show the summary, so they track nothing. */
export const ZoomScaleContext = createContext<ZoomScaleRef>(untracked)
