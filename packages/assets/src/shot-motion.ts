import { SHAKE_SAMPLE } from './shot-vectors'

export type FrameShift = {
  /** Timestamp of the earlier frame in ms */
  fromMs: number
  /** Timestamp of the later frame in ms */
  toMs: number
  /** Horizontal shift as a fraction of frame width */
  x: number
  /** Vertical shift as a fraction of frame height */
  y: number
}

// Minimum per-pixel variance in a 1D projection before shift estimation is meaningful; avoids noise on flat/black frames.
const MIN_PROJECTION_VARIANCE = 1e-2

/**
 * 100 times the mean length of the change between consecutive shifts; null with fewer than two shifts.
 * Shifts are fractions of the frame, so a locked shot or steady pan scores near 0 while jitter scores high.
 */
export function shakePercent(shifts: readonly [x: number, y: number][]): number | null {
  if (shifts.length < 2) return null
  let total = 0
  for (let i = 1; i < shifts.length; i++) {
    const [x0, y0] = shifts[i - 1]!
    const [x1, y1] = shifts[i]!
    total += Math.hypot(x1 - x0, y1 - y0)
  }
  return (100 * total) / (shifts.length - 1)
}

/** Estimate 1D sub-pixel shift from profile `prev` to `curr` using fixed-window zero-mean MSE and parabolic fit. */
export function estimateShift1D(prev: Float64Array, curr: Float64Array, maxLag = Math.floor(prev.length / 4)): number {
  const n = prev.length
  const limit = Math.max(1, Math.min(maxLag, Math.floor((n - 4) / 2)))
  const start = limit
  const end = n - limit
  const len = end - start
  if (len <= 0) return 0

  let meanA = 0
  for (let i = start; i < end; i++) meanA += prev[i]!
  meanA /= len

  let varA = 0
  for (let i = start; i < end; i++) {
    const d = prev[i]! - meanA
    varA += d * d
  }
  if (varA / len < MIN_PROJECTION_VARIANCE) return 0

  let meanB0 = 0
  for (let i = start; i < end; i++) meanB0 += curr[i]!
  meanB0 /= len
  let varB0 = 0
  for (let i = start; i < end; i++) {
    const d = curr[i]! - meanB0
    varB0 += d * d
  }
  if (varB0 / len < MIN_PROJECTION_VARIANCE) return 0

  const numLags = limit * 2 + 1
  const errors = new Float64Array(numLags)
  let bestIdx = limit
  let bestErr = Infinity

  for (let idx = 0; idx < numLags; idx++) {
    const lag = idx - limit
    let meanB = 0
    for (let i = start; i < end; i++) meanB += curr[i + lag]!
    meanB /= len

    let err = 0
    for (let i = start; i < end; i++) {
      const d = (prev[i]! - meanA) - (curr[i + lag]! - meanB)
      err += d * d
    }
    errors[idx] = err
    if (err < bestErr) {
      bestErr = err
      bestIdx = idx
    }
  }

  let delta = 0
  if (bestIdx > 0 && bestIdx < numLags - 1) {
    const ePrev = errors[bestIdx - 1]!
    const eCurr = errors[bestIdx]!
    const eNext = errors[bestIdx + 1]!
    const denom = ePrev - 2 * eCurr + eNext
    if (denom > 1e-12) {
      delta = Math.max(-0.5, Math.min(0.5, (0.5 * (ePrev - eNext)) / denom))
    }
  }

  return bestIdx - limit + delta
}

/** Row and column mean projections of one 8-bit gray frame. */
export function frameProjections(frame: Uint8Array, width: number, height: number): { cols: Float64Array; rows: Float64Array } {
  const cols = new Float64Array(width)
  const rows = new Float64Array(height)
  for (let y = 0; y < height; y++) {
    const rowOffset = y * width
    let rowSum = 0
    for (let x = 0; x < width; x++) {
      const px = frame[rowOffset + x]!
      rowSum += px
      cols[x] = cols[x]! + px
    }
    rows[y] = rowSum / width
  }
  for (let x = 0; x < width; x++) {
    cols[x] = cols[x]! / height
  }
  return { cols, rows }
}

/** Streaming tracker over raw gray8 frames piped from FFmpeg stdout. */
export function createShotMotionTracker(
  width: number = SHAKE_SAMPLE.width,
  height: number = SHAKE_SAMPLE.height,
  stepMs: number = SHAKE_SAMPLE.stepMs,
): { push(chunk: Buffer | Uint8Array): void; finish(): FrameShift[] } {
  const frameBytes = width * height
  let carry = Buffer.alloc(0)
  let frameIndex = 0
  let prev: { cols: Float64Array; rows: Float64Array } | null = null
  const shifts: FrameShift[] = []

  const processFrame = (frame: Uint8Array) => {
    const curr = frameProjections(frame, width, height)
    if (prev !== null) {
      const dx = estimateShift1D(prev.cols, curr.cols) / width
      const dy = estimateShift1D(prev.rows, curr.rows) / height
      shifts.push({
        fromMs: (frameIndex - 1) * stepMs,
        toMs: frameIndex * stepMs,
        x: dx,
        y: dy,
      })
    }
    prev = curr
    frameIndex++
  }

  const push = (chunk: Buffer | Uint8Array) => {
    const bytes = carry.length ? Buffer.concat([carry, chunk]) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    let offset = 0
    while (offset + frameBytes <= bytes.length) {
      processFrame(bytes.subarray(offset, offset + frameBytes))
      offset += frameBytes
    }
    carry = offset < bytes.length ? Buffer.from(bytes.subarray(offset)) : Buffer.alloc(0)
  }

  const finish = (): FrameShift[] => [...shifts]

  return { push, finish }
}

/** Shake percentage for shifts fully inside [startMs, endMs), excluding transitions across shot cuts. */
export function shotShakePercent(shifts: readonly FrameShift[], startMs: number, endMs: number, includeEnd = false): number | null {
  const inside: [number, number][] = []
  for (const shift of shifts) {
    if (shift.fromMs >= startMs && (shift.toMs < endMs || (includeEnd && shift.toMs <= endMs))) {
      inside.push([shift.x, shift.y])
    }
  }
  return shakePercent(inside)
}
