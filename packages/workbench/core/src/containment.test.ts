import { posix, win32 } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isWithin, pathsOverlap, segmentsWithin } from './containment'

// Both sets of path rules on every system: the bug this guards against appeared only where the tests' system was not the host's.
describe.each([
  ['POSIX', posix, '/srv/app/data', '/'],
  ['Windows', win32, 'C:\\srv\\app\\data', 'C:\\'],
  ['a Windows share', win32, '\\\\host\\share\\app\\data', '\\\\host\\share\\'],
] as const)('containment under %s rules', (_, rules, data, top) => {
  const at = (...names: string[]) => rules.join(data, ...names)

  it('names the way down, and nothing for the same place', () => {
    expect(segmentsWithin(data, data, rules)).toEqual([])
    expect(segmentsWithin(data, data + rules.sep, rules)).toEqual([])
    expect(segmentsWithin(data, at('spaces', 'own', 'project'), rules)).toEqual(['spaces', 'own', 'project'])
  })

  it('reports an overlap for the same place, a parent and a child, whichever comes first', () => {
    for (const other of [data, data + rules.sep, at('run'), at('spaces', 'own'), rules.dirname(data), top]) {
      expect(pathsOverlap(data, other, rules), other).toBe(true)
      expect(pathsOverlap(other, data, rules), other).toBe(true)
    }
  })

  it('sees through relative segments in both directions', () => {
    expect(isWithin(data, at('spaces', '..', 'run'), rules)).toBe(true)
    expect(isWithin(data, `${data}${rules.sep}spaces${rules.sep}..${rules.sep}..${rules.sep}secret`, rules)).toBe(false)
    expect(pathsOverlap(data, `${data}${rules.sep}..`, rules)).toBe(true)
  })

  it('keeps neighbours apart that only share the beginning of a name', () => {
    for (const other of [`${data}-old`, `${data}base`, rules.join(rules.dirname(data), 'dat'), rules.join(rules.dirname(data), '..data')]) {
      expect(pathsOverlap(data, other, rules), other).toBe(false)
      expect(pathsOverlap(other, data, rules), other).toBe(false)
    }
    // A name may begin with two dots without leading anywhere
    expect(segmentsWithin(data, at('..cache'), rules)).toEqual(['..cache'])
  })

  it('finds everything below the top of the file system', () => {
    expect(isWithin(top, data, rules)).toBe(true)
    expect(isWithin(data, top, rules)).toBe(false)
  })
})

describe('what only one system does', () => {
  it('reads both separators, and any mixture of them, on Windows', () => {
    for (const other of ['C:/srv/app/data/run', 'C:\\srv/app\\data/run', 'C:/srv\\app/./data\\spaces/../run']) {
      expect(segmentsWithin('C:\\srv\\app\\data', other, win32), other).toEqual(['run'])
      expect(segmentsWithin('C:/srv/app/data', other, win32), other).toEqual(['run'])
      expect(pathsOverlap(other, 'C:/srv\\app', win32), other).toBe(true)
    }
  })

  it('ignores case on Windows and keeps it on POSIX', () => {
    expect(segmentsWithin('C:\\Srv\\Data', 'c:\\srv\\DATA\\Run', win32)).toEqual(['Run'])
    expect(pathsOverlap('/srv/Data', '/srv/data/run', posix)).toBe(false)
  })

  it('never lets another drive or share count as inside', () => {
    for (const other of ['D:\\srv\\data', 'D:\\', '\\\\host\\share\\srv\\data']) expect(pathsOverlap('C:\\srv\\data', other, win32), other).toBe(false)
  })

  it('takes a backslash on POSIX for what it is, a character of a name', () => {
    expect(isWithin('/srv/data', '/srv/data\\run', posix)).toBe(false)
    expect(segmentsWithin('/srv/data', '/srv/data/..\\run', posix)).toEqual(['..\\run'])
  })
})
