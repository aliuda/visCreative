import { describe, expect, it } from 'vitest'
import { lineDiff } from './source-copies'

describe('source copy compare diff (RFC 0059 1B)', () => {
  it('keeps shared lines and marks removed and added ones in order', () => {
    expect(lineDiff('甲\n乙\n丙\n丁', '甲\n乙二\n丙\n丁\n戊')).toEqual([
      { kind: 'same', text: '甲' },
      { kind: 'removed', text: '乙' },
      { kind: 'added', text: '乙二' },
      { kind: 'same', text: '丙' },
      { kind: 'same', text: '丁' },
      { kind: 'added', text: '戊' },
    ])
    expect(lineDiff('a\nb', 'a\nb').every(line => line.kind === 'same')).toBe(true)
  })

  it('falls back to one replacement past the size limit instead of a quadratic table', () => {
    expect(lineDiff('x\na\nb\ny', 'x\nc\nd\ny', 3)).toEqual([
      { kind: 'same', text: 'x' },
      { kind: 'removed', text: 'a' },
      { kind: 'removed', text: 'b' },
      { kind: 'added', text: 'c' },
      { kind: 'added', text: 'd' },
      { kind: 'same', text: 'y' },
    ])
  })
})
