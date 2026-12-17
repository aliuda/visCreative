import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MediaTools } from '@vis/assets'
import type { SpaceHost } from './space-host'

// Permission failures cannot be produced portably (root and Windows ignore file modes), so inject the errno per call.
type Access = 'realpath' | 'stat' | 'open' | 'readFile'
const failures = vi.hoisted(() => ({ codes: {} as Partial<Record<Access, string>> }))
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>()
  const failing = (access: Access, path: unknown) => {
    const code = failures.codes[access]
    if (code && /\.(?:png|ttf)$/.test(String(path))) throw Object.assign(new Error(`${code}: ${String(path)}`), { code })
  }
  return {
    ...fs,
    realpathSync: Object.assign((path: string) => { failing('realpath', path); return fs.realpathSync(path) }, { native: fs.realpathSync.native }),
    statSync: (path: string) => { failing('stat', path); return fs.statSync(path) },
    openSync: (path: string, flags: string) => { failing('open', path); return fs.openSync(path, flags) },
    readFileSync: (path: string, ...rest: [undefined]) => { failing('readFile', path); return fs.readFileSync(path, ...rest) },
  }
})
const { importAgentFile, importAsset } = await import('./media')

const cleanups: (() => void)[] = []
afterEach(() => {
  failures.codes = {}
  cleanups.splice(0).forEach(clean => clean())
})

function fixture() {
  // Canonical, so paths reported after resolution (open, read) equal the ones the test passed.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'vis-import-errors-')))
  const workDir = join(dir, 'session')
  mkdirSync(workDir)
  mkdirSync(join(dir, 'assets'))
  const host = { rootPath: dir, workDir: () => workDir } as unknown as SpaceHost
  const media = { probe: vi.fn(async () => { throw new Error('probe must not run') }) } as unknown as MediaTools
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const file = (name: string) => {
    const path = join(workDir, name)
    writeFileSync(path, 'bytes')
    return path
  }
  return { host, media, workDir, file }
}

const agentImport = (f: ReturnType<typeof fixture>, path: string) => importAgentFile(f.host, f.media, 'session', { requestId: 'agent', path })
const notFound = (path: string) => ({ code: 'not_found', details: { reason: 'asset.file_not_found', params: { path } } })
const unreadable = (path: string, importer: string) => ({ code: 'forbidden', details: { reason: 'asset.file_unreadable', params: { path, importer } } })

describe('import source errors', () => {
  it('keeps asset.file_not_found for a missing Agent file', async () => {
    const f = fixture()
    const path = join(f.workDir, 'missing.png')
    await expect(agentImport(f, path)).rejects.toMatchObject(notFound(path))
  })

  describe.each(['realpath', 'stat'] as const)('Agent import %s', access => {
    it.each(['ENOENT', 'ENOTDIR'])(`reports %s as asset.file_not_found`, async code => {
      const f = fixture()
      const path = f.file('gone.png')
      failures.codes[access] = code
      await expect(agentImport(f, path)).rejects.toMatchObject(notFound(path))
    })

    it.each(['EACCES', 'EPERM'])('reports %s as a permission error with the Agent import hint', async code => {
      const f = fixture()
      const path = f.file('private.png')
      failures.codes[access] = code
      const error = await agentImport(f, path).catch(e => e)
      expect(error).toMatchObject(unreadable(path, 'agent'))
      expect(error.message).toMatch(/^Permission denied reading .*working directory or the project assets directory/)
      expect(f.media.probe).not.toHaveBeenCalled()
    })

    it.each(['ELOOP', 'EMFILE'])('rethrows unexpected %s instead of calling the file missing', async code => {
      const f = fixture()
      const path = f.file('odd.png')
      failures.codes[access] = code
      const error = await agentImport(f, path).catch(e => e)
      expect(error).toMatchObject({ code })
      expect(error.details).toBeUndefined()
    })
  })

  it.each(['EACCES', 'EPERM'])('reports %s while opening the source before probing', async code => {
    const f = fixture()
    const path = f.file('private.png')
    failures.codes.open = code
    await expect(agentImport(f, path)).rejects.toMatchObject(unreadable(path, 'agent'))
    expect(f.media.probe).not.toHaveBeenCalled()
  })

  it.each(['EACCES', 'EPERM'])('reports %s while reading a font for its family name', async code => {
    const f = fixture()
    const path = f.file('caption.ttf')
    failures.codes.readFile = code
    await expect(agentImport(f, path)).rejects.toMatchObject(unreadable(path, 'agent'))
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('reports a real mode-000 file as a permission error', async () => {
    const f = fixture()
    const path = f.file('locked.png')
    chmodSync(path, 0o000)
    await expect(agentImport(f, path)).rejects.toMatchObject(unreadable(path, 'agent'))
    await expect(importAsset(f.host, f.media, { requestId: 'author', path })).rejects.toMatchObject(unreadable(path, 'author'))
    expect(f.media.probe).not.toHaveBeenCalled()
  })

  it.each(['EACCES', 'EPERM'])('reports %s from stat during a canvas import without the Agent hint', async code => {
    const f = fixture()
    const path = f.file('private.png')
    failures.codes.stat = code
    const error = await importAsset(f.host, f.media, { requestId: code, path }).catch(e => e)
    expect(error).toMatchObject(unreadable(path, 'author'))
    expect(error.message).toBe(`Permission denied reading ${path}`)
  })

  it('rethrows an unexpected stat error during a canvas import', async () => {
    const f = fixture()
    const path = f.file('odd.png')
    failures.codes.stat = 'ELOOP'
    await expect(importAsset(f.host, f.media, { requestId: 'loop', path })).rejects.toMatchObject({ code: 'ELOOP' })
  })
})
