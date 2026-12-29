import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { auditReport, childEnv, followUp, importEntry, modeProblems, parseArgs, releaseVerdict, shardProblems, workflowShards } from './shift-left.mjs'
import { AREAS, BASELINE, localChanges, parseNameStatus, parsePushedRefs, pushedChanges, runGit, selectTests, tierOf } from './shift-left-select.mjs'
import { HOST_TESTS, isHostSkip, runsElsewhere } from './shift-left-skips.mjs'
import { toRegExp } from './ci-matrix.mjs'
import { repo, repoEnv, temp, write } from './testing/git-repo'

const root = fileURLToPath(new URL('..', import.meta.url))
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(path => path && existsSync(join(root, path)))
const change = (...paths: string[]) => selectTests(paths.map(path => ({ path, deleted: false })))
const ZERO = '0'.repeat(40)

describe('map', () => {
  it('names only paths and tests that exist', () => {
    for (const area of AREAS) {
      for (const pattern of area.paths) expect(tracked.some(path => toRegExp(pattern).test(path)), pattern).toBe(true)
      for (const test of area.tests) expect([test, tracked.includes(test), tierOf(test) !== undefined]).toEqual([test, true, true])
    }
    expect(BASELINE.map(tierOf)).toEqual(['fast', 'fast', 'fast'])
  })

  it('keeps every test that starts a browser out of L0', () => {
    const fast = tracked.filter(path => tierOf(path) === 'fast')
    expect(fast.length).toBeGreaterThan(100)
    // This file only names the marker
    expect(fast.filter(path => path !== 'scripts/shift-left.test.ts' && /playwright-core|chromePath/.test(readFileSync(join(root, path), 'utf8')))).toEqual([])
    expect(fast.filter(path => /render\.test\.ts$/.test(path))).toEqual([])
  })
})

describe('selection', () => {
  it.each([
    ['packages/workbench/core/src/sandbox.ts', 'packages/workbench/core/src/full-reach.test.ts', 'apps/web/e2e/agent-registry.e2e.ts'],
    ['packages/workbench/core/src/containment.ts', 'packages/workbench/core/src/sandbox.test.ts', 'apps/web/e2e/agent-registry.e2e.ts'],
    ['services/studiod/src/gateway.ts', 'services/studiod/src/gateway-poll.test.ts', 'services/studiod/src/gateway.test.ts'],
    ['packages/library/ui/src/media/asset-session.ts', 'packages/library/ui/src/media/asset-session.test.ts', 'apps/web/src/client/preview-tags-render.test.ts'],
    ['apps/web/src/client/dock-layout.ts', 'apps/web/src/client/dock-layout.test.ts', 'apps/web/src/client/dock-layout-render.test.ts'],
    ['services/studiod/src/media-search.ts', 'services/studiod/src/media-search.test.ts', 'apps/web/e2e/timeline-shots.e2e.ts'],
    ['scripts/release-public.mjs', 'scripts/privacy-rules.test.ts', 'scripts/release-public.test.ts'],
  ])('maps %s to its fast and its slow tests without widening', (path, fast, slow) => {
    const selected = change(path)
    expect(selected.fast).toContain(fast)
    expect([...selected.unit, ...selected.e2e]).toContain(slow)
    expect([selected.l2, selected.packages]).toEqual([[], []])
  })

  it.each([
    ['scripts/ci-matrix.mjs', 'scripts/ci-matrix.test.ts'], ['.github/workflows/ci.yml', 'scripts/e2e-shards.test.ts'],
    ['scripts/hooks/pre-push', 'scripts/shift-left.test.ts'], ['scripts/shift-left.mjs', 'scripts/shift-left.test.ts'],
    ['docs/releases/v0.2.0-preview.3.json', 'scripts/release-manifest.test.ts'], ['.github/workflows/desktop-preview.yml', 'scripts/release-assets.test.ts'],
  ])('maps the tooling file %s to %s', (path, fast) => {
    expect(change(path)).toMatchObject({ fast: expect.arrayContaining([fast]), l2: [] })
  })

  it('runs a changed test itself, in the gate it belongs to', () => {
    expect(change('packages/writing/ui/src/search.test.ts', 'apps/web/src/client/polish-render.test.ts', 'apps/web/e2e/audio.e2e.ts', 'services/studiod/src/series.test.ts')).toMatchObject({
      unit: ['apps/web/src/client/polish-render.test.ts', 'services/studiod/src/series.test.ts'], e2e: expect.arrayContaining(['apps/web/e2e/audio.e2e.ts']),
    })
  })

  it.each([
    ['package.json', 'manifest'], ['pnpm-lock.yaml', 'manifest'], ['pnpm-workspace.yaml', 'manifest'], ['vitest.config.ts', 'no mapping'], ['tsconfig.base.json', 'no mapping'],
    ['scripts/copy-studiod-assets.mjs', 'no mapping'], ['a-new-directory/file.ts', 'no mapping'],
    // The hook tests run pre-push only
    ['scripts/hooks/pre-commit', 'no mapping'],
  ])('widens to L2 for %s: %s', (path, reason) => {
    expect(change(path)).toMatchObject({ fast: [], l2: [`${reason}: ${path}`] })
    expect(followUp(change(path)).join('\n')).toContain('L2: pnpm verify:l2')
  })

  it('adds the neighbouring test, the package and L2 for shared or loosely covered code', () => {
    expect(change('packages/protocol/src/runtime.ts')).toMatchObject({
      fast: expect.arrayContaining(['packages/protocol/src/directory-name.test.ts', 'packages/protocol/src/protocol.test.ts']),
      unit: ['services/studiod/src/project-package.test.ts'], packages: ['packages/protocol/src'], l2: ['shared protocol: packages/protocol/src/runtime.ts'],
    })
    expect(change('apps/web/src/client/timeline-shots.ts')).toMatchObject({ fast: ['apps/web/src/client/timeline-shots.test.ts'], e2e: ['apps/web/e2e/web.e2e.ts'], packages: ['apps/web/src'], l2: [expect.stringContaining('web client')] })
    expect(change('packages/storage/package.json')).toMatchObject({ packages: ['packages/storage/src'], l2: ['manifest: packages/storage/package.json'] })
  })

  describe('widens also where a specific entry matches', () => {
    it('for the shared protocol', () => {
      const path = 'packages/protocol/src/hand-over.ts'
      expect(change(path)).toMatchObject({
        fast: expect.arrayContaining(['packages/protocol/src/hand-over.test.ts', 'packages/protocol/src/protocol.test.ts', 'packages/protocol/src/capabilities.test.ts']),
        e2e: ['apps/web/e2e/hand-over.e2e.ts'], packages: ['packages/protocol/src'], l2: [`shared protocol: ${path}`],
      })
      // A changed test changes no contract
      expect(change('packages/protocol/src/hand-over.test.ts').l2).toEqual([])
    })

    it('for a manifest, naming the package around it', () => {
      const path = 'packages/library/ui/src/media/package.json'
      const selected = selectTests([{ path, deleted: false }], { exists: file => file === path || existsSync(join(root, file)) })
      expect(selected).toMatchObject({ fast: expect.arrayContaining(['packages/library/ui/src/media/asset-session.test.ts']), packages: ['packages/library/ui/src'], l2: [`manifest: ${path}`] })
    })

    it('for a deleted source or test', () => {
      const path = 'packages/workbench/core/src/containment.ts'
      expect(selectTests([{ path, deleted: true }])).toMatchObject({ fast: expect.arrayContaining(['packages/workbench/core/src/containment.test.ts']), packages: ['packages/workbench/core/src'], l2: [`deleted: ${path}`] })
      const gone = 'packages/workbench/core/src/containment.test.ts'
      const selected = selectTests([{ path: gone, deleted: true }], { exists: test => test !== gone && existsSync(join(root, test)) })
      expect(selected.fast).not.toContain(gone)
      expect(selected).toMatchObject({ packages: ['packages/workbench/core/src'], l2: [`deleted: ${gone}`, `mapped test is missing: ${gone}`] })
    })
  })

  it('never reports missing or empty input as coverage', () => {
    expect(selectTests([], { complete: false }).l2).toEqual(['some changed files could not be listed'])
    expect(selectTests([{ path: 'scripts/ci-matrix.mjs', deleted: false }], { complete: false })).toMatchObject({ fast: ['scripts/ci-matrix.test.ts'], l2: ['some changed files could not be listed'] })
    expect(followUp(selectTests([]))).toEqual(['L1: no browser or slow test is mapped to an empty change'])
    expect(change('docs/PRODUCT.md', 'README.md')).toMatchObject({ fast: [], unit: [], e2e: [], l2: [], changed: 2 })
    // Prose outside the known places may be product content
    expect(change('skills/baku-3d/SKILL.md').l2).toHaveLength(1)
  })

  it('prints commands that can be pasted, and names what this system cannot run', () => {
    const selected = change('services/studiod/src/media-search.ts')
    expect(followUp(selected, 'linux')).toEqual(['L1: pnpm verify:l1 --files apps/web/e2e/timeline-shots.e2e.ts'])
    expect(followUp(selected, 'win32')).toEqual(['L1: no browser or slow test is mapped to these changes', expect.stringContaining('timeline-shots.e2e.ts has no test that runs on this system')])
    const spaced = { fast: [], unit: ["scripts/it's here.test.ts", 'scripts/a.test.ts'], e2e: [], packages: ['packages/a b/src'], l2: [], changed: 1 }
    expect(followUp(spaced, 'linux')).toEqual(["L1: pnpm verify:l1 --files 'scripts/it'\\''s here.test.ts' scripts/a.test.ts", "    package tests: pnpm exec vitest run 'packages/a b/src'"])
    expect(followUp(spaced, 'win32')[0]).toBe("L1: pnpm verify:l1 --files 'scripts/it''s here.test.ts' scripts/a.test.ts")
    // PowerShell would read the first as cost-render.test.ts in double quotes, and ends a string at a curly quote
    const odd = { ...spaced, unit: ['scripts/cost$USD-render.test.ts', 'scripts/it\u2019s.test.ts'] }
    expect(followUp(odd, 'win32')[0]).toBe("L1: pnpm verify:l1 --files 'scripts/cost$USD-render.test.ts' 'scripts/it\u2019\u2019s.test.ts'")
    expect(followUp(odd, 'linux')[0]).toBe("L1: pnpm verify:l1 --files 'scripts/cost$USD-render.test.ts' 'scripts/it\u2019s.test.ts'")
  })
})

describe('changed files', () => {
  it('reads both places of a rename, and odd names', () => {
    expect(parseNameStatus('D\0old name.ts\0A\0new\nname.ts\0M\0a.ts\0')).toEqual([{ path: 'old name.ts', deleted: true }, { path: 'new\nname.ts', deleted: false }, { path: 'a.ts', deleted: false }])
    expect(parseNameStatus('')).toEqual([])
  })

  it('collects committed, staged, unstaged and untracked files, and gives up without a base', () => {
    const { dir, git, commit, base } = repo()
    git(['checkout', '-qb', 'feature'])
    commit('committed.ts', 'a')
    write(dir, 'staged.ts', 'a')
    git(['add', '.'])
    rmSync(join(dir, 'staged.ts'))
    write(dir, 'README.md', 'b\n')
    write(dir, 'untracked.ts', 'a')
    const { changes, untracked, complete } = localChanges(git, 'main')
    expect(complete).toBe(true)
    expect(changes.map(({ path }) => path).sort()).toEqual(['README.md', 'committed.ts', 'staged.ts', 'untracked.ts'])
    expect(changes.filter(({ deleted }) => deleted).map(({ path }) => path)).toEqual(['staged.ts'])
    expect(untracked).toEqual(['untracked.ts'])
    expect(localChanges(git, base).changes).toHaveLength(4)
    // The commits are unknown then, but the local edits are not
    const unknown = localChanges(git, 'no-such-ref')
    expect([unknown.complete, unknown.changes.map(({ path }) => path).sort()]).toEqual([false, ['README.md', 'staged.ts', 'untracked.ts']])
  }, 30_000)

  it('uses the pushed commits and their merge base, not the checkout', () => {
    const { git, commit, base } = repo()
    git(['update-ref', 'refs/remotes/origin/main', base])
    git(['checkout', '-qb', 'feature'])
    const first = commit('first.ts', 'a')
    const second = commit('second.ts', 'a')
    git(['checkout', '-q', 'main'])
    const push = (...refs: [string, string][]) => pushedChanges(refs.map(([local, remote]) => ({ local, remote })), 'origin', git)
    const paths = (local: string, remote: string) => push([local, remote]).changes.map(({ path }) => path)
    expect(paths(second, ZERO)).toEqual(['first.ts', 'second.ts'])
    expect(pushedChanges([{ local: second, remote: ZERO }], 'https://example.com/elsewhere.git', git).changes).toHaveLength(2)
    expect(paths(second, first)).toEqual(['second.ts'])
    // The remote moved on and its commit was never fetched
    const missing = '1'.repeat(40)
    expect(push([second, missing])).toMatchObject({ changes: [], complete: false })
    // What the other ref changes is still known
    expect(push([second, first], [second, missing])).toMatchObject({ changes: [{ path: 'second.ts', deleted: false }], complete: false })
  }, 30_000)

  it('compares a rewind and a rewritten branch with what they replace', () => {
    const { git, commit, base } = repo()
    git(['checkout', '-qb', 'old'])
    commit('dropped.ts', 'a')
    const old = commit('README.md', 'old\n')
    git(['checkout', '-qb', 'new', base])
    const rewritten = commit('new.ts', 'a')
    const changes = (local: string, remote: string) => pushedChanges([{ local, remote }], 'origin', git).changes.map(({ path, deleted }) => `${deleted ? '-' : ''}${path}`).sort()
    expect(changes(base, old)).toEqual(['-dropped.ts', 'README.md'])
    expect(changes(rewritten, old)).toEqual(['-dropped.ts', 'README.md', 'new.ts'])
    expect(selectTests(pushedChanges([{ local: base, remote: old }], 'origin', git).changes).l2).toContain('deleted: dropped.ts')
  }, 30_000)

  it('keeps a deletion that another ref of the same push edits', () => {
    const { git, commit } = repo()
    const base = commit('shared.ts', 'a')
    const edited = commit('shared.ts', 'b')
    git(['checkout', '-qb', 'removal', base])
    git(['rm', '-q', 'shared.ts'])
    git(['commit', '-qm', 'remove'])
    const removed = git(['rev-parse', 'HEAD'])
    for (const order of [[edited, removed], [removed, edited]]) {
      const { changes } = pushedChanges(order.map(local => ({ local, remote: base })), 'origin', git)
      expect(changes).toHaveLength(2)
      expect(changes).toEqual(expect.arrayContaining([{ path: 'shared.ts', deleted: true }, { path: 'shared.ts', deleted: false }]))
      expect(selectTests(changes)).toMatchObject({ changed: 1, l2: expect.arrayContaining(['deleted: shared.ts']) })
    }
  }, 30_000)

  it('parses the pre-push input, skips deletions and refuses anything else', () => {
    const sha = 'a'.repeat(40)
    expect(parsePushedRefs(`refs/heads/x ${sha} refs/heads/x ${ZERO}\n(delete) ${ZERO} refs/heads/y ${sha}\n\n`)).toEqual([{ local: sha, remote: ZERO }])
    expect(parsePushedRefs('\n')).toEqual([])
    // Git allows a no-break space in a branch name, and pushes expressions under the name that was typed
    expect(parsePushedRefs(`refs/heads/a\u00A0b ${sha} refs/heads/a\u00A0b ${ZERO}\nHEAD@{1 day ago} ${sha} refs/heads/x ${sha}\n`)).toEqual([{ local: sha, remote: ZERO }, { local: sha, remote: sha }])
    expect(() => parsePushedRefs('refs/heads/x abc refs/heads/x def')).toThrow('unreadable')
  })
})

it('never hands the variables Git sets for a hook to the checks it starts', () => {
  vi.stubEnv('GIT_DIR', join(root, '.git'))
  vi.stubEnv('GIT_INDEX_FILE', 'index')
  try {
    expect(childEnv({ EXTRA: 'kept' })).toMatchObject({ EXTRA: 'kept', VIS_DSH_PATH: '' })
    expect(Object.keys(childEnv()).filter(name => ['GIT_DIR', 'GIT_INDEX_FILE'].includes(name))).toEqual([])
  } finally { vi.unstubAllEnvs() }
})

describe('raw Node import', () => {
  it('passes the real entry and fails an import without its extension', async () => {
    expect((await importEntry('apps/web/e2e/platform.ts')).code).toBe(0)
    const dir = temp()
    write(dir, 'package.json', '{"type":"module"}')
    write(dir, 'helper.ts', 'export const value: number = 1\n')
    write(dir, 'good.ts', "export { value } from './helper.ts'\n")
    write(dir, 'bad.ts', "export { value } from './helper'\n")
    expect((await importEntry(join(dir, 'good.ts'))).code).toBe(0)
    const bad = await importEntry(join(dir, 'bad.ts'))
    expect(bad.code).not.toBe(0)
    expect(bad.output).toContain('ERR_MODULE_NOT_FOUND')
  }, 30_000)
})

describe('executable modes', () => {
  it('passes this repository', () => {
    expect(modeProblems(runGit)).toEqual([])
  })

  it('reports a lost bit in the index or in a commit, and ignores files nothing starts directly', () => {
    const { git, commit } = repo()
    commit('scripts/tool.mjs', '#!/usr/bin/env node\n')
    commit('apps/web/e2e/fake-data.mjs', 'export {}\n')
    commit('apps/web/e2e/fake-agent.mjs', '#!/usr/bin/env node\n')
    git(['update-index', '--chmod=+x', 'apps/web/e2e/fake-agent.mjs'])
    git(['commit', '-qm', 'executable'])
    const good = git(['rev-parse', 'HEAD'])
    expect(modeProblems(git)).toEqual([])
    git(['update-index', '--chmod=-x', 'apps/web/e2e/fake-agent.mjs'])
    expect(modeProblems(git)).toEqual([expect.stringContaining('fake-agent.mjs is 100644')])
    // A pushed commit is judged by itself, whatever is staged
    expect(modeProblems(git, [good])).toEqual([])
    git(['commit', '-qm', 'lost'])
    expect(modeProblems(git, [good, git(['rev-parse', 'HEAD'])])).toEqual([expect.stringContaining('100644')])
  }, 30_000)

  it('fails when its patterns match nothing', () => {
    expect(modeProblems(repo().git)).toEqual([expect.stringContaining('no directly started script')])
  }, 30_000)
})

describe('test reports', () => {
  type Test = { status: string; title?: string; ancestorTitles?: string[] }
  const file = (name: string, tests: (string | Test)[], status = 'passed') => ({ name: join(root, name), status, assertionResults: tests.map(test => typeof test === 'string' ? { status: test, title: 'a test', ancestorTitles: [] } : test) })
  const audit = (files: object[], expected: string[], options = {}) => auditReport({ testResults: files }, expected, options)

  it('accepts exactly the selected files', () => {
    expect(audit([file('a.test.ts', ['passed'])], ['a.test.ts'], { strictSkips: true })).toEqual({ problems: [], gaps: [], files: ['a.test.ts'], count: { passed: 1, failed: 0, skipped: 0 } })
  })

  it.each([
    ['no report', undefined, ['a.test.ts'], 'did not run: a.test.ts'],
    ['an empty report', { testResults: [] }, [], 'no test passed'],
    ['a missing file', { testResults: [file('a.test.ts', ['passed'])] }, ['a.test.ts', 'b.test.ts'], 'did not run: b.test.ts'],
    ['a file nobody selected', { testResults: [file('a.test.ts', ['passed']), file('b.test.ts', ['passed'])] }, ['a.test.ts'], 'ran without being selected: b.test.ts'],
    ['a file reported twice', { testResults: [file('a.test.ts', ['passed']), file('a.test.ts', ['passed'])] }, ['a.test.ts'], 'reported twice: a.test.ts'],
    ['a file without tests', { testResults: [file('a.test.ts', []), file('b.test.ts', ['passed'])] }, ['a.test.ts', 'b.test.ts'], 'reported no test: a.test.ts'],
    ['a failed test', { testResults: [file('a.test.ts', ['passed', 'failed'])] }, ['a.test.ts'], 'failed: a.test.ts'],
    ['a failed hook with green tests', { testResults: [file('a.test.ts', ['passed'], 'failed')] }, ['a.test.ts'], 'failed: a.test.ts'],
    ['a todo', { testResults: [file('a.test.ts', ['passed', 'todo'])] }, ['a.test.ts'], '1 todo or unfinished: a.test.ts'],
    ['only skips', { testResults: [file('a.test.ts', ['skipped'])] }, ['a.test.ts'], 'no test passed'],
  ])('fails for %s', (_name, report, expected, problem) => {
    expect(auditReport(report, expected).problems).toContain(problem)
  })

  it('fails a mixed suite whose browser part skipped, although its other test passed', () => {
    const name = 'apps/web/src/client/App.hand-over.test.ts'
    const suite = [file(name, ['passed', ...Array.from({ length: 38 }, () => ({ status: 'skipped', title: 'moves the view', ancestorTitles: ['the report in Chrome'] }))])]
    for (const host of ['win32', 'darwin', 'linux']) expect(audit(suite, [name], { strictSkips: true, host }).problems).toEqual([`38 unrecognized skips: ${name} (moves the view, ...)`])
    // L0 has no browser tests; it shows the gap instead
    expect(audit(suite, [name])).toMatchObject({ problems: [], gaps: [expect.stringContaining('38 unrecognized skips')] })
  })

  it('recognizes only the named tests, only on the systems they are not for', () => {
    const name = 'packages/assets/src/transcribe.test.ts'
    const check = (test: Test, host: string) => audit([file(name, ['passed', test])], [name], { strictSkips: true, host }).problems
    const grouped = { status: 'skipped', title: 'runs whisper.cpp', ancestorTitles: ['local whisper CLI'] }
    expect(check(grouped, 'win32')).toEqual([])
    expect(check(grouped, 'linux')).toHaveLength(1)
    expect(check({ ...grouped, ancestorTitles: ['speech extraction'] }, 'win32')).toHaveLength(1)
    // A todo with a recognized name is still no result
    expect(check({ ...grouped, status: 'todo' }, 'win32')).toEqual([`1 todo or unfinished: ${name}`])
    const shots = 'apps/web/e2e/timeline-shots.e2e.ts'
    expect([runsElsewhere(shots, 'win32'), runsElsewhere(shots, 'linux'), isHostSkip(shots, { title: 'any' }, 'win32')]).toEqual([true, false, true])
  })

  it('names only tests that exist and depend on the system or a measurement switch', () => {
    for (const [, path, ...titles] of HOST_TESTS) {
      const text = readFileSync(join(root, path!), 'utf8')
      expect(text, path).toMatch(/process\.(platform|env)|supportsNativeApprovals/)
      for (const title of titles) expect(text.includes(`'${title}'`), `${path}: ${title}`).toBe(true)
    }
  })

  it('reconciles the files the shards really reported', () => {
    expect(shardProblems(['a', 'b'], ['a', 'b'])).toEqual([])
    // Three reports for three files, yet one is missing
    expect(shardProblems(['a', 'a', 'x'], ['a', 'b', 'c'])).toEqual(['no shard ran b', 'no shard ran c', '2 shards ran a', 'not a browser file on disk: x'])
  })
})

describe('release gate', () => {
  const privacy = 'Privacy check passed (3 personal terms)\n'
  const dry = '\nDry run: nothing was pushed. Add --push to publish.\n'

  it('tells a scanned snapshot from an unchanged mirror, and accepts nothing else', () => {
    expect(releaseVerdict(`${privacy}${privacy}${dry}`)).toBe('scanned')
    expect(releaseVerdict('The public mirror already has this tree; nothing to publish.\n')).toBe('no-op')
    for (const output of ['', dry, `${privacy}${dry}`, `${privacy}${privacy}`]) expect(() => releaseVerdict(output)).toThrow('neither two privacy passes')
  })

  it('takes the shard count from the workflow', () => {
    expect(workflowShards()).toBeGreaterThan(1)
    expect(workflowShards('        shard: [1, 2]\n')).toBe(2)
    for (const text of ['', '        shard: []\n', '        shard: [1, 3]\n']) expect(() => workflowShards(text)).toThrow('cannot read')
  })
})

describe('command line', () => {
  it('reads its options and refuses mistyped ones', () => {
    expect(parseArgs(['l1', '--', '--files', 'a', 'b', '--repeat', '3'])).toMatchObject({ gate: 'l1', files: ['a', 'b'], repeat: 3 })
    expect(parseArgs(['l1', '--files', 'a', '--repeat', '2', '--files', 'b', 'c'])).toMatchObject({ files: ['a', 'b', 'c'], repeat: 2 })
    expect(parseArgs(['l2'])).toMatchObject({ passes: 2, skipE2e: false })
    for (const args of [[], ['l3'], ['l0', '--files', 'a'], ['l1', '--files'], ['l1', '--repeat', '0'], ['l2', '--e2e-passes', '3'], ['l2', '--skip-e2ee'], ['l0', '--base', 'a', 'b']]) expect(() => parseArgs(args)).toThrow()
  })

  /** The real scripts in a repository of their own */
  function gates() {
    const project = repo()
    for (const name of ['shift-left', 'shift-left-select', 'shift-left-skips', 'ci-matrix', 'e2e-shards']) { mkdirSync(join(project.dir, 'scripts'), { recursive: true }); copyFileSync(join(root, `scripts/${name}.mjs`), join(project.dir, `scripts/${name}.mjs`)) }
    write(project.dir, 'node_modules/vitest/vitest.mjs', '')
    project.commit('.gitignore', 'node_modules\n')
    const run = (...args: string[]) => spawnSync(process.execPath, ['scripts/shift-left.mjs', ...args], { cwd: project.dir, env: repoEnv({ VIS_PUBLIC_REMOTE: '' }), encoding: 'utf8' })
    return { ...project, run }
  }

  it('refuses an empty L1, an unknown file, and an L2 on a dirty tree or without the mirror', () => {
    const { dir, run } = gates()
    const failure = (...args: string[]) => { const { status, stderr } = run(...args); return [status, stderr] }
    expect(failure('l1', '--base', 'HEAD')).toEqual([1, expect.stringContaining('which is not a pass')])
    expect(failure('l1', '--files', 'e2e/missing.e2e.ts')).toEqual([1, expect.stringContaining('not a test file')])
    expect(failure('l2')).toEqual([1, expect.stringContaining('no remote named')])
    write(dir, 'untracked.txt', '')
    expect(failure('l2')).toEqual([1, expect.stringContaining('uncommitted or untracked')])
  }, 60_000)

  it('sees an untracked file that status.showUntrackedFiles hides, in L2 and in the hook warning', () => {
    const { dir, git, run, base } = gates()
    git(['config', 'status.showUntrackedFiles', 'no'])
    const head = git(['rev-parse', 'HEAD'])
    // The gate stops later, because this repository has no package.json; the warning comes first
    const hook = () => spawnSync(process.execPath, ['scripts/shift-left.mjs', 'l0', '--pre-push', 'origin'], { cwd: dir, env: repoEnv(), input: `refs/heads/main ${head} refs/heads/main ${base}\n`, encoding: 'utf8' }).stderr
    expect(hook()).not.toContain('the working tree is not commit')
    write(dir, 'src/untracked.ts', '')
    expect(git(['status', '--porcelain'])).toBe('')
    expect(hook()).toContain('the working tree is not commit')
    expect(run('l2')).toMatchObject({ status: 1, stderr: expect.stringContaining('uncommitted or untracked') })
  }, 60_000)
})
