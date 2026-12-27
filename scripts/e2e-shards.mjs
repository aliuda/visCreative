// Splits the browser e2e files across CI runners by duration. The files come from disk, so a new one always lands in a
// shard; Vitest's own --shard ignores durations and could put the slowest files together.
import { readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const web = fileURLToPath(new URL('../apps/web', import.meta.url))

// Rough seconds for the slowest files, measured in one full local run on 2026-12-26. They only affect balance, never
// coverage: a file missing here counts as DEFAULT_SECONDS. Update them when the shards drift apart.
export const HEAVY_SECONDS = {
  'e2e/hand-over.e2e.ts': 274,
  'e2e/web.e2e.ts': 95,
  'e2e/session-panel.e2e.ts': 50,
  'e2e/work-board.e2e.ts': 45,
  'e2e/canvas-organization.e2e.ts': 42,
  'e2e/video-posters.e2e.ts': 28,
  'e2e/generation-provenance.e2e.ts': 25,
  'e2e/toolbar-regenerate.e2e.ts': 22,
  'e2e/operation-panel.e2e.ts': 22,
  'e2e/script-batch.e2e.ts': 22,
  'e2e/timeline-relink.e2e.ts': 20,
}
export const DEFAULT_SECONDS = 10

const secondsOf = file => Object.hasOwn(HEAVY_SECONDS, file) ? HEAVY_SECONDS[file] : DEFAULT_SECONDS

/** Every file matched by `include` in apps/web/vitest.e2e.config.ts, relative to apps/web with `/` separators. */
export function listE2eFiles(dir = web) {
  return readdirSync(join(dir, 'e2e'), { recursive: true })
    .map(file => `e2e/${file.replaceAll('\\', '/')}`)
    .filter(file => file.endsWith('.e2e.ts'))
}

/** Longest file first, each to the least loaded shard. Ties break by name and shard order, so every runner agrees. */
export function planShards(files, total) {
  if (!Number.isSafeInteger(total) || total < 1) throw new Error(`Shard count must be a positive integer, got ${total}`)
  // The paths become Vitest include patterns, so a glob character could select other files or none.
  const unsafe = files.filter(file => !/^[\w./-]+$/.test(file))
  if (unsafe.length) throw new Error(`Use only letters, digits, ".", "_" and "-" in e2e file names: ${JSON.stringify(unsafe)}`)
  if (files.length < total) throw new Error(`Cannot split ${files.length} e2e files into ${total} shards`)
  const shards = Array.from({ length: total }, () => ({ seconds: 0, files: [] }))
  const ordered = [...files].sort((a, b) => secondsOf(b) - secondsOf(a) || (a < b ? -1 : 1))
  for (const file of ordered) {
    const shard = shards.reduce((least, next) => next.seconds < least.seconds ? next : least)
    shard.files.push(file)
    shard.seconds += secondsOf(file)
  }
  return shards
}

/** Parses `<index>/<total>`, with the index starting at 1. */
export function parseShard(value) {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value ?? '')
  const index = Number(match?.[1])
  const total = Number(match?.[2])
  if (!match || index > total) throw new Error(`Expected a shard such as 1/3, got ${JSON.stringify(value ?? '')}`)
  return { index, total }
}

/** The files one shard runs, for `include` in apps/web/vitest.e2e.config.ts. */
export function shardFiles(value, dir = web) {
  const { index, total } = parseShard(value)
  return planShards(listE2eFiles(dir), total)[index - 1].files
}

/**
 * Checks the workflow's `needs` context and throws unless every selected shard passed. Each passing shard reports
 * `shard-<index>: <index>/<total>`, so one that was skipped, cancelled or never started leaves a gap.
 */
export function verifyShards(needs) {
  const selection = needs.matrix
  if (selection?.result !== 'success') throw new Error(`Select runners did not succeed: ${selection?.result}`)
  const os = JSON.parse(selection.outputs?.os ?? 'null')
  if (!Array.isArray(os) || !os.length) throw new Error('Select runners reported no runners')
  const { result, outputs = {} } = needs['e2e-shards'] ?? {}
  if (!os.includes('ubuntu-24.04')) {
    if (result !== 'skipped') throw new Error(`Shards should be skipped without Ubuntu, got ${result}`)
    return 'Ubuntu was not selected; no browser e2e shards to run'
  }
  if (result !== 'success') throw new Error(`Browser e2e shards did not succeed: ${result}`)
  const reported = Object.entries(outputs).filter(([, value]) => value)
  if (!reported.length) throw new Error('No browser e2e shard reported a pass')
  const { total } = parseShard(reported[0][1])
  const missing = Array.from({ length: total }, (_, i) => i + 1).filter(index => outputs[`shard-${index}`] !== `${index}/${total}`)
  if (missing.length || reported.length !== total) throw new Error(`Browser e2e shards without a reported pass: ${missing.join(', ') || 'inconsistent reports'}`)
  return `All ${total} browser e2e shards passed`
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3) throw new Error('Usage: node scripts/e2e-shards.mjs <index>/<total> | --verify')
    if (process.argv[2] === '--verify') {
      console.log(verifyShards(JSON.parse(process.env.NEEDS ?? '{}')))
      process.exit()
    }
    const { index, total } = parseShard(process.argv[2])
    const { files, seconds } = planShards(listE2eFiles(), total)[index - 1]
    console.error(`Shard ${index}/${total}: ${files.length} files, estimated ${seconds} s`)
    console.log(files.join('\n'))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
