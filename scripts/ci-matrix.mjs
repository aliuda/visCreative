// Chooses the CI runner matrix. Pull requests stay on Ubuntu unless they touch code whose behavior differs
// between operating systems (process trees, executable lookup, sandbox and path rules, file locks, media tools, Desktop packaging, runtime paths).
import { execFileSync } from 'node:child_process'
import { appendFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const ALL_OS = ['ubuntu-24.04', 'windows-2022', 'macos-15']
const DISPATCH_OS = { ubuntu: ['ubuntu-24.04'], windows: ['windows-2022'], macos: ['macos-15'] }

// The single source of the pull request path filter; add an area here when its behavior starts to depend on the OS.
export const CROSS_OS_PATTERNS = [
  'packages/assets/src/tool-spawner*',
  'packages/assets/src/media*',
  'packages/assets/src/temp-dir*',
  'packages/workbench/core/src/kill-tree*',
  'packages/workbench/core/src/resolve-executable*',
  'packages/workbench/core/src/agent-path*',
  'packages/workbench/core/src/sandbox*',
  'packages/workbench/core/src/containment*',
  'packages/workbench/*/src/resolve*',
  'packages/protocol/src/runtime.ts',
  'packages/protocol/src/directory-name*',
  'services/studiod/src/media-search*',
  'apps/desktop/**',
  'apps/web/src/client/*-render.test.ts',
  'apps/web/src/client/App.hand-over.test.ts',
  'apps/cli/src/cloud-credentials*',
  'apps/cli/src/upload-containment*',
  'runtime/**',
  'scripts/build-ffmpeg-*',
  'scripts/ci-matrix*',
  'scripts/shift-left*',
  'scripts/hooks/**',
  'scripts/testing/git-repo.ts',
  '.github/workflows/ci.yml',
]

// `**` crosses directories, `*` stays inside one path segment; everything else is literal.
export const toRegExp = pattern => new RegExp('^' + pattern.split(/(\*\*|\*)/).map(part =>
  part === '**' ? '.*' : part === '*' ? '[^/]*' : part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('') + '$')
const matchers = new Map(CROSS_OS_PATTERNS.map(pattern => [pattern, toRegExp(pattern)]))
const normalize = path => path.replaceAll('\\', '/').replace(/^\.\//, '')

/** The cross-OS patterns that claim a path; empty for an ordinary file. */
export function crossOsMatches(path) {
  const normalized = normalize(path)
  return CROSS_OS_PATTERNS.filter(pattern => matchers.get(pattern).test(normalized))
}

export const isCrossOsPath = path => crossOsMatches(path).length > 0

/**
 * `files` is the pull request's changed paths, or null when they could not be listed. A failed lookup selects every
 * runner: losing coverage silently is worse than a slower run.
 */
export function selectMatrix({ event, inputOs, files }) {
  if (event === 'pull_request') {
    if (!Array.isArray(files)) return { os: ALL_OS, reason: 'changed files unavailable; running every runner' }
    const hits = files.filter(isCrossOsPath)
    return hits.length
      ? { os: ALL_OS, reason: `cross-OS paths changed: ${hits.slice(0, 10).join(', ')}${hits.length > 10 ? ', ...' : ''}` }
      : { os: ['ubuntu-24.04'], reason: `${files.length} changed files, none cross-OS` }
  }
  if (event === 'workflow_dispatch') {
    const os = DISPATCH_OS[inputOs] ?? ALL_OS
    return { os, reason: `manual run (${inputOs || 'all'})` }
  }
  return { os: ALL_OS, reason: `${event || 'unknown'} event` }
}

/**
 * The pull_request checkout is GitHub's test merge commit, whose first parent is the base branch tip, so its
 * diff against HEAD^1 is exactly what the pull request changes. Needs only `contents: read` and fetch depth 2.
 */
function changedFiles() {
  try {
    const output = execFileSync('git', ['diff', '--name-only', '-z', '--no-renames', 'HEAD^1', 'HEAD'], { encoding: 'utf8' })
    return output.split('\0').filter(Boolean)
  } catch (error) {
    console.log(`::warning::Cannot list changed files: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const event = process.env.GITHUB_EVENT_NAME ?? ''
  const { os, reason } = selectMatrix({ event, inputOs: process.env.INPUT_OS ?? '', files: event === 'pull_request' ? changedFiles() : [] })
  const line = `Runners: ${os.join(', ')} (${reason})`
  console.log(line)
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `os=${JSON.stringify(os)}\n`)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`)
}
