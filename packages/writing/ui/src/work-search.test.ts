import { describe, expect, it } from 'vitest'
import { applyChapterHunks, searchWorkChapters, type WorkChapterSnapshot } from './work-search'

const chapters: WorkChapterSnapshot[] = [
  { chapterId: 'ch1', slotId: 's1', title: 'Chapter One', revision: 3, body: 'Lin walked past the pier.\nlin remembered the boat.' },
  { chapterId: 'ch2', slotId: 's2', title: 'Chapter Two', revision: 5, body: 'No match here.' },
  { chapterId: 'ch3', slotId: 's3', title: '第三章', revision: 2, body: '林舟站在码头，林舟看着水面。' },
]

describe('searchWorkChapters', () => {
  it('groups matches by chapter with case-insensitive, case-sensitive and whole-word options', () => {
    const insensitive = searchWorkChapters(chapters, { search: 'lin', replace: 'Chen', caseSensitive: false, wholeWord: false, regexp: false })
    expect(insensitive.valid).toBe(true)
    expect(insensitive.totalMatches).toBe(2)
    expect(insensitive.groups).toHaveLength(1)
    expect(insensitive.groups[0]!.hunks.map(h => [h.lineNumber, h.matched, h.afterLine])).toEqual([
      [1, 'Lin', 'Chen walked past the pier.'],
      [2, 'lin', 'Chen remembered the boat.'],
    ])

    const sensitive = searchWorkChapters(chapters, { search: 'Lin', replace: 'Chen', caseSensitive: true, wholeWord: false, regexp: false })
    expect(sensitive.totalMatches).toBe(1)
    expect(sensitive.groups[0]!.hunks[0]!.lineNumber).toBe(1)

    const wholeWord = searchWorkChapters(
      [{ chapterId: 'w', slotId: 'sw', title: 'W', revision: 1, body: 'cat catalog cat' }],
      { search: 'cat', replace: 'dog', caseSensitive: false, wholeWord: true, regexp: false },
    )
    expect(wholeWord.totalMatches).toBe(2)
    expect(wholeWord.groups[0]!.hunks.map(h => h.from)).toEqual([0, 12])
  })

  it('supports regular expressions with capture groups and escapes, and flags invalid or zero-width patterns', () => {
    const regex = searchWorkChapters(
      [{ chapterId: 'r', slotId: 'sr', title: 'R', revision: 1, body: 'cat cats' }],
      { search: 'cat(s)?', replace: 'dog$1', caseSensitive: false, wholeWord: false, regexp: true },
    )
    expect(regex.valid).toBe(true)
    expect(regex.zeroWidth).toBe(false)
    expect(regex.groups[0]!.hunks.map(h => h.replacement)).toEqual(['dog', 'dogs'])

    const invalid = searchWorkChapters(chapters, { search: '[unclosed', replace: 'x', caseSensitive: false, wholeWord: false, regexp: true })
    expect(invalid.valid).toBe(false)
    expect(invalid.groups).toEqual([])

    const empty = searchWorkChapters(chapters, { search: 'x*', replace: 'Y', caseSensitive: false, wholeWord: false, regexp: true })
    expect(empty.valid).toBe(true)
    expect(empty.zeroWidth).toBe(true)
  })

  it('handles Han prose and applies only checked hunks without disturbing unchecked ones', () => {
    const result = searchWorkChapters(chapters, { search: '林舟', replace: '阿岚', caseSensitive: false, wholeWord: false, regexp: false })
    expect(result.groups).toHaveLength(1)
    const hunks = result.groups[0]!.hunks
    expect(hunks).toHaveLength(2)

    // Select only the second occurrence
    const selected = new Set([hunks[1]!.id])
    const applied = applyChapterHunks(chapters[2]!.body, hunks, selected)
    expect(applied).toEqual({ nextBody: '林舟站在码头，阿岚看着水面。', appliedCount: 1 })

    // Select both occurrences
    const both = applyChapterHunks(chapters[2]!.body, hunks, new Set(hunks.map(h => h.id)))
    expect(both).toEqual({ nextBody: '阿岚站在码头，阿岚看着水面。', appliedCount: 2 })

    // Select none
    const none = applyChapterHunks(chapters[2]!.body, hunks, new Set())
    expect(none).toEqual({ nextBody: chapters[2]!.body, appliedCount: 0 })
  })
})
