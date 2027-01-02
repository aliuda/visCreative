import { describe, expect, it } from 'vitest'
import { applyRestoreHunk, computeDiffHunks, diffLines, joinLines, splitLines } from './diff'

describe('splitLines / joinLines', () => {
  it.each(['', 'single', '\n', 'a\n', '\na', 'a\nb\nc', '第一行\n\n第三行'])('roundtrips %j losslessly', text => {
    expect(joinLines(splitLines(text))).toBe(text)
  })
})

describe('diffLines and computeDiffHunks', () => {
  it('marks identical texts with zero hunks', () => {
    expect(computeDiffHunks('abc\ndef', 'abc\ndef')).toEqual({ hunks: [], identical: true })
    expect(computeDiffHunks('', '')).toEqual({ hunks: [], identical: true })
  })

  it('computes side-by-side rows and context for multiple separate hunks', () => {
    const oldText = ['line 1', 'line 2', 'line 3', 'line 4', 'line 5', 'line 6', 'line 7'].join('\n')
    const newText = ['line 1', 'LINE TWO', 'line 3', 'line 4', 'line 5', 'line 6 edited', 'extra', 'line 7'].join('\n')
    const result = computeDiffHunks(oldText, newText, 1)
    expect(result.identical).toBe(false)
    expect(result.hunks).toHaveLength(2)

    const [first, second] = result.hunks
    expect(first).toMatchObject({
      oldStart: 1, oldEnd: 2, newStart: 1, newEnd: 2,
      oldLines: ['line 2'], newLines: ['LINE TWO'],
    })
    expect(first!.beforeContext.map(r => r.oldText)).toEqual(['line 1'])
    expect(first!.afterContext.map(r => r.oldText)).toEqual(['line 3'])
    expect(first!.rows).toEqual([{ kind: 'change', oldLine: 2, oldText: 'line 2', newLine: 2, newText: 'LINE TWO' }])

    expect(second).toMatchObject({
      oldStart: 5, oldEnd: 6, newStart: 5, newEnd: 7,
      oldLines: ['line 6'], newLines: ['line 6 edited', 'extra'],
    })
    expect(second!.rows).toEqual([
      { kind: 'change', oldLine: 6, oldText: 'line 6', newLine: 6, newText: 'line 6 edited' },
      { kind: 'change', oldLine: null, oldText: null, newLine: 7, newText: 'extra' },
    ])
  })

  it('restores only a single hunk while leaving other edits intact', () => {
    const oldText = '甲\n乙\n丙\n丁\n戊'
    const current = '甲\n乙改\n丙\n丁改\n新增\n戊'
    const { hunks } = computeDiffHunks(oldText, current)
    expect(hunks).toHaveLength(2)

    const afterFirst = applyRestoreHunk(current, hunks[0]!)
    expect(afterFirst).toBe('甲\n乙\n丙\n丁改\n新增\n戊')

    // Recomputing against oldText leaves only the second hunk; restoring it reproduces oldText exactly
    const remaining = computeDiffHunks(oldText, afterFirst)
    expect(remaining.hunks).toHaveLength(1)
    expect(applyRestoreHunk(afterFirst, remaining.hunks[0]!)).toBe(oldText)
  })

  it('handles pure insertions, pure deletions, empty strings and trailing newlines', () => {
    const added = computeDiffHunks('', 'hello\nworld')
    expect(added.hunks).toHaveLength(1)
    expect(applyRestoreHunk('hello\nworld', added.hunks[0]!)).toBe('')

    const deleted = computeDiffHunks('hello\nworld', '')
    expect(deleted.hunks).toHaveLength(1)
    expect(applyRestoreHunk('', deleted.hunks[0]!)).toBe('hello\nworld')

    const trailing = computeDiffHunks('a\n', 'a')
    expect(trailing.hunks).toHaveLength(1)
    expect(applyRestoreHunk('a', trailing.hunks[0]!)).toBe('a\n')
  })

  it('falls back cleanly when diff exceeds the LCS cell limit', () => {
    const oldText = 'a\nb\nc\nd'
    const newText = 'a\nx\ny\nd'
    const lines = diffLines(oldText, newText, 1)
    expect(lines.map(l => `${l.kind}:${l.text}`)).toEqual(['same:a', 'removed:b', 'removed:c', 'added:x', 'added:y', 'same:d'])
    const { hunks } = computeDiffHunks(oldText, newText, 1, 1)
    expect(hunks).toHaveLength(1)
    expect(applyRestoreHunk(newText, hunks[0]!)).toBe(oldText)
  })
})
