import { describe, expect, it } from 'vitest'
import {
  SKILL_SENTINEL,
  parseSentMessageSegments,
  reconcileExternalText,
  reconcileSelectedSkills,
  removeSkillSegment,
  replaceLinearRange,
  segmentsToLinear,
  segmentsToPlainText,
  segmentsToSendText,
} from './composerModel'
import { slashSkillQuery } from './workspaceUtils'

describe('composerModel', () => {
  it('replaces a /query range in-place with a skill capsule and keeps surrounding text', () => {
    const initial = [{ kind: 'text' as const, text: 'Use /gro to check shots' }]
    const match = slashSkillQuery(segmentsToLinear(initial), 8)
    expect(match).toEqual({ query: 'gro', start: 4, end: 8 })
    const replaced = replaceLinearRange(initial, match!.start, match!.end, [{ kind: 'skill', name: 'ground' }])
    expect(replaced.segments).toEqual([
      { kind: 'text', text: 'Use ' },
      { kind: 'skill', name: 'ground' },
      { kind: 'text', text: ' to check shots' },
    ])
    expect(replaced.caret).toBe(5)
    expect(segmentsToPlainText(replaced.segments)).toBe('Use  to check shots')
    expect(segmentsToSendText(replaced.segments)).toBe('Use /ground to check shots')
  })

  it('omits leading skills from sent text while preserving mid-sentence skills inline', () => {
    expect(segmentsToSendText([
      { kind: 'skill', name: 'ground' },
      { kind: 'text', text: ' Check the brief' },
    ])).toBe('Check the brief')

    expect(segmentsToSendText([
      { kind: 'text', text: 'First ' },
      { kind: 'skill', name: 'ground' },
      { kind: 'text', text: ' then ' },
      { kind: 'skill', name: 'story' },
      { kind: 'text', text: ' please' },
    ])).toBe('First /ground then /story please')
  })

  it('triggers slashSkillQuery right after an inline skill capsule', () => {
    const linear = `${SKILL_SENTINEL}/sto`
    expect(slashSkillQuery(linear, linear.length)).toEqual({ query: 'sto', start: 1, end: 5 })
  })

  it('reconciles external skill removals and updates without moving existing inline skills', () => {
    const segments = [
      { kind: 'text' as const, text: 'Before ' },
      { kind: 'skill' as const, name: 'Ground' },
      { kind: 'text' as const, text: ' after' },
    ]
    expect(reconcileSelectedSkills(segments, ['ground', 'story'])).toEqual([
      { kind: 'skill', name: 'story' },
      { kind: 'text', text: 'Before ' },
      { kind: 'skill', name: 'ground' },
      { kind: 'text', text: ' after' },
    ])
    expect(removeSkillSegment(segments, 'ground')).toEqual([{ kind: 'text', text: 'Before  after' }])
  })

  it('preserves existing inline skills on external text replacement', () => {
    const segments = [{ kind: 'skill' as const, name: 'ground' }]
    expect(reconcileExternalText(segments, 'Draft message')).toEqual([
      { kind: 'skill', name: 'ground' },
      { kind: 'text', text: 'Draft message' },
    ])
    expect(reconcileExternalText(segments, '')).toEqual([{ kind: 'skill', name: 'ground' }])
  })

  it('parses sent messages back into inline capsules for both leading and embedded skills', () => {
    expect(parseSentMessageSegments('Check the brief', ['ground'])).toEqual([
      { kind: 'skill', name: 'ground' },
      { kind: 'text', text: 'Check the brief' },
    ])
    expect(parseSentMessageSegments('First /ground then /story please', ['ground', 'story'])).toEqual([
      { kind: 'text', text: 'First ' },
      { kind: 'skill', name: 'ground' },
      { kind: 'text', text: ' then ' },
      { kind: 'skill', name: 'story' },
      { kind: 'text', text: ' please' },
    ])
  })
})
