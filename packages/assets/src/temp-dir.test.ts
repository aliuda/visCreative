import { existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Record every mkdtemp and mkdir target and optionally fail the first ones, so the fallback order is observable.
const mkdtempCalls = vi.hoisted(() => ({ targets: [] as string[], failures: 0 }))
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  return {
    ...fs,
    mkdtemp: async (prefix: string) => {
      mkdtempCalls.targets.push(prefix)
      if (mkdtempCalls.failures > 0) {
        mkdtempCalls.failures--
        throw Object.assign(new Error(`ENOENT: ${prefix}`), { code: 'ENOENT' })
      }
      return fs.mkdtemp(prefix)
    },
    mkdir: async (path: string, options?: { recursive?: boolean }) => {
      mkdtempCalls.targets.push(`mkdir ${path}`)
      return fs.mkdir(path, options)
    },
  }
})
const { makeTempDir } = await import('./temp-dir')

const previous = process.env.TMPDIR
const created: string[] = []
afterEach(() => {
  if (previous === undefined) delete process.env.TMPDIR
  else process.env.TMPDIR = previous
  mkdtempCalls.targets = []
  mkdtempCalls.failures = 0
  created.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true }))
})

describe('makeTempDir', () => {
  it('creates the directory under tmpdir() when it exists', async () => {
    const dir = await makeTempDir('vis-temp-test-')
    created.push(dir)
    expect(existsSync(dir)).toBe(true)
    expect(basename(dir)).toMatch(/^vis-temp-test-/)
  })

  it.skipIf(process.platform === 'win32')('falls back to /tmp instead of recreating a deleted TMPDIR', async () => {
    const stale = join(tmpdir(), `vis-missing-${randomUUID()}`)
    process.env.TMPDIR = stale
    expect(tmpdir()).toBe(stale)
    const dir = await makeTempDir('vis-temp-test-')
    created.push(dir)
    expect(existsSync(dir)).toBe(true)
    expect(dir.startsWith('/tmp/')).toBe(true)
    expect(existsSync(stale)).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('does not retry /tmp when TMPDIR is already /tmp', async () => {
    process.env.TMPDIR = '/tmp/'
    mkdtempCalls.failures = 1
    const dir = await makeTempDir('vis-temp-test-')
    created.push(dir)
    expect(existsSync(dir)).toBe(true)
    // One failed attempt goes straight to mkdir(tmpdir()) and a retry, with no duplicate /tmp attempt in between.
    expect(mkdtempCalls.targets).toEqual(['/tmp/vis-temp-test-', `mkdir ${tmpdir()}`, '/tmp/vis-temp-test-'])
  })
})
