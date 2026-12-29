#!/usr/bin/env node
// Local gates, cheapest first (RFC 0042 §7). Each one fails closed: a test file that did not run is a failure, never a pass.
// Exit codes: 0 passed, 1 failed, 2 every L2 step that ran passed but the commit is not certified for release.
//
//   node scripts/shift-left.mjs l0 [--base <ref>]                      hygiene, raw Node import, executable modes, mapped unit tests
//   node scripts/shift-left.mjs l0 --pre-push <remote>                 the same for the commits git lists on stdin
//   node scripts/shift-left.mjs l1 [--base <ref> | --files <f>...] [--repeat <n>]   build, then the mapped browser and slow tests
//   node scripts/shift-left.mjs l2 [--message <file>] [--e2e-passes 1|2] [--skip-e2e]   everything a public snapshot needs
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { listE2eFiles, shardFiles } from './e2e-shards.mjs'
import { BASELINE, localChanges, parsePushedRefs, pushedChanges, runGit, selectTests, tierOf, withoutGitEnv } from './shift-left-select.mjs'
import { isHostSkip, runsElsewhere } from './shift-left-skips.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const BUDGET_SECONDS = 10
const HYGIENE = ['check:agents', 'check:boundaries', 'check:i18n', 'check:english', 'check:privacy']
/** TypeScript that CI starts with plain Node, which needs the file extensions Vitest does not ask for. */
const NODE_ENTRIES = ['apps/web/e2e/platform.ts']
/** Files POSIX starts directly. Windows runs them through Node or sh and never notices a lost executable bit. */
const STARTED_DIRECTLY = /^(?:apps\/web\/e2e\/fake-[^/]*\.mjs|scripts\/hooks\/[^/]+)$/
/** L2 ran, but something a release needs is missing. Different from 1, so a caller can tell; never 0, so nothing ships by accident. */
const UNCERTIFIED = 2
/** `pnpm check` runs the unit suite itself; a fixed path inside an ignored directory needs no shell quoting. */
const CHECK_REPORT = 'node_modules/.vis-gate-check.json'

const seconds = start => (performance.now() - start) / 1000
const fail = message => { throw new Error(message) }

export const childEnv = (extra = {}) => withoutGitEnv({ ...process.env, VIS_DSH_PATH: '', ...extra })
// A process that just ended can still hold a file on Windows
const removeDir = dir => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })

function run(command, args, { cwd = root, env, quiet = false, shell = false } = {}) {
  const start = performance.now()
  return new Promise(done => {
    const child = spawn(command, args, { cwd, env: childEnv(env), shell, windowsHide: true, stdio: ['ignore', quiet ? 'pipe' : 'inherit', quiet ? 'pipe' : 'inherit'] })
    let output = ''
    for (const stream of [child.stdout, child.stderr]) stream?.on('data', data => { output += data })
    child.on('error', error => done({ code: 1, output: `${output}${error.message}`, seconds: seconds(start) }))
    child.on('close', code => done({ code: code ?? 1, output, seconds: seconds(start) }))
  })
}
const node = (args, options) => run(process.execPath, args, options)
// pnpm is a .cmd shim on Windows, which only a shell can start. Pass constant commands only.
const pnpm = command => run(`pnpm ${command}`, [], { shell: true })

/**
 * Reads a Vitest JSON report against the files that were asked for. A skip is recognized only when it is one of the named
 * exceptions of this system; every other skip is listed in `gaps`, and is a problem with `strictSkips`. A todo is no result.
 */
export function auditReport(report, expected, { strictSkips = false, host = process.platform, base = root } = {}) {
  const prefix = `${resolve(base).replaceAll('\\', '/')}/`.toLowerCase()
  const problems = []
  const gaps = []
  const files = []
  const count = { passed: 0, failed: 0, skipped: 0 }
  for (const { name: path, status, assertionResults: tests } of report?.testResults ?? []) {
    const full = path.replaceAll('\\', '/')
    const name = full.toLowerCase().startsWith(prefix) ? full.slice(prefix.length) : full
    const of = state => tests.filter(test => test.status === state)
    const [passed, failed, skipped] = [of('passed'), of('failed'), of('skipped')]
    const open = tests.length - passed.length - failed.length - skipped.length
    if (files.includes(name)) problems.push(`reported twice: ${name}`)
    files.push(name)
    count.passed += passed.length; count.failed += failed.length; count.skipped += skipped.length
    if (failed.length || status === 'failed') problems.push(`failed: ${name}`)
    if (!tests.length) problems.push(`reported no test: ${name}`)
    if (open) problems.push(`${open} todo or unfinished: ${name}`)
    const unknown = skipped.filter(test => !isHostSkip(name, test, host))
    if (unknown.length) gaps.push(`${unknown.length} unrecognized skips: ${name} (${unknown[0].title}${unknown.length > 1 ? ', ...' : ''})`)
  }
  if (strictSkips) problems.push(...gaps)
  for (const file of expected) if (!files.includes(file)) problems.push(`did not run: ${file}`)
  for (const file of new Set(files)) if (!expected.includes(file)) problems.push(`ran without being selected: ${file}`)
  if (!count.passed) problems.push('no test passed')
  return { problems, gaps, files, count }
}

/** What keeps the files the shards reported from being every browser file exactly once. */
export function shardProblems(ran, all) {
  const times = new Map()
  for (const file of ran) times.set(file, (times.get(file) ?? 0) + 1)
  return [
    ...all.filter(file => !times.has(file)).map(file => `no shard ran ${file}`),
    ...[...times].filter(([, count]) => count > 1).map(([file, count]) => `${count} shards ran ${file}`),
    ...[...times.keys()].filter(file => !all.includes(file)).map(file => `not a browser file on disk: ${file}`),
  ]
}

/** Runs exactly these files in one fresh Vitest process and checks what it reports. `config` is relative to `cwd`. */
async function vitest(files, { cwd = root, config, args = [], env, quiet, ...audit } = {}) {
  if (!files.length) fail('no test file was selected; an empty run is not a pass')
  const dir = mkdtempSync(join(tmpdir(), 'vis-gate-'))
  try {
    const json = join(dir, 'report.json')
    const result = await node([join(root, 'node_modules/vitest/vitest.mjs'), 'run', ...(config ? ['-c', config] : []), ...args, '--reporter=default', '--reporter=json', `--outputFile.json=${json}`], { cwd, env, quiet })
    const report = existsSync(json) ? JSON.parse(readFileSync(json, 'utf8')) : undefined
    const audited = auditReport(report, files, audit)
    if (result.code) audited.problems.unshift(`Vitest exited with ${result.code}`)
    const slowest = (report?.testResults ?? []).map(file => [(file.endTime - file.startTime) / 1000, file.name.split(/[\\/]/).at(-1)]).sort((a, b) => b[0] - a[0])
    return { ...result, ...audited, slowest: slowest.slice(0, 3).map(([took, name]) => `${name} ${took.toFixed(1)} s`) }
  } finally {
    removeDir(dir)
  }
}
const inWeb = file => file.replace(/^apps\/web\//, '')
// CI's default budget per test: a loaded machine must not block a push or a review. Assertions and explicit budgets stay the same.
const unitRun = (files, options) => vitest(files, { ...options, args: [...files, '--testTimeout=20000', ...(options?.args ?? [])] })
const e2eRun = (files, options) => vitest(files, { cwd: join(root, 'apps/web'), config: 'vitest.e2e.config.ts', ...options, args: [...files.map(inWeb), ...(options?.args ?? [])] })

/** Imports an entry the way CI does, with plain Node instead of Vitest's resolver. */
export const importEntry = file => node(['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(resolve(root, file)).href)})`], { quiet: true })

/**
 * Directly started scripts whose recorded mode is not 100755, read from the index or from a commit. Only files with a shebang
 * count; an empty list of candidates is itself an error, because then the patterns no longer point at anything.
 */
export function modeProblems(git = runGit, commits = []) {
  const problems = []
  for (const commit of commits.length ? commits : ['']) {
    const direct = git([...(commit ? ['ls-tree', '-r', commit] : ['ls-files', '-s']), '--', 'apps/web/e2e/', 'scripts/hooks/']).split('\n')
      .map(line => /^(\d+) .*\t(.+)$/.exec(line)).filter(Boolean).map(([, mode, path]) => ({ mode, path }))
      .filter(({ path }) => STARTED_DIRECTLY.test(path) && git(['show', `${commit}:${path}`]).startsWith('#!'))
    if (!direct.length) problems.push('no directly started script found; update STARTED_DIRECTLY in scripts/shift-left.mjs')
    for (const { mode, path } of direct) if (mode !== '100755') problems.push(`${path} is ${mode}; run git update-index --chmod=+x ${path}`)
  }
  return problems
}

/** Changes no commit holds. The explicit option outranks a `status.showUntrackedFiles` that hides new files, which a build still reads. */
const uncommitted = () => runGit(['status', '--porcelain', '--untracked-files=all'])

/** A literal argument for PowerShell on Windows and for sh elsewhere. PowerShell expands `$` in double quotes, and reads curly single quotes as quotes. */
const quote = (path, host) => /^[\w./-]+$/.test(path) ? path : host === 'win32' ? `'${path.replace(/['\u2018-\u201b]/g, '$&$&')}'` : `'${path.replaceAll("'", "'\\''")}'`

/** The follow-up a selection still needs, as commands that can be pasted. */
export function followUp({ unit, e2e, packages, l2, changed }, host = process.platform) {
  const blocked = [...unit, ...e2e].filter(file => runsElsewhere(file, host))
  const list = files => files.map(file => quote(file, host)).join(' ')
  const files = [...unit, ...e2e].filter(file => !blocked.includes(file))
  const lines = [files.length ? `L1: pnpm verify:l1 --files ${list(files)}` : `L1: no browser or slow test is mapped to ${changed ? 'these changes' : 'an empty change'}`]
  for (const file of blocked) lines.push(`    ${file} has no test that runs on this system; rely on CI or another machine for it`)
  if (packages.length) lines.push(`    package tests: pnpm exec vitest run ${list(packages)}`)
  if (l2.length) {
    lines.push('L2: pnpm verify:l2 (or the full definition of done), because the mapping does not cover:')
    lines.push(...l2.slice(0, 8).map(reason => `    ${reason}`), ...(l2.length > 8 ? [`    and ${l2.length - 8} more`] : []))
  }
  return lines
}

async function l0({ base, prePush }) {
  const start = performance.now()
  let selection, range, commits = []
  if (prePush !== undefined) {
    const refs = parsePushedRefs(readFileSync(0, 'utf8'))
    if (!refs.length) { console.log('L0: this push contains no commits, so nothing was checked'); return }
    const pushed = pushedChanges(refs, prePush)
    commits = refs.map(ref => ref.local)
    range = pushed.range
    selection = selectTests(pushed.changes, pushed)
    const dirty = uncommitted() !== ''
    for (const commit of commits) {
      const same = runGit(['rev-parse', `${commit}^{tree}`]) === runGit(['rev-parse', 'HEAD^{tree}'])
      if (dirty || !same) console.warn(`L0 warning: the working tree is not commit ${commit.slice(0, 12)}. Only executable modes are read from the commit; every other check sees the working tree.`)
    }
  } else {
    const local = localChanges(runGit, base)
    range = local.range
    selection = selectTests(local.changes, local)
    if (local.untracked.length) console.warn(`L0 warning: the privacy check cannot see ${local.untracked.length} untracked file(s); run git add -N first`)
  }
  const files = [...new Set([...BASELINE, ...selection.fast])]
  console.log(`L0 ${range}: ${selection.changed} changed file(s), ${files.length} test file(s), ${files.length - BASELINE.length} beyond the baseline`)

  const scripts = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts
  const hygiene = HYGIENE.map(name => {
    const script = /^node (scripts\/[\w-]+\.mjs)$/.exec(scripts[name] ?? '')?.[1] ?? fail(`package.json has no plain ${name} script`)
    return [name, node([script], { quiet: true })]
  })
  const tests = unitRun(files, { quiet: true })
  const steps = [...hygiene, ...NODE_ENTRIES.map(file => [`Node import ${file}`, importEntry(file)]), [`${files.length} test files`, tests]]
  let failed = 0
  const report = (name, bad, detail) => { console.log(`  ${bad ? 'FAIL' : 'ok  '} ${name}${detail}`); if (bad) failed++ }
  const modes = modeProblems(runGit, commits)
  report('executable modes', modes.length, '')
  for (const problem of modes) console.error(`    ${problem}`)
  for (const [name, pending] of steps) {
    const { code, output, seconds: took, problems = [] } = await pending
    const bad = code !== 0 || problems.length > 0
    report(name, bad, ` (${took.toFixed(1)} s)`)
    if (bad) console.error([...problems.map(problem => `    ${problem}`), output.trim()].join('\n'))
  }
  const { count, gaps, slowest } = await tests
  for (const gap of gaps) console.warn(`  L0 warning: ${gap}`)
  const total = seconds(start)
  console.log(`L0 ${failed ? 'FAILED' : 'passed'} in ${total.toFixed(1)} s: ${count.passed} tests passed, ${count.failed} failed, ${count.skipped} skipped${total > BUDGET_SECONDS ? `. Over the ${BUDGET_SECONDS} s budget; slowest files: ${slowest.join(', ')}` : ''}`)
  if (failed) { process.exitCode = 1; return }
  for (const line of followUp(selection)) console.log(line)
}

async function step(name, action) {
  console.log(`\n== ${name}`)
  const result = await action()
  const problems = [...(result.problems ?? []), ...(result.code && !result.problems ? [`exited with ${result.code}`] : [])]
  if (problems.length) fail(`${name}: ${problems.join('; ')}`)
  console.log(`== ${name}: ok in ${result.seconds.toFixed(1)} s${result.count ? `, ${result.count.passed} passed, ${result.count.skipped} skipped` : ''}`)
  return result
}

async function build() {
  await step('build', () => pnpm('build'))
  const missing = ['apps/web/dist/vis-web.mjs', 'apps/web/dist/client/index.html', 'apps/cli/dist/vis.mjs', 'services/studiod/dist/studiod.mjs'].filter(file => !existsSync(join(root, file)))
  if (missing.length) fail(`the build left out ${missing.join(', ')}`)
}

async function l1({ base, files, repeat }) {
  let chosen = files?.map(file => file.replaceAll('\\', '/').replace(/^\.\//, '').replace(/^e2e\//, 'apps/web/e2e/'))
  if (!chosen) {
    const local = localChanges(runGit, base)
    const selection = selectTests(local.changes, local)
    console.log(`L1 ${local.range}`)
    chosen = [...selection.unit, ...selection.e2e].filter(file => !runsElsewhere(file))
    for (const line of followUp(selection).slice(1)) console.log(line)
  }
  if (!chosen.length) fail('no test is mapped to this change, which is not a pass; name files with --files or run L2')
  for (const file of chosen) {
    if (!tierOf(file) || !existsSync(join(root, file))) fail(`not a test file: ${file}`)
    if (runsElsewhere(file)) fail(`no test of ${file} runs on this system`)
  }
  chosen = [...new Set(chosen)]
  const e2e = chosen.filter(file => tierOf(file) === 'e2e')
  const unit = chosen.filter(file => tierOf(file) !== 'e2e')
  await build()
  // Whole files, two at a time: cases inside a file may build on each other. Repeats are new processes, so no fixture survives.
  for (let round = 1; round <= repeat; round++) {
    const label = repeat > 1 ? ` (${round}/${repeat})` : ''
    if (unit.length) await step(`${unit.length} unit and render files${label}`, () => unitRun(unit, { args: ['--maxWorkers=2'], strictSkips: true }))
    if (e2e.length) await step(`${e2e.length} browser files${label}`, () => e2eRun(e2e, { args: ['--maxWorkers=2'], strictSkips: true }))
  }
  console.log(`\nL1 passed: ${chosen.length} files, ${repeat} fresh run(s)`)
}

/** The number of browser shards CI runs; its workflow is the only place that sets it. */
export function workflowShards(text = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')) {
  const shards = JSON.parse(/^ +shard: (\[.*\])$/m.exec(text)?.[1] ?? '[]')
  if (!shards.length || shards.some((shard, index) => shard !== index + 1)) fail('cannot read the browser shards from ci.yml')
  return shards.length
}

/** Whether release-public.mjs scanned a snapshot or found nothing to publish. Any other output is an error. */
export function releaseVerdict(output) {
  if (/^The public mirror already has this tree; nothing to publish\.$/m.test(output)) return 'no-op'
  if ((output.match(/^Privacy check passed\b/gm) ?? []).length === 2 && /^Dry run: nothing was pushed\./m.test(output)) return 'scanned'
  return fail('the release dry run reported neither two privacy passes nor an unchanged mirror')
}

async function browserPass(pass, passes) {
  const total = workflowShards()
  const outputs = {}
  const ran = []
  for (let shard = 1; shard <= total; shard++) {
    const id = `${shard}/${total}`
    const files = shardFiles(id).map(file => `apps/web/${file}`)
    // The e2e config turns the variable into the exact file list, as in CI
    const result = await step(`browser pass ${pass}/${passes}, shard ${id}`, () => vitest(files, { cwd: join(root, 'apps/web'), config: 'vitest.e2e.config.ts', env: { VIS_E2E_SHARD: id }, strictSkips: true }))
    outputs[`shard-${shard}`] = id
    ran.push(...result.files)
  }
  const problems = shardProblems(ran, listE2eFiles().map(file => `apps/web/${file}`))
  if (problems.length) fail(`the shards did not run every browser file exactly once: ${problems.join('; ')}`)
  const needs = { matrix: { result: 'success', outputs: { os: '["ubuntu-24.04"]' } }, 'e2e-shards': { result: 'success', outputs } }
  await step(`browser pass ${pass}/${passes}, shard summary`, () => node(['scripts/e2e-shards.mjs', '--verify'], { env: { NEEDS: JSON.stringify(needs) } }))
}

async function l2({ message, passes, skipE2e }) {
  const start = performance.now()
  const requireClean = when => { if (uncommitted()) fail(`the working tree has uncommitted or untracked files ${when}; L2 certifies a commit`) }
  requireClean('')
  const commit = runGit(['rev-parse', 'HEAD'])
  const remote = process.env.VIS_PUBLIC_REMOTE || 'public'
  if (!runGit(['remote']).split(/\r?\n/).includes(remote)) fail(`no remote named ${remote}: L2 is the release gate; contributors follow the definition of done in CONTRIBUTING.md`)
  if (message && !existsSync(message)) fail(`no release summary at ${message}`)

  removeDir(join(root, CHECK_REPORT))
  await step('pnpm check', () => pnpm(`check --reporter=default --reporter=json --outputFile.json=${CHECK_REPORT}`))
  // The whole unit suite keeps its own skips, among them tests of optional tools and builds; they are listed, not judged
  const checked = JSON.parse(readFileSync(join(root, CHECK_REPORT), 'utf8'))
  removeDir(join(root, CHECK_REPORT))
  const unitSuite = auditReport(checked, [])
  await build()
  await step('render assets', () => pnpm('--filter @vis/generation check:render-assets'))
  await step('built CLI', () => unitRun(['services/studiod/src/cli.e2e.test.ts'], { strictSkips: true }))
  const evals = readdirSync(join(root, 'apps/web/agent-eval'), { recursive: true }).map(file => `apps/web/agent-eval/${file.replaceAll('\\', '/')}`).filter(file => file.endsWith('.eval-test.ts'))
  await step('offline agent-eval', () => vitest(evals, { cwd: join(root, 'apps/web'), config: 'agent-eval/vitest.config.ts', strictSkips: true }))
  if (!skipE2e) for (let pass = 1; pass <= passes; pass++) await browserPass(pass, passes)

  const dir = mkdtempSync(join(tmpdir(), 'vis-gate-release-'))
  let release
  try {
    const summary = message ? resolve(message) : join(dir, 'summary.txt')
    if (!message) writeFileSync(summary, 'Release candidate dry run\n')
    const result = await step('release dry run', async () => {
      const ran = await node(['scripts/release-public.mjs', '--source', commit, '--remote', remote, '--message', summary], { quiet: true })
      console.log(ran.output.trim())
      return ran
    })
    release = releaseVerdict(result.output)
  } finally {
    removeDir(dir)
  }
  requireClean('after the run')
  if (runGit(['rev-parse', 'HEAD']) !== commit) fail('HEAD moved during the run')

  const gaps = []
  if (skipE2e) gaps.push('browser e2e was skipped')
  else if (passes < 2) gaps.push('one browser pass instead of two in a row')
  if (release === 'no-op') gaps.push('the public mirror already has this tree, so no snapshot was built or scanned')
  console.log(`\nL2 ${gaps.length ? 'steps passed, NOT CERTIFIED for release:' : 'passed for'} ${commit.slice(0, 12)} in ${(seconds(start) / 60).toFixed(1)} min`)
  for (const gap of gaps) console.log(`  not covered: ${gap}`)
  if (!message) console.log('  note: without --message, only the release script checks the real summary')
  console.log(`  note: the unit suite passed ${unitSuite.count.passed} tests and skipped ${unitSuite.count.skipped}${unitSuite.gaps.length ? '; these skips are not tied to this system:' : ''}`)
  for (const gap of unitSuite.gaps) console.log(`    ${gap}`)
  if (gaps.length) process.exitCode = UNCERTIFIED
}

/** Strict on purpose: a mistyped flag must not quietly run a smaller gate. */
export function parseArgs(argv) {
  const [gate, ...rest] = argv.filter(arg => arg !== '--')
  const allowed = { l0: ['--base', '--pre-push'], l1: ['--base', '--files', '--repeat'], l2: ['--message', '--e2e-passes', '--skip-e2e'] }[gate] ?? fail('expected l0, l1 or l2')
  const options = { gate, base: 'origin/main', prePush: undefined, files: undefined, repeat: 1, message: undefined, passes: 2, skipE2e: false }
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]
    if (!allowed.includes(flag)) fail(`${gate} does not take ${flag}`)
    if (flag === '--skip-e2e') { options.skipE2e = true; continue }
    const values = []
    while (i + 1 < rest.length && !rest[i + 1].startsWith('--')) values.push(rest[++i])
    if (!values.length || (flag !== '--files' && values.length > 1)) fail(`${flag} needs ${flag === '--files' ? 'at least one file' : 'one value'}`)
    if (flag === '--files') options.files = [...options.files ?? [], ...values]
    else if (flag === '--base') options.base = values[0]
    else if (flag === '--pre-push') options.prePush = values[0]
    else if (flag === '--message') options.message = values[0]
    else if (flag === '--repeat') options.repeat = /^[1-9]\d?$/.test(values[0]) ? Number(values[0]) : fail('--repeat takes a number from 1 to 99')
    else options.passes = /^[12]$/.test(values[0]) ? Number(values[0]) : fail('--e2e-passes takes 1 or 2')
  }
  return options
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2))
    if (!existsSync(join(root, 'node_modules/vitest/vitest.mjs'))) fail('dependencies are missing; run pnpm install --frozen-lockfile')
    await { l0, l1, l2 }[options.gate](options)
  } catch (error) {
    console.error(`\n${process.argv[2]?.toUpperCase() ?? 'Gate'} FAILED: ${error.message}`)
    process.exitCode = 1
  }
}
