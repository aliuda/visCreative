import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { manifestProblems, READMES, readManifest, renderNotes, renderReadmeBlock, siteEntry, updateReadme } from './release-manifest.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const text = (en: string) => ({ zh: `中文 ${en}`, en })
const manifest = (extra: object = {}) => ({
  version: '1.2.0-preview.4', date: '2026-02-28', headline: text('Headline'), summary: text('Summary.'),
  changes: [{ category: 'fixed', ...text('Repaired') }, { category: 'added', ...text('Brand new') }, text('Smoother')], ...extra,
})

describe('manifest validation', () => {
  it('accepts a complete manifest, with or without categories and withdrawal', () => {
    expect(manifestProblems(manifest(), { noPrRefs: true })).toEqual([])
    expect(manifestProblems(manifest({ withdrawn: true }))).toEqual([])
    expect(manifestProblems(manifest({ withdrawn: true, withdrawnReason: text('Broken') }))).toEqual([])
  })

  it.each([
    [{ version: 'v1.2.0' }, 'semantic version'], [{ version: '1.2' }, 'semantic version'], [{ version: '01.2.0' }, 'semantic version'], [{ version: undefined }, 'semantic version'],
    [{ version: '1.2.0+build.1' }, 'build metadata'], [{ date: '2026-02-30' }, 'real day'], [{ date: '28.02.2026' }, 'real day'],
    [{ headline: { en: 'Only English' } }, 'headline.zh is missing'], [{ summary: { zh: '中文', en: ' ' } }, 'summary.en is missing'],
    [{ summary: { zh: 'Copied', en: 'Copied' } }, 'summary.zh is not translated'], [{ headline: { zh: '标题', en: '标题' } }, 'headline.en is not translated'],
    [{ changes: [] }, 'at least one entry'], [{ changes: [{ zh: '修好了' }] }, 'changes[0].en is missing'], [{ changes: ['text'] }, 'changes[0] must have zh and en'],
    [{ changes: [{ category: 'misc', ...text('x') }] }, 'changes[0].category'], [{ summary: text('one\ntwo') }, 'one line'], [{ summary: text('<!-- release:end -->') }, 'HTML comments'],
    [{ withdrawn: 'yes' }, 'withdrawn must be'], [{ withdrawnReason: text('x') }, 'needs withdrawn: true'], [{ summary: text('x'.repeat(281)) }, 'summary.en is longer than 280'], [{ withdrawn: true, withdrawnReason: { zh: '有问题' } }, 'withdrawnReason.en is missing'], [{ withdrawn: true, withdrawnReason: text('x'.repeat(281)) }, 'longer than 280'], [{ widthdrawn: true }, 'widthdrawn is not a known field'],
  ])('refuses %j', (extra, problem) => {
    expect(manifestProblems(manifest(extra)).join('\n')).toContain(problem)
  })

  it('refuses pull request numbers only when asked', () => {
    const numbered = manifest({ changes: [{ zh: '修复（#116）', en: 'Fixed' }, text('Fixed (#7)')] })
    expect(manifestProblems(numbered)).toEqual([])
    expect(manifestProblems(numbered, { noPrRefs: true })).toEqual(['changes[0].zh', 'changes[1].zh', 'changes[1].en'].map(where => `${where} has a pull request reference`))
  })

  it.each(['see #12', 'https://github.com/owner/repo/pull/12', 'owner/repo/PULL/12/files'])('refuses the reference %j in every text field', reference => {
    const plain = text('Plain')
    for (const locale of ['zh', 'en'] as const) {
      const marked = { ...plain, [locale]: `${plain[locale]} ${reference}` }
      for (const [extra, where] of [[{ headline: marked }, 'headline'], [{ summary: marked }, 'summary'], [{ changes: [marked] }, 'changes[0]']] as const) {
        expect(manifestProblems(manifest(extra), { noPrRefs: true })).toEqual([`${where}.${locale} has a pull request reference`])
      }
    }
    expect(manifestProblems(manifest({ summary: text('Pull 3 clips at once, /pull/ up a chair') }), { noPrRefs: true })).toEqual([])
  })
})

describe('renderers', () => {
  it('groups release notes by category in both languages and names every file', () => {
    const notes = renderNotes(manifest(), { commit: 'a'.repeat(40) })
    expect(notes.match(/^\*\*(Added|Improved|Fixed|新增|优化|修复)\*\*$/gm)).toEqual(['**Added**', '**Improved**', '**Fixed**', '**新增**', '**优化**', '**修复**'])
    expect(notes).toContain('**Improved**\n\n- Smoother\n')
    expect(notes).toContain(`/commit/${'a'.repeat(40)}`)
    for (const name of ['1.2.0-preview.4-arm64.dmg', '1.2.0-preview.4-win-x64-setup.exe', '1.2.0-preview.4-ffmpeg-source-darwin-arm64.tar', 'ffmpeg-source-win32-x64.tar', 'SHA256SUMS']) expect(notes.split(name)).toHaveLength(3)
    expect(notes).not.toContain('withdrawn')
    expect(renderNotes(manifest({ withdrawn: true }))).toContain('**This version was withdrawn.')
  })

  it('shapes the website entry by category and leaves out empty ones', () => {
    expect(siteEntry(manifest({ changes: [{ category: 'fixed', ...text('Repaired') }, text('Smoother')] }))).toEqual({
      version: '1.2.0-preview.4', date: '2026-02-28', headline: text('Headline'), summary: text('Summary.'),
      changes: { improved: [text('Smoother')], fixed: [text('Repaired')] },
    })
    expect(siteEntry(manifest({ withdrawn: true }))).toHaveProperty('withdrawn', true)
  })

  it('replaces only the marked block, and the same way twice', () => {
    const block = renderReadmeBlock(manifest(), 'en')
    const updated = updateReadme('before\n<!-- release:begin -->\nold $& text\n<!-- release:end -->\nafter\n', block)
    expect(updated).toBe(`before\n${block}\nafter\n`)
    expect(updateReadme(updated, block)).toBe(updated)
    for (const bad of ['no markers', '<!-- release:begin -->', '<!-- release:end --><!-- release:begin -->', `${block}\n${block}`]) expect(() => updateReadme(bad, block)).toThrow('expected one')
    expect(() => renderReadmeBlock(manifest({ withdrawn: true }), 'en')).toThrow('withdrawn')
  })
})

describe('this repository', () => {
  it('has a valid manifest behind every file in docs/releases', () => {
    const files = readdirSync(join(root, 'docs/releases'))
    expect(files).toContain('v0.2.0-preview.3.json')
    for (const file of files) readManifest(root, /^v(.+)\.json$/.exec(file)![1]!, { noPrRefs: true })
    expect(() => readManifest(root, '9.9.9')).toThrow('cannot read docs/releases/v9.9.9.json')
  })

  // The READMEs may name an older version while the next release is still a draft, so this does not compare them with package.json
  it('shows one version in both READMEs, exactly as its manifest renders', () => {
    const shown = Object.entries(READMES).map(([name, locale]) => {
      const readme = readFileSync(join(root, name), 'utf8').replaceAll('\r\n', '\n')
      const version = /<!-- release:begin -->[^]*?\/releases\/tag\/v([^)]+)\)/.exec(readme)![1]!
      expect(updateReadme(readme, renderReadmeBlock(readManifest(root, version), locale))).toBe(readme)
      return version
    })
    expect(new Set(shown).size).toBe(1)
  })
})
