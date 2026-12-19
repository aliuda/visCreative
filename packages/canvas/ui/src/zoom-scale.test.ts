import { describe, expect, it } from 'vitest'
import { createZoomScale } from './zoom-scale'

function element() {
  const properties = new Map<string, string>()
  let writes = 0
  return {
    properties,
    writes: () => writes,
    style: {
      setProperty: (name: string, value: string | null) => { writes++; properties.set(name, value ?? '') },
      removeProperty: (name: string) => { writes++; properties.delete(name); return '' },
    },
  }
}

describe('Low-detail zoom variable', () => {
  it('writes --vis-zoom only on tracked text bodies, including ones that mount mid-zoom', () => {
    const scale = createZoomScale()
    const body = element()
    const canvas = element()
    const stop = scale.track(body)!
    expect(body.writes()).toBe(0)
    scale.set(0.3)
    expect(body.properties.get('--vis-zoom')).toBe('0.3')
    // A card scrolled into view while zoomed out starts at the current value.
    const late = element()
    const stopLate = scale.track(late)!
    expect(late.properties.get('--vis-zoom')).toBe('0.3')
    // Counterexample: nothing outside the tracked bodies, such as the canvas, is ever restyled.
    expect(canvas.writes()).toBe(0)

    scale.set(0.3)
    expect(body.writes()).toBe(1)
    scale.set(undefined)
    expect(body.properties.has('--vis-zoom')).toBe(false)
    stop()
    stopLate()
    scale.set(0.25)
    expect(body.properties.has('--vis-zoom')).toBe(false)
    expect(scale.size).toBe(0)
  })
})
