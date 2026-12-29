import type { MediaTools } from '@vis/assets'
import { VisError } from '@vis/domain'
import { createProviderTypeRegistry, modelDocsFor, operationSpecOf, paramsSchemaOf, type ProviderAdapter, type ProviderDefaults, type ProviderType, type HostedInputs } from '@vis/generation'
import { BUILTIN_MODELS, endpointOverrideValid, MediaKind, ProviderConfigSchema, type ExpectedProvider, type MethodResult, type ProviderConfig } from '@vis/protocol'
import { loadProviderConfig, saveProviderConfig } from './provider-config'
import type { SecretStore } from './secret-store'
import type { HostingManager } from './hosting'
import { redactHostingText } from './hosting-redaction'
import { loadHostingConfig } from './hosting-config'
import { diagnosticFamily, logProviderFailure, safeProviderFailure } from './provider-diagnostics'
import type { OutboundHttp } from './outbound-http'

export type ProviderManager = ReturnType<typeof createProviderManager>

export function createProviderManager(opts: {
  dataDir: string
  builtins: ProviderAdapter[]
  defaults: ProviderDefaults
  secrets: SecretStore
  hosting?: HostingManager
  /** RFC 0056: per-service proxy routing; without it adapters use the global fetch. */
  outbound?: Pick<OutboundHttp, 'fetchFor'>
  media: MediaTools
  providerTypes?: readonly ProviderType[]
  reportDiagnostic?: (line: string) => void
  onChange(providers: ProviderAdapter[], defaults: ProviderDefaults, limits: ProviderConfig['limits']): void
}) {
  let config = loadProviderConfig(opts.dataDir)
  const types = createProviderTypeRegistry(opts.providerTypes)
  // Notices and structured retirement guidance are opt-in on the wire so strict decoders built for earlier shapes keep parsing.
  const descriptorsWithoutNotices = types.descriptors.map(descriptor => ({ ...descriptor, knownModels: descriptor.knownModels.map(({ notice: _notice, ...model }) => model) }))
  const descriptorsWithBasicNotices = types.descriptors.map(descriptor => ({
    ...descriptor,
    knownModels: descriptor.knownModels.map(model => model.notice ? { ...model, notice: { kind: model.notice.kind, text: model.notice.text } } : model),
  }))
  const reportDiagnostic = opts.reportDiagnostic ?? (line => console.warn(`${new Date().toISOString()} ${line}`))
  const unavailable = () => VisError.of('unavailable', 'hosting.not_configured', {}, 'Media hosting is not configured')
  const redactionConfig = opts.hosting ? null : loadHostingConfig(opts.dataDir)
  const hosted: HostedInputs = opts.hosting?.inputs ?? {
    configured: false,
    async url() { throw unavailable() },
    async release() { throw unavailable() },
    redact(text) { return redactHostingText(text, redactionConfig) },
  }
  function validate(entry: ProviderConfig['providers'][number]) {
    const type = types.get(entry.type)
    if (!type) throw VisError.of('invalid_params', 'provider.type_unavailable', { type: entry.type }, `Generation service type ${entry.type} is not registered`)
    const region = type.regions.find(region => region.id === entry.region)
    if ((entry.region !== undefined && (!region || region.baseUrl !== entry.baseUrl)) ||
      (!type.allowCustomBaseUrl && !type.regions.some(region => region.baseUrl === entry.baseUrl))) {
      throw VisError.of('invalid_params', 'provider.region_invalid', {}, 'Choose a supported generation service region')
    }
    // Overrides belong to a custom URL: official hosts keep the paths their adapter was written against.
    const custom = entry.region === undefined && !type.regions.some(region => region.baseUrl === entry.baseUrl?.replace(/\/+$/, ''))
    if (entry.endpoints !== undefined && !custom) throw VisError.of('invalid_params', 'provider.endpoint_invalid', {}, 'Generation service endpoint paths are invalid')
    for (const [id, path] of Object.entries(entry.endpoints ?? {})) {
      const declared = type.endpoints?.find(endpoint => endpoint.id === id)
      if (!declared || !endpointOverrideValid(declared.path, path)) throw VisError.of('invalid_params', 'provider.endpoint_invalid', {}, 'Generation service endpoint paths are invalid')
    }
    if (entry.endpoints !== undefined && type.endpoints?.some(endpoint => !entry.endpoints![endpoint.id] && endpoint.requiredFor?.some(kind => entry[`${kind}Models`].length))) {
      throw VisError.of('invalid_params', 'provider.endpoint_required', {}, 'Fill in the task paths the configured models need')
    }
    if (MediaKind.options.some(kind => !type.kinds.includes(kind) && entry[`${kind}Models`].length)) {
      throw VisError.of('invalid_params', 'provider.model_kind_invalid', {}, 'Generation service does not support the configured media kind')
    }
    if (!type.settingsSchema) return entry
    const settings = type.settingsSchema.safeParse(entry.settings ?? {})
    if (!settings.success) throw VisError.of('invalid_params', 'provider.settings_invalid', {}, 'Generation service settings are invalid')
    return { ...entry, settings: settings.data as Record<string, unknown> }
  }
  function unavailableReason(entry: ProviderConfig['providers'][number]): string | undefined {
    try { validate(entry); return undefined }
    catch (error) { return error instanceof VisError ? String(error.details?.reason) : 'provider.settings_invalid' }
  }

  // Cache by full configuration: every polling step gets the same instance so adapter-level concurrent submission deduplication works.
  const adapterCache = new Map<string, ProviderAdapter>()
  function configured(configuration: ProviderConfig['providers'][number]): ProviderAdapter | undefined {
    const type = types.get(configuration.type)
    if (!type) return undefined
    const validated = validate(configuration)
    const cacheKey = JSON.stringify(configuration)
    let adapter = adapterCache.get(cacheKey)
    if (!adapter) {
      adapter = {
        ...type.create(validated, {
          dataDir: opts.dataDir, getKey: () => opts.secrets.get(configuration.id), media: opts.media, hosted,
          // Keyed by provider ID, so proxy changes reach cached adapters without rebuilding them.
          ...(opts.outbound ? { fetch: opts.outbound.fetchFor({ kind: 'provider', providerId: configuration.id }) } : {}),
        }),
        configuration,
      }
      adapterCache.set(cacheKey, adapter)
    }
    return adapter
  }

  function adapters(snapshot = config) {
    // A pre-existing configured service may already own the ID of a new optional tool.
    const builtins = opts.builtins.filter(adapter => !snapshot.providers.some(entry => entry.id === adapter.id))
    return [...builtins, ...snapshot.providers.flatMap(entry => { const adapter = unavailableReason(entry) ? undefined : configured(entry); return adapter ? [adapter] : [] })]
  }
  function defaults(snapshot = config): ProviderDefaults {
    // Preserve an explicitly selected local default so a missing tool fails with installation guidance.
    const available = adapters(snapshot)
    const result: ProviderDefaults = {}
    for (const kind of MediaKind.options) {
      const supports = (choice: ProviderDefaults[typeof kind]) => choice && available.some(adapter => adapter.id === choice.provider && adapter.kinds.includes(kind) && (!choice.model || adapter.models.includes(choice.model)))
      const selected = snapshot.defaults[kind] ?? opts.defaults[kind]
      const fallback = available.find(adapter => adapter.kinds.includes(kind) && adapter.defaultModels[kind])
      const choice = supports(selected) ? selected : supports(opts.defaults[kind]) ? opts.defaults[kind] : fallback ? { provider: fallback.id, model: fallback.defaultModels[kind]! } : undefined
      if (choice) result[kind] = choice
    }
    return result
  }

  function resolve(id: string, snapshot: unknown): ProviderAdapter | undefined {
    if (snapshot !== undefined) {
      const parsed = ProviderConfigSchema.safeParse({ providers: [snapshot], defaults: {} })
      if (!parsed.success || parsed.data.providers[0]?.id !== id) throw VisError.of('invalid_params', 'provider.job_config_invalid', {}, 'The job generation provider configuration is invalid')
      if (!config.providers.some(entry => entry.id === id)) return undefined
      return configured(parsed.data.providers[0])
    }
    return adapters().find(p => p.id === id)
  }

  async function list({ includeNotices = false, includeNoticeGuidance = false }: { includeNotices?: boolean | undefined; includeNoticeGuidance?: boolean | undefined } = {}): Promise<MethodResult<'providers.list'>> {
    const snapshot = config
    const available = adapters(snapshot).filter(adapter => adapter.installed?.() !== false)
    const services: MethodResult<'providers.list'>['providers'] = []
    for (const adapter of available) {
      const entry = snapshot.providers.find(p => p.id === adapter.id)
      const models = entry
        ? [...entry.imageModels.map(m => ({ ...m, kind: 'image' as const })), ...entry.videoModels.map(m => ({ ...m, kind: 'video' as const })), ...entry.audioModels.map(m => ({ ...m, kind: 'audio' as const }))]
        : adapter.kinds.flatMap(kind => adapter.models.filter(id => BUILTIN_MODELS[kind].some(model => model.provider === adapter.id && model.model === id)).map(id => ({ id, label: id === 'mock-music-1' ? 'Mock 音乐' : id === 'mock-sfx-1' ? 'Mock 音效' : id, kind })))
      services.push({
        id: adapter.id,
        type: entry?.type ?? (adapter.id === 'baku' || adapter.id === 'render' ? adapter.id : 'mock'),
        label: entry?.label ?? (adapter.id === 'render' ? '本机代码渲染' : adapter.id === 'baku' ? 'Baku' : 'Mock'),
        ...(entry ? { baseUrl: entry.baseUrl, ...(entry.region !== undefined ? { region: entry.region } : {}), ...(entry.settings !== undefined ? { settings: entry.settings } : {}), ...(entry.endpoints !== undefined ? { endpoints: entry.endpoints } : {}) } : {}),
        needsKey: entry ? types.get(entry.type)!.needsKey : false,
        ...(adapter.testConnection && (adapter.type === 'baku' || diagnosticFamily(entry?.type)) ? { canTestConnection: true } : {}),
        available: true,
        hasKey: entry ? await opts.secrets.has(entry.id) : false,
        models: models.map(m => {
          const operations = [...(adapter.operationsFor?.(m.kind, m.id) ?? ['generate'])]
          const specs = operations.filter(operation => operation !== 'generate').map(operation => {
            const spec = operationSpecOf(adapter, m.kind, m.id, operation)
            return [operation, { paramsSchema: spec.paramsSchema.toJSONSchema({ io: 'input', unrepresentable: 'any' }), prompt: spec.prompt }]
          })
          let referenceInputs = adapter.referenceLimitsFor?.(m.kind, m.id)
          if (!referenceInputs) {
            const image = adapter.referenceImageLimitFor?.(m.kind, m.id)
            if (image !== undefined && Number.isInteger(image) && image >= 0) referenceInputs = { image }
          }
          const docs = entry ? modelDocsFor(types.get(entry.type), m.kind, m.id) : undefined
          return {
            ...m, operations,
            ...(referenceInputs ? { referenceInputs } : {}),
            ...(docs ? { docs: [...docs] } : {}),
            ...(specs.length ? { operationSpecs: Object.fromEntries(specs) } : {}),
            frameModes: [...(adapter.frameModesFor?.(m.kind, m.id) ?? [])],
            paramsSchema: paramsSchemaOf(adapter, m.kind, m.id).toJSONSchema({ io: 'input', unrepresentable: 'any' }),
          }
        }),
      })
    }
    for (const entry of snapshot.providers.filter(entry => unavailableReason(entry))) {
      const { imageModels, videoModels, audioModels, ...fields } = entry
      services.push({
        ...fields, needsKey: types.get(entry.type)?.needsKey ?? false, available: false, unavailableReason: unavailableReason(entry), hasKey: false,
        models: [{ kind: 'image' as const, models: imageModels }, { kind: 'video' as const, models: videoModels }, { kind: 'audio' as const, models: audioModels }].flatMap(({ kind, models }) => models.map(model => {
          // Pages stay readable while a service is unavailable, so an Agent can still explain the model to the author.
          const docs = modelDocsFor(types.get(entry.type), kind, model.id)
          return { ...model, kind, paramsSchema: {}, ...(docs ? { docs: [...docs] } : {}) }
        })),
      })
    }
    const order = [...opts.builtins.map(provider => provider.id), ...snapshot.providers.map(provider => provider.id)]
    services.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
    const effective = defaults(snapshot)
    const resultDefaults: MethodResult<'providers.list'>['defaults'] = {}
    for (const kind of MediaKind.options) {
      const selected = snapshot.defaults[kind] ?? effective[kind]
      // Embedders (tests, legacy callers) may omit defaults for some kinds; omit the default model instead of failing the entire catalog read.
      if (!selected) continue
      const model = selected.model ?? available.find(p => p.id === selected.provider)?.defaultModels[kind]
      if (model) resultDefaults[kind] = { provider: selected.provider, model }
    }
    const unavailableDefaults = MediaKind.options.filter(kind => snapshot.defaults[kind] && !available.some(adapter => adapter.id === snapshot.defaults[kind]!.provider))
    const videoReferences = await opts.hosting?.ready() ? 'ready' : 'hosting_required'
    return { videoReferences, providerTypes: !includeNotices ? descriptorsWithoutNotices : includeNoticeGuidance ? types.descriptors : descriptorsWithBasicNotices, providers: services, defaults: resultDefaults, ...(unavailableDefaults.length ? { unavailableDefaults } : {}), limits: snapshot.limits, agentIsolation: process.platform === 'darwin' ? 'sandbox' : 'none' }
  }

  /** Whether a service is still the one a credential was entered for; callers that say nothing are not checked. */
  function matches(providerId: string, expected?: ExpectedProvider) {
    if (!expected) return true
    const entry = config.providers.find(entry => entry.id === providerId)
    return entry !== undefined && entry.type === expected.type && (entry.baseUrl ?? '') === expected.baseUrl
  }
  function checkService(providerId: string, expected?: ExpectedProvider) {
    if (!config.providers.some(p => p.id === providerId)) throw VisError.of('not_found', 'provider.not_found', {}, 'Generation provider does not exist')
    if (!matches(providerId, expected)) throw VisError.of('revision_conflict', 'provider.changed', {}, 'This service was changed or replaced since this window loaded it')
  }
  // Key writes wait on the system store. Taking turns with configuration saves keeps the service checked for a key in place until it is stored.
  let pending: Promise<unknown> = Promise.resolve()
  function serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = pending.then(operation)
    pending = result.catch(() => {})
    return result
  }

  return {
    adapters, defaults, resolve, list, limits: () => config.limits,
    has: (providerId: string) => config.providers.some(entry => entry.id === providerId),
    matches,
    /** Services are not saved while the operation runs. It must not wait for a save itself. */
    hold: serialize,
    /**
     * #44 Part B: the first usable OpenAI service with a stored key, for speech transcription. The key is read only when
     * a request is sent, and requests follow that service's proxy route like its image jobs.
     */
    async openaiAudio(): Promise<{ providerId: string; baseUrl: string; getKey(): Promise<string | undefined>; fetch?: typeof fetch } | undefined> {
      for (const entry of config.providers) {
        if (entry.type !== 'openai' || !entry.baseUrl || unavailableReason(entry)) continue
        let hasKey = false
        try { hasKey = await opts.secrets.has(entry.id) } catch { continue }
        if (!hasKey) continue
        return {
          providerId: entry.id, baseUrl: entry.baseUrl, getKey: () => opts.secrets.get(entry.id),
          ...(opts.outbound ? { fetch: opts.outbound.fetchFor({ kind: 'provider', providerId: entry.id }) } : {}),
        }
      }
      return undefined
    },

    mapSubmitError(providerId: string, error: unknown) {
      const family = diagnosticFamily(config.providers.find(entry => entry.id === providerId)?.type ?? opts.builtins.find(adapter => adapter.id === providerId)?.type)
      if (!family) return error
      const failure = error instanceof VisError ? error : safeProviderFailure('generation.submit', error)
      logProviderFailure(reportDiagnostic, family, 'generation.submit', failure)
      return failure
    },
    logSubmitError(providerType: string | undefined, error: unknown) {
      const family = diagnosticFamily(providerType)
      if (family) logProviderFailure(reportDiagnostic, family, 'generation.submit', error)
    },
    async test(providerId: string): Promise<MethodResult<'providers.test'>> {
      const entry = config.providers.find(entry => entry.id === providerId)
      const local = !entry && opts.builtins.find(adapter => adapter.id === providerId && adapter.type === 'baku')
      if (local && local.testConnection) {
        try { await local.testConnection(); return { ok: true } }
        catch { throw VisError.of('unavailable', 'generation.baku_unavailable', {}, 'Install Baku 0.6.1 externally and set VIS_BAKU_PATH or add ba to PATH') }
      }
      if (!entry) throw VisError.of('not_found', 'provider.not_found', {}, 'Generation provider does not exist')
      const family = diagnosticFamily(entry.type)
      const unsupported = () => VisError.of('invalid_params', 'provider.test_unsupported', {}, 'This generation service has no connection check')
      if (!family) throw unsupported()
      try {
        const adapter = configured(entry)
        if (!adapter?.testConnection) throw unsupported()
        await adapter.testConnection()
        return { ok: true }
      } catch (error) {
        const failure = error instanceof VisError && error.details?.reason === 'provider.test_unsupported' ? unsupported() : safeProviderFailure('provider.test', error)
        logProviderFailure(reportDiagnostic, family, 'provider.test', failure)
        throw failure
      }
    },
    refreshHosting() {
      opts.onChange(adapters(), defaults(), config.limits)
    },
    async update(next: ProviderConfig, listOptions: { includeNotices?: boolean | undefined; includeNoticeGuidance?: boolean | undefined } = {}) {
      await serialize(async () => {
        const parsed = ProviderConfigSchema.parse(next)
        for (const entry of parsed.providers) {
          // Preserve unavailable entries byte-for-byte in the draft while editing unrelated settings.
          if (unavailableReason(entry) && config.providers.some(previous => JSON.stringify(previous) === JSON.stringify(entry))) continue
          validate(entry)
        }
        saveProviderConfig(opts.dataDir, parsed)
        config = parsed
        opts.onChange(adapters(), defaults(), config.limits)
      })
      return list(listOptions)
    },
    setKey: (providerId: string, apiKey: string, expected?: ExpectedProvider) => serialize(async () => {
      checkService(providerId, expected)
      await opts.secrets.set(providerId, apiKey)
      return { providerId, hasKey: true }
    }),
    clearKey: (providerId: string, expected?: ExpectedProvider) => serialize(async () => {
      checkService(providerId, expected)
      await opts.secrets.delete(providerId)
      return { providerId, hasKey: false }
    }),
  }
}
