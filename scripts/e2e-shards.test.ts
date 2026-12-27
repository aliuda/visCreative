import { spawnSync } from 'node:child_process'
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { DEFAULT_SECONDS, HEAVY_SECONDS, listE2eFiles, parseShard, planShards, shardFiles, verifyShards } from './e2e-shards.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const onDisk = globSync('e2e/**/*.e2e.ts', { cwd: fileURLToPath(new URL('../apps/web', import.meta.url)) })
  .map(file => file.replaceAll('\\', '/')).sort()
const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
const ciShards: number[] = JSON.parse(/^ +shard: (\[.*\])$/m.exec(workflow)![1]!)
const run = (...args: string[]) => spawnSync(process.execPath, ['scripts/e2e-shards.mjs', ...args], { cwd: root, encoding: 'utf8' })

describe('coverage', () => {
  it.each([1, 2, 3, 4, 7])('puts every e2e file on disk in exactly one of %i shards', total => {
    expect(onDisk.length).toBeGreaterThan(0)
    // Comparing sorted lists, not sets, also catches duplicates.
    expect(planShards(listE2eFiles(), total).flatMap(shard => shard.files).sort()).toEqual(onDisk)
  })

  it('covers every file with the shards the workflow runs', () => {
    expect(ciShards).toEqual(ciShards.map((_, index) => index + 1))
    const outputs = ciShards.map(shard => run(`${shard}/${ciShards.length}`))
    expect(outputs.map(output => output.status)).toEqual(ciShards.map(() => 0))
    expect(outputs.flatMap(output => output.stdout.trim().split('\n')).sort()).toEqual(onDisk)
  })
})

describe('assignment', () => {
  it('does not depend on the order files are listed in', () => {
    expect(planShards([...onDisk].reverse(), 3)).toEqual(planShards(onDisk, 3))
  })

  it('assigns new files that have no recorded duration, including nested ones', () => {
    const added = ['e2e/brand-new.e2e.ts', 'e2e/nested/another.e2e.ts']
    const shards = planShards([...onDisk, ...added], 3)
    expect(shards.flatMap(shard => shard.files).sort()).toEqual([...onDisk, ...added].sort())
    expect(planShards(added, 1)[0]!.seconds).toBe(added.length * DEFAULT_SECONDS)
  })

  it('keeps the CI shards balanced around the slowest file', () => {
    const shards = planShards(onDisk, ciShards.length)
    const loads = shards.map(shard => shard.seconds)
    expect(Math.max(...loads) - Math.min(...loads)).toBeLessThanOrEqual(2 * DEFAULT_SECONDS)
    expect(shards.filter(shard => shard.files.includes('e2e/hand-over.e2e.ts'))).toHaveLength(1)
  })

  it('records durations only for files that exist', () => {
    expect(Object.keys(HEAVY_SECONDS).filter(file => !onDisk.includes(file))).toEqual([])
  })
})

describe('invalid input', () => {
  it.each(['0/3', '4/3', '-1/3', '1/0', '1.5/3', '01/3', '1', '1/3/3', 'a/b', ' 1/3', ''])('rejects shard %j without printing files', value => {
    expect(() => parseShard(value)).toThrow('Expected a shard such as 1/3')
    const result = run(value)
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('Expected a shard such as 1/3')
  })

  it.each([[[]], [['1/3', '2/3']]])('rejects the argument list %j', args => {
    const result = run(...args)
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('Usage:')
  })

  it('rejects a bad shard count and shards that would be empty', () => {
    for (const total of [0, -1, 1.5, Number.NaN]) expect(() => planShards(onDisk, total)).toThrow('positive integer')
    expect(() => planShards(['e2e/a.e2e.ts'], 2)).toThrow('Cannot split 1 e2e files into 2 shards')
    expect(run(`1/${onDisk.length + 1}`).status).toBe(1)
  })
})

describe('exact file selection', () => {
  const vitest = join(root, 'node_modules/vitest/vitest.mjs')
  const listed = (cwd: string, args: string[], env = {}) => {
    const result = spawnSync(process.execPath, [vitest, 'list', '--filesOnly', ...args, '--json'], { cwd, env: { ...process.env, ...env }, encoding: 'utf8' })
    if (result.status !== 0) throw new Error(result.stderr)
    return (JSON.parse(result.stdout) as { file: string }[]).map(({ file }) => file.replaceAll('\\', '/').replace(/^.*?\/(?=e2e\/)/, '')).sort()
  }

  it('makes the e2e config run exactly the files of the shard in VIS_E2E_SHARD', () => {
    const args = ['-c', 'vitest.e2e.config.ts']
    expect(listed(join(root, 'apps/web'), args, { VIS_E2E_SHARD: '1/3' })).toEqual([...shardFiles('1/3')].sort())
    // Set but empty means a broken workflow, not the whole suite.
    expect(() => listed(join(root, 'apps/web'), args, { VIS_E2E_SHARD: '' })).toThrow('Expected a shard such as 1/3')
  }, 30_000)

  it('keeps a nested path that contains another path in one shard', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vis-e2e-shards-'))
    try {
      const files = ['e2e/nested/e2e/web.e2e.ts', 'e2e/web.e2e.ts']
      for (const file of files) {
        mkdirSync(dirname(join(dir, file)), { recursive: true })
        writeFileSync(join(dir, file), '')
      }
      const run = (index: number) => {
        writeFileSync(join(dir, 'vitest.config.mjs'), `export default { test: { include: ${JSON.stringify(shardFiles(`${index}/2`, dir))} } }\n`)
        return listed(dir, [])
      }
      expect([run(1), run(2)]).toEqual([['e2e/web.e2e.ts'], ['e2e/nested/e2e/web.e2e.ts']])
      // The command-line filter this replaces selects both files.
      writeFileSync(join(dir, 'vitest.config.mjs'), "export default { test: { include: ['e2e/**/*.e2e.ts'] } }\n")
      expect(listed(dir, ['e2e/web.e2e.ts'])).toEqual(files)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it.each(['e2e/two words.e2e.ts', 'e2e/line\nbreak.e2e.ts', 'e2e/tab\t.e2e.ts', 'e2e/[id].e2e.ts', 'e2e/a*.e2e.ts', 'e2e/{a,b}.e2e.ts', 'e2e/!(a).e2e.ts'])('rejects the file name %j', file => {
    expect(() => planShards([...onDisk, file], 3)).toThrow('Use only letters')
  })
})

describe('summary check', () => {
  const all = { 'shard-1': '1/3', 'shard-2': '2/3', 'shard-3': '3/3' }
  const needs = (result: string, outputs: Record<string, string> = all, os = ['ubuntu-24.04'], matrix = 'success') =>
    ({ matrix: { result: matrix, outputs: { os: JSON.stringify(os) } }, 'e2e-shards': { result, outputs } })
  const verify = (value: unknown) => spawnSync(process.execPath, ['scripts/e2e-shards.mjs', '--verify'], { cwd: root, env: { ...process.env, NEEDS: JSON.stringify(value) }, encoding: 'utf8' })

  it('passes when every shard reported a pass, or when Ubuntu was not selected', () => {
    expect(verifyShards(needs('success'))).toBe('All 3 browser e2e shards passed')
    expect(verifyShards(needs('skipped', {}, ['windows-2022']))).toContain('Ubuntu was not selected')
    expect(verify(needs('success')).status).toBe(0)
  })

  it.each([
    ['shards skipped although Ubuntu was selected', needs('skipped', {})],
    ['a failed shard', needs('failure')],
    ['a cancelled run', needs('cancelled')],
    ['success although one shard never reported', needs('success', { 'shard-1': '1/3', 'shard-3': '3/3' })],
    ['success although the last shard reported nothing', needs('success', { ...all, 'shard-3': '' })],
    ['success without any report', needs('success', {})],
    ['a report under the wrong shard', needs('success', { ...all, 'shard-2': '1/3' })],
    ['reports with different totals', needs('success', { ...all, 'shard-3': '3/4' })],
    ['more reports than shards', needs('success', { ...all, 'shard-4': '4/4' })],
    ['a failed runner selection', needs('skipped', {}, ['windows-2022'], 'failure')],
    ['an empty runner selection', needs('skipped', {}, [])],
    ['missing results', {}],
  ])('fails for %s', (_name, value) => {
    expect(() => verifyShards(value)).toThrow()
    const result = verify(value)
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
  })

  it('is wired to one output for each shard in the workflow', () => {
    const outputs = [...workflow.matchAll(/^ +shard-(\d+): \$\{\{ steps\.e2e\.outputs\.shard-(\d+) \}\}$/gm)]
    expect(outputs.map(match => [Number(match[1]), Number(match[2])])).toEqual(ciShards.map(shard => [shard, shard]))
    expect(workflow).toContain('NEEDS: ${{ toJSON(needs) }}\n        run: node scripts/e2e-shards.mjs --verify')
  })
})
