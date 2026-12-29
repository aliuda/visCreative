// Maps changed paths to the tests that cover them, for the local gates in scripts/shift-left.mjs. The map is written by
// hand: Vitest's --changed selects hundreds of files for a small edit, and misses tests that bundle their subject with esbuild.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { toRegExp } from './ci-matrix.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const CORE = 'packages/workbench/core/src'
const CLIENT = 'apps/web/src/client'
const STUDIOD = 'services/studiod/src'
const E2E = 'apps/web/e2e'

/** Runs on every L0, also when nothing is mapped: three pure suites that cost about a second together. */
export const BASELINE = [`${CORE}/containment.test.ts`, 'packages/library/ui/src/media/asset-session.test.ts', `${CLIENT}/dock-layout.test.ts`]

/**
 * One entry per area; `tierOf` decides which gate runs each test. `broad` marks shared or loosely covered code: its tests are
 * only representative, so the change also gets its package tests and L2. A specific entry wins over a broad one, except over
 * one marked `always`: a contract every package reads.
 */
export const AREAS = [
  { name: 'sandbox and containment', paths: ['packages/workbench/*/src/sandbox*', `${CORE}/__snapshots__/sandbox*`, `${CORE}/containment*`, `${CORE}/full-reach*`],
    tests: [`${CORE}/containment.test.ts`, `${CORE}/full-reach.test.ts`, `${CORE}/sandbox.test.ts`, 'packages/workbench/claude/src/sandbox.test.ts', 'packages/workbench/codebuddy/src/sandbox.test.ts', `${E2E}/agent-registry.e2e.ts`] },
  { name: 'gateway and polling', paths: [`${STUDIOD}/gateway.ts`, `${STUDIOD}/gateway-poll*`],
    tests: [`${STUDIOD}/gateway-poll.test.ts`, `${STUDIOD}/gateway.test.ts`, `${E2E}/web.e2e.ts`] },
  { name: 'media details', paths: ['packages/library/ui/src/media/**'],
    tests: ['packages/library/ui/src/media/asset-session.test.ts', 'packages/library/ui/src/media/metadata.test.ts', 'packages/library/ui/src/media/state.test.ts',
      `${CLIENT}/preview-tags-render.test.ts`, `${CLIENT}/label-scope-render.test.ts`, `${CLIENT}/library-detail-render.test.ts`, `${E2E}/canvas-preview-tags.e2e.ts`, `${E2E}/library-media.e2e.ts`] },
  { name: 'dock layout', paths: [`${CLIENT}/dock-layout*`, `${CLIENT}/RightDock.tsx`, `${CLIENT}/right-dock.css`],
    tests: [`${CLIENT}/dock-layout.test.ts`, `${CLIENT}/dock-layout-render.test.ts`, `${E2E}/right-dock.e2e.ts`] },
  { name: 'Home', paths: ['packages/workbench/ui/src/HomeOverlay*'],
    tests: ['packages/workbench/ui/src/HomeOverlay.test.ts', `${E2E}/home-overlay.e2e.ts`] },
  { name: 'hand-over', paths: ['packages/*/src/hand-over*', 'packages/workbench/*/src/hand-over*', `${STUDIOD}/hand-over*`, `${CLIENT}/App.hand-over.test.ts`],
    tests: ['packages/protocol/src/hand-over.test.ts', 'packages/storage/src/hand-over.test.ts', 'packages/generation/src/hand-over.test.ts', 'packages/workbench/ui/src/hand-over.test.ts',
      `${STUDIOD}/hand-over.test.ts`, `${CLIENT}/App.hand-over.test.ts`, `${E2E}/hand-over.e2e.ts`] },
  { name: 'media search', paths: [`${STUDIOD}/media-search*`], tests: [`${STUDIOD}/media-search.test.ts`, `${E2E}/timeline-shots.e2e.ts`] },
  { name: 'project packages', paths: [`${STUDIOD}/project-package*`, 'packages/hosting/src/project-package*'],
    tests: [`${STUDIOD}/project-package.test.ts`, 'packages/hosting/src/project-package.test.ts', `${E2E}/project-package.e2e.ts`] },
  { name: 'runner matrix', paths: ['scripts/ci-matrix*', '.github/workflows/ci.yml'], tests: ['scripts/ci-matrix.test.ts'] },
  { name: 'browser shards', paths: ['scripts/e2e-shards*', '.github/workflows/ci.yml'], tests: ['scripts/e2e-shards.test.ts'] },
  { name: 'privacy and release', paths: ['scripts/release-public*', 'scripts/privacy-rules*', 'scripts/check-privacy*', 'scripts/privacy-reviewed.txt'], tests: ['scripts/privacy-rules.test.ts', 'scripts/check-privacy.test.ts', 'scripts/release-public.test.ts'] },
  { name: 'release notes and draft', paths: ['scripts/release-manifest*', 'scripts/release-assets*', 'scripts/release-daily*', 'scripts/release-draft*', 'docs/releases/**', '.github/workflows/desktop-preview.yml'], tests: ['scripts/release-manifest.test.ts', 'scripts/release-assets.test.ts', 'scripts/release-daily.test.ts', 'scripts/release-draft.test.ts'] },
  { name: 'local gates', paths: ['scripts/shift-left*', 'scripts/hooks/pre-push', 'scripts/testing/git-repo.ts'], tests: ['scripts/shift-left.test.ts', 'scripts/shift-left-hook.test.ts', 'scripts/shift-left-release.test.ts'] },
  { name: 'timeline review fake', paths: [`${E2E}/fake-timeline-review-agent.mjs`], tests: [`${E2E}/timeline-review.e2e.ts`, `${E2E}/timeline-comments.e2e.ts`] },
  { name: 'timeline fake', paths: [`${E2E}/fake-timeline-agent.mjs`], tests: [`${E2E}/timeline-agent.e2e.ts`] },

  { name: 'shared protocol runtime', broad: true, paths: ['packages/protocol/src/runtime.ts'], tests: ['packages/protocol/src/directory-name.test.ts', `${STUDIOD}/project-package.test.ts`] },
  { name: 'shared protocol', broad: true, always: true, paths: ['packages/protocol/**'], tests: ['packages/protocol/src/protocol.test.ts', 'packages/protocol/src/capabilities.test.ts'] },
  { name: 'e2e support', broad: true, paths: [`${E2E}/platform.ts`, `${E2E}/fake-codex.mjs`, 'apps/web/vitest.e2e.config.ts'], tests: [`${E2E}/web.e2e.ts`] },
  { name: 'runtime', broad: true, paths: ['runtime/**'], tests: ['scripts/studiod-env.test.ts', `${E2E}/web.e2e.ts`] },
  { name: 'canvas', broad: true, paths: ['packages/canvas/**'], tests: [`${E2E}/canvas-organization.e2e.ts`, `${E2E}/node-toolbar.e2e.ts`] },
  { name: 'timeline', broad: true, paths: ['packages/timeline/**'], tests: [`${E2E}/timeline.e2e.ts`, `${E2E}/timeline-editor.e2e.ts`] },
  { name: 'previz', broad: true, paths: ['packages/previz/**'], tests: [`${E2E}/previz.e2e.ts`] },
  { name: 'writing', broad: true, paths: ['packages/writing/**'], tests: [`${E2E}/writing.e2e.ts`] },
  { name: 'scenes', broad: true, paths: ['packages/scene/**'], tests: [`${E2E}/scene.e2e.ts`] },
  { name: 'library', broad: true, paths: ['packages/library/**'], tests: [`${E2E}/library-media.e2e.ts`, `${E2E}/library-settings.e2e.ts`] },
  { name: 'sessions and work items', broad: true, paths: ['packages/workbench/**'], tests: [`${E2E}/session-panel.e2e.ts`, `${E2E}/work-board.e2e.ts`] },
  { name: 'web client', broad: true, paths: ['apps/web/src/**'], tests: [`${E2E}/web.e2e.ts`] },
  { name: 'daemon', broad: true, paths: [`${STUDIOD}/**`], tests: [`${E2E}/web.e2e.ts`] },
]

/** Prose no build or test reads, except where an entry above names it. Any other path without an entry widens. */
const DOCS = ['docs/**', 'README.md', 'README.zh-CN.md', 'AGENTS.md', 'CLAUDE.md', 'CONTRIBUTING.md', 'CODE_OF_CONDUCT.md', 'SECURITY.md', 'LICENSE', '.claude/skills/verify/SKILL.md',
  '.github/ISSUE_TEMPLATE/**', '.github/pull_request_template.md', '.github/CODEOWNERS']

/** Too slow for L0: these start a browser, a daemon or ffmpeg, or need more than about five seconds alone. */
const SLOW = ['**render.test.ts', `${CLIENT}/App.hand-over.test.ts`, 'apps/web/src/host/**', 'services/studiod/**', 'packages/assets/**', 'packages/hosting/**', 'packages/generation/**',
  'packages/workbench/*/src/adapter.test.ts', `${CORE}/acp/runtime.test.ts`, 'scripts/release-public.test.ts', 'scripts/release-daily.test.ts', 'scripts/check-privacy.test.ts', 'scripts/shift-left-hook.test.ts', 'scripts/shift-left-release.test.ts']
const QUICK = new Set([`${STUDIOD}/gateway-poll.test.ts`, `${STUDIOD}/media-search.test.ts`, 'packages/generation/src/hand-over.test.ts'])

const matcher = patterns => { const all = patterns.map(toRegExp); return path => all.some(regExp => regExp.test(path)) }
const areas = AREAS.map(area => ({ ...area, matches: matcher(area.paths) }))
const isDoc = matcher(DOCS)
/** Dependencies and build settings reach every test of a package, wherever the file lies. */
const isManifest = path => /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml)$/.test(path)
const isSlow = matcher(SLOW)

/** 'e2e' and 'unit' tests belong to L1, 'fast' ones to L0; undefined when Vitest would not run the file. */
export function tierOf(path) {
  if (/^apps\/web\/e2e\/.*\.e2e\.ts$/.test(path)) return 'e2e'
  if (!/^(?:(?:apps|services|packages)\/.*src|scripts)\/.*\.test\.ts$/.test(path)) return undefined
  return isSlow(path) && !QUICK.has(path) ? 'unit' : 'fast'
}

/**
 * `changes` is `{ path, deleted }[]`; `complete` is false when part of it could not be listed. Whatever the map does not
 * cover ends up in `l2` with its reason, so a gap is always visible; `fast` never stands for coverage by itself.
 */
export function selectTests(changes, { complete = true, exists = path => existsSync(join(root, path)) } = {}) {
  const tests = new Set()
  const packages = new Set()
  const l2 = new Set()
  if (!complete) l2.add('some changed files could not be listed')
  for (const { path, deleted } of changes) {
    const hits = areas.filter(area => area.matches(path))
    if (isDoc(path) && !hits.length) continue
    const specific = hits.some(area => !area.broad)
    const shared = hits.find(area => area.always)
    for (const area of specific ? hits.filter(area => !area.broad || area.always) : hits) for (const test of area.tests) tests.add(test)
    const isTest = tierOf(path) !== undefined
    if (isTest && !deleted) tests.add(path)

    // Each of these widens by itself: a specific entry covers what the file does, never what depends on it
    const reasons = []
    if (deleted) reasons.push('deleted')
    if (isManifest(path)) reasons.push('manifest')
    else if (!isTest && shared) reasons.push(shared.name)
    else if (!isTest && !specific) reasons.push(hits.length ? `loosely covered (${hits[0].name})` : 'no mapping')
    if (!reasons.length) continue
    for (const reason of reasons) l2.add(`${reason}: ${path}`)
    const sibling = path.replace(/\.tsx?$/, '.test.ts')
    if (sibling !== path && exists(sibling)) tests.add(sibling)
    for (let dir = dirname(path); dir !== '.'; dir = dirname(dir)) if (exists(`${dir}/package.json`) && exists(`${dir}/src`)) { packages.add(`${dir}/src`); break }
  }
  for (const test of tests) if (!exists(test)) { tests.delete(test); l2.add(`mapped test is missing: ${test}`) }
  const tier = name => [...tests].filter(test => tierOf(test) === name).sort()
  return { fast: tier('fast'), unit: tier('unit'), e2e: tier('e2e'), packages: [...packages].sort(), l2: [...l2], changed: new Set(changes.map(({ path }) => path)).size }
}

export const runGit = (args, cwd = root) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd()
const attempt = fn => { try { return fn() } catch { return undefined } }
const ZERO = /^0+$/

const LOCAL_GIT_ENV = runGit(['rev-parse', '--local-env-vars']).split(/\r?\n/)
/** Git points hooks at the repository through GIT_* variables. Anything that works in another repository must not inherit them. */
export const withoutGitEnv = (env = process.env) => Object.fromEntries(Object.entries(env).filter(([name]) => !LOCAL_GIT_ENV.includes(name.toUpperCase())))

/** `git diff --name-status -z --no-renames`: a rename counts as a deletion and an addition, so both places are looked up. */
export function parseNameStatus(text) {
  const fields = text.split('\0').filter(Boolean)
  return Array.from({ length: fields.length / 2 }, (_, i) => ({ path: fields[2 * i + 1], deleted: fields[2 * i] === 'D' }))
}
const diff = (git, ...args) => parseNameStatus(git(['diff', '--name-status', '-z', '--no-renames', ...args]))

/** Commits since the merge base plus staged, unstaged and untracked files. Without a known base the commits are missing. */
export function localChanges(git = runGit, base = 'origin/main') {
  const from = attempt(() => git(['merge-base', '--end-of-options', base, 'HEAD']))
  const untracked = git(['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean)
  // Three diffs, because a staged change that the working tree reverts shows up in only one of them. The last one wins.
  const found = new Map([...(from ? diff(git, from, 'HEAD') : []), ...diff(git, '--cached', 'HEAD'), ...diff(git), ...untracked.map(path => ({ path, deleted: false }))].map(change => [change.path, change]))
  return { changes: [...found.values()], complete: Boolean(from), untracked, range: `${from?.slice(0, 12) ?? `unknown base ${base}`}..working tree` }
}

/**
 * Reads what git passes to pre-push: `<local ref> <local sha> <remote ref> <remote sha>` per line. Deletions push no commit.
 * Only a space separates the fields: a ref name may hold other blanks, and the local one can be an expression with spaces.
 */
export function parsePushedRefs(text) {
  return text.split('\n').filter(Boolean).map(line => {
    const [, local, remote] = /^.+ ([0-9a-f]{40,64}) [^ ]+ ([0-9a-f]{40,64})$/.exec(line) ?? []
    if (!local) throw new Error('unreadable pre-push input')
    return { local, remote }
  }).filter(({ local }) => !ZERO.test(local))
}

/**
 * What this push changes, read from the commits themselves. An existing branch is compared with the tree it replaces, so a
 * rewind or a rewritten history counts too, and with the merge base, so a change both sides share is still seen. A new branch
 * has only the merge base. `complete` is false when one ref has no usable base; the changes of the others are kept.
 */
export function pushedChanges(refs, remote, git = runGit) {
  const found = new Map()
  const ranges = []
  let complete = true
  for (const ref of refs) {
    const commit = git(['rev-parse', '--verify', '--end-of-options', `${ref.local}^{commit}`])
    const fresh = ZERO.test(ref.remote)
    const candidates = fresh ? [`refs/remotes/${remote}/main`, 'refs/remotes/origin/main'] : [ref.remote]
    const base = candidates.map(candidate => attempt(() => git(['merge-base', '--end-of-options', candidate, commit]))).find(Boolean)
    const replaced = fresh ? undefined : attempt(() => git(['rev-parse', '--verify', '--end-of-options', `${ref.remote}^{commit}`]))
    const from = [...new Set([replaced, base])].filter(Boolean)
    ranges.push(`${from[0]?.slice(0, 12) ?? 'unknown base'}..${commit.slice(0, 12)}`)
    if (!from.length) complete = false
    // Keyed by both, because one ref may delete a file that another one edits
    for (const start of from) for (const change of diff(git, start, commit)) found.set(`${change.deleted} ${change.path}`, change)
  }
  return { changes: [...found.values()], complete, range: ranges.join(', ') }
}
