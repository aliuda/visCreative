import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { bundleNames, isInside, pathLimit, planBundle, resolveInterchangeTarget, stagingName } from './interchange-target'

let dir: string
let data: string
let project: string
beforeEach(() => {
  // Canonical like the target the code returns: tmpdir() is under the /var symlink on macOS and may be an 8.3 short
  // name (RUNNER~1) on Windows runners
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'vis-interchange-target-')))
  data = join(dir, 'data')
  project = join(dir, 'Projects', 'Opening')
  mkdirSync(data)
  mkdirSync(project, { recursive: true })
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const reason = (fn: () => unknown) => {
  try { fn() } catch (error) { return (error as { details?: { reason?: string } }).details?.reason }
  return undefined
}

describe('editable export target (RFC 0058 1.4 §4.2)', () => {
  it('accepts an existing folder outside the roots and returns its canonical path', () => {
    const target = join(dir, 'exports')
    mkdirSync(target)
    expect(resolveInterchangeTarget(target, [data, project]).toLowerCase()).toBe(target.toLowerCase())
  })

  it('refuses relative, missing and non-directory targets', () => {
    writeFileSync(join(dir, 'file.txt'), '')
    expect(reason(() => resolveInterchangeTarget('exports', [data]))).toBe('interchange.target_invalid')
    expect(reason(() => resolveInterchangeTarget(join(dir, 'missing'), [data]))).toBe('interchange.target_invalid')
    expect(reason(() => resolveInterchangeTarget(join(dir, 'file.txt'), [data]))).toBe('interchange.target_invalid')
  })

  it('refuses the roots, folders inside them, and a link that resolves into one', () => {
    mkdirSync(join(data, 'blobs'))
    expect(reason(() => resolveInterchangeTarget(data, [data, project]))).toBe('interchange.target_inside_app')
    expect(reason(() => resolveInterchangeTarget(join(data, 'blobs'), [data, project]))).toBe('interchange.target_inside_app')
    expect(reason(() => resolveInterchangeTarget(project, [data, project]))).toBe('interchange.target_inside_app')
    // A junction on Windows needs no privilege; elsewhere a directory symlink
    const link = join(dir, 'innocent')
    symlinkSync(join(data, 'blobs'), link, process.platform === 'win32' ? 'junction' : 'dir')
    expect(reason(() => resolveInterchangeTarget(link, [data, project]))).toBe('interchange.target_inside_app')
  })

  it.runIf(process.platform === 'win32' || process.platform === 'darwin')('compares case-insensitively where the file system folds case', () => {
    expect(reason(() => resolveInterchangeTarget(data.toUpperCase(), [data]))).toBe('interchange.target_inside_app')
  })

  // The host's path module decides separators (win32 relative() also ignores case), so this is a Linux-host check
  it.runIf(process.platform === 'linux')('keeps case where the file system does not fold it', () => {
    expect(isInside('/Data', '/data/blobs', 'linux')).toBe(false)
    expect(isInside('/Data', '/data/blobs', 'darwin')).toBe(true)
  })

  it('does not treat a parent escape as inside', () => {
    expect(isInside(data, join(data, '..', 'other'))).toBe(false)
    expect(isInside(data, join(data, 'blobs', '..'))).toBe(true)
  })
})

describe('bundle plan (RFC 0058 1.4 §4.3)', () => {
  const input = { taskId: 'media_01JTEST', timelineName: 'Opening cut', revision: 7, media: ['Shot A', 'Shot A', ''], textTracks: ['Dialogue'] }

  it('keeps readable names when the path is short, unique case-insensitively, with clip-N for empty names', () => {
    const plan = planBundle({ ...input, canonicalTarget: 'C:\\Exports', platform: 'win32' })
    expect(plan).toEqual({ folder: 'Opening cut r7', docBase: 'Opening cut', nameMax: 80 })
    const names = bundleNames(plan, input.media.map(name => ({ name, ext: 'mp4' })), input.textTracks)
    expect(names.mediaFiles).toEqual(['Shot A.mp4', 'Shot A (2).mp4', 'clip-3.mp4'])
    expect(names.document).toBe('Opening cut.otio')
    expect(names.subtitles.map(path => path.split('\\').join('/'))).toEqual(['subtitles/01 Dialogue.srt'])
  })

  it('shortens media names first, then the timeline name, to fit the Windows path budget', () => {
    const long = { ...input, timelineName: 'T'.repeat(120), media: ['M'.repeat(120)] }
    const roomy = planBundle({ ...long, canonicalTarget: 'C:\\E', platform: 'win32' })
    expect(roomy.nameMax).toBe(80)
    const tight = planBundle({ ...long, canonicalTarget: `C:\\${'d'.repeat(120)}`, platform: 'win32' })
    expect(tight.nameMax).toBeLessThan(80)
    const tighter = planBundle({ ...long, canonicalTarget: `C:\\${'d'.repeat(170)}`, platform: 'win32' })
    expect(tighter.docBase.length).toBeLessThan(80)
    for (const plan of [roomy, tight, tighter]) {
      const target = plan === roomy ? 'C:\\E' : plan === tight ? `C:\\${'d'.repeat(120)}` : `C:\\${'d'.repeat(170)}`
      const names = bundleNames(plan, [{ name: long.media[0]!, ext: 'webm' }], long.textTracks)
      const longest = Math.max(...[names.document, ...names.media, ...names.subtitles, 'translation-report.json'].map(name => name.length))
      expect(target.length + 1 + Math.max(stagingName(input.taskId).length, `${plan.folder} (99)`.length) + 1 + longest).toBeLessThanOrEqual(pathLimit('win32'))
    }
  })

  it('fails with path_too_long when even the shortest names do not fit', () => {
    let error: { details?: { reason?: string; params?: { needed?: number; limit?: number } } } | undefined
    try { planBundle({ ...input, canonicalTarget: `C:\\${'d'.repeat(240)}`, platform: 'win32' }) } catch (e) { error = e as typeof error }
    expect(error?.details?.reason).toBe('interchange.path_too_long')
    expect(error?.details?.params?.limit).toBe(259)
    expect(error?.details?.params?.needed).toBeGreaterThan(259)
    // The same folder is fine where paths may be longer
    expect(() => planBundle({ ...input, canonicalTarget: `/${'d'.repeat(240)}`, platform: 'linux' })).not.toThrow()
  })
})
