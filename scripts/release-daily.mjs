#!/usr/bin/env node
// One release from the public repository, step by step (RFC 0042 §9). Each command checks its own preconditions again, so a
// stopped release continues with the next command. Builds and the draft stay with .github/workflows/desktop-preview.yml.
//
//   node scripts/release-daily.mjs status [--json]                          what changed since the last release, read-only
//   node scripts/release-daily.mjs dry-run [--manifest <path>] [--canary <term>] [--words-sha256 <hex>] [--ack-risk] [--json]
//                                                                           status, privacy and manifest; exits 1 with blockers
//   node scripts/release-daily.mjs prepare --version <v> --manifest <path> [--ack-risk]      write the release files, uncommitted
//   node scripts/release-daily.mjs publish --version <v> --run-id <id> [--ack-risk]          tag and publish the run's draft
//   node scripts/release-daily.mjs sync-site --version <v> --site-repo <path> --run-id <id> [--deploy]
//                                                                           update the website's release data; a withdrawal needs no run
//
// Migrations, telemetry and any version but the next preview need --ack-risk, which only the maintainer decides to pass.
// `publish` and `sync-site --deploy` change what users see: Agents run them only on the maintainer's explicit request.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { desktopVersion } from '../apps/desktop/packaging-helpers.mjs'
import { ALL_OS } from './ci-matrix.mjs'
import { evidenceName, FFMPEG_RECIPE, ffmpegProblems, PLATFORMS } from './release-assets.mjs'
import { assetNames, manifestProblems, READMES, readManifest, renderReadmeBlock, REPO_URL, siteEntry, updateArtifacts, updateReadme } from './release-manifest.mjs'
import { withoutGitEnv } from './shift-left-select.mjs'

const REPO = new URL(REPO_URL).pathname.slice(1)
const SITE_URL = 'https://everythingviscreative.com'
const PACKAGE = 'apps/desktop/package.json'
const SITE_DATA = 'src/data/releases.json'
const SITE_CANVAS = 'vendor/viscreative'
/** Makes the update feed from SITE_DATA, and is the one place that decides what a valid feed is (RFC 0065) */
const SITE_FEED = 'scripts/update-manifest.ts'
const PROBE_ATTEMPTS = 5

// ---- Pure rules ----

const NUMBER = '(?:0|[1-9]\\d*)'
const PRE = `(?:${NUMBER}|\\d*[A-Za-z-][0-9A-Za-z-]*)`
const VERSION = new RegExp(`^(${NUMBER})\\.(${NUMBER})\\.(${NUMBER})(?:-(${PRE}(?:\\.${PRE})*))?$`)
function parts(version) {
  const match = typeof version === 'string' && version.length <= 64 ? VERSION.exec(version) : null
  if (!match || match[0] !== version) throw new Error(`${JSON.stringify(version)} is not a strict version without build metadata`)
  return { core: match.slice(1, 4), pre: match[4]?.split('.') ?? [] }
}

/**
 * Semantic version precedence, as compareSemver in packages/protocol/src/update.ts. Numbers are compared as digits, because a
 * long one loses precision as a double and two releases would then count as the same.
 */
export function compareVersions(a, b) {
  const text = (p, q) => p < q ? -1 : p > q ? 1 : 0
  const part = (p, q) => {
    const [m, n] = [p, q].map(value => /^\d+$/.test(value))
    return m && n ? p.length - q.length || text(p, q) : m !== n ? (m ? -1 : 1) : text(p, q)
  }
  const [x, y] = [a, b].map(parts)
  for (let i = 0; i < 3; i++) if (part(x.core[i], y.core[i])) return part(x.core[i], y.core[i])
  // A release comes after its own previews
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i++) if (part(x.pre[i], y.pre[i])) return part(x.pre[i], y.pre[i])
  return x.pre.length - y.pre.length
}

/** The only version a release may take without --ack-risk; null after a version that is not a numbered preview. */
export function nextPreview(version) {
  const { core, pre: [name, number, ...rest] } = parts(version)
  return name === 'preview' && /^\d+$/.test(number ?? '') && !rest.length ? `${core.join('.')}-preview.${BigInt(number) + 1n}` : null
}

const TESTS = [/(^|\/)(e2e|testing|__snapshots__|agent-eval|perf)\//, /\.(test|e2e|eval-test|perf)\.[cm]?[jt]sx?$/, /-test-helpers\.[cm]?[jt]sx?$/, /(^|\/)vitest\.([\w-]+\.)*config\.ts$/]
const PROSE = [/^docs\//, /(^|\/)README[^/]*\.md$/, /^(AGENTS|CLAUDE|CONTRIBUTING|CODE_OF_CONDUCT|SECURITY)\.md$/]
// Gates and release tools that no package is built from. Every other script counts, the FFmpeg recipe and build-info.mjs included.
const GATES = [/^\.claude\//, /^scripts\/hooks\//, /^scripts\/((check|shift-left|release|privacy)-[\w-]+|ci-matrix|e2e-shards|dev-studiod)\.(mjs|txt)$/]
const matches = (patterns, path) => patterns.some(pattern => pattern.test(path))

/** Whether a changed path can reach what users install. A path nobody listed does, so a new directory is never overlooked. */
export const isReleasable = path => watched(path) && !path.startsWith('.github/')
/** Where a risk can hide. The packaging workflow is one such place although users never install it: it can compile in an endpoint. */
const watched = path => !matches([...TESTS, ...PROSE, ...GATES], path)

// Migrations run from code as well as from SQL: open.ts repairs journals, and migrate-*.ts rewrites rows
const MIGRATIONS = [/^packages\/storage\/(migrations\/|src\/open\.ts$)/, /migrat[^/]*$/i]
const TELEMETRY = [/telemetry/i, /^runtime\/build-info\.ts$/, /^scripts\/build-info\.mjs$/, /^apps\/desktop\/src\/startup-report\.ts$/]
/** Where users read what they agree to, in words that seldom say "telemetry" */
const CONSENT_COPY = 'apps/web/src/client/messages.ts'
/** Tells the daemon which app connects and whether it opted out; the call itself names neither */
const HANDSHAKE = 'apps/web/src/host/studiod-link.ts'

/** Changes that a person must accept. `touched` are files with other names that change next to telemetry or consent code. */
export function riskyChanges(paths, touched = []) {
  const live = paths.filter(watched)
  return [
    { kind: 'migration', paths: live.filter(path => matches(MIGRATIONS, path)) },
    { kind: 'telemetry', paths: live.filter(path => matches(TELEMETRY, path) || touched.includes(path)) },
  ].filter(risk => risk.paths.length)
}

/**
 * Whether a patch changes something beside telemetry, its consent or its endpoint. Context lines count, because the line that
 * undoes a consent check need not name it. The text Git puts after `@@` does not: it is only the nearest function above.
 */
export function touchesTelemetry(patch, path) {
  const terms = path === HANDSHAKE ? /telemetry|consent|runtime\.hello|opts\.client|ClientDeclaration/i : /telemetry|consent/i
  return patch.split(/^@@ .*? @@.*$/m).slice(1).some(hunk => terms.test(hunk))
}

/** Whether a patch with the whole file as context changes the telemetryMessages block. Without such a block it asks as well. */
function changesConsentCopy(patch) {
  let inside = false
  let found = false
  for (const line of patch.split('\n')) {
    const text = line.slice(1)
    if (/^export const telemetryMessages\b/.test(text)) inside = found = true
    if (inside && /^[+-]/.test(line)) return true
    if (text.startsWith('})')) inside = false
  }
  return !found
}

/** The five files of a release. */
const releaseFiles = version => [...Object.values(assetNames(version)), 'SHA256SUMS']

/** What the draft must hold, from the evidence both build jobs wrote: name → size and SHA-256, with SHA256SUMS itself. */
export function expectedAssets(records, { version, commit }) {
  const expected = new Map()
  let sums = ''
  for (const [platform, keys] of Object.entries(PLATFORMS)) {
    const record = records[platform]
    for (const [key, value] of Object.entries({ platform, version, commit, smoke: 'passed' })) if (record?.[key] !== value) throw new Error(`the ${platform} evidence of this run has another ${key}`)
    for (const [i, file] of [record.installer, record.ffmpegSource].entries()) {
      const name = assetNames(version)[keys[i]]
      if (file?.name !== name || !Number.isSafeInteger(file.size) || !/^[0-9a-f]{64}$/.test(file.sha256)) throw new Error(`the ${platform} evidence does not describe ${name}`)
      expected.set(name, { size: file.size, sha256: file.sha256 })
      sums += `${file.sha256}  ${name}\n`
    }
  }
  return expected.set('SHA256SUMS', { size: Buffer.byteLength(sums), sha256: createHash('sha256').update(sums).digest('hex') })
}

/** Why a GitHub release is not the one its run built. */
export function releaseProblems(release, { version, commit, draft, expected }) {
  const problems = []
  for (const [key, value] of Object.entries({ tag_name: `v${version}`, draft, prerelease: true, target_commitish: commit })) if (release[key] !== value) problems.push(`${key} is ${release[key]}, not ${value}`)
  for (const { name } of release.assets) if (!expected.has(name)) problems.push(`${name} does not belong to this release`)
  for (const [name, { size, sha256 }] of expected) {
    const found = release.assets.filter(asset => asset.name === name)
    if (found.length !== 1 || found[0].state !== 'uploaded') problems.push(`${name} is not uploaded`)
    else if (found[0].size !== size || found[0].digest !== `sha256:${sha256}`) problems.push(`${name} differs from what the run built`)
  }
  return problems
}

/** What the website records about a published release and nobody may change afterwards; installed apps have acted on it. */
const evidenceOf = ({ publishedAt, artifacts }) => ({ ...(publishedAt === undefined ? {} : { publishedAt }), ...(artifacts === undefined ? {} : { artifacts }) })

/**
 * Put a release into the website's list, newest first. What the website adds to an entry stays: its captures, and the
 * recorded files and time, also when the release is withdrawn and GitHub no longer has them.
 */
export function upsertSiteEntry(entries, entry) {
  const known = entries.findIndex(({ version }) => version === entry.version)
  if (known >= 0) return entries.with(known, { ...entry, ...evidenceOf(entries[known]), ...(entries[known].media ? { media: entries[known].media } : {}) })
  const older = entries.findIndex(({ version }) => compareVersions(version, entry.version) < 0)
  return entries.toSpliced(older < 0 ? entries.length : older, 0, entry)
}

// ---- Reading Git, GitHub and the website ----

/** Replace refs could show other content than the objects that get released. */
const gitIn = (ctx, cwd, ...args) => ctx.run('git', ['--no-replace-objects', ...args], { cwd })
const git = (ctx, ...args) => gitIn(ctx, ctx.root, ...args)
const api = (ctx, path, ...args) => JSON.parse(ctx.run('gh', ['api', ...args, `repos/${REPO}/${path}`], { cwd: ctx.root }))
const pages = (ctx, path) => api(ctx, path, '--paginate', '--slurp').flat()
const list = (title, lines) => `${title}\n${lines.map(line => `  - ${line}`).join('\n')}`
const listReleases = ctx => pages(ctx, 'releases?per_page=100')
/** The commit a tag stands for, also when the tag is annotated. */
const peel = (ctx, tag) => api(ctx, `commits/tags/${tag}`).sha

function versionOf(tag) {
  if (!tag.startsWith('v')) return null
  try { parts(tag.slice(1)); return tag.slice(1) } catch { return null }
}

/**
 * The last release still on offer, and everything between it and `commit`. `version` is the one about to be released;
 * without it the version in the desktop package is judged. Tags count as used, so a withdrawn or deleted release never
 * gives its number away.
 */
function assess(ctx, { commit, version }) {
  const releases = listReleases(ctx)
  const published = releases.filter(({ draft, tag_name: tag }) => !draft && versionOf(tag)).map(({ tag_name: tag }) => versionOf(tag)).sort(compareVersions).reverse()
  const tags = pages(ctx, 'git/matching-refs/tags/v').map(({ ref }) => versionOf(ref.slice('refs/tags/'.length))).filter(Boolean)
  const described = new Set(git(ctx, 'ls-tree', '-z', '--name-only', commit, 'docs/releases/').split('\0'))
  const withdrawn = name => described.has(`docs/releases/v${name}.json`) && JSON.parse(git(ctx, 'show', `${commit}:docs/releases/v${name}.json`)).withdrawn === true
  const latest = published.find(name => !withdrawn(name))
  if (!latest) throw new Error('there is no published release to compare with')

  const used = [...new Set([...published, ...tags])]
  // Its own tag may already exist when an interrupted publish runs again
  const consumed = used.filter(name => name !== version).sort(compareVersions).at(-1)
  // Nothing but the version itself may have been used so far
  const next = consumed === undefined ? null : nextPreview(consumed)
  const since = peel(ctx, `v${latest}`)
  try { git(ctx, 'cat-file', '-e', `${since}^{commit}`) }
  catch { throw new Error(`the commit of v${latest} is not in this clone; fetch the public repository first`) }

  const paths = git(ctx, 'diff', '--name-only', '--no-renames', '-z', since, commit).split('\0').filter(Boolean)
  // One file at a time, so no path has to be read back from a patch. Local settings and attributes must not hide a change
  const patch = (path, context = 5) => git(ctx, '--literal-pathspecs', 'diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--text', `-U${context}`, since, commit, '--', path)
  const touched = path => touchesTelemetry(patch(path), path) || path === CONSENT_COPY && changesConsentCopy(patch(path, 1_000_000))
  const risks = riskyChanges(paths, paths.filter(path => watched(path) && touched(path)))
  const planned = version ?? JSON.parse(git(ctx, 'show', `${commit}:${PACKAGE}`)).version
  // The package keeps the last prepared version until the next `prepare`
  if (planned !== next && (version || !used.includes(planned))) risks.push({ kind: 'version', paths: [`${planned} instead of ${next ?? `a preview after ${consumed}`}`] })
  const releasablePaths = paths.filter(isReleasable)
  return { commit, latest: { version: latest, commit: since }, used, consumed, next, releasable: releasablePaths.length > 0, releasablePaths, skippedPaths: paths.filter(path => !isReleasable(path)), risks, drafts: releases.filter(({ draft }) => draft).map(({ tag_name: tag }) => tag) }
}

const riskLines = risks => risks.map(({ kind, paths }) => `${kind}: ${paths.slice(0, 5).join(', ')}${paths.length > 5 ? ` and ${paths.length - 5} more` : ''}`)
/** Why a version cannot be prepared. The workflow refuses to make a second draft, so an existing one has to go first. */
const takenProblem = ({ used, consumed, drafts }, version) => used.includes(version) ? `v${version} is already used by a release or a tag`
  : drafts.includes(`v${version}`) ? `a draft of v${version} already exists`
  : consumed !== undefined && compareVersions(version, consumed) < 0 ? `v${version} is older than v${consumed}` : null

function requireAck(ctx, risks, acknowledged) {
  if (!risks.length) return
  if (!acknowledged) throw new Error(list('the maintainer has to accept these changes with --ack-risk:', riskLines(risks)))
  ctx.log(list('Accepted with --ack-risk:', riskLines(risks)))
}

/** The Windows FFmpeg build the release workflow would package, judged by the workflow's own rules. */
function ffmpegState(ctx, commit) {
  const [run] = api(ctx, 'actions/workflows/ffmpeg-windows.yml/runs?branch=main&status=success&per_page=1').workflow_runs
  if (!run) return { problems: ['no successful ffmpeg-windows.yml run on main'] }
  const expiresAt = api(ctx, `actions/runs/${run.id}/artifacts?name=ffmpeg-win32-x64-release`).artifacts
    .filter(({ expired }) => !expired).sort((a, b) => a.created_at < b.created_at ? 1 : -1)[0]?.expires_at
  const built = Object.fromEntries(api(ctx, `contents/scripts?ref=${run.head_sha}`).map(({ path, sha }) => [path, sha]))
  const current = Object.fromEntries(git(ctx, 'ls-tree', '-z', commit, ...FFMPEG_RECIPE).split('\0').filter(Boolean).map(line => {
    const [, id, path] = /^\d+ \w+ (\w+)\t(.+)$/.exec(line)
    return [path, id]
  }))
  return { runId: run.id, expiresAt, problems: ffmpegProblems({ expiresAt, now: ctx.now(), built, current }) }
}

async function siteState(ctx, latest) {
  try {
    const response = await ctx.fetch(`${SITE_URL}/release.json`, { cache: 'no-store' })
    if (response.status !== 200) return { problem: `the website answers ${response.status} for /release.json` }
    const { version, tag } = await response.json()
    return { version, ...(version === latest && tag === `v${latest}` ? {} : { problem: `the website offers ${version}, but the latest release is ${latest}` }) }
  } catch (error) { return { problem: `cannot read the website's /release.json: ${error.message}` } }
}

/** Anonymous downloads, as a user gets them: every file answers 200 with its exact size. A new release may take a moment. */
async function probeAssets(ctx, version, assets) {
  const problems = []
  for (const name of releaseFiles(version)) {
    const size = assets.find(asset => asset.name === name)?.size
    if (size === undefined) { problems.push(`${name} is not in the release`); continue }
    let problem
    for (let attempt = 1; attempt <= PROBE_ATTEMPTS; attempt++) {
      if (attempt > 1) await ctx.sleep(3000)
      try {
        const { status, headers } = await ctx.fetch(`${REPO_URL}/releases/download/v${version}/${name}`, { method: 'HEAD', redirect: 'follow', headers: { 'accept-encoding': 'identity' } })
        problem = status !== 200 ? `${name} answers ${status}` : Number(headers.get('content-length')) !== size ? `${name} has ${headers.get('content-length')} bytes, not ${size}` : null
      } catch (error) { problem = `${name}: ${error.message}` }
      if (!problem) break
    }
    if (problem) problems.push(problem)
  }
  if (problems.length) throw new Error(list(`the downloads of v${version} are not ready:`, problems))
}

// ---- Commands ----

const headOf = ctx => git(ctx, 'rev-parse', 'HEAD').trim()
const staleProblem = (ctx, commit) => {
  const main = api(ctx, 'commits/heads/main').sha
  return main === commit ? null : `HEAD is ${commit.slice(0, 8)}, but main of ${REPO} is ${main.slice(0, 8)}`
}

export async function status(ctx, { version, acknowledged = false } = {}) {
  const commit = headOf(ctx)
  const state = assess(ctx, { commit, version })
  const ffmpeg = ffmpegState(ctx, commit)
  const site = await siteState(ctx, state.latest.version)
  const planned = version ?? state.next
  const blockers = [
    staleProblem(ctx, commit),
    planned ? takenProblem(state, planned) : `no preview number follows ${state.consumed}; choose the version`,
    ...(acknowledged ? [] : riskLines(state.risks).map(line => `needs --ack-risk, ${line}`)),
    ...ffmpeg.problems.map(problem => `Windows FFmpeg: ${problem}`),
    site.problem,
  ].filter(Boolean)
  return { ...state, ffmpeg, site, blockers }
}

/** A manifest that may become a release: valid, for this version if one is given, and not withdrawn. */
function parseCandidate(what, read, version) {
  let manifest
  try { manifest = JSON.parse(read()) }
  catch (error) { throw new Error(`cannot read ${what}: ${error.message}`) }
  const problems = manifestProblems(manifest, { noPrRefs: true })
  if (manifest?.withdrawn) problems.push('a new release cannot be withdrawn')
  if (version && manifest?.version !== version) problems.push(`it describes ${manifest?.version}, not ${version}`)
  if (problems.length) throw new Error(list(`${what} is not valid:`, problems))
  return manifest
}
const readCandidate = (path, version) => parseCandidate('the candidate manifest', () => readFileSync(path, 'utf8'), version)

export async function dryRun(ctx, { manifest: path, canary, 'words-sha256': words, 'ack-risk': acknowledged }) {
  const problems = []
  let candidate
  if (path) try { candidate = readCandidate(path) } catch (error) { problems.push(error.message) }
  const report = await status(ctx, { version: candidate?.version, acknowledged })
  // The commit this report is about: HEAD may have moved during the network reads.
  // Without a canary the check itself demands a term of the words file that is in effect
  const args = ['scripts/check-privacy.mjs', '--strict', '--require-words-file', ...(canary ? ['--canary', canary] : []), ...(words ? ['--expected-words-sha256', words] : []), '--public', '--git-ref', report.commit]
  try { ctx.run(process.execPath, args, { cwd: ctx.root }) }
  catch (error) { problems.push(`privacy: ${error.message}`) }
  return { ...report, candidate: candidate?.version ?? report.next, blockers: [...report.blockers, ...problems] }
}

export function prepare(ctx, { version, manifest: path, 'ack-risk': acknowledged }) {
  const manifest = readCandidate(path, version)
  if (git(ctx, 'status', '--porcelain', '--untracked-files=all')) throw new Error('the working tree has uncommitted changes')
  const commit = headOf(ctx)
  // Risks that reached main after this checkout would go unnoticed
  const stale = staleProblem(ctx, commit)
  if (stale) throw new Error(stale)
  const state = assess(ctx, { commit, version })
  const taken = takenProblem(state, version)
  if (taken) throw new Error(taken)
  requireAck(ctx, state.risks, acknowledged)

  const read = name => readFileSync(join(ctx.root, name), 'utf8')
  const desktop = read(PACKAGE).replace(/^(\s*"version":\s*")[^"]*/m, (_, before) => before + version)
  if (JSON.parse(desktop).version !== version) throw new Error(`cannot set the version in ${PACKAGE}`)
  // Everything is rendered before the first write, so an error leaves the tree as it was
  const files = {
    [PACKAGE]: desktop,
    [`docs/releases/v${version}.json`]: `${JSON.stringify(manifest, null, 2)}\n`,
    ...Object.fromEntries(Object.entries(READMES).map(([name, locale]) => [name, updateReadme(read(name), renderReadmeBlock(manifest, locale))])),
  }
  for (const [name, text] of Object.entries(files)) writeFileSync(join(ctx.root, name), text)
  ctx.log(list(`Prepared v${version}, not committed:`, Object.keys(files)))
  ctx.log('Merge these files through a pull request and wait for CI on main. Then run the Desktop preview workflow there with this version, expected_sha and create_draft.')
}

/** The newest full CI run of a commit on main. A pull request run proves nothing here: it tests another commit on fewer systems. */
function requireGreenCi(ctx, commit) {
  const [run] = api(ctx, `actions/workflows/ci.yml/runs?head_sha=${commit}&branch=main&per_page=100`).workflow_runs
    .filter(({ event, head_sha: sha }) => ['push', 'workflow_dispatch'].includes(event) && sha === commit).sort((a, b) => a.created_at < b.created_at ? 1 : -1)
  if (!run) throw new Error(`CI has not run on main for ${commit.slice(0, 8)}`)
  if (run.status !== 'completed' || run.conclusion !== 'success') throw new Error(`CI run ${run.id} is ${run.conclusion ?? run.status}, not success`)
  requireJobs(ctx, `CI run ${run.id}`, run.id, [...ALL_OS.map(os => `Check and build (${os})`), 'Browser e2e'])
}

/** A run also succeeds when it skips a job, so the jobs that matter are looked up by name. */
function requireJobs(ctx, what, runId, names) {
  const { jobs } = api(ctx, `actions/runs/${runId}/jobs?per_page=100`)
  const missing = names.filter(name => !jobs.some(job => job.name === name && job.conclusion === 'success'))
  if (missing.length) throw new Error(list(`${what} did not pass every job:`, missing))
}

function readEvidence(ctx, runId, version) {
  const dir = mkdtempSync(join(tmpdir(), 'vis-release-'))
  try {
    return Object.fromEntries(Object.keys(PLATFORMS).map(platform => {
      ctx.run('gh', ['run', 'download', runId, '--repo', REPO, '--name', `desktop-evidence-${platform}-${version}`, '--dir', join(dir, platform)], { cwd: ctx.root })
      return [platform, JSON.parse(readFileSync(join(dir, platform, evidenceName(platform)), 'utf8'))]
    }))
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

export async function publish(ctx, { version, 'run-id': runId, 'ack-risk': acknowledged }) {
  if (!/^\d+$/.test(runId)) throw new Error('--run-id must be the number of a Desktop preview run')
  const tag = `v${version}`
  const run = api(ctx, `actions/runs/${runId}`)
  const commit = run.head_sha
  const facts = { workflow: [run.path.split('@')[0], '.github/workflows/desktop-preview.yml'], repository: [run.head_repository?.full_name, REPO], branch: [run.head_branch, 'main'], status: [run.status, 'completed'], conclusion: [run.conclusion, 'success'] }
  for (const [name, [actual, wanted]] of Object.entries(facts)) if (actual !== wanted) throw new Error(`the ${name} of run ${runId} is ${actual}, not ${wanted}`)
  // Without this job the run only built installers, and a draft with its files was put together by hand
  requireJobs(ctx, `run ${runId}`, runId, ['Draft release'])
  requireGreenCi(ctx, commit)

  try { git(ctx, 'cat-file', '-e', `${commit}^{commit}`) }
  catch { throw new Error(`the commit of run ${runId} is not in this clone; fetch the public repository first`) }
  const canonical = JSON.parse(git(ctx, 'show', `${commit}:${PACKAGE}`)).version
  if (canonical !== version) throw new Error(`${PACKAGE} has version ${canonical} at the commit of run ${runId}, not ${version}`)
  const described = `docs/releases/${tag}.json`
  parseCandidate(`${described} at the commit of run ${runId}`, () => git(ctx, 'show', `${commit}:${described}`), version)
  // Judged again for the commit that ships: other pull requests may have merged since `prepare`
  const state = assess(ctx, { commit, version })
  if (state.consumed !== undefined && compareVersions(version, state.consumed) < 0) throw new Error(`${tag} is older than v${state.consumed}`)
  requireAck(ctx, state.risks, acknowledged)

  // The artifact names and their content tie the run to this version; the API does not list a run's inputs
  const expected = expectedAssets(readEvidence(ctx, runId, version), { version, commit })
  const verify = (release, draft) => {
    const problems = releaseProblems(release, { version, commit, draft, expected })
    if (problems.length) throw new Error(list(`release ${release.id} is not the one run ${runId} built:`, problems))
  }
  /** The one release of this version, read again each time, still a draft and still what the run built. */
  const readDraft = () => {
    const releases = listReleases(ctx).filter(release => release.tag_name === tag)
    if (releases.length !== 1) throw new Error(`expected one release for ${tag}, found ${releases.length}`)
    if (!releases[0].draft) throw new Error(`${tag} is already published; continue with sync-site, which checks its downloads`)
    const draft = api(ctx, `releases/${releases[0].id}`)
    verify(draft, true)
    return draft.id
  }
  const id = readDraft()

  const tagged = () => pages(ctx, `git/matching-refs/tags/${tag}`).some(({ ref }) => ref === `refs/tags/${tag}`) ? peel(ctx, tag) : null
  const existing = tagged()
  if (existing && existing !== commit) throw new Error(`the tag ${tag} already points to ${existing.slice(0, 8)}, not ${commit.slice(0, 8)}; nothing was published`)
  // Creating a ref fails when it exists, so this can never move a tag
  if (!existing) api(ctx, 'git/refs', '-X', 'POST', '-f', `ref=refs/tags/${tag}`, '-f', `sha=${commit}`)
  const created = tagged()
  if (created !== commit) throw new Error(`the tag ${tag} does not point to ${commit.slice(0, 8)}; nothing was published`)
  ctx.log(`Tag ${tag} points to ${commit}`)

  // The lock covers this machine only. Someone with write access may have changed the draft on GitHub since the first look
  if (readDraft() !== id) throw new Error(`the draft of ${tag} was replaced meanwhile; nothing was published`)
  api(ctx, `releases/${id}`, '-X', 'PATCH', '-F', 'draft=false', '-F', 'prerelease=true')

  const requireTag = () => {
    const current = tagged()
    if (current !== commit) throw new Error(`${tag} is published, but its tag now points to ${current?.slice(0, 8) ?? 'nothing'}, not ${commit.slice(0, 8)}; the maintainer has to look at it`)
  }
  const published = api(ctx, `releases/${id}`)
  verify(published, false)
  requireTag()
  ctx.log(`Published ${published.html_url}`)
  await probeAssets(ctx, version, published.assets)
  requireTag()
  ctx.log('All five downloads answer with their exact size. Next: sync-site.')
}

/**
 * What an installed app needs to update to this release (RFC 0065). Sizes and hashes come from the evidence of the run that
 * built it, and only if the published release still matches; the time is the release's own, which the evidence cannot know.
 */
async function verifiedEvidence(ctx, version, runId, recorded) {
  if (!/^\d+$/.test(runId ?? '')) throw new Error('--run-id must be the number of the Desktop preview run that built this release')
  const release = api(ctx, `releases/tags/v${version}`)
  await probeAssets(ctx, version, release.assets)
  const commit = api(ctx, `actions/runs/${runId}`).head_sha
  const expected = expectedAssets(readEvidence(ctx, runId, version), { version, commit })
  const problems = releaseProblems(release, { version, commit, draft: false, expected })
  if (problems.length) throw new Error(list(`the published v${version} is not what run ${runId} built:`, problems))
  if (!isUtcTime(release.published_at)) throw new Error(`the published v${version} has no publication time in UTC`)
  const evidence = { publishedAt: release.published_at, artifacts: updateArtifacts(version, expected) }
  // By value and only the fields known here: the order means nothing, and the website may add its own, such as inPlace
  const fixed = ({ artifacts = {}, publishedAt }) => ({ publishedAt, artifacts: Object.fromEntries(Object.keys(evidence.artifacts).map(platform => {
    const { format, url, sha256, size } = artifacts[platform] ?? {}
    return [platform, { format, url, sha256, size }]
  })) })
  if (Object.keys(recorded).length && !isDeepStrictEqual(fixed({ ...evidence, ...recorded }), fixed(evidence))) throw new Error(`the website already records other files or another time for v${version}; they are never replaced`)
  return evidence
}

/** A real time in UTC, as the website's feed generator reads it. Date alone would accept 30 February. */
function isUtcTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)) return false
  const time = new Date(value)
  return !Number.isNaN(time.getTime()) && time.toISOString().slice(0, 19) === value.slice(0, 19)
}

export async function syncSite(ctx, { version, 'site-repo': path, 'run-id': runId, deploy }) {
  const site = resolve(path)
  const siteGit = (...args) => gitIn(ctx, site, ...args)
  // `-z` keeps odd names intact, and submodules are included, so a moved Canvas checkout shows as well
  const changed = () => siteGit('status', '--porcelain', '-z', '--untracked-files=all', '--ignore-submodules=none').split('\0').filter(Boolean).map(entry => entry.slice(3))
  const gitlink = ref => siteGit('rev-parse', `${ref}:${SITE_CANVAS}`).trim()
  const requireOnlyData = () => {
    const others = changed().filter(name => name !== SITE_DATA)
    if (others.length) throw new Error(list('the website checkout has other changes:', others))
    // An empty ref means the index. A move that is already committed on this branch counts too
    if (new Set(['', 'HEAD', 'origin/main'].map(gitlink)).size !== 1) throw new Error(`${SITE_CANVAS} differs from origin/main; the Canvas is updated separately`)
  }

  const manifest = readManifest(ctx.root, version, { noPrRefs: true })
  if (manifest.withdrawn && !manifest.withdrawnReason) throw new Error(`docs/releases/v${version}.json needs a withdrawnReason in both languages; installed apps show it`)
  const file = join(site, SITE_DATA)
  const before = readFileSync(file, 'utf8')
  if (!existsSync(join(site, SITE_FEED))) throw new Error(`the website checkout has no ${SITE_FEED}; update it first`)
  const recorded = evidenceOf(JSON.parse(before).find(entry => entry.version === version) ?? {})
  // A withdrawal is urgent and its files may already be gone, so it uses what was recorded when the version was published
  const evidence = manifest.withdrawn ? recorded : await verifiedEvidence(ctx, version, runId, recorded)
  const entries = upsertSiteEntry(JSON.parse(before), siteEntry(manifest, evidence))
  // The feed names the newest release. Without these the website could not tell installed apps about the withdrawal
  if (entries[0].version === version && !(isUtcTime(evidence.publishedAt) && ['darwin-arm64', 'win32-x64'].every(platform => evidence.artifacts?.[platform]))) {
    throw new Error(`the website has no recorded files and time for v${version}, so its withdrawal could not be published; nothing was written`)
  }
  requireOnlyData()
  const position = () => `${siteGit('rev-parse', 'HEAD').trim()} ${gitlink('HEAD')}`
  const start = position()

  const after = `${JSON.stringify(entries, null, 2)}\n`
  if (after !== before) writeFileSync(file, after)
  try { ctx.run(process.execPath, [SITE_FEED, 'generate'], { cwd: site }) }
  catch (error) {
    writeFileSync(file, before)
    throw new Error(`the website cannot make an update feed from this entry, so it was taken back: ${error.message}`)
  }
  ctx.run('pnpm', ['test'], { cwd: site, inherit: true })
  // The tests are the website's own code. A checkout they reset or moved would otherwise pass for one that needs no change
  if (readFileSync(file, 'utf8') !== after) throw new Error(`${SITE_DATA} changed during the tests`)
  if (position() !== start) throw new Error(`the website's HEAD or ${SITE_CANVAS} moved during the tests`)
  requireOnlyData()

  const pending = changed().length > 0
  ctx.log(pending ? `${SITE_DATA} describes v${version}, not committed` : `${SITE_DATA} already describes v${version}`)
  if (!deploy) return
  // deploy-site.sh builds a clean origin/main and nothing else
  if (pending) throw new Error(`merge ${SITE_DATA} into the website's main first, then run this again there with --deploy`)
  ctx.run(join(site, 'scripts/deploy-site.sh'), ['--deploy', '--auto-rollback'], { cwd: site, inherit: true, passExitCode: true })
}

// ---- Command line ----

/**
 * One release writer at a time on this machine, whatever clone or worktree it runs in. A lock that a killed run left behind
 * is never taken over: that release stopped halfway, and somebody should see where.
 */
async function withLock(ctx, action) {
  mkdirSync(dirname(ctx.lockFile), { recursive: true })
  try { writeFileSync(ctx.lockFile, `${process.pid}\n`, { flag: 'wx' }) }
  catch (error) {
    if (error.code !== 'EEXIST') throw error
    throw new Error(`another release command is running (process ${readFileSync(ctx.lockFile, 'utf8').trim() || 'unknown'}); if it is gone, check how far it came and delete ${ctx.lockFile}`)
  }
  try { return await action() }
  finally { rmSync(ctx.lockFile, { force: true }) }
}

/** Runs a program and returns its output. A failure names the program and its own error text, never the arguments. */
export function runProgram(command, args, { cwd, inherit = false, passExitCode = false } = {}) {
  const { status: code, error, stdout, stderr } = spawnSync(command, args, { cwd, env: withoutGitEnv(), encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'] })
  const name = command.split(/[\\/]/).at(-1)
  if (error) throw new Error(`${name} could not run (${error.code})`)
  if (code !== 0) throw Object.assign(new Error(`${name} failed${inherit ? ` with exit code ${code}` : `: ${stderr.trim()}`}`), passExitCode && code ? { exitCode: code } : {})
  return stdout
}

function printReport(ctx, report) {
  const lines = [
    `Latest release: v${report.latest.version} (${report.latest.commit.slice(0, 8)}); HEAD is ${report.commit.slice(0, 8)}`,
    `Next version: ${report.candidate ?? report.next ?? 'to be chosen'}`,
    report.releasable ? `Releasable: yes, ${report.releasablePaths.length} changed paths (${report.skippedPaths.length} others do not count)` : 'Releasable: no, nothing that users install has changed',
    `Windows FFmpeg: ${report.ffmpeg.runId ? `run ${report.ffmpeg.runId}, expires ${report.ffmpeg.expiresAt ?? 'or expired'}` : 'none'}`,
    `Website: ${report.site.version ?? 'unknown'}`,
    ...(report.risks.length ? [list('Risks:', riskLines(report.risks))] : []),
    report.blockers.length ? list('Blockers:', report.blockers) : 'Blockers: none',
  ]
  ctx.log(lines.join('\n'))
}

const OPTIONS = {
  status: { json: 'boolean' },
  'dry-run': { json: 'boolean', manifest: 'string', canary: 'string', 'words-sha256': 'string', 'ack-risk': 'boolean' },
  prepare: { version: 'string!', manifest: 'string!', 'ack-risk': 'boolean' },
  publish: { version: 'string!', 'run-id': 'string!', 'ack-risk': 'boolean' },
  'sync-site': { version: 'string!', 'site-repo': 'string!', 'run-id': 'string', deploy: 'boolean' },
}

/** Returns the exit code. */
export async function main([command, ...args], ctx) {
  if (!Object.hasOwn(OPTIONS, command ?? '')) throw new Error(`expected ${Object.keys(OPTIONS).join(', ')}`)
  const options = OPTIONS[command]
  const { values } = parseArgs({ args, options: Object.fromEntries(Object.entries(options).map(([name, type]) => [name, { type: type.replace('!', '') }])) })
  for (const [name, type] of Object.entries(options)) if (values[name] === '' || type.endsWith('!') && values[name] === undefined) throw new Error(`${command} needs a value for --${name}`)
  if (values.version && desktopVersion(values.version).includes('+')) throw new Error('--version must not have build metadata')

  if (command === 'status' || command === 'dry-run') {
    const report = command === 'status' ? await status(ctx) : await dryRun(ctx, values)
    if (values.json) ctx.log(JSON.stringify(report, null, 2))
    else printReport(ctx, report)
    return command === 'dry-run' && report.blockers.length ? 1 : 0
  }
  await withLock(ctx, () => ({ prepare, publish, 'sync-site': syncSite })[command](ctx, values))
  return 0
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const ctx = {
    root: fileURLToPath(new URL('..', import.meta.url)), run: runProgram, fetch: globalThis.fetch, now: Date.now,
    lockFile: join(homedir(), '.config', 'vis-creative', 'release.lock'),
    sleep: ms => new Promise(done => setTimeout(done, ms)), log: text => console.log(text),
  }
  try { process.exitCode = await main(process.argv.slice(2), ctx) }
  catch (error) {
    console.error(`release-daily: ${error.message}`)
    process.exitCode = error.exitCode ?? 1
  }
}
