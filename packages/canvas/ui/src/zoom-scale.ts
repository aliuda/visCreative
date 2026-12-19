import { createContext } from 'react'

type Styled = { readonly style: Pick<CSSStyleDeclaration, 'setProperty' | 'removeProperty'> }

/** A ref callback with React 19 cleanup that keeps `--vis-zoom` current on the element it is attached to. */
export type ZoomScaleRef = (element: Styled | null) => (() => void) | undefined

export type ZoomScale = {
  /** The low-detail zoom, or undefined at normal detail where the variable is removed. */
  set(value: number | undefined): void
  readonly track: ZoomScaleRef
  readonly size: number
}

/**
 * Writes `--vis-zoom` only on the elements whose styles read it. A custom property inherits, so writing it on the canvas
 * would restyle every element of every card on each zoom frame; written here it restyles a text body and its summary.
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

const untracked: ZoomScaleRef = () => undefined

/** Text cards rendered outside a canvas (no provider) never enter low detail, so they track nothing. */
export const ZoomScaleContext = createContext<ZoomScaleRef>(untracked)
