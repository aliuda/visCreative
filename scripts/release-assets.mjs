#!/usr/bin/env node
// Helpers for .github/workflows/desktop-preview.yml (RFC 0042 §8): what each build job says about its files, what the
// draft job accepts, and whether a stored Windows FFmpeg build may still be packaged. None of them publishes anything.
//
//   node scripts/release-assets.mjs evidence --platform <win-x64|mac-arm64> --version <v> --commit <sha> --assets <dir> --smoke <report.json> --out <file>
//   node scripts/release-assets.mjs verify --version <v> --commit <sha> --assets <dir> --evidence <dir>      writes <assets>/SHA256SUMS
//   node scripts/release-assets.mjs ffmpeg-freshness --expires-at <time> --recipe <file> [--override]        <file> has `<path> <object id>` lines
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { sha256 } from './ffmpeg/common.mjs'
import { assetNames } from './release-manifest.mjs'

export const PLATFORMS = { 'mac-arm64': ['macInstaller', 'macSource'], 'win-x64': ['windowsInstaller', 'windowsSource'] }
export const evidenceName = platform => `evidence-${platform}.json`

/** What the build copies into its source archive (scripts/build-ffmpeg-windows.mjs): a change here means other binaries or other sources. */
export const FFMPEG_RECIPE = ['scripts/build-ffmpeg-windows.mjs', 'scripts/ffmpeg']
export const MIN_FFMPEG_DAYS = 14

async function describe(dir, name) {
  const path = join(dir, name)
  if (!existsSync(path)) throw new Error(`${name} is missing`)
  return { name, size: statSync(path).size, sha256: await sha256(path) }
}

export async function buildEvidence({ platform, version, commit, assets, smoke }) {
  if (!Object.hasOwn(PLATFORMS, platform)) throw new Error(`unknown platform ${platform}`)
  // The same demands as the workflow's own smoke step, so evidence never exists for a build that skipped checks
  if (!Array.isArray(smoke?.skips) || smoke.skips.length || !smoke.bundledFfmpeg || !smoke.render) throw new Error('the packaged smoke test did not pass without skips')
  const [installer, source] = PLATFORMS[platform].map(key => assetNames(version)[key])
  return { platform, version, commit, installer: await describe(assets, installer), ffmpegSource: await describe(assets, source), smoke: 'passed' }
}

/** Compares the downloaded files with both evidence files and returns the text of SHA256SUMS. */
export async function verifyAssets({ version, commit, assets, evidence }) {
  const lines = []
  for (const [platform, keys] of Object.entries(PLATFORMS)) {
    const record = JSON.parse(readFileSync(join(evidence, evidenceName(platform)), 'utf8'))
    for (const [key, value] of Object.entries({ platform, version, commit, smoke: 'passed' })) if (record[key] !== value) throw new Error(`the ${platform} evidence has another ${key}`)
    for (const [i, claimed] of [record.installer, record.ffmpegSource].entries()) {
      // The name comes from the version, never from the evidence, so it cannot point at another file
      const actual = await describe(assets, assetNames(version)[keys[i]])
      for (const key of ['name', 'size', 'sha256']) if (claimed?.[key] !== actual[key]) throw new Error(`${actual.name} does not match the ${key} in the ${platform} evidence`)
      lines.push(`${actual.sha256}  ${actual.name}\n`)
    }
  }
  return lines.join('')
}

/** Why a stored FFmpeg build should not be packaged. `built` and `current` map recipe paths to Git object ids. */
export function ffmpegProblems({ expiresAt, now = Date.now(), built, current }) {
  const problems = []
  const days = (Date.parse(expiresAt) - now) / 86_400_000
  if (!(days >= MIN_FFMPEG_DAYS)) problems.push(`the artifact expires ${expiresAt || 'at an unknown time'}, in less than ${MIN_FFMPEG_DAYS} days`)
  for (const path of FFMPEG_RECIPE) if (!built[path] || built[path] !== current[path]) problems.push(`${path} changed since the artifact was built`)
  return problems
}

async function main() {
  const { values, positionals: [command, ...rest] } = parseArgs({
    allowPositionals: true,
    options: Object.fromEntries([...['platform', 'version', 'commit', 'assets', 'smoke', 'out', 'evidence', 'expires-at', 'recipe'].map(name => [name, { type: 'string' }]), ['override', { type: 'boolean' }]]),
  })
  const required = { evidence: ['platform', 'version', 'commit', 'assets', 'smoke', 'out'], verify: ['version', 'commit', 'assets', 'evidence'], 'ffmpeg-freshness': ['expires-at', 'recipe'] }[command]
  if (!required || rest.length) throw new Error('expected evidence, verify or ffmpeg-freshness')
  for (const name of required) if (values[name] === undefined) throw new Error(`${command} needs --${name}`)

  if (command === 'evidence') {
    const record = await buildEvidence({ ...values, smoke: JSON.parse(readFileSync(values.smoke, 'utf8')) })
    writeFileSync(values.out, `${JSON.stringify(record, null, 2)}\n`)
    console.log(JSON.stringify(record, null, 2))
  } else if (command === 'verify') {
    const sums = await verifyAssets(values)
    writeFileSync(join(values.assets, 'SHA256SUMS'), sums)
    process.stdout.write(sums)
  } else {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const objects = (text, pattern) => Object.fromEntries([...text.matchAll(pattern)].map(({ groups: { path, id } }) => [path, id]))
    const built = objects(readFileSync(values.recipe, 'utf8'), /^(?<path>\S+) (?<id>[0-9a-f]{40})\r?$/gm)
    const current = objects(execFileSync('git', ['ls-tree', 'HEAD', ...FFMPEG_RECIPE], { cwd: root, encoding: 'utf8' }), /^\d+ \w+ (?<id>[0-9a-f]{40})\t(?<path>\S+)$/gm)
    const problems = ffmpegProblems({ expiresAt: values['expires-at'], built, current })
    // An explicitly chosen run is the maintainer's decision, but the log still says what is unusual about it
    for (const problem of problems) console.log(`::${values.override ? 'warning' : 'error'}::Windows FFmpeg: ${problem}`)
    if (problems.length && !values.override) throw new Error('run ffmpeg-windows.yml on main again, or name a run in windows_ffmpeg_run_id to package it anyway')
    if (!problems.length) console.log('The Windows FFmpeg build is current')
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main() }
  catch (error) {
    console.error(`release-assets: ${error.message}`)
    process.exitCode = 1
  }
}
