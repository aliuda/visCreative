import { EditorState } from '@codemirror/state'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { anchorsIn, mapAnchors, nextAnchors, replaceChange, sameShots, setAnchors, shotAnchors, shotKey, type PassageShot, type ShotAnchor } from './sources'

const S = (quote: string, shotId = 'shot'): PassageShot => ({ scriptNodeId: 'script', shotId, quote, label: shotId })
const key = shotKey(S('Two.'))
const A1: ShotAnchor[] = [{ key, status: 'unique', from: 5, to: 9 }]
const editor = (doc: string, anchors: readonly ShotAnchor[]) => EditorState.create({ doc, extensions: [shotAnchors] }).update({ effects: setAnchors.of(anchors) }).state
const highlights = (state: EditorState) => {
  const ranges: [number, number][] = []
  state.field(shotAnchors).decorations.between(0, state.doc.length, (from, to) => { ranges.push([from, to]) })
  return ranges
}
afterEach(() => { vi.restoreAllMocks() })

describe('shot anchors (RFC 0059 W2-1 vectors)', () => {
  it('A1 anchors a quote that appears once', () => {
    expect(nextAnchors('One. Two. Three.', [S('Two.')], [])).toEqual(A1)
  })
  it('A2 marks an edited quote missing, near where it was', () => {
    expect(nextAnchors('One. Too. Three.', [S('Two.')], A1)).toEqual([{ key, status: 'missing', near: 5 }])
  })
  it('A3 marks a repeated quote ambiguous, near where it was', () => {
    expect(nextAnchors('One. Two. Two.', [S('Two.')], A1)).toEqual([{ key, status: 'ambiguous', near: 5 }])
  })
  it('A4 counts overlapping matches', () => {
    expect(nextAnchors('aaa', [S('aa')], [])).toEqual([{ key, status: 'ambiguous', near: null }])
  })
  it('A5 maps highlights through an insertion above them, before any new pass', () => {
    const state = editor('One. Two. Three.', A1).update({ changes: { from: 0, insert: 'Hi ' } }).state
    expect(anchorsIn(state)).toEqual([{ key, status: 'unique', from: 8, to: 12 }])
    expect(highlights(state)).toEqual([[8, 12]])
    expect(state.sliceDoc(8, 12)).toBe('Two.')
  })
  it('A6 links again when the text comes back', () => {
    const missing = nextAnchors('One. Too. Three.', [S('Two.')], A1)
    expect(nextAnchors('One. Two. Three.', [S('Two.')], missing)).toEqual(A1)
  })
})

describe('mapping', () => {
  const map = (anchors: ShotAnchor[], change: { from: number; to?: number; insert?: string }) => {
    const changes = EditorState.create({ doc: 'One. Two. Three.' }).changes(change)
    return mapAnchors(anchors, (position, assoc) => changes.mapPos(position, assoc))
  }
  it('leaves text typed at either edge outside the highlight', () => {
    expect(map(A1, { from: 5, insert: 'x' })).toEqual([{ key, status: 'unique', from: 6, to: 10 }])
    expect(map(A1, { from: 9, insert: 'x' })).toEqual(A1)
  })
  it('turns a deleted or replaced passage into missing at its place', () => {
    expect(map(A1, { from: 5, to: 9 })).toEqual([{ key, status: 'missing', near: 5 }])
    expect(map(A1, { from: 3, to: 12, insert: 'replacement' })).toEqual([{ key, status: 'missing', near: 3 }])
    const state = editor('One. Two. Three.', A1).update({ changes: { from: 5, to: 9 } }).state
    expect(highlights(state)).toEqual([])
  })
  it('moves a remembered place, and leaves an unknown one unknown', () => {
    const dirty: ShotAnchor[] = [{ key: 'a', status: 'missing', near: 5 }, { key: 'b', status: 'ambiguous', near: null }]
    expect(map(dirty, { from: 0, insert: 'Hi ' })).toEqual([{ key: 'a', status: 'missing', near: 8 }, { key: 'b', status: 'ambiguous', near: null }])
  })
  it('keeps marks outside the changed part when a whole text is replaced', () => {
    for (const [before, after] of [['One. Two. Three.', 'One. Two. Four.'], ['One. Two. Three.', 'Zero. One. Two. Three.'], ['aa', 'aaa'], ['aaa', 'aa'], ['', 'x'], ['same', 'same']] as const) {
      const change = replaceChange(before, after)
      expect(before.slice(0, change.from) + change.insert + before.slice(change.to)).toBe(after)
    }
    const body = 'One. Two. Three.'
    expect(anchorsIn(editor(body, A1).update({ changes: replaceChange(body, 'Zero. One. Two. Three.') }).state)).toEqual([{ key, status: 'unique', from: 11, to: 15 }])
  })
})

it('searches nothing while 500 shots are typed over, then each distinct quote once in a pass', () => {
  const body = Array.from({ length: 500 }, (_, index) => `Passage ${index} ends.`).join('\n')
  const shots = Array.from({ length: 500 }, (_, index) => S(`Passage ${index} ends.`, `shot-${index}`))
  let state = editor(body, nextAnchors(body, shots, []))
  const search = vi.spyOn(String.prototype, 'indexOf')
  const quoted = () => search.mock.calls.filter(([text]) => String(text).startsWith('Passage ')).length
  for (let index = 0; index < 20; index++) state = state.update({ changes: { from: 0, insert: 'x' } }).state
  expect(quoted()).toBe(0)
  const text = state.doc.toString()
  const anchors = nextAnchors(text, shots, anchorsIn(state))
  // One search finds the quote and one looks for a second match
  expect(quoted()).toBe(1000)
  search.mockRestore()
  expect(anchors).toEqual(anchorsIn(state))
  expect(anchors.every((anchor, index) => anchor.status === 'unique' && text.slice(anchor.from, anchor.to) === shots[index]!.quote)).toBe(true)
})

it('keeps shots of copied projects apart, and tells equal lists from changed ones', () => {
  const pilot = { ...S('Two.'), projectSpaceId: 'pilot', sourceRevision: 1 }
  expect(shotKey(pilot)).not.toBe(shotKey({ ...pilot, projectSpaceId: 'copy' }))
  expect(sameShots([pilot], [{ ...pilot }])).toBe(true)
  for (const changed of [{ quote: 'One.' }, { label: 'x' }, { sourceRevision: 2 }, { projectSpaceId: 'copy' }]) expect(sameShots([pilot], [{ ...pilot, ...changed }])).toBe(false)
  expect(sameShots([pilot], [])).toBe(false)
})
