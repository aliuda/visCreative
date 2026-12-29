import { describe, expect, it, vi } from 'vitest'
import { CARD_CHROME_ZOOM, createCanvasZoom, FRAME_TITLE_ZOOM, frameHeaderScale, nextSummary, nodeLabelScale, zoomStep } from './canvas-detail'

describe('Readable zoom contract', () => {
  it('enters the summary below 0.70 and leaves it from 0.73', () => {
    expect([0.69, 0.7, 0.72].map(zoom => nextSummary(false, zoom))).toEqual([true, false, false])
    expect([0.7, 0.729, 0.73].map(zoom => nextSummary(true, zoom))).toEqual([true, true, false])
  })

  it('keeps titles readable at every zoom, at most a step larger than their target', () => {
    for (let zoom = 0.2; zoom <= 1; zoom += 0.001) {
      const [frame, label] = [14 * zoom * frameHeaderScale(zoom), 11 * zoom * nodeLabelScale(zoom)]
      expect(frame).toBeGreaterThanOrEqual(12 - 1e-6)
      if (zoom < FRAME_TITLE_ZOOM) expect(frame).toBeLessThan(12 * 1.091)
      expect(label).toBeGreaterThanOrEqual(11 - 1e-6)
      expect(label).toBeLessThan(11 * 1.091)
    }
    // Zoomed in, the picture grows and the label above it does not
    for (let zoom = 1; zoom <= 4; zoom += 0.01) expect(11 * zoom * nodeLabelScale(zoom)).toBeLessThan(11 * 1.091)
  })

  it('steps the zoom text compensates for eight times per halving', () => {
    const steps = new Set(Array.from({ length: 500 }, (_, index) => zoomStep(1 - index / 1000)))
    expect(steps.size).toBe(9)
    // A step maps to itself, so rounding cannot drift.
    for (const step of steps) expect(zoomStep(step)).toBeCloseTo(step, 12)
  })

  it('scales nothing at rest and stops growing at zoom 0.2', () => {
    expect(frameHeaderScale(FRAME_TITLE_ZOOM)).toBe(1)
    expect(frameHeaderScale(2)).toBe(1)
    expect(nodeLabelScale(1)).toBe(1)
    expect(frameHeaderScale(0.05)).toBe(frameHeaderScale(0.2))
    expect(nodeLabelScale(0.05)).toBe(nodeLabelScale(0.2))
  })
})

describe('Canvas zoom state', () => {
  const element = () => {
    const values: string[] = []
    return { values, hidden: false, style: { setProperty: (_name: string, value: string | null) => { values.push(value ?? '') }, removeProperty: () => { values.push('removed'); return '' } } }
  }

  it('switches once per crossing and holds its answer between 0.70 and 0.73', () => {
    const zoom = createCanvasZoom(1)
    const changed = vi.fn()
    const stop = zoom.subscribe(changed)
    for (const value of [0.72, 0.7, 0.725, 0.701]) zoom.set(value)
    expect(zoom.level().summary).toBe(false)
    expect(changed).not.toHaveBeenCalled()
    zoom.set(0.69)
    const level = zoom.level()
    for (const value of [0.7, 0.72, 0.701, 0.729]) zoom.set(value)
    // The same object: nothing that reads the level renders while the zoom hovers near the edge.
    expect(zoom.level()).toBe(level)
    expect(level).toEqual({ summary: true, low: false })
    expect(changed).toHaveBeenCalledTimes(1)
    zoom.set(0.73)
    expect(zoom.level().summary).toBe(false)
    expect(changed).toHaveBeenCalledTimes(2)
    stop()
    zoom.set(0.5)
    expect(changed).toHaveBeenCalledTimes(2)
  })

  it('keeps the card chrome until 0.40 and starts from the zoom it mounts at', () => {
    expect(createCanvasZoom(0.5).level()).toEqual({ summary: true, low: false })
    expect(createCanvasZoom(CARD_CHROME_ZOOM).level().low).toBe(false)
    expect(createCanvasZoom(0.39).level()).toEqual({ summary: true, low: true })
    expect(createCanvasZoom(0.72).level().summary).toBe(false)
  })

  it('writes the zoom only where that element scales, once per step, and stops at 0.2', () => {
    const zoom = createCanvasZoom(1)
    const [text, frame, label] = [element(), element(), element()]
    zoom.trackText(text)
    zoom.trackers.frame(frame)
    zoom.trackers.label(label)
    for (const value of [0.9, 0.89, 0.8, 0.79, 0.5, 0.05, 0.2, 0.72, 1, 2]) zoom.set(value)
    const [at90, at80, at50, at20, at72] = [0.9, 0.8, 0.5, 0.2, 0.72].map(value => String(zoomStep(value)))
    expect(label.values).toEqual([at90, at80, at50, at20, at72, 'removed', '2'])
    expect(frame.values).toEqual([at80, at50, at20, at72, 'removed'])
    // Still the summary at 0.72 on the way back in, so its sizes still follow the zoom.
    expect(text.values).toEqual([at50, at20, at72, 'removed'])
  })

  it('hides metadata on cards narrower than 140 screen px', () => {
    const zoom = createCanvasZoom(1)
    const [wide, narrow] = [element(), element()]
    zoom.trackers.metadata(wide, 320)
    zoom.trackers.metadata(narrow, 100)
    expect([wide.hidden, narrow.hidden]).toEqual([false, true])
    zoom.set(0.43)
    expect([wide.hidden, narrow.hidden]).toEqual([true, true])
    zoom.set(1.4)
    expect([wide.hidden, narrow.hidden]).toEqual([false, false])
  })
})
