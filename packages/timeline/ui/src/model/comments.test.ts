import { describe, expect, it } from 'vitest'
import type { TimelineCommentThread } from '@vis/protocol'
import {
  citedComments, commentMarks, commentMoved, commentTimeAt, commentTimecode, commentsUnsupported, cutChangedSince, editState, EMPTY_DRAFT,
  keepMine, listedComments, nextInPin, openComments, PIN_TARGET_PX, startEdit, timeOf, typeDraft,
} from './comments'
import { NO_RANGE } from './review-range'

const note = (threadId: string, time: number | [number, number], patch: Partial<TimelineCommentThread> = {}): TimelineCommentThread => ({
  threadId, slotId: 'slot', nodeId: 'cut', ...(typeof time === 'number' ? { timeMs: time } : { range: { startMs: time[0], endMs: time[1] } }),
  body: threadId, contentRevision: 3, resolvedAt: null, revision: 1, createdAt: 1, updatedAt: 1, ...patch,
})

describe('the time of a new note', () => {
  it('is the playhead in whole milliseconds, inside the cut', () => {
    expect(commentTimeAt(1033.4, NO_RANGE, 5000)).toEqual({ timeMs: 1033 })
    expect(commentTimeAt(9000, NO_RANGE, 5000.7)).toEqual({ timeMs: 5000 })
    expect(commentTimeAt(-1, NO_RANGE, 5000)).toEqual({ timeMs: 0 })
    expect(commentTimeAt(Number.NaN, NO_RANGE, 0)).toEqual({ timeMs: 0 })
  })
  it('is the In/Out range only when both marks are set', () => {
    expect(commentTimeAt(100, { inMs: 500, outMs: 1500 }, 5000)).toEqual({ range: { startMs: 500, endMs: 1500 } })
    expect(commentTimeAt(100, { inMs: 500, outMs: null }, 5000)).toEqual({ timeMs: 100 })
    expect(commentTimeAt(100, { inMs: null, outMs: 1500 }, 5000)).toEqual({ timeMs: 100 })
  })
  it('is taken with the first character and again only after the text was cleared', () => {
    let at = 1000
    const now = () => ({ timeMs: at })
    let draft = typeDraft(EMPTY_DRAFT, 'H', now)
    at = 2000
    draft = typeDraft(draft, 'Hold', now)
    expect(draft).toEqual({ body: 'Hold', time: { timeMs: 1000 } })
    draft = typeDraft(draft, '', now)
    expect(draft).toEqual(EMPTY_DRAFT)
    expect(typeDraft(draft, 'N', now).time).toEqual({ timeMs: 2000 })
  })
  it('reads as timecode', () => {
    expect(commentTimecode({ timeMs: 1500 }, 30)).toBe('00:01.15')
    expect(commentTimecode({ range: { startMs: 0, endMs: 2000 } }, 30)).toBe('00:00.00 – 00:02.00')
  })
})

describe('marks on the ruler', () => {
  it('gives a moment a pin and a span a pin with a bar', () => {
    const { pins, bars } = commentMarks([note('a', 1000), note('b', [3000, 4000])], 5000, 100)
    expect(pins.map(pin => [pin.atMs, pin.threads.map(thread => thread.threadId)])).toEqual([[1000, ['a']], [3000, ['b']]])
    expect(bars).toEqual([{ threadId: 'b', startMs: 3000, endMs: 4000 }])
  })
  it('puts notes past the end at the end and cuts a span there', () => {
    const { pins, bars } = commentMarks([note('across', [1000, 9000]), note('past', 8000), note('span', [8000, 9000])], 5000, 100)
    expect(pins.map(pin => pin.atMs)).toEqual([1000, 5000])
    expect(pins[1]!.threads.map(thread => thread.threadId)).toEqual(['past', 'span'])
    expect(bars).toEqual([{ threadId: 'across', startMs: 1000, endMs: 5000 }])
  })
  it('leaves resolved notes off', () => {
    expect(commentMarks([note('done', [0, 1000], { resolvedAt: 5 })], 5000, 100)).toEqual({ pins: [], bars: [] })
  })
  it('never puts two pins closer than a click target', () => {
    const threads = Array.from({ length: 40 }, (_, i) => note(`n${i}`, i * 90))
    for (const zoom of [20, 100, 400]) {
      const { pins } = commentMarks(threads, 5000, zoom)
      expect(pins.flatMap(pin => pin.threads)).toHaveLength(40)
      for (const [i, pin] of pins.entries()) if (i) expect((pin.atMs - pins[i - 1]!.atMs) * zoom / 1000).toBeGreaterThanOrEqual(PIN_TARGET_PX)
    }
  })
  it('opens each note of a shared pin in turn', () => {
    const pin = commentMarks([note('a', 0), note('b', 10), note('c', 20)], 5000, 100).pins[0]!
    expect([null, 'a', 'b', 'c', 'elsewhere'].map(active => nextInPin(pin, active).threadId)).toEqual(['a', 'b', 'c', 'a', 'a'])
  })
})

describe('the list', () => {
  const threads = [note('open', 0), note('done', 10, { resolvedAt: 5 }), note('editing', 20, { resolvedAt: 5 })]
  it('hides resolved notes unless asked, but never one with unsaved text', () => {
    expect(openComments(threads).map(thread => thread.threadId)).toEqual(['open'])
    expect(listedComments(threads, false, new Set(['editing'])).map(thread => thread.threadId)).toEqual(['open', 'editing'])
    expect(listedComments(threads, true, new Set())).toHaveLength(3)
  })
  it('knows a note from before the current cut', () => {
    expect([2, 3, 4].map(revision => cutChangedSince(note('a', 0), revision))).toEqual([false, false, true])
  })
  it('keeps the order a proposal cites in and marks deleted notes', () => {
    expect(citedComments(['done', 'gone', 'open'], threads).map(({ threadId, thread }) => [threadId, thread?.threadId ?? null])).toEqual([['done', 'done'], ['gone', null], ['open', 'open']])
    expect(citedComments(undefined, threads)).toEqual([])
  })
})

describe('editing a note', () => {
  const original = note('a', [100, 200])
  const typed = { ...startEdit(original), body: 'mine' }
  it('saves against the revision it started from', () => {
    expect(editState(typed, [original])).toEqual({ kind: 'ready', revision: 1 })
  })
  it('follows a newer revision that left the text alone', () => {
    expect(editState(typed, [{ ...original, revision: 2, resolvedAt: 9 }])).toEqual({ kind: 'ready', revision: 2 })
  })
  it('shows other newer text first, and saves over it only once the author keeps theirs', () => {
    const latest = { ...original, revision: 2, body: 'theirs' }
    expect(editState(typed, [latest])).toEqual({ kind: 'changed', latest })
    const kept = keepMine(typed, latest)
    expect(kept.body).toBe('mine')
    expect(editState(kept, [latest])).toEqual({ kind: 'ready', revision: 2 })
    expect(editState(kept, [{ ...latest, revision: 3, body: 'theirs again' }]).kind).toBe('changed')
  })
  it('keeps text and time when the note is gone', () => {
    expect(editState(typed, [])).toEqual({ kind: 'gone' })
    expect(typed).toMatchObject({ body: 'mine', time: timeOf(original) })
  })
})

describe('failures', () => {
  it('tells an older daemon from a refusal, and a moved note from other errors', () => {
    expect(commentsUnsupported({ code: 'method_not_found' })).toBe(true)
    expect(commentsUnsupported({ code: 'not_found', data: { reason: 'canvas.slot_not_found' } })).toBe(false)
    expect(commentMoved({ code: 'revision_conflict', data: { reason: 'timeline.comment_changed' } })).toBe(true)
    expect(commentMoved({ code: 'not_found', data: { reason: 'timeline.comment_not_found' } })).toBe(true)
    expect(commentMoved({ code: 'invalid_params', data: { reason: 'timeline.comment_limit' } })).toBe(false)
    expect(commentMoved(null)).toBe(false)
  })
})
