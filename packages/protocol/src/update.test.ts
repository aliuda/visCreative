import { describe, expect, it } from 'vitest'
import { compareSemver, isStrictSemver, UpdateAction } from './update'

describe('compareSemver', () => {
  it.each([
    ['0.2.0-preview.9', '0.2.0-preview.10'], ['0.2.0-preview.10', '0.2.0'], ['0.1.0-preview.2', '0.1.0-preview-win.1'], ['0.1.0-preview-win.1', '0.2.0-preview.1'],
    ['1.9.0', '1.10.0'], ['1.0.0-1', '1.0.0-a'], ['1.0.0-a', '1.0.0-a.1'],
    // Both are the same number as a double
    ['1.0.0-preview.9007199254740992', '1.0.0-preview.9007199254740993'], ['9007199254740992.0.0', '9007199254740993.0.0'],
  ])('%s is older than %s', (older, newer) => {
    expect(compareSemver(older, newer)).toBeLessThan(0)
    expect(compareSemver(newer, older)).toBeGreaterThan(0)
    expect(compareSemver(older, older)).toBe(0)
  })

  it.each(['v1.0.0', '1.0', '01.0.0', '1.0.0-01', '1.0.0+build', '1.0.0-', '', ' 1.0.0', '1.0.0\n', `1.0.0-${'a'.repeat(60)}`])('refuses %j', value => {
    expect(isStrictSemver(value)).toBe(false)
    expect(() => compareSemver(value, '1.0.0')).toThrow()
  })
})

it('takes no address, path or version from the page', () => {
  expect(UpdateAction.safeParse({ type: 'install' }).success).toBe(true)
  for (const extra of [{ url: 'https://evil.example' }, { path: '/tmp/x' }, { version: '9.9.9' }]) expect(UpdateAction.safeParse({ type: 'install', ...extra }).success).toBe(false)
})
