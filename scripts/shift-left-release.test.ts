import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { repo, repoEnv, temp, write } from './testing/git-repo'

const root = fileURLToPath(new URL('..', import.meta.url))
const SCANNED = 'Privacy check passed (generic rules only)\nPrivacy check passed (generic rules only)\nDry run: nothing was pushed. Add --push to publish.'
const UNCHANGED = 'The public mirror already has this tree; nothing to publish.'

/** The real gate as a process, with stand-ins for everything it starts: pnpm, Vitest and the release script */
function gate() {
  const { dir, git, commit } = repo()
  mkdirSync(join(dir, 'scripts'))
  for (const name of ['shift-left', 'shift-left-select', 'shift-left-skips', 'ci-matrix', 'e2e-shards']) copyFileSync(join(root, `scripts/${name}.mjs`), join(dir, `scripts/${name}.mjs`))
  write(dir, 'scripts/release-public.mjs', 'console.log(process.env.FAKE_RELEASE)\n')
  write(dir, '.github/workflows/ci.yml', '        shard: [1]\n')
  for (const test of ['services/studiod/src/cli.e2e.test.ts', 'apps/web/src/client/mixed-render.test.ts', 'apps/web/e2e/only.e2e.ts', 'apps/web/agent-eval/only.eval-test.ts']) write(dir, test, '')
  for (const built of ['apps/web/dist/vis-web.mjs', 'apps/web/dist/client/index.html', 'apps/cli/dist/vis.mjs', 'services/studiod/dist/studiod.mjs']) write(dir, built, '')
  // Reports the files it was asked for, or the only ones the browser and eval configurations know
  write(dir, 'node_modules/vitest/vitest.mjs', `import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
const args = process.argv.slice(2)
const named = args.filter(arg => arg.endsWith('.test.ts')).map(file => join(process.cwd(), file))
const files = named.length ? named : [join(process.cwd(), args.includes('agent-eval/vitest.config.ts') ? 'agent-eval/only.eval-test.ts' : 'e2e/only.e2e.ts')]
const tests = [{ status: 'passed', title: 'host', ancestorTitles: [] }, ...(process.env.VIS_CHROME_PATH === 'missing' ? [{ status: 'skipped', title: 'page', ancestorTitles: ['in Chrome'] }] : [])]
writeFileSync(args.find(arg => arg.startsWith('--outputFile.json=')).split('=')[1], JSON.stringify({ testResults: files.map(name => ({ name, status: 'passed', assertionResults: tests })) }))
`)
  const bin = temp()
  const report = '{"testResults":[{"name":"a.test.ts","status":"passed","assertionResults":[{"status":"passed","title":"a"}]}]}'
  write(bin, 'pnpm.mjs', `import { writeFileSync } from 'node:fs'\nif (process.argv[2] === 'check') writeFileSync('node_modules/.vis-gate-check.json', ${JSON.stringify(report)})\n`)
  write(bin, 'pnpm.cmd', '@node "%~dp0pnpm.mjs" %*\r\n')
  write(bin, 'pnpm', '#!/bin/sh\nexec node "$(dirname "$0")/pnpm.mjs" "$@"\n')
  chmodSync(join(bin, 'pnpm'), 0o755)
  commit('.gitignore', 'node_modules\ndist\n')
  git(['remote', 'add', 'public', temp()])
  return (args: string[], extra: Record<string, string> = {}) => {
    const env = repoEnv({ VIS_PUBLIC_REMOTE: '', VIS_CHROME_PATH: '', FAKE_RELEASE: SCANNED, ...extra })
    const path = Object.keys(env).find(name => name.toUpperCase() === 'PATH')!
    const { status, stdout, stderr } = spawnSync(process.execPath, ['scripts/shift-left.mjs', ...args], { cwd: dir, env: { ...env, [path]: `${bin}${delimiter}${env[path]}` }, encoding: 'utf8' })
    return { status, output: `${stdout}${stderr}` }
  }
}

it('L2 exits 0 only when every step ran, 2 when it certified nothing, and 1 when a step failed', () => {
  const run = gate()
  const complete = run(['l2'])
  expect(complete, complete.output).toMatchObject({ status: 0, output: expect.stringContaining('L2 passed for') })
  for (const [args, extra, gap] of [
    [[], { FAKE_RELEASE: UNCHANGED }, 'no snapshot was built or scanned'],
    [['--skip-e2e'], {}, 'browser e2e was skipped'],
    [['--e2e-passes', '1'], {}, 'one browser pass instead of two'],
  ] as const) {
    const { status, output } = run(['l2', ...args], extra)
    expect({ status, output }, output).toMatchObject({ status: 2, output: expect.stringContaining('NOT CERTIFIED') })
    expect(output).toContain(gap)
  }
  expect(run(['l2'], { FAKE_RELEASE: 'Something else' })).toMatchObject({ status: 1, output: expect.stringContaining('L2 FAILED') })
  // The eval and browser files have no test that may skip here
  expect(run(['l2'], { VIS_CHROME_PATH: 'missing' })).toMatchObject({ status: 1, output: expect.stringContaining('unrecognized skips') })
}, 120_000)

it('L1 fails a suite whose browser part skipped, also when the rest passed', () => {
  const run = gate()
  const files = ['l1', '--files', 'apps/web/src/client/mixed-render.test.ts', '--files', 'e2e/only.e2e.ts', '--repeat', '2']
  const complete = run(files)
  expect(complete, complete.output).toMatchObject({ status: 0, output: expect.stringContaining('L1 passed: 2 files, 2 fresh run(s)') })
  expect(run(files, { VIS_CHROME_PATH: 'missing' })).toMatchObject({ status: 1, output: expect.stringContaining('1 unrecognized skips: apps/web/src/client/mixed-render.test.ts (page)') })
}, 120_000)
