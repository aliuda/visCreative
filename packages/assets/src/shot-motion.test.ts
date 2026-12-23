import { describe, expect, it } from 'vitest'
import { createShotMotionTracker, shakePercent, shotShakePercent } from './shot-motion'
import { SHAKE_SAMPLE, shakeVectors } from './shot-vectors'

function renderPatternFrame(width: number, height: number, shiftX: number, shiftY: number): Uint8Array {
  const frame = new Uint8Array(width * height)
  for (let y = 0; y < height; y++) {
    const sy = y + shiftY
    for (let x = 0; x < width; x++) {
      const sx = x + shiftX
      const v =
        128 +
        50 * Math.sin(sx * 0.19) +
        35 * Math.cos(sy * 0.27) +
        25 * Math.sin((sx + sy) * 0.11) +
        15 * Math.cos((sx - sy) * 0.31)
      frame[y * width + x] = Math.max(0, Math.min(255, Math.round(v)))
    }
  }
  return frame
}

describe('shakePercent', () => {
  for (const vector of shakeVectors) {
    it(vector.name, () => {
      const actual = shakePercent(vector.shifts)
      if (vector.expected === null) expect(actual).toBeNull()
      else expect(actual).toBeCloseTo(vector.expected, 6)
    })
  }
})

describe('createShotMotionTracker', () => {
  const { width, height, stepMs } = SHAKE_SAMPLE

  it('scores locked frames as 0 shake', () => {
    const tracker = createShotMotionTracker(width, height, stepMs)
    const frame = renderPatternFrame(width, height, 0, 0)
    for (let i = 0; i < 6; i++) tracker.push(frame)
    const shake = shotShakePercent(tracker.finish(), 0, 6 * stepMs, true)
    expect(shake).toBe(0)
  })

  it('keeps a steady sub-pixel pan near 0 shake', () => {
    const tracker = createShotMotionTracker(width, height, stepMs)
    for (let i = 0; i < 10; i++) {
      tracker.push(renderPatternFrame(width, height, i * 1.5, i * 0.6))
    }
    const shake = shotShakePercent(tracker.finish(), 0, 10 * stepMs, true)
    expect(shake).not.toBeNull()
    expect(shake!).toBeLessThan(0.15)
  })

  it('scores jittered motion high even across arbitrary chunk boundaries', () => {
    const tracker = createShotMotionTracker(width, height, stepMs)
    const frames: Buffer[] = []
    for (let i = 0; i < 10; i++) {
      const jitterX = i % 2 === 0 ? 4 : -4
      const jitterY = i % 2 === 0 ? -2 : 2
      frames.push(Buffer.from(renderPatternFrame(width, height, jitterX, jitterY)))
    }
    const stream = Buffer.concat(frames)
    for (let offset = 0; offset < stream.length; offset += 1777) {
      tracker.push(stream.subarray(offset, offset + 1777))
    }
    const shake = shotShakePercent(tracker.finish(), 0, 10 * stepMs, true)
    expect(shake).not.toBeNull()
    expect(shake!).toBeGreaterThan(3)
  })

  it('handles flat black frames without NaN', () => {
    const tracker = createShotMotionTracker(width, height, stepMs)
    const black = new Uint8Array(width * height)
    for (let i = 0; i < 5; i++) tracker.push(black)
    const shake = shotShakePercent(tracker.finish(), 0, 5 * stepMs, true)
    expect(shake).toBe(0)
  })

  it('excludes frame shifts that cross a shot boundary', () => {
    const shifts = [
      { fromMs: 0, toMs: 80, x: 0, y: 0 },
      { fromMs: 80, toMs: 160, x: 0, y: 0 },
      { fromMs: 160, toMs: 240, x: 0.25, y: 0.25 },
      { fromMs: 240, toMs: 320, x: 0, y: 0 },
      { fromMs: 320, toMs: 400, x: 0, y: 0 },
    ]
    expect(shotShakePercent(shifts, 0, 200)).toBe(0)
    expect(shotShakePercent(shifts, 200, 400, true)).toBe(0)
  })
})
