import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync,
  symlinkSync, truncateSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PluginCatalog, PluginState, type PluginManifest, type PluginPreview, type PluginSurface } from '@vis/protocol'
import { appSchema as a, eq, fingerprint, openAppDb } from '@vis/storage'
import { PluginFolder } from './plugin-files'
import { createPluginLoader, type PluginLoader } from './plugin-loader'

const id = 'example.night'
const included = 'vis.example'
const name = { en: 'Night' }
const theme = { id: 'night', name, base: 'dark' as const, colors: {} }
const chip = { live: 'speed.live', idle: 'speed.average' } as const
function manifest(plugin = id, version = '1.0.0'): PluginManifest {
  return { apiVersion: 'vis.plugin/1', id: plugin, name, version, capabilities: ['theme'], contributes: { themes: [theme] } }
}
function views(plugin = id): PluginManifest {
  return {
    ...manifest(plugin), capabilities: ['metrics.outputSpeed'], contributes: {
      views: ['one', 'two', 'three', 'four'].map(view => ({
        id: view, name,
        surfaces: { 'chat.statusChip': chip, 'canvas.hudChip': chip, 'sidebar.panel': { rows: ['speed.live'] } },
      })),
    },
  }
}
function configurable(): PluginManifest {
  return {
    ...manifest(), capabilities: ['theme', 'metrics.outputSpeed'],
    contributes: { ...manifest().contributes, ...views().contributes },
    settings: [
      { key: 'enabled', label: name, type: 'boolean', default: false },
      { key: 'unit', label: name, type: 'select', default: 'seconds', options: [
        { value: 'seconds', label: name }, { value: 'minutes', label: name },
      ] },
    ],
  }
}

let dataDir: string
let bundledRoot: string
let local: string
let recovery: string
let staging: string
let source: string
let appDb: ReturnType<typeof openAppDb>
let loader: PluginLoader
let broadcasts: number[]

const start = () => createPluginLoader({ dataDir, appDb, bundledRoot, onChange: revision => broadcasts.push(revision) })
const state = () => PluginState.parse(appDb.select().from(a.settings).where(eq(a.settings.key, 'plugins')).get()!.value)
const request = () => ({ expectedRevision: loader.list().revision, requestId: randomUUID() })
const reload = () => loader.rescan(request())
const preview = () => loader.previewImport({ path: join(source, id) })
const confirm = ({ handle, installedDigest }: PluginPreview) => ({ ...request(), handle, installedDigest })
const entry = (plugin = id) => loader.list().plugins.find(p => p.manifest.id === plugin)!
const choose = (plugin = id) => loader.setActive({
  ...request(), change: { kind: 'theme', target: { plugin, theme: theme.id, digest: entry(plugin).digest } },
})
function place(surface: PluginSurface, view: string, plugin = id, active = true) {
  loader.setActive({ ...request(), change: { kind: 'view', plugin, digest: entry(plugin).digest, view, surface, active } })
}
function put(root: string, plugin = manifest()) {
  const folder = join(root, plugin.id)
  mkdirSync(folder, { recursive: true })
  const path = join(folder, 'plugin.json')
  writeFileSync(path, JSON.stringify(plugin))
  return path
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'vis-plugins-'))
  bundledRoot = join(dataDir, 'bundled')
  local = join(dataDir, 'plugins')
  staging = join(dataDir, 'plugins-staging')
  recovery = join(dataDir, 'plugins-recovery')
  source = join(dataDir, 'source')
  broadcasts = []
  appDb = openAppDb(join(dataDir, 'app.db'))
  mkdirSync(bundledRoot)
  loader = start()
})
afterEach(() => {
  vi.restoreAllMocks()
  appDb.$client.close()
  rmSync(dataDir, { recursive: true, force: true })
})

describe('plugin catalog and consent', () => {
  it('does not scan on reads, broadcasts once per change and rejects stale or reused requests', () => {
    put(local)
    expect(loader.list().plugins).toEqual([])
    expect(reload()).toEqual({ revision: 1 })
    expect(reload()).toEqual({ revision: 1 })
    expect(entry().granted).toBe(false)
    const first = request()
    const second = request()
    const change = { kind: 'theme' as const, target: { plugin: id, theme: theme.id, digest: entry().digest } }
    expect(loader.setActive({ ...first, change })).toEqual({ revision: 2 })
    expect(loader.setActive({ ...first, change })).toEqual({ revision: 2 })
    expect(() => loader.rescan(first)).toThrowError(expect.objectContaining({ code: 'idempotency_conflict' }))
    expect(() => loader.setActive({ ...second, change })).toThrowError(expect.objectContaining({ code: 'revision_conflict' }))
    expect(broadcasts).toEqual([1, 2])
    expect(PluginCatalog.parse(start().list())).toEqual(loader.list())
    expect(state().grants[id]).toEqual({ source: 'local', digest: entry().digest, contributions: ['theme:night'], capabilities: ['theme'] })
  })

  it('suspends changed local bytes, restores the original, and supports explicit approval of a new digest', () => {
    const path = put(local)
    reload()
    choose()
    const active = loader.list().placement
    writeFileSync(path, JSON.stringify(manifest()) + '\n')
    expect(() => choose()).toThrow()
    reload()
    expect(entry().granted).toBe(false)
    expect(loader.list()).toMatchObject({ placement: { theme: null }, problems: [{ id, problems: [{ code: 'changed' }] }] })
    expect(state().placement).toEqual(active)
    put(local)
    reload()
    expect(loader.list().placement).toEqual(active)
    put(local, manifest(id, '2.0.0'))
    reload()
    loader.setActive({ ...request(), change: { kind: 'grant', plugin: id, digest: entry().digest } })
    expect(loader.list().placement).toEqual(active)
    expect(loader.list().problems).toEqual([])
    rmSync(join(local, id), { recursive: true })
    reload()
    expect(loader.list()).toMatchObject({ placement: { theme: null }, problems: [{ id, problems: [{ code: 'missing' }] }] })
  })

  it('allows bundled updates only with the same contributions and capabilities and refuses a local vis ID', () => {
    put(bundledRoot, manifest(included))
    put(local, manifest(included))
    reload()
    expect(loader.list().plugins).toHaveLength(1)
    expect(loader.list().problems).toMatchObject([{ id: included, problems: [{ code: 'invalid_id' }] }])
    choose(included)
    put(bundledRoot, manifest(included, '2.0.0'))
    reload()
    expect(entry(included).granted).toBe(true)
    put(bundledRoot, { ...manifest(included), contributes: { themes: [{ ...theme, id: 'other' }] } })
    reload()
    expect(entry(included).granted).toBe(false)
    put(bundledRoot, views(included))
    reload()
    expect(entry(included).granted).toBe(false)
    expect(loader.list().placement.theme).toBeNull()
  })

  it('changes only the requested surface, checks declarations, and never drops a fifth panel silently', () => {
    put(local, views())
    put(local, views('other.views'))
    put(local, manifest('other.theme'))
    reload()
    place('chat.statusChip', 'one')
    place('canvas.hudChip', 'one')
    place('chat.statusChip', 'two')
    for (const view of ['one', 'two', 'three', 'four']) place('sidebar.panel', view)
    const before = loader.list()
    expect(before.placement.surfaces).toMatchObject({
      'chat.statusChip': [{ plugin: id, view: 'two' }], 'canvas.hudChip': [{ plugin: id, view: 'one' }],
      'sidebar.panel': ['one', 'two', 'three', 'four'].map(view => ({ plugin: id, view })),
    })
    expect(() => place('sidebar.panel', 'one', 'other.views')).toThrow()
    expect(() => place('chat.statusChip', 'one', 'other.theme')).toThrow()
    expect(() => choose()).toThrow()
    expect(loader.list()).toEqual(before)
    place('sidebar.panel', 'two', id, false)
    place('sidebar.panel', 'one', 'other.views')
    expect(loader.list().placement.surfaces['sidebar.panel'].at(-1)).toEqual({ plugin: 'other.views', view: 'one' })
  })

  it('ignores desktop metadata during discovery and admission of the final local plugin', () => {
    for (const root of [local, bundledRoot]) {
      for (const file of ['.DS_Store', 'Thumbs.db', 'desktop.ini']) writeFileSync(join(root, file), '')
    }
    for (let index = 0; index < 63; index++) put(local, manifest(`a.plugin-${index}`))
    put(source)
    reload()
    expect(loader.list().problems).toEqual([])
    loader.commitImport(confirm(preview()))
    expect(loader.list().plugins).toHaveLength(64)
    expect(entry().manifest.id).toBe(id)
    expect(loader.list().problems).toEqual([])
  })

  it('still discovers a plugin folder named desktop.ini', () => {
    put(local, manifest('desktop.ini'))
    reload()
    expect(entry('desktop.ini').manifest.id).toBe('desktop.ini')
    expect(loader.list().problems).toEqual([])
  })

  it.each([64, 300])('keeps bundled and granted entries ahead of %i broken folders', count => {
    put(bundledRoot, manifest(included))
    put(local)
    reload()
    choose()
    for (let index = 0; index < count; index++) mkdirSync(join(local, `bad.folder-${index}`))
    reload()
    const result = PluginCatalog.parse(loader.list())
    expect(result.plugins.map(p => p.manifest.id)).toEqual([included, id])
    expect(entry().granted).toBe(true)
    expect(result.problems[0]?.problems[0]?.code).toBe('overflow')
    expect(result.problems).toHaveLength(count > 256 ? 1 : 64)
    put(source, manifest('z.last'))
    const late = loader.previewImport({ path: join(source, 'z.last') })
    expect(() => loader.commitImport(confirm(late))).toThrow()
    expect(existsSync(join(local, 'z.last'))).toBe(false)
  })

  it('does not grow the grant set beyond local capacity through a direct replacement', () => {
    put(source)
    put(local)
    reload()
    choose()
    const saved = state()
    saved.grants = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`other.n-${i}`, saved.grants[id]!]))
    appDb.update(a.settings).set({ value: saved }).where(eq(a.settings.key, 'plugins')).run()
    loader = start()
    expect(() => loader.commitImport(confirm(preview()))).toThrow()
    expect(state()).toEqual(saved)
  })

  it('can fill a vacant sidebar slot after a plugin disappears', () => {
    put(local, views())
    put(local, views('other.views'))
    reload()
    for (const view of ['one', 'two', 'three']) place('sidebar.panel', view)
    place('sidebar.panel', 'one', 'other.views')
    rmSync(join(local, 'other.views'), { recursive: true })
    reload()
    place('sidebar.panel', 'four')
    expect(loader.list().placement.surfaces['sidebar.panel'].map(item => item.view)).toEqual(['one', 'two', 'three', 'four'])
  })

  it('keeps unknown settings schemas intact', () => {
    appDb.insert(a.settings).values({ key: 'plugins', value: { schema: 99 } }).run()
    loader = start()
    expect(loader.list().problems).toMatchObject([{ problems: [{ code: 'recovery' }] }])
    expect(() => reload()).toThrow()
    expect(appDb.select().from(a.settings).where(eq(a.settings.key, 'plugins')).get()?.value).toEqual({ schema: 99 })
  })
})

describe('host-managed plugin settings', () => {
  const config = (key: string, value: boolean | string) => ({ ...request(), plugin: id, digest: entry().digest, key, value })

  it('validates each option against the reviewed version before saving, without granting consent', () => {
    put(local, configurable())
    reload()
    const { config: _config, ...legacy } = state()
    appDb.update(a.settings).set({ value: legacy }).where(eq(a.settings.key, 'plugins')).run()
    loader = start()
    expect(loader.list().config).toEqual({})
    expect(() => loader.setConfig(config('unknown', true))).toThrow()
    expect(() => loader.setConfig(config('unit', false))).toThrow()
    expect(() => loader.setConfig(config('unit', 'hours'))).toThrow()
    expect(() => loader.setConfig(config('enabled', 'true'))).toThrow()
    const first = config('enabled', true)
    const stale = config('unit', 'minutes')
    const saved = loader.setConfig(first)
    expect(loader.setConfig(first)).toEqual(saved)
    expect(() => loader.setConfig(stale)).toThrow()
    loader.setConfig(config('unit', 'minutes'))
    expect(start().list().config).toEqual({ [id]: { enabled: true, unit: 'minutes' } })
    expect(state().grants).toEqual({})
    expect(entry().granted).toBe(false)
    put(local, manifest())
    expect(() => loader.setConfig(config('enabled', false))).toThrow()
    expect(loader.list().config).toEqual({})
  })

  it('hides obsolete options until renewal, then prunes them and deletes all settings on removal', () => {
    put(local, configurable())
    reload()
    choose()
    loader.setConfig(config('enabled', true))
    loader.setConfig(config('unit', 'minutes'))
    const updated = configurable()
    updated.settings = updated.settings!.map(setting => setting.type === 'boolean' ? setting : { ...setting, options: setting.options.slice(0, 1) })
    put(local, updated)
    reload()
    expect(loader.list().config).toEqual({ [id]: { enabled: true } })
    expect(state().config[id]?.unit).toBe('minutes')
    loader.setActive({ ...request(), change: { kind: 'grant', plugin: id, digest: entry().digest } })
    expect(state().config).toEqual({ [id]: { enabled: true } })
    loader.remove({ ...request(), id, digest: entry().digest })
    expect(state().config).toEqual({})
  })

  it('disables every placement of one plugin while preserving consent, settings and other plugins', () => {
    put(local, configurable())
    put(local, views('other.views'))
    reload()
    choose()
    place('chat.statusChip', 'one')
    place('canvas.hudChip', 'one')
    place('sidebar.panel', 'one')
    place('sidebar.panel', 'two', 'other.views')
    loader.setConfig(config('enabled', true))
    const before = state()
    loader.setActive({ ...request(), change: { kind: 'disable', plugin: id, digest: entry().digest } })
    expect(state().placement).toEqual({
      theme: null, surfaces: { 'chat.statusChip': [], 'canvas.hudChip': [], 'sidebar.panel': [{ plugin: 'other.views', view: 'two' }] },
    })
    expect(state().grants).toEqual(before.grants)
    expect(state().config).toEqual(before.config)
  })
})

describe('removing a damaged local manifest', () => {
  it.each(['{', '{"script":"unknown"}'])('binds removal to the reviewed bytes and folder for %s', contents => {
    const path = put(local)
    writeFileSync(path, contents)
    reload()
    const problem = PluginCatalog.parse(loader.list()).problems[0]!
    expect(problem.id).toBe(id)
    expect(problem.digest).toMatch(/^sha256:/)
    const digest = problem.digest!
    renameSync(join(local, id), join(dataDir, 'moved'))
    writeFileSync(put(local), contents)
    expect(() => loader.remove({ ...request(), id, digest })).toThrow()
    expect(existsSync(path)).toBe(true)
    writeFileSync(path, contents + ' ')
    expect(() => loader.remove({ ...request(), id, digest })).toThrow()
    expect(readdirSync(recovery)).toEqual([])
    loader.remove({ ...request(), id, digest: loader.list().problems[0]!.digest! })
    expect(loader.list().problems).toEqual([])
    expect(readFileSync(join(recovery, readdirSync(recovery)[0]!, 'plugin.json'), 'utf8')).toBe(contents + ' ')
  })

  it('does not offer removal for unsafe, oversized or bundled files', () => {
    const path = put(local)
    linkSync(path, join(dataDir, 'alias'))
    truncateSync(put(local, manifest('large.file')), 10 * 1024 * 1024)
    writeFileSync(put(bundledRoot, manifest(included)), '{')
    reload()
    expect(loader.list().problems).toHaveLength(3)
    expect(loader.list().problems.every(problem => !problem.digest)).toBe(true)
    expect(() => loader.remove({ ...request(), id, digest: 'sha256:' + '0'.repeat(64) })).toThrow()
    expect(existsSync(path)).toBe(true)
  })

  it.each([false, true])('recovers removal of invalid JSON when the move has completed: %s', moved => {
    const path = put(local)
    reload()
    choose()
    writeFileSync(path, '{')
    reload()
    const oldDigest = loader.list().problems[0]!.digest!
    const key = randomUUID()
    const params = { ...request(), id, digest: oldDigest }
    const before = state()
    const value: PluginState = { ...before, pending: {
      id, oldDigest, newDigest: null, recovery: key, requestId: params.requestId, fingerprint: fingerprint('plugins.remove', params),
    } }
    appDb.update(a.settings).set({ value }).where(eq(a.settings.key, 'plugins')).run()
    if (moved) renameSync(join(local, id), join(recovery, `${id}-${key}`))
    loader = start()
    expect(state().pending).toBeNull()
    if (moved) {
      expect(loader.list().problems).toEqual([])
      expect(state().grants).toEqual({})
      expect(loader.remove(params)).toEqual({ revision: before.revision + 1 })
    } else {
      expect(state()).toEqual(before)
      expect(loader.list().problems).toMatchObject([{ id, digest: oldDigest, problems: [{ code: 'invalid_json' }] }])
    }
  })
})

describe('plugin files and preview handles', () => {
  it('copies only the exact reviewed bytes and replays the original result after a restart', () => {
    const path = put(source)
    const reviewed = JSON.stringify(manifest(), null, 2) + '\n'
    writeFileSync(path, reviewed)
    writeFileSync(join(source, id, 'other.txt'), 'Not part of an import')
    const result = preview()
    expect(result).toMatchObject({ installedDigest: null, installedVersion: null, added: ['theme'], removed: [] })
    put(source, views())
    const params = confirm(result)
    expect(loader.commitImport(params)).toEqual({ revision: 1 })
    expect(readdirSync(join(local, id))).toEqual(['plugin.json'])
    expect(readFileSync(join(local, id, 'plugin.json'), 'utf8')).toBe(reviewed)
    expect(entry()).toMatchObject({ digest: result.digest, granted: false })
    expect(start().commitImport(params)).toEqual({ revision: 1 })
    expect(broadcasts).toEqual([1])
  })

  it('binds replacement and removal to the installed digest and the previewed directory', () => {
    put(source, views())
    put(local)
    reload()
    choose()
    const result = preview()
    expect(result).toMatchObject({ installedDigest: entry().digest, installedVersion: '1.0.0', added: ['metrics.outputSpeed'], removed: ['theme'] })
    expect(() => loader.commitImport({ ...confirm(result), installedDigest: null })).toThrow()
    put(local, manifest(id, '2.0.0'))
    expect(() => loader.commitImport(confirm(result))).toThrow()
    expect(entry().granted).toBe(false)
    expect(loader.list().placement.theme).toBeNull()
    expect(broadcasts).toEqual([1, 2, 3])
    expect(() => loader.remove({ ...request(), id, digest: result.installedDigest! })).toThrow()
    expect(broadcasts).toEqual([1, 2, 3])
    renameSync(join(local, id), join(dataDir, 'moved'))
    put(local)
    expect(() => loader.commitImport(confirm(result))).toThrow()
    expect(readdirSync(recovery)).toEqual([])
    loader.commitImport(confirm(preview()))
    expect(entry()).toMatchObject({ digest: result.digest, granted: true })
    expect(loader.list().placement.theme).toBeNull()
    place('chat.statusChip', 'one')
    loader.remove({ ...request(), id, digest: entry().digest })
    expect(loader.list().plugins).toEqual([])
    expect(state().grants).toEqual({})
    expect(state().placement.surfaces['chat.statusChip']).toEqual([])
    expect(readdirSync(recovery)).toHaveLength(2)
    expect(start().list().plugins).toEqual([])
  })

  it('expires handles after ten minutes and evicts the oldest of five previews', () => {
    put(source)
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
    const first = preview()
    const second = preview()
    for (let i = 0; i < 3; i++) preview()
    expect(() => loader.commitImport(confirm(first))).toThrow()
    now.mockReturnValue(601000)
    expect(() => loader.commitImport(confirm(second))).toThrow()
    expect(readdirSync(local)).toEqual([])
  })

  it('refuses a 10 MiB file, invalid IDs and unexpected hard links without leaking input', () => {
    const path = put(source)
    truncateSync(path, 10 * 1024 * 1024)
    expect(preview).toThrowError(expect.objectContaining({ details: { reason: 'plugins.too_large', params: {} } }))
    put(source)
    linkSync(path, join(dataDir, 'another-name'))
    expect(preview).toThrow()
    writeFileSync(put(local), '{"private-field": "private-value"}')
    reload()
    expect(JSON.stringify(loader.list())).not.toMatch(/private-|vis-plugins-/)
    expect(() => loader.previewImport({ path: 'relative' })).toThrow()
    put(source, manifest(included))
    expect(() => loader.previewImport({ path: join(source, included) })).toThrow()
  })

  it.runIf(process.platform !== 'win32')('never opens a FIFO for blocking reads or follows a file symlink', () => {
    const path = put(source)
    unlinkSync(path)
    execFileSync('mkfifo', [path])
    expect(preview).toThrow()
    unlinkSync(path)
    symlinkSync(put(local), path)
    expect(preview).toThrow()
  })

  it('refuses linked plugin and source folders, and disables local plugins on a root identity change', () => {
    put(source)
    put(bundledRoot, manifest(included))
    symlinkSync(join(source, id), join(local, id), 'junction')
    reload()
    expect(loader.list().plugins.map(p => p.manifest.id)).toEqual([included])
    expect(() => loader.previewImport({ path: join(local, id) })).toThrow()
    renameSync(local, join(dataDir, 'moved'))
    put(local)
    reload()
    expect(loader.list().problems).toMatchObject([{ problems: [{ code: 'unsafe_root' }] }])
    expect(() => preview()).toThrow()
    expect(entry(included).source).toBe('bundled')
  })

  it('refuses a linked staging root without writing through it', () => {
    put(source)
    rmSync(staging, { recursive: true })
    symlinkSync(source, staging, 'junction')
    loader = start()
    expect(preview).toThrow()
    expect(readdirSync(source)).toEqual([id])
  })

  it('withdraws effective placements and notifies every window when a failed import detects a root swap', () => {
    put(local)
    put(source)
    reload()
    choose()
    const params = confirm(preview())
    renameSync(recovery, join(dataDir, 'moved'))
    mkdirSync(recovery)
    expect(() => loader.commitImport(params)).toThrow()
    expect(loader.list()).toMatchObject({ plugins: [], placement: { theme: null }, problems: [{ problems: [{ code: 'unsafe_root' }] }] })
    expect(broadcasts).toEqual([1, 2, 3])
  })
})

describe('durable swap recovery', () => {
  const phases = [
    'before pending', 'unchanged', 'backed up', 'new destination', 'first install pending',
    'first install complete', 'unexpected', 'broken backup', 'removed',
  ] as const
  it.each(phases)('recovers a restart at %s', phase => {
    const first = phase.startsWith('first')
    if (!first) {
      put(local)
      reload()
      choose()
    } else reload()
    put(source, manifest(id, '2.0.0'))
    const next = preview()
    const params = confirm(next)
    const before = state()
    const key = randomUUID()
    const destination = join(local, id)
    const backup = join(recovery, `${id}-${key}`)
    const staged = join(staging, key)
    mkdirSync(staged)
    const newBytes = readFileSync(join(source, id, 'plugin.json'))
    writeFileSync(join(staged, 'plugin.json'), newBytes)
    if (phase !== 'before pending') {
      const value: PluginState = { ...before, pending: {
        id, recovery: key, oldDigest: next.installedDigest, newDigest: phase === 'removed' ? null : next.digest,
        requestId: params.requestId, fingerprint: fingerprint('plugins.commitImport', params),
      } }
      appDb.update(a.settings).set({ value }).where(eq(a.settings.key, 'plugins')).run()
    }
    if (!first && phase !== 'unchanged' && phase !== 'before pending') renameSync(destination, backup)
    if (phase === 'new destination' || phase === 'first install complete') renameSync(staged, destination)
    if (phase === 'unexpected') put(local, manifest(id, '3.0.0'))
    if (phase === 'broken backup') writeFileSync(join(backup, 'plugin.json'), 'broken')
    loader = start()
    expect(state().pending).toBeNull()
    expect(readdirSync(staging)).toEqual([])
    switch (phase) {
      case 'before pending':
      case 'unchanged':
      case 'backed up':
        expect(state()).toEqual(before)
        expect(entry()).toMatchObject({ manifest: { version: '1.0.0' }, granted: true })
        break
      case 'first install pending':
        expect(existsSync(destination)).toBe(false)
        expect(state()).toEqual(before)
        break
      case 'first install complete':
      case 'new destination':
        expect(entry()).toMatchObject({ digest: next.digest, granted: !first })
        expect(loader.commitImport(params)).toEqual({ revision: before.revision + 1 })
        expect(loader.list().placement.theme).toEqual(before.placement.theme)
        break
      case 'removed':
        expect(loader.list().plugins).toEqual([])
        expect(state().grants).toEqual({})
        expect(state().placement.theme).toBeNull()
        expect(existsSync(backup)).toBe(true)
        break
      case 'unexpected':
      case 'broken backup':
        expect(loader.list().problems[0]).toMatchObject({ id, problems: [{ code: 'recovery' }] })
        expect(state().grants).toEqual({})
        expect(state().placement.theme).toBeNull()
        expect(existsSync(backup)).toBe(true)
        if (phase === 'unexpected') expect(entry()).toMatchObject({ manifest: { version: '3.0.0' }, granted: false })
        else expect(existsSync(destination)).toBe(false)
    }
  })

  it('restores the old folder after a failed installation move', () => {
    put(local)
    reload()
    choose()
    const original = loader.list()
    put(source, manifest(id, '2.0.0'))
    const move = PluginFolder.prototype.move
    vi.spyOn(PluginFolder.prototype, 'move').mockImplementation(function(this: PluginFolder, parent, name) {
      if (this.path.startsWith(staging)) throw new Error('simulated move failure')
      return move.call(this, parent, name)
    })
    expect(() => loader.commitImport(confirm(preview()))).toThrow()
    expect(loader.list()).toEqual(original)
    expect(state().pending).toBeNull()
    expect(readdirSync(staging)).toEqual([])
    expect(readdirSync(recovery)).toEqual([])
  })

  it('retains three manifest backups per ID and leaves unrelated content untouched', () => {
    put(local)
    reload()
    writeFileSync(join(recovery, 'notes.txt'), 'Keep this file')
    for (let version = 2; version <= 6; version++) {
      put(source, manifest(id, `${version}.0.0`))
      loader.commitImport(confirm(preview()))
    }
    expect(readdirSync(recovery).filter(name => name.startsWith(id))).toHaveLength(3)
    expect(readFileSync(join(recovery, 'notes.txt'), 'utf8')).toBe('Keep this file')
  })
})

describe('Output speed consent', () => {
  it('stages the exact bundled manifest beside the daemon and drops retired plugins on rebuild', () => {
    const bytes = readFileSync(new URL('./plugins/vis.output-speed/plugin.json', import.meta.url))
    const source = join(dataDir, 'src', 'plugins', 'vis.output-speed')
    const dist = join(dataDir, 'dist', 'plugins')
    mkdirSync(source, { recursive: true })
    mkdirSync(join(dist, 'vis.retired'), { recursive: true })
    writeFileSync(join(source, 'plugin.json'), bytes)
    // Exercise the real build script in isolation without overwriting other suites' running daemon.
    writeFileSync(join(dataDir, 'src', 'main.ts'), 'export {}')
    execFileSync(process.execPath, [fileURLToPath(new URL('../build.mjs', import.meta.url))], { cwd: dataDir, stdio: 'pipe' })
    expect(readdirSync(dist)).toEqual(['vis.output-speed'])
    expect(readFileSync(join(dist, 'vis.output-speed', 'plugin.json'))).toEqual(bytes)
  })

  it('localizes the bundled names, descriptions and controls in both languages', () => {
    const catalog = createPluginLoader({ dataDir, appDb, onChange() {} }).list()
    for (const { manifest } of catalog.plugins.filter(entry => entry.source === 'bundled')) {
      const { themes = [], views = [] } = manifest.contributes
      for (const copy of [manifest.name, manifest.description, ...themes.map(t => t.name),
        ...views.map(v => v.name), ...(manifest.settings ?? []).map(field => field.label)]) {
        expect(copy?.['zh-CN']).toBeTruthy()
        expect(copy?.['zh-CN']).not.toBe(copy?.en)
      }
    }
  })

  it('ships one disabled view with all destinations and four default-on controls', () => {
    const installed = createPluginLoader({ dataDir, appDb, onChange() {} })
    const catalog = PluginCatalog.parse(installed.list())
    const speed = catalog.plugins.find(entry => entry.manifest.id === 'vis.output-speed')!
    expect(speed).toMatchObject({ source: 'bundled', granted: false, manifest: { capabilities: ['metrics.outputSpeed'] } })
    const { views } = speed.manifest.contributes
    expect(views).toHaveLength(1)
    expect(views![0]!.id).toBe('speed')
    expect(Object.keys(views![0]!.surfaces).sort()).toEqual(['canvas.hudChip', 'chat.popover', 'chat.statusChip', 'overlay.popover', 'sidebar.panel'])
    expect(speed.manifest.settings?.map(field => field.key)).toEqual(['show-live', 'show-average', 'show-first-output', 'show-tokens-time'])
    for (const field of speed.manifest.settings!) expect(field).toMatchObject({ type: 'boolean', default: true })
    expect(installed.isSpeedMonitorActive()).toBe(false)
  })

  it.each(['chat.statusChip', 'canvas.hudChip', 'sidebar.panel'] as const)('requires a granted effective placement on %s', surface => {
    put(local, configurable())
    reload()
    choose()
    expect(loader.isSpeedMonitorActive()).toBe(false)
    place(surface, 'one')
    expect(loader.isSpeedMonitorActive()).toBe(true)
    put(local, { ...configurable(), version: '1.1.0' })
    reload()
    expect(loader.isSpeedMonitorActive()).toBe(false)
    put(local, configurable())
    reload()
    expect(loader.isSpeedMonitorActive()).toBe(true)
    place(surface, 'one', id, false)
    expect(loader.isSpeedMonitorActive()).toBe(false)
  })
})
