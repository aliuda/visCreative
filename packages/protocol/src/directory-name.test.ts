import { describe, expect, it } from 'vitest'
import { safeDirectoryName } from './runtime'

// What every name must satisfy on every system, whatever was typed. The expected results of particular names are in
// services/studiod/src/project-package.test.ts, next to the folders made from them.
const FORBIDDEN = ['\\', '/', ':', '*', '?', '"', '<', '>', '|']
const CONTROLS = [...Array.from({ length: 32 }, (_, code) => String.fromCharCode(code)), '\x7f']
const DEVICES = ['CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$', ...['COM', 'LPT'].flatMap(port => [...'123456789\xB9\xB2\xB3'].map(digit => port + digit))]
const bytes = (text: string) => new TextEncoder().encode(text).length

function expectPortable(typed: string) {
  const name = safeDirectoryName(typed)
  const where = JSON.stringify(typed.slice(0, 40))
  expect(name, where).not.toBe('')
  expect([...FORBIDDEN, ...CONTROLS].filter(char => name.includes(char)), where).toEqual([])
  // Windows drops trailing dots and spaces; a leading dot hides the folder or leads to its parent
  expect(name, where).not.toMatch(/^[.\s]|[.\s]$/)
  // Windows compares the part before the first dot, without spaces and case
  expect(DEVICES, where).not.toContain(name.split('.')[0]!.trimEnd().toUpperCase())
  expect(name.length, where).toBeLessThanOrEqual(120)
  expect(bytes(name), where).toBeLessThanOrEqual(200)
  // Half of a surrogate pair
  expect(name, where).not.toMatch(/\p{Surrogate}/u)
  expect(safeDirectoryName(name), where).toBe(name)
  return name
}

describe('portable directory names', () => {
  it.each([...FORBIDDEN, ...CONTROLS])('replaces %j at the start, in the middle and at the end', char => {
    for (const typed of [`x${char}y`, `${char}x`, `x${char}`, char, `C${char}x`]) expectPortable(typed)
    expect(safeDirectoryName(`x${char}y`)).toBe('x-y')
  })

  it.each(DEVICES)('never returns the reserved name %s', device => {
    for (const stem of [device, device.toLowerCase()]) {
      for (const ending of ['', ' ', '.', '.txt', '.tar.gz', ' .txt', '   .', ' . .txt']) expect(expectPortable(stem + ending).startsWith(`_${stem}`), stem + ending).toBe(true)
      expectPortable(` .${stem}`)
      // Reserved only as a whole stem
      for (const free of [`${stem}x`, `x${stem}`, `${stem}-1`, `${stem} x`, `x.${stem}`]) expect(expectPortable(free)).toBe(free)
    }
  })

  it.each(['', '.', '..', '...', ' ', '. .', '.. ..', '\t', ' . . '])('gives %j, which names nothing, a real name', typed => {
    expectPortable(typed)
  })

  it('cuts between characters at both limits', () => {
    for (const char of ['x', '\u0416', '\u6F6E', '\u{1F600}']) {
      const fits = Math.min(Math.floor(120 / char.length), Math.floor(200 / bytes(char)))
      expect(expectPortable(char.repeat(fits))).toBe(char.repeat(fits))
      expect(expectPortable(char.repeat(fits + 1))).toBe(char.repeat(fits))
      for (let lead = 0; lead < 5; lead++) expectPortable('x'.repeat(lead) + char.repeat(130))
    }
  })

  it('keeps a marked device name within both limits', () => {
    expect(expectPortable(`CON.${'x'.repeat(116)}`)).toBe(`_CON.${'x'.repeat(115)}`)
    expect(expectPortable(`AUX.${'\u0416'.repeat(98)}`)).toBe(`_AUX.${'\u0416'.repeat(97)}`)
    for (const device of DEVICES) {
      for (const char of ['x', '\u0416', '\u6F6E', '\u{1F600}']) for (let length = 40; length < 125; length++) expect(expectPortable(`${device}.${char.repeat(length)}`).startsWith(`_${device}.`)).toBe(true)
      // The mark pushes the last letter out, so the dot or space before it comes last
      for (const last of ['. x', '..x', '  .x']) expectPortable(`${device}.${'x'.repeat(120 - device.length - 1 - last.length)}${last}`)
    }
  })

  it('replaces half of a surrogate pair and keeps whole ones', () => {
    for (const half of ['\ud83d', '\ude00']) {
      expect(expectPortable(`x${half}y`)).toBe('x-y')
      expect(expectPortable(`x${half}`)).toBe('x-')
      expect(expectPortable(half)).toBe('-')
    }
    expect(expectPortable('\ude00\ud83d')).toBe('--')
    expect(expectPortable('x\u{1F600}y')).toBe('x\u{1F600}y')
  })

  it('checks again what a cut leaves', () => {
    for (const device of DEVICES) expect(expectPortable(`${device}${' '.repeat(130)}x`)).toBe(`_${device}`)
    for (let dots = 1; dots < 6; dots++) expectPortable(`${'x'.repeat(120 - dots)}${'.'.repeat(dots + 5)}x`)
  })
})
