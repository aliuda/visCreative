import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildEvidence, evidenceName, FFMPEG_RECIPE, ffmpegProblems, PLATFORMS, verifyAssets } from './release-assets.mjs'
import { assetNames } from './release-manifest.mjs'
import { temp } from './testing/git-repo'

const version = '1.2.0-preview.4'
const commit = 'c'.repeat(40)
const smoke = { skips: [], bundledFfmpeg: true, render: true }
const digest = (text: string) => createHash('sha256').update(text).digest('hex')

/** Both build jobs' files in one directory and their evidence in another, as the draft job downloads them */
async function builds() {
  const assets = temp()
  const evidence = temp()
  const names = assetNames(version)
  for (const name of Object.values(names)) writeFileSync(join(assets, name), `content of ${name}`)
  for (const platform of Object.keys(PLATFORMS)) writeFileSync(join(evidence, evidenceName(platform)), JSON.stringify(await buildEvidence({ platform, version, commit, assets, smoke })))
  const change = (platform: string, edit: (record: any) => void) => {
    const path = join(evidence, evidenceName(platform))
    const record = JSON.parse(readFileSync(path, 'utf8'))
    edit(record)
    writeFileSync(path, JSON.stringify(record))
  }
  return { assets, evidence, names, change, verify: () => verifyAssets({ version, commit, assets, evidence }) }
}

describe('release evidence', () => {
  it('describes the installer, the FFmpeg sources and the smoke test', async () => {
    const { evidence, names } = await builds()
    const file = (name: string) => ({ name, size: `content of ${name}`.length, sha256: digest(`content of ${name}`) })
    expect(JSON.parse(readFileSync(join(evidence, 'evidence-win-x64.json'), 'utf8'))).toEqual({
      platform: 'win-x64', version, commit, installer: file(names.windowsInstaller), ffmpegSource: file(names.windowsSource), smoke: 'passed',
    })
  })

  it('is refused for a missing file and for a smoke test that skipped something', async () => {
    const { assets } = await builds()
    const input = { platform: 'win-x64', version, commit, assets }
    for (const report of [{ ...smoke, skips: ['render'] }, { ...smoke, bundledFfmpeg: false }, { ...smoke, render: undefined }, {}]) await expect(buildEvidence({ ...input, smoke: report })).rejects.toThrow('smoke test')
    await expect(buildEvidence({ ...input, assets: temp(), smoke })).rejects.toThrow('is missing')
  })

  it('yields the canonical four lines of SHA256SUMS', async () => {
    const { names, verify } = await builds()
    const order = [names.macInstaller, names.macSource, names.windowsInstaller, names.windowsSource]
    expect(await verify()).toBe(order.map(name => `${digest(`content of ${name}`)}  ${name}\n`).join(''))
  })

  it('stops the draft when a file or the evidence differs', async () => {
    const changed = await builds()
    writeFileSync(join(changed.assets, changed.names.macSource), `CONTENT of ${changed.names.macSource}`)
    await expect(changed.verify()).rejects.toThrow('does not match the sha256 in the mac-arm64 evidence')
    for (const [edit, problem] of [
      [(r: any) => { r.commit = 'd'.repeat(40) }, 'another commit'], [(r: any) => { r.version = '1.2.0' }, 'another version'], [(r: any) => { r.smoke = 'failed' }, 'another smoke'],
      [(r: any) => { r.installer.size++ }, 'the size'], [(r: any) => { r.installer.name = '../other.exe' }, 'the name'], [(r: any) => { delete r.ffmpegSource }, 'the name'],
    ] as const) {
      const { change, verify } = await builds()
      change('win-x64', edit)
      await expect(verify()).rejects.toThrow(problem)
    }
  })
})

describe('Windows FFmpeg freshness', () => {
  const now = Date.parse('2026-12-29T00:00:00Z')
  const recipe = Object.fromEntries(FFMPEG_RECIPE.map((path, i) => [path, String(i).repeat(40)]))

  it('accepts a build of this recipe with at least 14 days left', () => {
    expect(ffmpegProblems({ expiresAt: '2027-01-12T00:00:00Z', now, built: recipe, current: recipe })).toEqual([])
  })

  it('names an early expiry, an unknown one and each changed or unknown part of the recipe', () => {
    expect(ffmpegProblems({ expiresAt: '2027-01-11T23:59:59Z', now, built: recipe, current: recipe })).toEqual([expect.stringContaining('less than 14 days')])
    expect(ffmpegProblems({ expiresAt: '', now, built: recipe, current: recipe })).toEqual([expect.stringContaining('unknown time')])
    expect(ffmpegProblems({ expiresAt: '2027-03-01T00:00:00Z', now, built: { ...recipe, 'scripts/ffmpeg': 'f'.repeat(40) }, current: recipe })).toEqual(['scripts/ffmpeg changed since the artifact was built'])
    expect(ffmpegProblems({ expiresAt: '2027-03-01T00:00:00Z', now, built: {}, current: {} })).toHaveLength(2)
  })
})
