import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createFfmpegMedia } from '@vis/assets'
import { builtinProviderTypes, createBakuProvider, createMockProvider, operationSpecOf, type ProviderType } from '@vis/generation'
import { ProviderConfigSchema, ProviderTypeDescriptor, providers } from '@vis/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { createProviderManager } from './providers'
import { createMemorySecretStore } from './secret-store'
import { exampleService } from '../../../packages/generation/src/providers/testing/example'

const directories: string[] = []
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function setup(storedType = 'example') {
  const dataDir = mkdtempSync(join(tmpdir(), 'vis-registry-'))
  directories.push(dataDir)
  const config = ProviderConfigSchema.parse({
    providers: [{ id: 'custom', type: storedType, label: 'Custom', baseUrl: 'https://example.invalid/old', imageModels: [{ id: 'image', label: 'Image' }], videoModels: [], settings: { label: 'first' } }],
    defaults: { image: { provider: 'custom', model: 'image' } },
  })
  writeFileSync(join(dataDir, 'providers.json'), JSON.stringify(config))
  const create = vi.fn((entry: typeof config.providers[number]) => ({ ...createMockProvider(), id: entry.id, type: 'example' }))
  const type: ProviderType = {
    ...builtinProviderTypes[0]!, type: 'example', verified: false, create,
    settingsSchema: ProviderConfigSchema.shape.providers.element.in.pick({ label: true }).extend({
      label: ProviderConfigSchema.shape.providers.element.in.shape.label.default('default label').transform(value => value.trim()),
    }),
  }
  const opts = { dataDir, providerTypes: [type], builtins: [createMockProvider()], defaults: { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } }, secrets: createMemorySecretStore(), media: createFfmpegMedia(), onChange: vi.fn() }
  return { opts, config, create, manager: createProviderManager(opts) }
}

it('serializes every declared mock operation spec with defaults and bilingual annotations', async () => {
  const { manager, opts } = setup()
  const adapter = opts.builtins[0]!
  const catalog = providers.list.result.parse(await manager.list())
  for (const model of catalog.providers.find(provider => provider.id === 'mock')!.models) {
    expect(Object.keys(model.operationSpecs ?? {}).sort()).toEqual(model.operations!.filter(operation => operation !== 'generate').sort())
    expect(model.operationSpecs).not.toHaveProperty('generate')
    for (const operation of model.operations!) {
      if (operation === 'generate') continue
      const spec = operationSpecOf(adapter, model.kind, model.id, operation)
      expect(model.operationSpecs![operation]).toEqual({
        paramsSchema: spec.paramsSchema.toJSONSchema({ io: 'input', unrepresentable: 'any' }),
        prompt: spec.prompt,
      })
    }
  }
  const image = catalog.providers[0]!.models.find(model => model.id === 'mock-image-1')!
  expect(image.operationSpecs!['image.upscale']).toMatchObject({
    prompt: 'none',
    paramsSchema: { additionalProperties: false, properties: { scale: { default: 2, enum: [2, 4], 'x-vis-label': { zh: '放大倍率', en: 'Scale' }, 'x-vis-options': { 4: { zh: '4 倍', en: '4×' } } } } },
  })
  expect(image.operationSpecs!['image.outpaint']!.paramsSchema).toMatchObject({
    properties: { ratio: { 'x-vis-description': { zh: '扩展后的画面比例', en: 'Aspect ratio after outpainting' } } },
  })
})

it('lists strict empty specs for declared operations without a spec and omits specs for generate-only models', async () => {
  const { opts } = setup()
  opts.builtins[0] = { ...opts.builtins[0]!, operationsFor: () => ['generate', 'image.matting'] }
  delete opts.builtins[0].operationSpecFor
  const model = (await createProviderManager(opts).list()).providers[0]!.models[0]!
  expect(model.operationSpecs).toEqual({
    'image.matting': { paramsSchema: expect.objectContaining({ type: 'object', properties: {}, additionalProperties: false }), prompt: 'none' },
  })
  opts.builtins[0] = { ...opts.builtins[0]!, operationSpecFor: vi.fn(() => { throw new Error('Generate must not consult operation specs') }) }
  delete opts.builtins[0].operationsFor
  for (const entry of (await createProviderManager(opts).list()).providers[0]!.models) expect(entry).not.toHaveProperty('operationSpecs')
  expect(opts.builtins[0].operationSpecFor).not.toHaveBeenCalled()
})

it('lists descriptors and validates settings and unknown types before saving', async () => {
  const { manager, config, opts } = setup()
  const catalog = providers.list.result.parse(await manager.list())
  expect(catalog.providerTypes[0]).toMatchObject({ type: 'example', verified: false, needsKey: true, settingsSchema: { properties: { label: { type: 'string' } } } })
  expect(catalog.providers[1]).toMatchObject({ available: true, needsKey: true, hasKey: false, settings: { label: 'first' } })
  const before = readFileSync(join(opts.dataDir, 'providers.json'), 'utf8')
  await expect(manager.update({ ...config, providers: [{ ...config.providers[0]!, type: 'missing' }] })).rejects.toMatchObject({ message: 'Generation service type missing is not registered' })
  await expect(manager.update({ ...config, providers: [{ ...config.providers[0]!, settings: { label: 3 } }] })).rejects.toMatchObject({ message: 'Generation service settings are invalid' })
  expect(readFileSync(join(opts.dataDir, 'providers.json'), 'utf8')).toBe(before)
  expect((await manager.list()).providerTypes).toBe((await manager.list()).providerTypes)
})

it('sends known-model notices only on request, so a strict decoder from before them parses the default catalog', async () => {
  const { opts } = setup()
  const manager = createProviderManager({ ...opts, providerTypes: builtinProviderTypes })
  // The d16548bc result schema: the current one minus the notice key on known models, which is the only result change since.
  const knownModelBefore = ProviderTypeDescriptor.shape.knownModels.element.omit({ notice: true })
  expect(Object.keys(knownModelBefore.shape).sort()).toEqual(['docs', 'id', 'kind', 'label'])
  const before = providers.list.result.extend({ providerTypes: ProviderTypeDescriptor.extend({ knownModels: knownModelBefore.array() }).array() })
  const noticed = (catalog: Awaited<ReturnType<typeof manager.list>>) => catalog.providerTypes.flatMap(type => type.knownModels.filter(model => model.notice).map(model => `${type.type}/${model.id}`)).sort()
  const all = ['gemini/gemini-2.5-flash-image', 'gemini/gemini-omni-1.1-flash', 'kling/kling-4.5-preview', 'minimax/MiniMax-H3-MG', 'minimax/MiniMax-H3-Max-Turbo', 'minimax/MiniMax-H3-NC', 'openai/gpt-image-2', 'openai/gpt-image-2-2026-04-21']
  for (const catalog of [await manager.list(), await manager.list({}), await manager.list({ includeNotices: false })]) {
    expect(before.safeParse(catalog).error?.issues ?? []).toEqual([])
    expect(JSON.stringify(catalog)).not.toContain('"notice"')
  }
  const withBasicNotices = providers.list.result.parse(await manager.list({ includeNotices: true }))
  expect(noticed(withBasicNotices)).toEqual(all)
  // A strict 2026-12-01 ModelNotice decoder ({ kind, text } only) still parses includeNotices: true without includeNoticeGuidance.
  expect(JSON.stringify(withBasicNotices)).not.toContain('"retiresOn"')
  expect(JSON.stringify(withBasicNotices)).not.toContain('"replacements"')
  const withNotices = providers.list.result.parse(await manager.list({ includeNotices: true, includeNoticeGuidance: true }))
  expect(noticed(withNotices)).toEqual(all)
  // Every deprecated catalog entry names a retirement date and valid non-deprecated replacements of the same media kind.
  for (const type of withNotices.providerTypes) {
    for (const model of type.knownModels) {
      if (model.notice?.kind !== 'deprecated') continue
      expect(model.notice.retiresOn).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      expect(model.notice.replacements?.length).toBeGreaterThan(0)
      for (const replacementId of model.notice.replacements ?? []) {
        const target = type.knownModels.find(item => item.id === replacementId && item.kind === model.kind)
        expect(target, `${type.type}/${model.id} replacement ${replacementId}`).toBeDefined()
        expect(target?.notice?.kind).not.toBe('deprecated')
      }
    }
  }
  // The copied decoder really is strict: it refuses the opted-in response.
  expect(before.safeParse(withNotices).error?.issues.map(issue => issue.code)).toEqual(Array(all.length).fill('unrecognized_keys'))
  // Stripping keeps one stable descriptor list per manager, as the full list already is.
  expect((await manager.list()).providerTypes).toBe((await manager.list()).providerTypes)
  expect((await manager.list({ includeNotices: true })).providerTypes).toBe((await manager.list({ includeNotices: true })).providerTypes)
  // providers.update returns the same catalog and follows the same flags.
  const config = ProviderConfigSchema.parse({ providers: [], defaults: {} })
  expect(before.safeParse(await manager.update(config)).success).toBe(true)
  expect(noticed(await manager.update(config, { includeNotices: true }))).toEqual(all)
  expect(JSON.stringify(await manager.update(config, { includeNotices: true }))).not.toContain('"retiresOn"')
  expect(JSON.stringify(await manager.update(config, { includeNotices: true, includeNoticeGuidance: true }))).toContain('"retiresOn"')
})

it('keeps unavailable entries and their defaults while allowing unrelated edits or removal', async () => {
  const { manager, config, opts, create } = setup('removed-community-type')
  const catalog = providers.list.result.parse(await manager.list())
  expect(catalog.providers[1]).toMatchObject({ type: 'removed-community-type', available: false, models: [{ id: 'image', kind: 'image' }] })
  expect(create).not.toHaveBeenCalled()
  expect(manager.defaults().image).toEqual({ provider: 'mock' })
  expect(catalog.unavailableDefaults).toEqual(['image'])
  expect(manager.resolve('custom', config.providers[0])).toBeUndefined()
  await manager.update({ ...config, limits: { ...config.limits, dailyImage: 42 } })
  expect(JSON.parse(readFileSync(join(opts.dataDir, 'providers.json'), 'utf8')).providers).toEqual(config.providers)
  await manager.update({ ...config, providers: [], defaults: {} })
  expect((await manager.list()).providers).toHaveLength(1)
})

it('passes parsed settings defaults and transforms to adapters without rewriting the stored entry', () => {
  const { config, opts, create } = setup()
  delete config.providers[0]!.settings
  writeFileSync(join(opts.dataDir, 'providers.json'), JSON.stringify(config))
  const manager = createProviderManager(opts)
  manager.adapters()
  expect(create.mock.calls.at(-1)?.[0].settings).toEqual({ label: 'default label' })
  manager.resolve('custom', { ...config.providers[0], settings: { label: ' trimmed ' } })
  expect(create.mock.calls.at(-1)?.[0].settings).toEqual({ label: 'trimmed' })
  expect(JSON.parse(readFileSync(join(opts.dataDir, 'providers.json'), 'utf8')).providers[0]).not.toHaveProperty('settings')
})

it('applies the Example descriptor project default before constructing the adapter', async () => {
  const example = await exampleService()
  try {
    const { config, opts } = setup()
    const entry = { ...config.providers[0]!, baseUrl: example.type.regions[0]!.baseUrl, settings: {} }
    writeFileSync(join(opts.dataDir, 'providers.json'), JSON.stringify({ ...config, providers: [entry] }))
    const create = vi.fn(example.type.create)
    const manager = createProviderManager({ ...opts, providerTypes: [{ ...example.type, create }] })
    manager.adapters()
    expect(create.mock.calls[0]?.[0].settings).toEqual({ project: 'demo' })
    expect(example.creates()).toBe(0)
  } finally { await example.close() }
})

it.each([
  { settings: { label: 4 } },
  { region: 'missing' },
  { region: 'beijing', baseUrl: 'https://example.invalid/wrong' },
  { videoModels: [{ id: 'unsupported', label: 'Unsupported' }] },
  { baseUrl: 'https://unlisted.invalid' },
])('rejects invalid typed entries on update and pin resolution and quarantines them on load: %j', async invalid => {
  const { config, opts, create } = setup()
  opts.providerTypes[0] = { ...opts.providerTypes[0]!, kinds: ['image'], allowCustomBaseUrl: false, regions: [{ id: 'beijing', label: { zh: 'Test', en: 'Test' }, baseUrl: config.providers[0]!.baseUrl }] }
  const manager = createProviderManager(opts)
  const entry = { ...config.providers[0]!, ...invalid }
  await expect(manager.update({ ...config, providers: [entry] })).rejects.toBeInstanceOf(Error)
  expect(() => manager.resolve('custom', entry)).toThrow()
  const bytes = JSON.stringify({ ...config, providers: [entry] })
  writeFileSync(join(opts.dataDir, 'providers.json'), bytes)
  const restarted = createProviderManager(opts)
  const catalog = await restarted.list()
  expect(catalog.providers.find(provider => provider.id === 'custom')).toMatchObject({ available: false, unavailableReason: expect.stringMatching(/^provider\./) })
  expect(restarted.adapters().map(adapter => adapter.id)).toEqual(['mock'])
  expect(restarted.defaults().image).toEqual({ provider: 'mock' })
  expect(create).not.toHaveBeenCalled()
  expect(readFileSync(join(opts.dataDir, 'providers.json'), 'utf8')).toBe(bytes)
})

it('accepts a matching region and custom URLs only without a region identifier', async () => {
  const { config, opts } = setup()
  const type = opts.providerTypes[0]!
  type.regions = [{ id: 'east', label: { zh: 'East', en: 'East' }, baseUrl: config.providers[0]!.baseUrl }]
  const manager = createProviderManager(opts)
  await manager.update({ ...config, providers: [{ ...config.providers[0]!, region: 'east' }] })
  await expect(manager.update({ ...config, providers: [{ ...config.providers[0]!, region: 'custom' }] })).rejects.toThrow()
  await manager.update({ ...config, providers: [{ ...config.providers[0]!, baseUrl: 'https://custom.invalid' }] })
})

it('rebuilds and caches pinned old configurations after restart, but removal returns provider missing', async () => {
  const { manager, config, opts, create } = setup()
  const pinned = config.providers[0]!
  await manager.update({ ...config, providers: [{ ...pinned, baseUrl: 'https://example.invalid/new', settings: { label: 'second' } }] })
  const restarted = createProviderManager(opts)
  const restored = restarted.resolve('custom', pinned)
  expect(restored?.configuration).toEqual(pinned)
  expect(restarted.resolve('custom', pinned)).toBe(restored)
  expect(create.mock.calls.at(-1)?.[0]).toEqual(pinned)
  await restarted.update({ ...config, providers: [], defaults: {} })
  expect(restarted.resolve('custom', pinned)).toBeUndefined()
})

it('accepts declared endpoint overrides only with a custom URL and keeps them in the catalog', async () => {
  const { config, opts } = setup()
  const type = opts.providerTypes[0]!
  const official = 'https://official.invalid/v1'
  type.regions = [{ id: 'east', label: { zh: 'East', en: 'East' }, baseUrl: official }]
  type.endpoints = [{ id: 'task', label: { zh: 'Task', en: 'Task' }, path: '/tasks/{id}', requiredFor: ['image'] }]
  const manager = createProviderManager(opts)
  const entry = { ...config.providers[0]!, baseUrl: 'https://gateway.invalid/api' }
  await manager.update({ ...config, providers: [{ ...entry, endpoints: { task: '/jobs/{id}' } }] })
  expect((await manager.list()).providers.find(provider => provider.id === 'custom')?.endpoints).toEqual({ task: '/jobs/{id}' })
  expect((await createProviderManager(opts).list()).providers.find(provider => provider.id === 'custom')?.endpoints).toEqual({ task: '/jobs/{id}' })
  for (const invalid of [
    { ...entry, endpoints: { task: '/jobs' } },
    { ...entry, endpoints: { unknown: '/jobs/{id}' } },
    { ...entry, baseUrl: official, endpoints: { task: '/jobs/{id}' } },
    { ...entry, baseUrl: official, region: 'east', endpoints: { task: '/jobs/{id}' } },
  ]) await expect(manager.update({ ...config, providers: [invalid] })).rejects.toMatchObject({ details: { reason: 'provider.endpoint_invalid' } })
  await expect(manager.update({ ...config, providers: [{ ...entry, endpoints: {} }] })).rejects.toMatchObject({ details: { reason: 'provider.endpoint_required' } })
  await manager.update({ ...config, providers: [entry] })
})

it('lists official doc links for known models and falls back to the type pages per media kind (RFC 0045)', async () => {
  const { opts } = setup()
  const guide = { kind: 'prompt_guide' as const, url: 'https://docs.example.com/image/prompting' }
  const reference = { kind: 'api_reference' as const, url: 'https://docs.example.com/image/api' }
  const fallback = { kind: 'prompt_guide' as const, url: 'https://docs.example.com/prompting' }
  opts.providerTypes[0] = { ...opts.providerTypes[0]!, knownModels: [{ id: 'image', kind: 'image', label: 'Image', docs: [guide, reference] }], modelDocs: { image: [fallback] } }
  const config = ProviderConfigSchema.parse({
    providers: [{ id: 'custom', type: 'example', label: 'Custom', baseUrl: 'https://example.invalid/old', imageModels: [{ id: 'image', label: 'Image' }, { id: 'ep-custom', label: 'Endpoint' }], videoModels: [{ id: 'clip', label: 'Clip' }], settings: { label: 'first' } }],
    defaults: { image: { provider: 'custom', model: 'image' } },
  })
  writeFileSync(join(opts.dataDir, 'providers.json'), JSON.stringify(config))
  const catalog = providers.list.result.parse(await createProviderManager(opts).list())
  const models = catalog.providers.find(provider => provider.id === 'custom')!.models
  expect(models.find(model => model.id === 'image')!.docs).toEqual([guide, reference])
  expect(models.find(model => model.id === 'ep-custom')!.docs).toEqual([fallback])
  expect(models.find(model => model.id === 'clip')).not.toHaveProperty('docs')
  for (const model of catalog.providers.find(provider => provider.id === 'mock')!.models) expect(model).not.toHaveProperty('docs')
  expect(catalog.providerTypes[0]!.knownModels[0]!.docs).toEqual([guide, reference])
})

it('keeps an absent Baku out of settings and exposes only its two free models when installed', async () => {
  const { opts, config: optsConfig } = setup()
  const baku = createBakuProvider({ workDir: opts.dataDir })
  try {
    vi.stubEnv('VIS_BAKU_PATH', join(opts.dataDir, 'absent'))
    const manager = createProviderManager({ ...opts, builtins: [...opts.builtins, baku] })
    expect((await manager.list()).providers.map(p => p.id)).toEqual(['mock', 'custom'])
    await expect(manager.test('baku')).rejects.toMatchObject({ code: 'unavailable', details: { reason: 'generation.baku_unavailable' } })
    const selected = { provider: 'baku', model: 'frame' }
    const missing = await manager.update({ ...optsConfig, defaults: { image: selected } })
    expect(missing.unavailableDefaults).toContain('image')
    expect(manager.defaults().image).toEqual(selected)
    await manager.update(optsConfig)
    baku.installed = () => true
    const catalog = providers.list.result.parse(await manager.list())
    expect(catalog.providers[1]).toMatchObject({
      id: 'baku', type: 'baku', needsKey: false, canTestConnection: true,
      models: [{ id: 'frame', kind: 'image' }, { id: 'sequence', kind: 'video' }],
    })
    expect(catalog.providers[1]!.models[0]!.paramsSchema.properties).toMatchObject({
      device: { default: 'cpu', 'x-vis-description': { en: expect.stringContaining('Metal'), zh: expect.stringContaining('Metal') } },
    })
    expect(catalog.defaults.image?.provider).toBe('custom')
  } finally { vi.unstubAllEnvs() }
})

it('preserves an existing configured service that already uses the Baku ID', async () => {
  const { opts, config } = setup()
  const local = createBakuProvider({ workDir: opts.dataDir })
  local.installed = () => true
  const model = createMockProvider().defaultModels.image!
  const saved = {
    ...config,
    providers: [{ ...config.providers[0]!, id: 'baku', imageModels: [{ id: model, label: 'Image' }] }],
    defaults: { image: { provider: 'baku', model } },
  }
  writeFileSync(join(opts.dataDir, 'providers.json'), JSON.stringify(saved))
  const manager = createProviderManager({ ...opts, builtins: [...opts.builtins, local] })
  expect((await manager.list()).providers.filter(provider => provider.id === 'baku')).toMatchObject([{ type: 'example', label: 'Custom' }])
  expect(manager.defaults().image).toEqual(saved.defaults.image)
  expect(manager.resolve('baku', undefined)?.configuration?.id).toBe('baku')
})
