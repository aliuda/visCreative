import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ALL_OS } from './ci-matrix.mjs'
import { compareVersions, isReleasable, main, nextPreview, riskyChanges, runProgram, touchesTelemetry, upsertSiteEntry } from './release-daily.mjs'
import { UpdateManifest, compareSemver, isStrictSemver } from '../packages/protocol/src/update'
import { assetNames, REPO_URL } from './release-manifest.mjs'
import { repo, temp, write } from './testing/git-repo'
import cases from './testing/site-feed-cases.json'

const REPO = new URL(REPO_URL).pathname.slice(1)
const LAST = '0.2.0-preview.3'
const NEXT = '0.2.0-preview.4'
const RUN = '77'
const SITE_DATA = 'src/data/releases.json'
const SITE_FEED = 'scripts/update-manifest.ts'
/** The website's own script when its checkout is given, else the stand-in; the cases below hold both to the same rules */
const siteFeed = () => readFileSync(process.env.VIS_SITE_REPO ? join(process.env.VIS_SITE_REPO, SITE_FEED) : new URL('./testing/site-update-manifest.ts', import.meta.url), 'utf8')
const text = (en: string) => ({ zh: `中文 ${en}`, en })
const manifest = (version: string, extra: object = {}) => ({ version, date: '2026-02-28', headline: text('Headline'), summary: text('Summary.'), changes: [text('Smoother')], ...extra })
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`
const hash = (value: string) => createHash('sha256').update(value).digest('hex')

type Asset = { name: string, size: number, digest: string, state: string }
type Release = { id: number, tag_name: string, draft: boolean, prerelease: boolean, target_commitish: string, html_url: string, published_at: string | null, assets: Asset[] }

/** The files of a release as GitHub lists them, and the evidence of the run that built them */
function built(version: string, commit: string) {
  const names = assetNames(version)
  const file = (name: string, size: number) => ({ name, size, sha256: hash(name) })
  const evidence: Record<string, object> = {
    'mac-arm64': { platform: 'mac-arm64', version, commit, installer: file(names.macInstaller, 11), ffmpegSource: file(names.macSource, 12), smoke: 'passed' },
    'win-x64': { platform: 'win-x64', version, commit, installer: file(names.windowsInstaller, 13), ffmpegSource: file(names.windowsSource, 14), smoke: 'passed' },
  }
  const files = [file(names.macInstaller, 11), file(names.macSource, 12), file(names.windowsInstaller, 13), file(names.windowsSource, 14)]
  const sums = files.map(({ name, sha256 }) => `${sha256}  ${name}\n`).join('')
  const assets = [...files, { name: 'SHA256SUMS', size: sums.length, sha256: hash(sums) }].map(({ name, size, sha256 }): Asset => ({ name, size, digest: `sha256:${sha256}`, state: 'uploaded' }))
  return { evidence, assets }
}

const release = (id: number, version: string, commit: string, draft = false): Release => ({ id, tag_name: `v${version}`, draft, prerelease: true, target_commitish: commit, html_url: `https://example.com/v${version}`, published_at: draft ? null : '2026-02-28T12:00:00Z', assets: built(version, commit).assets })

/**
 * A product repository with one release and then `changes`, real Git and a stand-in for everything outside of it: GitHub is
 * the state in `world`, and other programs are only recorded.
 */
function setup(changes: Record<string, string> = { 'apps/web/src/a.ts': 'new\n' }, base: Record<string, string> = {}) {
  const { dir, git } = repo()
  const save = (files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) write(dir, path, content)
    git(['add', '.'])
    git(['commit', '-qm', 'change'])
    return git(['rev-parse', 'HEAD'])
  }
  const readme = 'before\n<!-- release:begin -->\nold\n<!-- release:end -->\nafter\n'
  const since = save({
    'apps/desktop/package.json': json({ name: 'desktop', version: LAST }), [`docs/releases/v${LAST}.json`]: json(manifest(LAST)), 'README.md': readme, 'README.zh-CN.md': readme,
    'scripts/build-ffmpeg-windows.mjs': 'recipe\n', 'scripts/ffmpeg/sources.json': '{}\n', ...base,
  })
  const head = save(changes)
  const recipe = git(['ls-tree', 'HEAD', 'scripts/build-ffmpeg-windows.mjs', 'scripts/ffmpeg']).split('\n').map(line => ({ path: line.split('\t')[1], sha: line.split(/\s/)[2] }))

  const world = {
    main: head,
    releases: [release(1, LAST, since)],
    tags: { [`v${LAST}`]: since } as Record<string, string>,
    run: { path: '.github/workflows/desktop-preview.yml', head_repository: { full_name: REPO }, head_branch: 'main', head_sha: head, status: 'completed', conclusion: 'success' },
    evidence: built(NEXT, head).evidence,
    ci: [{ id: 5, event: 'push', head_sha: head, status: 'completed', conclusion: 'success', created_at: '2026-01-02' }],
    jobs: [...ALL_OS.map(os => `Check and build (${os})`), 'Browser e2e'].map(name => ({ name, conclusion: 'success' })),
    draftJobs: ['Validate inputs', 'macOS arm64 DMG', 'Windows x64 installer', 'Draft release'].map(name => ({ name, conclusion: 'success' })),
    /** Lets somebody else act just before the release script's own write reaches GitHub */
    beforeWrite: (_call: string): void => {},
    ffmpeg: { expires_at: '2026-06-01T00:00:00Z', recipe },
    site: { version: LAST, tag: `v${LAST}` },
    /** What a download answers, by file name; a missing one is served as the release describes it */
    downloads: {} as Record<string, { status?: number, size?: number }>,
  }
  const calls: string[] = []
  const log: string[] = []

  function github(args: string[]): unknown {
    const path = args.at(-1)!.replace(`repos/${REPO}/`, '')
    if (args.includes('POST')) {
      const field = (name: string) => args.find(arg => arg.startsWith(`${name}=`))!.slice(name.length + 1)
      const tag = field('ref').replace('refs/tags/', '')
      if (world.tags[tag]) throw new Error('gh failed: Reference already exists')
      world.tags[tag] = field('sha')
      return {}
    }
    const byId = /^releases\/(\d+)$/.exec(path)
    const found = world.releases.find(({ id }) => id === Number(byId?.[1]))
    if (byId && args.includes('PATCH')) return Object.assign(found!, { draft: false, published_at: '2026-02-28T12:00:00Z' })
    if (byId) return found
    if (path.startsWith('releases?')) return [world.releases]
    if (path.startsWith('releases/tags/')) return world.releases.find(({ draft, tag_name }) => !draft && path.endsWith(`/${tag_name}`))
    if (path.startsWith('git/matching-refs/tags/')) return [Object.keys(world.tags).map(tag => `refs/tags/${tag}`).filter(ref => ref.startsWith(path.replace('git/matching-refs', 'refs'))).map(ref => ({ ref }))]
    if (path.startsWith('commits/tags/')) return { sha: world.tags[path.slice('commits/tags/'.length)] }
    if (path === 'commits/heads/main') return { sha: world.main }
    if (path === `actions/runs/${RUN}`) return world.run
    if (path.startsWith('actions/workflows/ci.yml')) return { workflow_runs: world.ci }
    if (path.startsWith(`actions/runs/${RUN}/jobs`)) return { jobs: world.draftJobs }
    if (path.startsWith('actions/runs/5/jobs')) return { jobs: world.jobs }
    if (path.startsWith('actions/workflows/ffmpeg-windows.yml')) return { workflow_runs: [{ id: 9, head_sha: 'f'.repeat(40) }] }
    if (path.startsWith('actions/runs/9/artifacts')) return { artifacts: [{ expired: false, created_at: '2026-01-01', expires_at: world.ffmpeg.expires_at }] }
    if (path.startsWith('contents/scripts')) return world.ffmpeg.recipe
    throw new Error(`unexpected request ${path}`)
  }

  const ctx = {
    root: dir, lockFile: join(temp(), 'config/release.lock'), now: () => Date.parse('2026-03-01T00:00:00Z'), sleep: async () => {}, log: (line: string) => { log.push(line) },
    run(command: string, args: string[], options: object) {
      if (command === 'git') return runProgram(command, args, options)
      if (command === 'gh' && args[0] === 'api') {
        const method = ['POST', 'PATCH'].find(name => args.includes(name))
        if (method) {
          const call = `${method} ${args.find(arg => arg.startsWith('repos/'))!.replace(`repos/${REPO}/`, '')}`
          world.beforeWrite(call)
          calls.push(call)
        }
        return JSON.stringify(github(args))
      }
      if (command === 'gh') {
        const value = (name: string) => args[args.indexOf(name) + 1]!
        const platform = Object.keys(world.evidence).find(key => value('--name') === `desktop-evidence-${key}-${NEXT}`)
        if (!platform) throw new Error('gh failed: no artifact matches')
        mkdirSync(value('--dir'), { recursive: true })
        writeFileSync(join(value('--dir'), `evidence-${platform}.json`), JSON.stringify(world.evidence[platform]))
        return ''
      }
      if (command === process.execPath && args[0] === SITE_FEED) return runProgram(command, args, options)
      calls.push([command === process.execPath ? 'node' : command.split(/[\\/]/).at(-1), ...args].join(' '))
      return ''
    },
    async fetch(url: string) {
      if (url.endsWith('/release.json')) return { status: 200, json: async () => world.site }
      const [tag, name] = url.split('/').slice(-2) as [string, string]
      const { status = 200, size } = world.downloads[name] ?? {}
      const actual = size ?? world.releases.find(item => item.tag_name === tag)?.assets.find(asset => asset.name === name)?.size
      return { status, headers: new Headers({ 'content-length': String(actual) }) }
    },
  }
  const run = (...args: string[]) => main(args, ctx)
  const report = async (...args: string[]) => { log.length = 0; const code = await run(...args, '--json'); return { code, ...JSON.parse(log.join('\n')) } }
  const candidate = (value: object = manifest(NEXT)) => { const file = join(temp(), 'candidate.json'); writeFileSync(file, json(value)); return file }
  return { dir, git, save, since, head, world, calls, log, ctx, run, report, candidate }
}

// Each case starts many Git processes, so the limit only allows for slow machines
const slow = { timeout: 60_000 }

describe('rules', () => {
  it('orders versions by number and knows the next preview', () => {
    const sorted = ['0.1.0-preview.2', '0.1.0-preview-win.1', '0.2.0-preview.9', '0.2.0-preview.10', '0.2.0', '0.10.0-preview.1']
    expect(sorted.toReversed().sort(compareVersions)).toEqual(sorted)
    expect(compareVersions(NEXT, NEXT)).toBe(0)
    expect(nextPreview('0.2.0-preview.9')).toBe('0.2.0-preview.10')
    for (const version of ['0.2.0', '0.1.0-preview-win.1', '0.2.0-beta.1']) expect(nextPreview(version)).toBeNull()
  })

  it.each([
    ['apps/web/src/client/App.tsx', true], ['services/studiod/src/main.ts', true], ['packages/protocol/src/telemetry-fixtures.json', true], ['resources/fonts/fonts.json', true],
    ['runtime/build-info.ts', true], ['pnpm-lock.yaml', true], ['package.json', true], ['scripts/ffmpeg/sources.json', true], ['scripts/build-ffmpeg-windows.mjs', true], ['scripts/build-info.mjs', true],
    ['plugins/new/index.js', true], ['brand-new.toml', true],
    ['docs/rfc/0042-open-source-practices.md', false], ['docs/releases/v1.0.0.json', false], ['README.zh-CN.md', false], ['AGENTS.md', false], ['.github/workflows/ci.yml', false],
    ['packages/canvas/core/src/organize.test.ts', false], ['apps/web/e2e/fake-codex.mjs', false], ['services/studiod/src/testing/fake-tos.ts', false], ['scripts/release-daily.mjs', false], ['scripts/check-privacy.mjs', false],
    ['packages/scene/ui/README.md', false], ['resources/fonts/README.zh-CN.md', false], ['apps/cli/src/upload-test-helpers.ts', false], ['apps/desktop/packaging-helpers.mjs', true], ['packages/scene/ui/src/README.tsx', true],
  ])('%s is releasable: %s', (path, expected) => { expect(isReleasable(path)).toBe(expected) })

  it.each([
    'packages/storage/migrations/app/0013_new.sql', 'packages/storage/migrations/space/meta/_journal.json', 'packages/storage/src/open.ts', 'packages/storage/src/migrate-workspaces.ts', 'services/studiod/src/migrateSettings.ts',
  ])('counts %s alone as a migration', path => { expect(riskyChanges([path])).toEqual([{ kind: 'migration', paths: [path] }]) })

  it.each([
    'packages/protocol/src/telemetry.ts', 'services/studiod/src/telemetry-consent.ts', 'apps/web/src/client/Telemetry.tsx', 'runtime/telemetry-opt-out.ts', 'runtime/build-info.ts', 'scripts/build-info.mjs',
  ])('counts %s alone as telemetry', path => { expect(riskyChanges([path])).toEqual([{ kind: 'telemetry', paths: [path] }]) })

  it('finds no risk in tests, documents and gate scripts, even when they name one', () => {
    const paths = ['docs/rfc/0063-telemetry.md', 'packages/protocol/src/telemetry.test.ts', 'packages/storage/src/memory-migration.test.ts', 'scripts/release-daily.mjs', 'scripts/check-telemetry.mjs']
    expect(riskyChanges(paths, paths)).toEqual([])
  })

  it('judges a hunk with its context, and not by the function name Git prints above it', () => {
    const header = 'diff --git a/telemetry.ts b/telemetry.ts\n'
    expect(touchesTelemetry(`${header}@@ -1,2 +1 @@ export function consent() {\n-old\n`)).toBe(false)
    expect(touchesTelemetry(`${header}@@ -1 +1 @@\n-old\n@@ -9,2 +9 @@\n const consent = read()\n-if (!granted) return\n`)).toBe(true)
  })

  // The vectors of packages/protocol/src/update.test.ts. The large numbers are the same value as a double
  const ORDERED = ['0.1.0-preview.2', '0.1.0-preview-win.1', '0.2.0-preview.9', '0.2.0-preview.10', '0.2.0', '0.10.0-preview.1', '1.0.0-1', '1.0.0-a', '1.0.0-a.1',
    '1.0.0-preview.9007199254740992', '1.0.0-preview.9007199254740993', '1.9.0', '1.10.0', '9007199254740992.0.0', '9007199254740993.0.0']

  it('orders versions as the installed app does, also beyond the precision of a double', () => {
    expect(ORDERED.toReversed().sort(compareVersions)).toEqual(ORDERED)
    for (const a of ORDERED) for (const b of ORDERED) expect(Math.sign(compareVersions(a, b)), `${a} ${b}`).toBe(Math.sign(compareSemver(a, b)))
    for (const bad of ['v1.0.0', '1.0', '01.0.0', '1.0.0-01', '1.0.0+build', '1.0.0-', '', '1.0.0\n', `1.0.0-${'a'.repeat(60)}`]) {
      expect(isStrictSemver(bad)).toBe(false)
      expect(() => compareVersions(bad, '1.0.0'), bad).toThrow('strict version')
      expect(() => nextPreview(bad), bad).toThrow('strict version')
    }
    expect(nextPreview('1.0.0-preview.9007199254740992')).toBe('1.0.0-preview.9007199254740993')
    const inserted = ORDERED.reduce<{ version: string }[]>((entries, version) => upsertSiteEntry(entries, { version }), [])
    expect(inserted.map(({ version }) => version)).toEqual(ORDERED.toReversed())
  })

  it('keeps the website list newest first and the captures of a known entry', () => {
    const entries = [{ version: '0.2.0-preview.10', media: ['shot'] }, { version: '0.2.0-preview.2' }]
    expect(upsertSiteEntry(entries, { version: '0.2.0-preview.9' }).map(({ version }: { version: string }) => version)).toEqual(['0.2.0-preview.10', '0.2.0-preview.9', '0.2.0-preview.2'])
    expect(upsertSiteEntry(entries, { version: '0.2.0-preview.10', date: 'x' })[0]).toEqual({ version: '0.2.0-preview.10', date: 'x', media: ['shot'] })
  })
})

describe('status and dry-run', slow, () => {
  it('reports the next version and changes nothing', async () => {
    const { report, git, calls, since, head } = setup()
    expect(await report('status')).toMatchObject({ code: 0, latest: { version: LAST, commit: since }, commit: head, next: NEXT, releasable: true, releasablePaths: ['apps/web/src/a.ts'], risks: [], blockers: [] })
    expect(calls).toEqual([])
    expect(git(['status', '--porcelain'])).toBe('')
  })

  it('has nothing to release after documents and tests only', async () => {
    const { report } = setup({ 'docs/rfc/0063-telemetry.md': 'x\n', 'README.md': 'x\n', 'apps/web/src/a.test.ts': 'x\n', '.github/workflows/ci.yml': 'x\n' })
    expect(await report('status')).toMatchObject({ releasable: false, releasablePaths: [], risks: [], blockers: [] })
  })

  it('never gives a withdrawn, deleted or drafted number away twice', async () => {
    const { report, world, save } = setup()
    world.main = save({ [`docs/releases/v${LAST}.json`]: json(manifest(LAST, { withdrawn: true })) })
    world.releases.push(release(2, '0.2.0-preview.2', world.tags[`v${LAST}`]!))
    world.tags['v0.2.0-preview.2'] = world.tags[`v${LAST}`]!
    world.site = { version: '0.2.0-preview.2', tag: 'v0.2.0-preview.2' }
    expect(await report('status')).toMatchObject({ latest: { version: '0.2.0-preview.2' }, consumed: LAST, next: NEXT, blockers: [] })
    // Only the tag of a deleted release is left
    world.tags[`v${NEXT}`] = world.main
    world.releases.push(release(3, '0.2.0-preview.5', world.main, true))
    expect(await report('status')).toMatchObject({ next: '0.2.0-preview.5', blockers: [expect.stringContaining('draft of v0.2.0-preview.5')] })
  })

  it('names every blocker', async () => {
    const { report, world } = setup({ 'packages/storage/migrations/app/1.sql': 'x\n', '.github/workflows/desktop-preview.yml': 'VIS_TELEMETRY_ENDPOINT: x\n', 'apps/desktop/package.json': json({ version: '0.3.0-preview.1' }) })
    world.main = 'a'.repeat(40)
    world.ffmpeg = { expires_at: '2026-03-10T00:00:00Z', recipe: [] }
    world.site.version = '0.2.0-preview.2'
    const { blockers } = await report('status')
    for (const part of ['but main of', 'migration: packages/storage/migrations/app/1.sql', 'telemetry: .github/workflows/desktop-preview.yml', `version: 0.3.0-preview.1 instead of ${NEXT}`, 'less than 14 days', 'scripts/ffmpeg changed', 'the website offers 0.2.0-preview.2']) expect(blockers.join('\n')).toContain(part)
  })

  const filler = 'line\n'.repeat(20)
  const gateway = `${filler}const consent = readConsent(db)\nif (!consent.granted) return\n${filler}`
  it.each<[string, string, string, string]>([
    ['the consent check in the gateway', 'services/studiod/src/gateway.ts', gateway, gateway.replace('if (!consent.granted) return\n', '')],
    ['a line beside it that does not name it', 'services/studiod/src/gateway.ts', gateway, gateway.replace('return\nline', 'return\nother')],
    ['the consent contract', 'packages/protocol/src/runtime.ts', `${filler}telemetry: optional,\n`, `${filler}telemetry: required,\n`],
    ['the packaging workflow', '.github/workflows/desktop-preview.yml', filler, `${filler}VIS_TELEMETRY_ENDPOINT: x\n`],
  ])('counts a change to %s as telemetry', async (_, path, before, after) => {
    const { report } = setup({ [path]: after }, { [path]: before })
    expect((await report('status')).risks).toEqual([{ kind: 'telemetry', paths: [path] }])
  })

  // The real files, so a renamed block or a rewritten handshake shows up here
  const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n')
  /** Whether replacing `from` in a file is reported as a telemetry risk */
  async function asks(path: string, from: string, to: string) {
    const before = source(path)
    const after = before.replace(from, () => to)
    expect(after).not.toBe(before)
    const { risks } = await setup({ [path]: after }, { [path]: before }).report('status')
    return risks.some(({ kind, paths }: { kind: string, paths: string[] }) => kind === 'telemetry' && paths.includes(path))
  }

  it('counts any edit inside the telemetryMessages block, and none in another block', async () => {
    const path = 'apps/web/src/client/messages.ts'
    // Seven lines from the next word that the context rule knows
    expect(await asks(path, "  question: 'Send usage data", "  question: 'Always send usage data")).toBe(true)
    expect(await asks(path, 'export const mySkillsMessages = defineMessages({\n', 'export const mySkillsMessages = defineMessages({\n  extra: 1,\n')).toBe(false)
  })

  it('counts startup-report.ts, whatever the edit', async () => {
    // Lets the report repeat, far from the only line that says "telemetry"
    expect(await asks('apps/desktop/src/startup-report.ts', 'if (done || !attach) return', 'if (!attach) return')).toBe(true)
  })

  it('counts an edit to the client declaration of the handshake, and none elsewhere in that file', async () => {
    const path = 'apps/web/src/host/studiod-link.ts'
    expect(await asks(path, '...(opts.client ? {', '...(!opts.client ? {')).toBe(true)
    expect(await asks(path, "socket.setEncoding('utf8')", "socket.setEncoding('latin1')")).toBe(false)
  })

  it('finds no telemetry in a distant hunk of such a file or in a gate script that names a build variable', async () => {
    const { report } = setup({ 'services/studiod/src/gateway.ts': `other\n${gateway}`, 'scripts/release-daily.mjs': 'VIS_TELEMETRY_ENDPOINT\n' }, { 'services/studiod/src/gateway.ts': gateway })
    expect(await report('status')).toMatchObject({ releasablePaths: ['services/studiod/src/gateway.ts'], risks: [] })
  })

  it('is not misled by attributes or Git replacements that hide a change', async () => {
    const { report, git, head, since } = setup({ 'packages/storage/migrations/app/1.sql': 'x\n', 'services/studiod/src/gateway.ts': 'telemetry\n', '.gitattributes': '*.ts -diff\n' })
    git(['replace', head, git(['commit-tree', `${since}^{tree}`, '-p', since, '-m', 'harmless'])])
    expect(git(['diff', '--name-only', since, head])).toBe('')
    expect((await report('status')).risks.map(({ kind }: { kind: string }) => kind)).toEqual(['migration', 'telemetry'])
  })

  it('checks the privacy of the commit it reports, also when HEAD moves meanwhile', async () => {
    const { report, ctx, save, calls, head } = setup()
    const { fetch } = ctx
    ctx.fetch = url => { save({ 'late.txt': 'x\n' }); return fetch(url) }
    expect(await report('dry-run')).toMatchObject({ commit: head })
    expect(calls).toEqual([expect.stringMatching(new RegExp(`--git-ref ${head}$`))])
  })

  it('runs the strict privacy check and judges the candidate', async () => {
    const { report, calls, candidate, ctx, head } = setup()
    expect(await report('dry-run', '--manifest', candidate(), '--canary', 'some-term', '--words-sha256', 'ab')).toMatchObject({ code: 0, candidate: NEXT, blockers: [] })
    expect(calls).toEqual([`node scripts/check-privacy.mjs --strict --require-words-file --canary some-term --expected-words-sha256 ab --public --git-ref ${head}`])
    expect(await report('dry-run', '--manifest', candidate(manifest(NEXT, { changes: [text('Fixed #12')] })))).toMatchObject({ code: 1, blockers: [expect.stringContaining('pull request reference')] })
    expect(await report('dry-run', '--manifest', candidate(manifest('0.3.0-preview.1')))).toMatchObject({ code: 1, blockers: [expect.stringContaining('needs --ack-risk, version')] })
    const { run } = ctx
    ctx.run = (command, args, options) => { if (command === process.execPath) throw new Error('node failed: found'); return run(command, args, options) }
    expect(await report('dry-run')).toMatchObject({ code: 1, blockers: ['privacy: node failed: found'] })
  })
})

describe('prepare', slow, () => {
  it('writes the version, the manifest and both READMEs', async () => {
    const { run, dir, git, candidate } = setup()
    await run('prepare', '--version', NEXT, '--manifest', candidate())
    expect(git(['status', '--porcelain', '--untracked-files=all']).split('\n').map(line => line.trim().split(' ').at(-1)).sort()).toEqual(['README.md', 'README.zh-CN.md', 'apps/desktop/package.json', `docs/releases/v${NEXT}.json`])
    expect(readFileSync(join(dir, 'apps/desktop/package.json'), 'utf8')).toBe(json({ name: 'desktop', version: NEXT }))
    for (const name of ['README.md', 'README.zh-CN.md']) expect(readFileSync(join(dir, name), 'utf8')).toMatch(new RegExp(`^before\\n<!-- release:begin -->\\n[^]*v${NEXT}[^]*<!-- release:end -->\\nafter\\n$`))
  })

  it.each([
    ['a migration', { 'packages/storage/migrations/app/1.sql': 'x\n' }, NEXT, 'migration'],
    ['telemetry', { 'services/studiod/src/telemetry-consent.ts': 'x\n' }, NEXT, 'telemetry'],
    ['another base version', undefined, '0.3.0-preview.1', 'version'],
    ['a skipped number', undefined, '0.2.0-preview.5', 'version'],
  ])('refuses %s without --ack-risk', async (_, changes, version, risk) => {
    const { run, git, candidate } = setup(changes)
    const args = ['prepare', '--version', version, '--manifest', candidate(manifest(version))]
    await expect(run(...args)).rejects.toThrow(`--ack-risk:\n  - ${risk}`)
    expect(git(['status', '--porcelain'])).toBe('')
    expect(await run(...args, '--ack-risk')).toBe(0)
  })

  it('refuses a dirty tree, an old checkout, a used version and a manifest of another version', async () => {
    const { run, dir, world, candidate, git, head } = setup()
    const attempt = (version: string, file = candidate(manifest(version))) => run('prepare', '--version', version, '--manifest', file, '--ack-risk')
    await expect(attempt(NEXT, candidate(manifest('0.2.0-preview.5')))).rejects.toThrow('describes 0.2.0-preview.5')
    await expect(attempt(LAST)).rejects.toThrow('already used')
    await expect(attempt('0.2.0-preview.1')).rejects.toThrow('older than')
    world.main = 'a'.repeat(40)
    await expect(attempt(NEXT)).rejects.toThrow('but main of')
    world.main = head
    write(dir, 'new.txt', 'x\n')
    await expect(attempt(NEXT)).rejects.toThrow('uncommitted changes')
    expect(git(['status', '--porcelain'])).toBe('?? new.txt')
  })

  it('refuses a version that has a draft, like dry-run', async () => {
    const { run, report, world, git, head, candidate } = setup()
    world.releases.push(release(2, NEXT, head, true))
    await expect(run('prepare', '--version', NEXT, '--manifest', candidate())).rejects.toThrow(`a draft of v${NEXT} already exists`)
    expect(git(['status', '--porcelain'])).toBe('')
    expect(await report('dry-run', '--manifest', candidate())).toMatchObject({ code: 1, blockers: [`a draft of v${NEXT} already exists`] })
  })

  it('refuses to run beside another release command and leaves its lock alone', async () => {
    const { run, ctx, git, candidate } = setup()
    const args = ['prepare', '--version', NEXT, '--manifest', candidate()]
    mkdirSync(join(ctx.lockFile, '..'), { recursive: true })
    writeFileSync(ctx.lockFile, '4242\n')
    await expect(run(...args)).rejects.toThrow('process 4242')
    expect(readFileSync(ctx.lockFile, 'utf8')).toBe('4242\n')
    expect(git(['status', '--porcelain'])).toBe('')
    writeFileSync(ctx.lockFile, '')
    await expect(run('publish', '--version', NEXT, '--run-id', RUN)).rejects.toThrow('process unknown')
    await expect(run('sync-site', '--version', NEXT, '--site-repo', '.')).rejects.toThrow('another release command')
  })
})

describe('publish', slow, () => {
  const args = ['publish', '--version', NEXT, '--run-id', RUN]
  const prepared = { 'apps/desktop/package.json': json({ version: NEXT }), [`docs/releases/v${NEXT}.json`]: json(manifest(NEXT)) }
  function drafted(changes: Record<string, string> = {}) {
    const state = setup({ ...prepared, ...changes })
    state.world.releases.push(release(2, NEXT, state.head, true))
    return state
  }

  it('tags the commit of the run, publishes its draft and probes the downloads', async () => {
    const { run, world, calls, head, ctx } = drafted()
    expect(await run(...args)).toBe(0)
    expect(existsSync(ctx.lockFile)).toBe(false)
    expect(world.tags[`v${NEXT}`]).toBe(head)
    expect(calls).toEqual(['POST git/refs', 'PATCH releases/2'])
    await expect(run(...args)).rejects.toThrow('already published')
  })

  it('continues after a tag that already points to the commit', async () => {
    const { run, world, calls, head } = drafted()
    world.tags[`v${NEXT}`] = head
    expect(await run(...args)).toBe(0)
    expect(calls).toEqual(['PATCH releases/2'])
  })

  it('refuses a tag that points to another commit before it publishes', async () => {
    const { run, world, calls, since } = drafted()
    world.tags[`v${NEXT}`] = since
    await expect(run(...args)).rejects.toThrow('already points to')
    expect(calls).toEqual([])
    expect(world.releases[1]!.draft).toBe(true)
  })

  it('asks for the risks again', async () => {
    const { run, calls } = drafted({ 'packages/storage/migrations/app/1.sql': 'x\n' })
    await expect(run(...args)).rejects.toThrow('--ack-risk')
    expect(calls).toEqual([])
    expect(await run(...args, '--ack-risk')).toBe(0)
  })

  type World = ReturnType<typeof setup>['world']
  it.each<[string, (world: World) => void, string]>([
    ['a failed run', world => { world.run.conclusion = 'failure' }, 'conclusion of run 77'],
    ['a run of another workflow', world => { world.run.path = '.github/workflows/ci.yml' }, 'workflow of run 77'],
    ['a run of another branch', world => { world.run.head_branch = 'side' }, 'branch of run 77'],
    ['a run that only built installers', world => { world.draftJobs.pop() }, 'Draft release'],
    ['a run whose draft job was skipped', world => { world.draftJobs[3]!.conclusion = 'skipped' }, 'Draft release'],
    ['a commit without CI on main', world => { world.ci[0]!.event = 'pull_request' }, 'CI has not run'],
    ['a newer red CI run', world => { world.ci.push({ ...world.ci[0]!, id: 6, conclusion: 'failure', created_at: '2026-01-03' }) }, 'CI run 6 is failure'],
    ['CI without macOS', world => { world.jobs = world.jobs.filter(({ name }) => !name.includes('macos')) }, 'Check and build (macos-15)'],
    ['a run without evidence for this version', world => { world.evidence = {} }, 'no artifact'],
    ['evidence of another commit', world => { Object.assign(world.evidence['win-x64']!, { commit: 'b'.repeat(40) }) }, 'another commit'],
    ['two releases for the tag', world => { world.releases.push({ ...world.releases[1]!, id: 3 }) }, 'found 2'],
    ['no draft', world => { world.releases.pop() }, 'found 0'],
    ['a draft for another commit', world => { world.releases[1]!.target_commitish = 'main' }, 'target_commitish'],
    ['a changed installer', world => { world.releases[1]!.assets[0]!.digest = `sha256:${'0'.repeat(64)}` }, 'arm64.dmg differs'],
    ['changed checksums', world => { world.releases[1]!.assets[4]!.digest = `sha256:${'0'.repeat(64)}` }, 'SHA256SUMS differs'],
    ['a missing file', world => { world.releases[1]!.assets.pop() }, 'SHA256SUMS is not uploaded'],
    ['an extra file', world => { world.releases[1]!.assets.push({ name: 'extra.zip', size: 1, digest: '', state: 'uploaded' }) }, 'extra.zip does not belong'],
  ])('refuses %s', async (_, change, message) => {
    const { run, world, calls } = drafted()
    change(world)
    await expect(run(...args)).rejects.toThrow(message)
    expect(calls).toEqual([])
  })

  it.each([
    ['another package version', { 'apps/desktop/package.json': json({ version: LAST }) }, `has version ${LAST}`],
    ['no manifest', { [`docs/releases/v${NEXT}.json`]: '' }, 'cannot read docs/releases'],
    ['a withdrawn manifest', { [`docs/releases/v${NEXT}.json`]: json(manifest(NEXT, { withdrawn: true })) }, 'cannot be withdrawn'],
    ['a manifest of another version', { [`docs/releases/v${NEXT}.json`]: json(manifest(LAST)) }, `describes ${LAST}`],
    ['a manifest with a pull request number', { [`docs/releases/v${NEXT}.json`]: json(manifest(NEXT, { summary: text('See #12') })) }, 'pull request reference'],
  ])('refuses a commit with %s before it creates the tag', async (_, changes, message) => {
    const { run, calls, world, ctx } = drafted(changes)
    await expect(run(...args, '--ack-risk')).rejects.toThrow(message)
    expect(calls).toEqual([])
    expect(world.tags[`v${NEXT}`]).toBeUndefined()
    // A refused command gives its lock back
    expect(existsSync(ctx.lockFile)).toBe(false)
  })

  it.each<[string, (world: World) => void, string]>([
    ['is joined by a second one', world => { world.releases.push({ ...world.releases[1]!, id: 3 }) }, 'found 2'],
    ['is replaced', world => { world.releases[1] = { ...world.releases[1]!, id: 3 } }, 'was replaced meanwhile'],
    ['is published by somebody else', world => { world.releases[1]!.draft = false }, 'already published'],
    ['gets another installer', world => { world.releases[1]!.assets[2]!.digest = `sha256:${'0'.repeat(64)}` }, 'setup.exe differs'],
    ['gets other checksums', world => { world.releases[1]!.assets[4]!.digest = `sha256:${'0'.repeat(64)}` }, 'SHA256SUMS differs'],
  ])('does not publish when the draft %s after the first look', async (_, change, message) => {
    const { run, world, calls } = drafted()
    world.beforeWrite = call => { if (call.startsWith('POST')) change(world) }
    await expect(run(...args)).rejects.toThrow(message)
    expect(calls).toEqual(['POST git/refs'])
  })

  it('does not report success when the tag moved while it published or probed', async () => {
    const moved = drafted()
    moved.world.beforeWrite = call => { if (call.startsWith('PATCH')) moved.world.tags[`v${NEXT}`] = moved.since }
    await expect(moved.run(...args)).rejects.toThrow(`is published, but its tag now points to ${moved.since.slice(0, 8)}`)
    // Found at once, before the downloads take their time
    expect(moved.log.join('\n')).not.toContain('Published')
    const late = drafted()
    const { fetch } = late.ctx
    late.ctx.fetch = url => { delete late.world.tags[`v${NEXT}`]; return fetch(url) }
    await expect(late.run(...args)).rejects.toThrow('its tag now points to nothing')
    for (const { log } of [moved, late]) expect(log.join('\n')).not.toContain('Next: sync-site')
  })

  it('fails when a published download has another size', async () => {
    const { run, world } = drafted()
    world.downloads.SHA256SUMS = { size: 1 }
    await expect(run(...args)).rejects.toThrow('SHA256SUMS has 1 bytes')
  })
})

describe('the feed of the website', slow, () => {
  it.each(cases)('$name', ({ entry, feed, problem }) => {
    const dir = temp()
    write(dir, SITE_FEED, siteFeed())
    write(dir, SITE_DATA, json([entry]))
    const generate = () => JSON.parse(runProgram(process.execPath, [SITE_FEED, 'generate'], { cwd: dir }))
    if (problem) return expect(generate).toThrow(problem)
    expect(generate()).toEqual(feed)
    expect(UpdateManifest.parse(feed)).toEqual(feed)
  })
})

describe('sync-site', slow, () => {
  function site() {
    const state = setup()
    state.save({ [`docs/releases/v${NEXT}.json`]: json(manifest(NEXT)) })
    state.world.releases.push(release(2, NEXT, state.head))
    const { dir, git } = repo()
    const others = json([{ version: LAST, media: [{ name: 'shot' }] }])
    write(dir, SITE_DATA, others)
    write(dir, SITE_FEED, siteFeed())
    git(['add', '.'])
    git(['update-index', '--add', '--cacheinfo', `160000,${'c'.repeat(40)},vendor/viscreative`])
    git(['commit', '-qm', 'site'])
    // An empty directory is a submodule that is not checked out
    mkdirSync(join(dir, 'vendor/viscreative'), { recursive: true })
    git(['update-ref', 'refs/remotes/origin/main', 'HEAD'])
    const sync = (...extra: string[]) => state.run('sync-site', '--version', NEXT, '--site-repo', dir, '--run-id', RUN, ...extra)
    const data = () => readFileSync(join(dir, SITE_DATA), 'utf8')
    const feed = () => JSON.parse(runProgram(process.execPath, [SITE_FEED, 'generate'], { cwd: dir }))
    return { ...state, site: dir, siteGit: git, others, sync, data, feed }
  }

  it('adds the entry, runs the tests and does not deploy', async () => {
    const { sync, data, calls, siteGit } = site()
    expect(await sync()).toBe(0)
    expect(JSON.parse(data()).map(({ version }: { version: string }) => version)).toEqual([NEXT, LAST])
    expect(JSON.parse(data())[1].media).toEqual([{ name: 'shot' }])
    expect(calls).toEqual(['pnpm test'])
    expect(siteGit(['status', '--porcelain'])).toBe(`M ${SITE_DATA}`.padStart(SITE_DATA.length + 3))
    // Again, for example after a test failed
    expect(await sync()).toBe(0)
  })

  it('records what the run built and when it was published, and the website makes its feed from that (RFC 0065)', async () => {
    const { sync, data, feed } = site()
    await sync()
    const { macInstaller, windowsInstaller } = assetNames(NEXT)
    const url = (name: string) => `${REPO_URL}/releases/download/v${NEXT}/${name}`
    const artifacts = { 'darwin-arm64': { format: 'dmg', url: url(macInstaller), size: 11, sha256: hash(macInstaller) }, 'win32-x64': { format: 'nsis', url: url(windowsInstaller), size: 13, sha256: hash(windowsInstaller) } }
    expect(JSON.parse(data())[0]).toMatchObject({ publishedAt: '2026-02-28T12:00:00Z', artifacts })
    expect(feed()).toMatchObject({ version: NEXT, channel: 'preview', publishedAt: '2026-02-28T12:00:00Z', retracted: false, notes: text('Summary.'), artifacts })
    // What the website publishes is what installed apps accept
    expect(UpdateManifest.parse(feed())).toEqual(feed())
  })

  it.each<[string, (state: ReturnType<typeof site>) => void, string]>([
    ['a file was replaced after publishing', ({ world }) => { world.releases[1]!.assets[0]!.digest = `sha256:${'0'.repeat(64)}` }, 'differs from what the run built'],
    ['the run built another version', ({ world }) => { world.evidence = built(LAST, 'a'.repeat(40)).evidence }, 'evidence of this run has another'],
    ['the release has no publication time', ({ world }) => { world.releases[1]!.published_at = null }, 'no publication time'],
  ])('records nothing when %s', async (_name, arrange, message) => {
    const state = site()
    arrange(state)
    await expect(state.sync()).rejects.toThrow(message)
    expect([state.data(), state.calls]).toEqual([state.others, []])
  })

  /** Changes the recorded entry the way somebody else would: in the website's own main */
  function edit({ site: dir, siteGit, data }: ReturnType<typeof site>, change: (entry: any) => void) {
    const entries = JSON.parse(data())
    change(entries[0])
    write(dir, SITE_DATA, json(entries))
    siteGit(['commit', '-qam', 'edit'])
    siteGit(['update-ref', 'refs/remotes/origin/main', 'HEAD'])
  }

  it('repeats a sync without a change, whatever the order of the recorded fields and what the website added', async () => {
    const state = site()
    await state.sync()
    edit(state, entry => {
      const { size, sha256, url, format } = entry.artifacts['darwin-arm64']
      entry.artifacts = { 'win32-x64': entry.artifacts['win32-x64'], 'darwin-arm64': { size, sha256, inPlace: false, url, format } }
      entry.media = [{ name: 'shot' }]
    })
    const recorded = state.data()
    expect(await state.sync()).toBe(0)
    expect(JSON.parse(state.data())[0]).toEqual(JSON.parse(recorded)[0])
  })

  it.each<[string, (entry: any) => void]>([
    ['hash', entry => { entry.artifacts['win32-x64'].sha256 = '0'.repeat(64) }], ['size', entry => { entry.artifacts['darwin-arm64'].size++ }],
    ['time', entry => { entry.publishedAt = '2026-02-27T12:00:00Z' }], ['file', entry => { delete entry.artifacts['darwin-arm64'] }],
  ])('never replaces a recorded %s', async (_name, change) => {
    const state = site()
    await state.sync()
    edit(state, change)
    const recorded = state.data()
    await expect(state.sync()).rejects.toThrow('never replaced')
    expect(state.data()).toBe(recorded)
  })

  it('needs the run that built the release', async () => {
    const { run, site: dir, data, others } = site()
    await expect(run('sync-site', '--version', NEXT, '--site-repo', dir)).rejects.toThrow('--run-id')
    expect(data()).toBe(others)
  })

  const withdrawal = { [`docs/releases/v${NEXT}.json`]: json(manifest(NEXT, { withdrawn: true, withdrawnReason: text('Broken exports') })) }

  it('withdraws a version whose files are already gone, and keeps what was recorded', async () => {
    const { sync, run, site: dir, data, feed, world, save } = site()
    await sync()
    const before = feed()
    save({ [`docs/releases/v${NEXT}.json`]: json(manifest(NEXT, { withdrawn: true })) })
    world.releases.pop()
    const withdraw = () => run('sync-site', '--version', NEXT, '--site-repo', dir)
    await expect(withdraw()).rejects.toThrow('withdrawnReason')
    save(withdrawal)
    expect(await withdraw()).toBe(0)
    expect(feed()).toEqual({ ...before, retracted: true, reason: text('Broken exports') })
    expect(UpdateManifest.parse(feed())).toEqual(feed())
    expect(JSON.parse(data())[0]).toMatchObject({ withdrawn: true, publishedAt: before.publishedAt, artifacts: before.artifacts })
  })

  it.each(['publishedAt', 'artifacts'])('refuses to withdraw the newest version without its recorded %s, before it writes', async field => {
    const state = site()
    await state.sync()
    edit(state, entry => { delete entry[field] })
    state.save(withdrawal)
    const recorded = state.data()
    const ran = state.calls.length
    await expect(state.run('sync-site', '--version', NEXT, '--site-repo', state.site)).rejects.toThrow('nothing was written')
    expect([state.data(), state.calls.length]).toEqual([recorded, ran])
  })

  it('takes the entry back when the website cannot make a feed from it', async () => {
    const state = site()
    write(state.site, SITE_FEED, 'console.error("another rule"); process.exitCode = 1\n')
    state.siteGit(['commit', '-qam', 'stricter'])
    state.siteGit(['update-ref', 'refs/remotes/origin/main', 'HEAD'])
    await expect(state.sync()).rejects.toThrow('another rule')
    expect([state.data(), state.calls]).toEqual([state.others, []])
  })

  it('deploys only with --deploy, and only what is merged', async () => {
    const { sync, calls, siteGit } = site()
    await expect(sync('--deploy')).rejects.toThrow('merge src/data/releases.json')
    expect(calls).toEqual(['pnpm test'])
    siteGit(['commit', '-qam', 'release'])
    siteGit(['update-ref', 'refs/remotes/origin/main', 'HEAD'])
    expect(await sync('--deploy')).toBe(0)
    expect(calls).toEqual(['pnpm test', 'pnpm test', 'deploy-site.sh --deploy --auto-rollback'])
  })

  it.each([...Object.values(assetNames(NEXT)), 'SHA256SUMS'])('stops when %s cannot be downloaded', async name => {
    const { sync, world, calls, data, others } = site()
    world.downloads[name] = { status: 404 }
    await expect(sync('--deploy')).rejects.toThrow(`${name} answers 404`)
    expect(calls).toEqual([])
    expect(data()).toBe(others)
  })

  it('stops at an unrelated change', async () => {
    const { sync, site: dir, calls, data, others } = site()
    write(dir, 'src/other.ts', 'x\n')
    await expect(sync()).rejects.toThrow('src/other.ts')
    expect(calls).toEqual([])
    expect(data()).toBe(others)
  })

  it('stops at a moved Canvas gitlink, staged or committed', async () => {
    const { sync, siteGit, calls, data, others } = site()
    siteGit(['update-index', '--cacheinfo', `160000,${'d'.repeat(40)},vendor/viscreative`])
    await expect(sync()).rejects.toThrow('vendor/viscreative')
    siteGit(['commit', '-qm', 'move'])
    await expect(sync()).rejects.toThrow('differs from origin/main')
    expect(calls).toEqual([])
    expect(data()).toBe(others)
  })

  it('stops when the tests reset or change the release data, also before a deploy', async () => {
    const { sync, ctx, site: dir, siteGit, calls, others } = site()
    const { run } = ctx
    ctx.run = (command, args, options) => { if (command === 'pnpm') siteGit(['checkout', '-q', '--', SITE_DATA]); return run(command, args, options) }
    await expect(sync('--deploy')).rejects.toThrow(`${SITE_DATA} changed during the tests`)
    ctx.run = (command, args, options) => { if (command === 'pnpm') write(dir, SITE_DATA, others.trim()); return run(command, args, options) }
    await expect(sync('--deploy')).rejects.toThrow(`${SITE_DATA} changed during the tests`)
    expect(calls).toEqual(['pnpm test', 'pnpm test'])
  })

  it.each<[string, (git: (args: string[]) => string) => void]>([
    ['HEAD', git => { git(['commit', '-q', '--allow-empty', '-m', 'moved']) }],
    ['the gitlink with origin/main', git => { git(['update-index', '--cacheinfo', `160000,${'d'.repeat(40)},vendor/viscreative`]); git(['commit', '-qm', 'moved']); git(['update-ref', 'refs/remotes/origin/main', 'HEAD']) }],
  ])('stops when the tests move %s', async (_, move) => {
    const { sync, ctx, siteGit, calls } = site()
    await sync()
    siteGit(['commit', '-qam', 'release'])
    siteGit(['update-ref', 'refs/remotes/origin/main', 'HEAD'])
    const { run } = ctx
    ctx.run = (command, args, options) => { if (command === 'pnpm') move(siteGit); return run(command, args, options) }
    await expect(sync('--deploy')).rejects.toThrow('moved during the tests')
    expect(calls).toEqual(['pnpm test', 'pnpm test'])
  })

  it('stops when the tests change another file', async () => {
    const { sync, ctx, site: dir } = site()
    const { run } = ctx
    ctx.run = (command, args, options) => { if (command === 'pnpm') write(dir, 'left-over.txt', 'x\n'); return run(command, args, options) }
    await expect(sync()).rejects.toThrow('left-over.txt')
  })
})

it('refuses unknown commands, options of other commands and missing values', async () => {
  const { run, calls } = setup()
  for (const args of [[], ['release'], ['status', '--deploy'], ['prepare', '--version', NEXT], ['publish', '--version', 'v1', '--run-id', RUN], ['publish', '--version', NEXT, '--run-id', 'latest'], ['sync-site', '--version', NEXT, '--site-repo', '']]) await expect(run(...args), args.join(' ')).rejects.toThrow()
  expect(calls).toEqual([])
})

it('passes on the exit code of a deploy, and names no argument in an error', () => {
  const script = ['-e', 'console.error("why"); process.exit(11)', 'secret-term']
  expect(() => runProgram(process.execPath, script, { passExitCode: true })).toThrow(expect.objectContaining({ exitCode: 11, message: expect.stringContaining('why') }))
  expect(() => runProgram(process.execPath, script)).toThrow(expect.objectContaining({ message: expect.not.stringContaining('secret-term') }))
})
