import { describe, expect, it } from 'vitest'
import { activeSpan, clampRange, exportSpan, failedExportRetry, loopBounds, loopRegion, loopStart, markIn, markOut, NO_RANGE } from './review-range'

describe('issue #35 In/Out marks', () => {
  it('marks at the rounded playhead inside the timeline', () => {
    expect(markIn(NO_RANGE, 1234.6, 5000)).toEqual({ inMs: 1235, outMs: null })
    expect(markOut(NO_RANGE, 99999, 5000)).toEqual({ inMs: null, outMs: 5000 })
    expect(markIn(NO_RANGE, -20, 5000)).toEqual({ inMs: 0, outMs: null })
    expect(markOut(NO_RANGE, Number.NaN, 5000)).toEqual({ inMs: null, outMs: 0 })
  })
  it('clears the opposite mark when the new one would cross or meet it', () => {
    expect(markIn({ inMs: null, outMs: 2000 }, 2000, 5000)).toEqual({ inMs: 2000, outMs: null })
    expect(markIn({ inMs: null, outMs: 2000 }, 2500, 5000)).toEqual({ inMs: 2500, outMs: null })
    expect(markIn({ inMs: 100, outMs: 2000 }, 1500, 5000)).toEqual({ inMs: 1500, outMs: 2000 })
    expect(markOut({ inMs: 3000, outMs: null }, 3000, 5000)).toEqual({ inMs: null, outMs: 3000 })
    expect(markOut({ inMs: 3000, outMs: null }, 1000, 5000)).toEqual({ inMs: null, outMs: 1000 })
    expect(markOut({ inMs: 1000, outMs: 4000 }, 3500, 5000)).toEqual({ inMs: 1000, outMs: 3500 })
  })
  it('only a set In before a set Out forms a span', () => {
    expect(activeSpan({ inMs: 1000, outMs: 3000 })).toEqual({ startMs: 1000, endMs: 3000 })
    expect(activeSpan({ inMs: 1000, outMs: null })).toBeNull()
    expect(activeSpan({ inMs: 3000, outMs: 1000 })).toBeNull()
  })
  it('F2: clamps or clears stale marks when the timeline shrinks, and keeps the same object otherwise', () => {
    const range = { inMs: 1000, outMs: 4000 }
    expect(clampRange(range, 5000)).toBe(range)
    expect(clampRange(range, 3000)).toEqual({ inMs: 1000, outMs: 3000 })
    expect(clampRange(range, 1000)).toEqual({ inMs: null, outMs: 1000 })
    expect(clampRange(range, 800)).toEqual({ inMs: null, outMs: 800 })
    expect(clampRange(range, 0)).toEqual(NO_RANGE)
    expect(clampRange({ inMs: 500, outMs: 600 }, 500)).toEqual({ inMs: null, outMs: 500 })
    expect(clampRange(NO_RANGE, 0)).toBe(NO_RANGE)
  })
})

describe('issue #35 loop region and range export', () => {
  it('loops the span, the whole timeline without one, and nothing when off', () => {
    expect(loopRegion({ inMs: 1000, outMs: 3000 }, true, 5000)).toEqual({ startMs: 1000, endMs: 3000 })
    expect(loopRegion({ inMs: 1000, outMs: null }, true, 5000)).toEqual({ startMs: 0, endMs: 5000 })
    expect(loopRegion({ inMs: 1000, outMs: 3000 }, false, 5000)).toBeNull()
    expect(loopRegion(NO_RANGE, true, 0)).toBeNull()
    // A span made stale by a shorter timeline falls back to the timeline
    expect(loopRegion({ inMs: 1000, outMs: 3000 }, true, 900)).toEqual({ startMs: 0, endMs: 900 })
  })
  it('wraps at Out to In, and plays on to the timeline end only after an explicit seek past Out', () => {
    const region = { startMs: 1000, endMs: 3000 }
    expect(loopBounds(null, 0, 5000)).toEqual({ endMs: 5000 })
    expect(loopBounds(region, 1500, 5000)).toEqual({ endMs: 3000, wrapMs: 1000 })
    expect(loopBounds(region, 500, 5000)).toEqual({ endMs: 3000, wrapMs: 1000 })
    expect(loopBounds(region, 3000, 5000, true)).toEqual({ endMs: 5000, wrapMs: 1000 })
    // F2: an anchor at or past Out without a seek (live Out mark, rate change at the wrap) keeps Out as the bound
    expect(loopBounds(region, 3000, 5000)).toEqual({ endMs: 3000, wrapMs: 1000 })
    expect(loopBounds(region, 4000, 5000, false)).toEqual({ endMs: 3000, wrapMs: 1000 })
    expect(loopBounds({ startMs: 0, endMs: 5000 }, 0, 5000)).toEqual({ endMs: 5000, wrapMs: 0 })
    expect(loopBounds({ startMs: 6000, endMs: 7000 }, 0, 5000)).toEqual({ endMs: 5000, wrapMs: 0 })
  })
  it('starts playback at In when the playhead is outside the region', () => {
    const region = { startMs: 1000, endMs: 3000 }
    expect(loopStart(region, 0, 5000)).toBe(1000)
    expect(loopStart(region, 3000, 5000)).toBe(1000)
    expect(loopStart(region, 2000, 5000)).toBe(2000)
    expect(loopStart(null, 5000, 5000)).toBe(0)
    expect(loopStart(null, 1200, 5000)).toBe(1200)
  })
  it('offers a range export only for a span narrower than the timeline', () => {
    expect(exportSpan({ inMs: 1000, outMs: 3000 }, 5000)).toEqual({ startMs: 1000, endMs: 3000 })
    expect(exportSpan({ inMs: 0, outMs: 5000 }, 5000)).toBeUndefined()
    expect(exportSpan({ inMs: 1000, outMs: null }, 5000)).toBeUndefined()
    expect(exportSpan({ inMs: 1000, outMs: 6000 }, 5000)).toEqual({ startMs: 1000, endMs: 5000 })
    expect(exportSpan({ inMs: 5000, outMs: 6000 }, 5000)).toBeUndefined()
  })
})

describe('issue #35 retry of a failed export', () => {
  const task = { taskId: 'media_1', operation: 'timeline.export', status: 'failed', range: { startMs: 1000, endMs: 3000 } }
  it('retries the failed task\'s own window, read from the task record', () => {
    expect(failedExportRetry(task)).toEqual({ taskId: 'media_1', range: { startMs: 1000, endMs: 3000 } })
    expect(failedExportRetry({ ...task, range: undefined })).toEqual({ taskId: 'media_1' })
  })
  it('retries with the failed task\'s own export options alongside its window', () => {
    expect(failedExportRetry({ ...task, exportOptions: { quality: 'high' } })).toEqual({ taskId: 'media_1', range: { startMs: 1000, endMs: 3000 }, options: { quality: 'high' } })
  })
  it('ignores tasks that did not fail or are not timeline exports', () => {
    expect(failedExportRetry(undefined)).toEqual({})
    expect(failedExportRetry({ ...task, status: 'running' })).toEqual({})
    expect(failedExportRetry({ ...task, operation: 'video.trim' })).toEqual({})
  })
})
