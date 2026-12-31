import { describe, expect, it } from 'vitest'
import { describeCapability } from './capabilities'
import { NOTIFICATIONS } from './events'
import { methodScope } from './method-scopes'
import { METHODS, type MethodName } from './methods'
import { LocalPluginId, PluginId, PluginManifest, PluginPlacement, parsePluginManifest, plugins } from './plugins'
import { preferences } from './runtime'

const chip = { live: 'speed.live', idle: 'speed.average' }
const panel = { rows: ['latency.firstOutput', 'time.active'] }
const view = { id: 'meter', name: { en: 'Meter' }, surfaces: { 'chat.statusChip': chip, 'chat.popover': panel } }
const theme = { id: 'blue', name: { en: 'Blue' }, base: 'dark', colors: { accent: '#123456' } }
const plugin = {
  apiVersion: 'vis.plugin/1', id: 'me.tools', version: '1.0.0', name: { en: 'Tools' },
  capabilities: ['metrics.outputSpeed', 'theme'], contributes: { views: [view], themes: [theme] },
}
const read = (value: unknown) => parsePluginManifest(Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)), 'local')
const withSurfaces = (surfaces: object) => ({ ...plugin, contributes: { themes: [theme], views: [{ ...view, surfaces }] } })

describe('vis.plugin/1', () => {
  it('keeps plugin identities independent of object IDs and checks the root and exact folder', () => {
    expect(PluginId.parse('a.' + 'b'.repeat(94))).toHaveLength(96)
    expect(PluginId.parse('a.b.c.d')).toBe('a.b.c.d')
    for (const id of ['a.' + 'b'.repeat(95), 'a.b.c.d.e', 'foo', '.a.b', 'a.b.', 'a..b', '-a.b', 'a.b-', 'A.b',
      'con.theme', 'aux.x', 'prn.x', 'lpt1.blue', 'nul.foo', 'com9.x', 'a.b/c', 'a.b\\c', 'a.b:c', '../a.b', 'vis.theme']) {
      expect(LocalPluginId.safeParse(id).success, id).toBe(false)
    }
    const bytes = Buffer.from(JSON.stringify({ ...plugin, id: 'vis.theme' }))
    expect(parsePluginManifest(bytes, 'bundled', 'vis.theme').manifest).toBeDefined()
    expect(parsePluginManifest(bytes, 'bundled', 'vis.other').manifest).toBeUndefined()
    expect(parsePluginManifest(bytes, 'local').manifest).toBeUndefined()
  })

  it('bounds UTF-8 bytes and nesting and refuses escaped duplicate keys before JSON parsing loses them', () => {
    const json = JSON.stringify(plugin)
    expect(read(json.replace('"colors":{', '"colors":{"__proto__":"#ffffff",')).manifest).toBeUndefined()
    expect(read(json.padEnd(65536)).manifest).toEqual(plugin)
    expect(read(json.padEnd(65537)).problems).toEqual([{ code: 'too_large' }])
    expect(read('['.repeat(9) + ']'.repeat(9)).problems).toEqual([{ code: 'too_deep' }])
    expect(read(json.replace('"en":"Tools"', '"en":"old","\\u0065n":"Tools"')).problems).toEqual([{ code: 'duplicate_key' }])
    expect(read(json.replace('"id":', '"id":"other.id","id":')).problems).toEqual([{ code: 'duplicate_key' }])
    expect(read({ ...plugin, description: { en: '"name": [{}] "name":' } }).manifest).toBeDefined()
    expect(parsePluginManifest(new Uint8Array([0xff]), 'local').problems).toEqual([{ code: 'invalid_json' }])
    expect(read({ ...plugin, apiVersion: 'vis.plugin/2' }).problems[0]?.code).toBe('invalid_version')
  })

  it('refuses executable fields at every depth and never reflects unknown keys or values in diagnostics', () => {
    for (const bad of [
      { ...plugin, script: 'secret' }, { ...plugin, entry: 'secret' }, { ...plugin, name: { en: 'x', secret: true } },
      { ...plugin, contributes: { ...plugin.contributes, secret: 1 } },
      { ...plugin, contributes: { ...plugin.contributes, views: [{ ...view, defaultSurfaces: [] }] } },
      withSurfaces({ 'chat.statusChip': { ...chip, secret: true } }),
      withSurfaces({ 'sidebar.panel': { ...panel, script: 'secret' } }),
    ]) {
      const result = read(bad)
      expect(result.manifest).toBeUndefined()
      expect(JSON.stringify(result.problems)).not.toContain('secret')
    }
    for (const en of ['', ' ', 'x'.repeat(61), 'one\ntwo', '\u202ex', '\u2066x']) expect(read({ ...plugin, name: { en } }).manifest).toBeUndefined()
    expect(read({ ...plugin, description: { en: 'x'.repeat(241) } }).manifest).toBeUndefined()
  })

  it('requires an exact set of capabilities and unique, bounded contributions', () => {
    for (const capabilities of [[], ['theme'], ['theme', 'theme', 'metrics.outputSpeed'], [...plugin.capabilities, 'network']]) {
      expect(PluginManifest.safeParse({ ...plugin, capabilities }).success).toBe(false)
    }
    for (const contributes of [{}, { themes: [theme], views: [view, view] },
      { themes: [{ ...theme, id: view.id }], views: [view] },
      { themes: Array.from({ length: 9 }, (_, i) => ({ ...theme, id: String(i) })), views: [view] },
      { themes: [theme], views: Array.from({ length: 5 }, (_, i) => ({ ...view, id: String(i) })) }]) {
      expect(read({ ...plugin, contributes }).manifest).toBeUndefined()
    }
    expect(read({ ...plugin, capabilities: [], contributes: {} }).manifest).toBeUndefined()
    for (const colors of [{ accent: 'var(--x)' }, { accent: 'url(x)' }, { accent: '#123' }, { accent: '#f0ef00ff' }, { sovereign: '#ffffff' }]) {
      expect(read({ ...plugin, contributes: { views: [view], themes: [{ ...theme, colors }] } }).manifest).toBeUndefined()
    }
  })

  it('bounds and checks the data-only settings form, option keys and typed defaults', () => {
    const label = { en: 'Display' }
    const toggle = { key: 'show-speed', label, type: 'boolean', default: false }
    const options = [{ value: 'small', label }, { value: 'large', label }]
    const select = { key: 'size', label, description: { en: 'Value size' }, type: 'select', default: 'large', options }
    const valid = (settings: unknown[]) => read({ ...plugin, settings }).manifest !== undefined
    expect(valid([toggle, select])).toBe(true)
    expect(valid(Array.from({ length: 16 }, (_, i) => ({ ...toggle, key: String(i) })))).toBe(true)
    expect(valid(Array.from({ length: 17 }, (_, i) => ({ ...toggle, key: String(i) })))).toBe(false)
    expect(valid([toggle, toggle])).toBe(false)
    for (const field of [
      { ...toggle, type: 'script' }, { ...toggle, default: 'false' }, { ...toggle, options },
      { ...toggle, key: 'Bad.key' }, { ...toggle, key: '' }, { ...toggle, key: 'x'.repeat(49) },
      { ...toggle, label: {} }, { ...toggle, description: { en: 'bad\ntext' } },
      { ...toggle, onChange: 'code' }, { ...select, default: 'other' }, { ...select, default: true },
      { ...select, options: [] }, { ...select, options: [...options, options[0]] },
      { ...select, options: [...options, { label, value: 'big', handler: 'code' }] },
      { ...select, options: [...options, ...Array.from({ length: 15 }, (_, i) => ({ value: String(i), label }))] },
    ]) expect(valid([field])).toBe(false)
    const write = { requestId: 'r', expectedRevision: 1, plugin: plugin.id, digest: 'sha256:' + 'a'.repeat(64), key: 'size' }
    for (const value of [42, null, {}, ['small']]) expect(plugins.setConfig.params.safeParse({ ...write, value }).success).toBe(false)
  })

  it('admits only paired popovers and refuses modal content and invented metrics', () => {
    expect(read(withSurfaces({ ...view.surfaces, 'canvas.hudChip': chip, 'overlay.popover': panel, 'sidebar.panel': panel })).manifest).toBeDefined()
    for (const surfaces of [{}, { 'chat.popover': panel }, { 'sidebar.panel': panel, 'overlay.popover': panel },
      { 'chat.statusChip': chip, 'overlay.popover': panel }, { 'canvas.hudChip': chip, 'chat.popover': panel },
      { 'sidebar.panel': { rows: [] } }, { 'sidebar.panel': { rows: ['speed.live', 'speed.live'] } },
      { 'canvas.hudChip': { ...chip, live: 'speed.fake' } }]) expect(read(withSurfaces(surfaces)).manifest).toBeUndefined()
    expect(read(withSurfaces({ 'overlay.modal': panel })).problems[0]?.code).toBe('reserved_surface')
  })

  it('limits independent placements to their capacity and excludes popovers and modals from writes', () => {
    const items = Array.from({ length: 5 }, (_, i) => ({ plugin: 'me.tools', view: String(i) }))
    const valid = { 'chat.statusChip': items.slice(0, 1), 'canvas.hudChip': [], 'sidebar.panel': items.slice(0, 4) }
    expect(PluginPlacement.safeParse({ theme: null, surfaces: valid }).success).toBe(true)
    for (const extra of [{ 'sidebar.panel': items }, { 'chat.statusChip': items.slice(0, 2) }, { 'overlay.modal': [] }]) {
      expect(PluginPlacement.safeParse({ theme: null, surfaces: { ...valid, ...extra } }).success).toBe(false)
    }
    for (const surface of ['chat.popover', 'overlay.popover', 'overlay.modal']) {
      expect(plugins.setActive.params.safeParse({ expectedRevision: 1, requestId: 'r', change: {
        kind: 'view', ...items[0], digest: 'sha256:' + '0'.repeat(64), surface, active: true,
      } }).success).toBe(false)
    }
  })

  it('registers global UI-only calls, strict notifications and positive availability', () => {
    const names = (Object.keys(METHODS) as MethodName[]).filter(name => name.startsWith('plugins.'))
    expect(names.sort()).toEqual(Object.keys(plugins).map(key => 'plugins.' + key).sort())
    for (const method of names) {
      expect(METHODS[method].callers).toEqual(['ui'])
      expect(methodScope(method)).toEqual({ kind: 'global' })
      expect(describeCapability(method, 'agent')).toBeUndefined()
    }
    expect(NOTIFICATIONS['events.pluginsChanged'].safeParse({ revision: 1 }).success).toBe(true)
    expect(NOTIFICATIONS['events.pluginsChanged'].safeParse({ revision: 1, path: 'x' }).success).toBe(false)
    expect(preferences.get.result.safeParse({ locale: null, plugins: { available: false } }).success).toBe(false)
    expect(preferences.get.result.parse({ locale: null, plugins: { available: true } }).plugins?.available).toBe(true)
  })
})
