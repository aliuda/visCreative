import { z } from 'zod'
import { Id, MediaKind } from './common'
import { GenerationOperation } from './operations'
import { FrameMode } from './batch'

const ParamText = z.object({ zh: z.string().trim().min(1), en: z.string().trim().min(1) })
/** Display annotations travel with model schemas; plain descriptions remain Agent-facing. */
export const ParamCopy = z.object({
  'x-vis-label': ParamText.optional(),
  'x-vis-description': ParamText.optional(),
  'x-vis-options': z.record(z.string(), ParamText).optional(),
})
export type ParamCopy = z.infer<typeof ParamCopy>

/** Common audio hints. Each model exposes only the fields it supports. The prompt stays on generation.submit. */
export const AudioGenerationParams = z.strictObject({
  lyrics: z.string().optional(),
  instrumental: z.boolean().optional(),
  duration: z.number().positive().optional().describe('Requested duration in seconds'),
  format: z.string().min(1).optional(),
})
export type AudioGenerationParams = z.infer<typeof AudioGenerationParams>

export const RENDER_MAX_DURATION_MS = 120_000
export const RenderVideoParams = z.object({
  width: z.int().min(64).max(3840).default(1920),
  height: z.int().min(64).max(2160).default(1080),
  fps: z.int().min(1).max(60).default(30),
  durationMs: z.int().positive().max(RENDER_MAX_DURATION_MS).optional(),
  transparent: z.boolean().default(false),
})

const bakuSize = z.int().min(64).multipleOf(2)
const bakuCommon = {
  width: bakuSize.max(3840).default(1280).meta({ 'x-vis-label': { zh: '宽度', en: 'Width' } }),
  height: bakuSize.max(2160).default(720).meta({ 'x-vis-label': { zh: '高度', en: 'Height' } }),
  transparent: z.boolean().default(false).meta({ 'x-vis-label': { zh: '透明背景', en: 'Transparent background' } }),
  device: z.enum(['cpu', 'metal']).default('cpu').meta({
    'x-vis-label': { zh: '渲染设备', en: 'Render device' },
    'x-vis-description': { zh: 'Metal 首次编译可能耗时数分钟或崩溃，建议使用 CPU。', en: 'Metal can take minutes to compile or crash on first use. CPU is recommended.' },
    'x-vis-options': { cpu: { zh: 'CPU', en: 'CPU' }, metal: { zh: 'Metal（实验性）', en: 'Metal (experimental)' } },
  }),
}
const samples = (value: number) => z.int().min(1).max(256).default(value).meta({ 'x-vis-label': { zh: '采样数', en: 'Samples' } })
export const BakuFrameParams = z.strictObject({ ...bakuCommon, samples: samples(32) })
export const BakuSequenceParams = z.strictObject({
  ...bakuCommon, samples: samples(12),
  frames: z.int().min(1).max(240).default(24).meta({ 'x-vis-label': { zh: '帧数', en: 'Frames' } }),
  fps: z.int().min(1).max(60).default(24).meta({ 'x-vis-label': { zh: '帧率', en: 'Frame rate' } }),
})

// Only bounded numeric data and primitive names reach the owned script. No file, expression or module inputs.
const triple = (scalar: z.ZodNumber) => z.tuple([scalar, scalar, scalar])
const position = triple(z.number().min(-100).max(100))
const unit = z.number().min(0).max(1)
const color = triple(unit)
export const BakuScene = z.strictObject({
  camera: position.default([0, -8, 3]),
  background: color.default([0.1, 0.1, 0.1]),
  lights: z.array(z.strictObject({
    position, color: color.default([1, 1, 1]), power: z.number().positive().max(100000), size: z.number().positive().max(100),
  })).min(1).max(8),
  objects: z.array(z.strictObject({
    shape: z.enum(['cube', 'sphere', 'torus']),
    position: position.default([0, 0, 0]),
    scale: triple(z.number().positive().max(100)).default([1, 1, 1]),
    rotation: position.default([0, 0, 0]),
    spin: position.default([0, 0, 0]),
    color, metallic: unit.default(0), roughness: unit.default(0.4),
  })).min(1).max(64),
})

/** The service a credential was typed for. An ID can come to mean another service, and a secret must not follow it there. */
export const ExpectedProvider = z.strictObject({ type: z.string().min(1), baseUrl: z.string() })
export type ExpectedProvider = z.infer<typeof ExpectedProvider>

const ModelConfig = z.strictObject({ id: z.string().min(1), label: z.string().min(1) })
const DefaultModel = z.strictObject({ provider: Id, model: z.string().min(1) })
export const isBuiltinProviderType = (type: string) => type === 'mock' || type === 'render' || type === 'baku'
const ProviderDefaults = z.strictObject({ image: DefaultModel.optional(), video: DefaultModel.optional(), audio: DefaultModel.optional() })
export const ProviderBaseUrl = z.url().refine(value => {
  try {
    const url = new URL(value)
    return !url.username && !url.password && !value.includes('?') && !value.includes('#') && (url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))
  } catch {
    return false
  }
}, { message: 'Provider endpoints require HTTPS, except localhost or 127.0.0.1 may use HTTP; usernames, passwords, query parameters and fragments are forbidden' })

const ENDPOINT_VARIABLES = /\{(model|id)\}/g
/** A path below the base URL: no query, fragment, escape or dot segment can move a keyed request elsewhere or put a secret in config. */
export const ProviderEndpointPath = z.string().max(256)
  .regex(/^(?:\/(?:[A-Za-z0-9._~:@+-]|\{(?:model|id)\})+)+$/)
  .refine(path => !path.split('/').some(segment => segment === '.' || segment === '..'), { message: 'Endpoint paths cannot contain dot segments' })
const EndpointId = z.string().regex(/^[a-z][a-zA-Z0-9]*$/)

/** An override keeps exactly the declared variables: some APIs carry the model only in the path, and a task path must name its task. */
export function endpointOverrideValid(declared: string, path: string): boolean {
  if (!ProviderEndpointPath.safeParse(path).success) return false
  const variables = (value: string) => [...new Set([...value.matchAll(ENDPOINT_VARIABLES)].map(match => match[1]!))].sort().join()
  return variables(path) === variables(declared)
}

export const GenerationLimits = z.object({
  maxConcurrent: z.int().nonnegative().default(3),
  dailyImage: z.int().nonnegative().default(50),
  dailyVideo: z.int().nonnegative().default(10),
  dailyAudio: z.int().nonnegative().default(20),
})
export type GenerationLimits = z.infer<typeof GenerationLimits>

/**
 * RFC 0037: render/scene renders a scene node's view and needs that scene as its first input, so it is offered only
 * from the scene editor and to Agents, never in prompt-driven pickers or as a default model.
 */
export const isSceneInputModel = (provider: string | undefined, model: string | undefined) => provider === 'render' && model === 'scene'

/** Built-in models are free of charge. */
export const BUILTIN_MODELS: Record<MediaKind, readonly { provider: string; model: string }[]> = {
  image: [{ provider: 'mock', model: 'mock-image-1' }, { provider: 'render', model: 'scene' }, { provider: 'baku', model: 'frame' }],
  video: [{ provider: 'mock', model: 'mock-video-1' }, { provider: 'render', model: 'html' }, { provider: 'render', model: 'scene' }, { provider: 'baku', model: 'sequence' }],
  audio: [{ provider: 'mock', model: 'mock-music-1' }, { provider: 'mock', model: 'mock-sfx-1' }],
}

/** Daily limits count only paid jobs submitted by Agents; 0 means unlimited. */
export const DAILY_LIMIT_KEY = { image: 'dailyImage', video: 'dailyVideo', audio: 'dailyAudio' } as const satisfies Record<MediaKind, keyof GenerationLimits>

export const HostingConfigSchema = z.strictObject({
  type: z.literal('tos'),
  region: z.string().regex(/^[a-z]+-[a-z0-9-]+$/),
  bucket: z.string().min(3).max(63).regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/),
  accessKeyId: z.string().min(1).refine(value => !/[\s\0]/.test(value), { message: 'Hosting access key IDs cannot contain whitespace or null characters' }),
  prefix: z.string().max(200).regex(/^(?:[a-z0-9._-]+\/)+$/).refine(value => !value.split('/').some(segment => segment === '.' || segment === '..'), {
    message: 'Hosting prefixes cannot contain dot segments',
  }).default('vis-creative/refs/'),
})
export type HostingConfig = z.infer<typeof HostingConfigSchema>

/** Complete global configuration file contents; keys are stored only in the system Keychain. */
export const ProviderConfigSchema = z.strictObject({
  providers: z.array(z.strictObject({
    id: Id.refine(id => !/[\r\n\0]/.test(id), { message: 'Provider IDs cannot contain newlines or null characters' })
      .refine(id => id !== 'mock' && id !== 'render', { message: 'mock and render are built-in provider IDs' }),
    type: Id.regex(/^[a-z][a-z0-9-]*$/),
    label: z.string().min(1),
    baseUrl: ProviderBaseUrl.optional(),
    region: Id.optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
    endpoints: z.record(EndpointId, ProviderEndpointPath).optional(),
    imageModels: z.array(ModelConfig),
    videoModels: z.array(ModelConfig),
    audioModels: z.array(ModelConfig).default([]),
  }).transform((entry, ctx) => {
    const { baseUrl, ...fields } = entry
    if (baseUrl !== undefined) return { ...fields, baseUrl }
    if (entry.type === 'volcengine-ark') return { ...fields, baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' }
    ctx.addIssue({ code: 'custom', path: ['baseUrl'], message: 'Generation services require an explicit endpoint' })
    return z.NEVER
  })),
  defaults: ProviderDefaults,
  limits: GenerationLimits.default({ maxConcurrent: 3, dailyImage: 50, dailyVideo: 10, dailyAudio: 20 }),
}).superRefine((config, ctx) => {
  const providerIds = new Set<string>()
  for (const [index, provider] of config.providers.entries()) {
    if (providerIds.has(provider.id)) {
      ctx.addIssue({ code: 'custom', path: ['providers', index, 'id'], message: 'Provider IDs must be unique' })
    }
    providerIds.add(provider.id)
    const modelIds = new Set<string>()
    for (const key of ['imageModels', 'videoModels', 'audioModels'] as const) {
      for (const [modelIndex, model] of provider[key].entries()) {
        if (modelIds.has(model.id)) {
          ctx.addIssue({ code: 'custom', path: ['providers', index, key, modelIndex, 'id'], message: 'Model IDs within a provider must be unique' })
        }
        modelIds.add(model.id)
      }
    }
  }
  for (const kind of MediaKind.options) {
    const selected = config.defaults[kind]
    if (!selected) continue
    const builtin = !isSceneInputModel(selected.provider, selected.model) && BUILTIN_MODELS[kind].some(model => model.provider === selected.provider && model.model === selected.model)
    const models = config.providers.find(provider => provider.id === selected.provider)?.[`${kind}Models`]
    if (!builtin && !models?.some(model => model.id === selected.model)) {
      ctx.addIssue({ code: 'custom', path: ['defaults', kind], message: 'Default models must belong to the specified provider and support the corresponding media kind' })
    }
  }
})
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>

const TimedReferenceInputs = z.strictObject({
  max: z.int().positive(),
  minMs: z.int().positive(),
  maxMs: z.int().positive(),
  totalMs: z.int().positive(),
}).superRefine((limits, ctx) => {
  if (limits.minMs > limits.maxMs) ctx.addIssue({ code: 'custom', path: ['minMs'], message: 'Minimum reference duration cannot exceed maximum duration' })
  if (limits.maxMs > limits.totalMs) ctx.addIssue({ code: 'custom', path: ['maxMs'], message: 'Maximum reference duration cannot exceed total duration' })
})
export const ReferenceInputs = z.strictObject({
  image: z.int().nonnegative(),
  video: TimedReferenceInputs.safeExtend({ requiresHosting: z.boolean().optional() }).optional(),
  audio: TimedReferenceInputs.optional(),
  total: z.int().positive().optional(),
})
export type ReferenceInputs = z.infer<typeof ReferenceInputs>

const LocalizedText = z.strictObject({ zh: z.string(), en: z.string() })

// 0045: links to a vendor's official pages for a model. Links only: vendor text is never copied, and Agents fetch the current page.
export const ModelDocKind = z.enum(['prompt_guide', 'api_reference'])
export type ModelDocKind = z.infer<typeof ModelDocKind>
export const ModelDocLink = z.strictObject({
  kind: ModelDocKind,
  url: z.url({ protocol: /^https$/, hostname: z.regexes.domain }),
})
export type ModelDocLink = z.infer<typeof ModelDocLink>
const ModelDocs = z.array(ModelDocLink).max(6)
const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD date')
// A vendor fact about a quick-pick model: an announced retirement or a region that serves it. Settings and the canvas prompt
// show it and may offer author-confirmed replacements; it never hides the model, blocks a request or rewrites a saved
// configuration, so a deprecated ID stays selectable and editable.
export const ModelNotice = z.strictObject({
  kind: z.enum(['deprecated', 'region']),
  text: z.strictObject({ zh: z.string().trim().min(1), en: z.string().trim().min(1) }),
  retiresOn: IsoDate.optional(),
  replacements: z.array(z.string().trim().min(1)).min(1).max(4).optional(),
}).superRefine((notice, ctx) => {
  if (notice.kind !== 'deprecated') {
    if (notice.retiresOn !== undefined) ctx.addIssue({ code: 'custom', path: ['retiresOn'], message: 'retiresOn is only valid for deprecated notices' })
    if (notice.replacements !== undefined) ctx.addIssue({ code: 'custom', path: ['replacements'], message: 'replacements is only valid for deprecated notices' })
  }
})
export type ModelNotice = z.infer<typeof ModelNotice>

export const ProviderTypeDescriptor = z.strictObject({
  type: Id.regex(/^[a-z][a-z0-9-]*$/),
  label: LocalizedText,
  settingsSchema: z.record(z.string(), z.unknown()).optional(),
  settingsFields: z.record(z.string(), z.strictObject({ label: LocalizedText, description: LocalizedText.optional() })).optional(),
  needsKey: z.boolean(),
  kinds: z.array(MediaKind),
  regions: z.array(z.strictObject({ id: Id, label: LocalizedText, baseUrl: ProviderBaseUrl })),
  allowCustomBaseUrl: z.boolean(),
  endpoints: z.array(z.strictObject({ id: EndpointId, label: LocalizedText, path: ProviderEndpointPath, requiredFor: z.array(MediaKind).optional() })).optional(),
  knownModels: z.array(z.strictObject({ id: z.string().min(1), kind: MediaKind, label: z.string().min(1), docs: ModelDocs.optional(), notice: ModelNotice.optional() })),
  // 0045: pages for a media kind that cover models outside knownModels, such as custom endpoint IDs
  modelDocs: z.partialRecord(MediaKind, ModelDocs).optional(),
  help:z.strictObject({ consoleUrl: z.url(), key: LocalizedText, model: LocalizedText.optional() }),
  availability: LocalizedText.optional(),
  verified: z.boolean(),
})

const ProviderCatalog = z.strictObject({
  providerTypes: z.array(ProviderTypeDescriptor),
  providers: z.array(z.strictObject({
    id: Id,
    type: Id,
    label: z.string().min(1),
    baseUrl: ProviderBaseUrl.optional(),
    region: Id.optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
    endpoints: z.record(EndpointId, ProviderEndpointPath).optional(),
    needsKey: z.boolean(),
    canTestConnection: z.boolean().optional(),
    available: z.boolean(),
    unavailableReason: z.string().optional(),
    hasKey: z.boolean(),
    models: z.array(z.strictObject({
      id: z.string().min(1),
      label: z.string().min(1),
      kind: MediaKind,
      // JSON Schema preserves parameter default, enum and description without exposing keys.
      paramsSchema: z.record(z.string(), z.unknown()),
      // 0021: supported generation operations; absent means ['generate']; read with modelOperations()
      operations: z.array(GenerationOperation).optional(),
      operationSpecs: z.partialRecord(GenerationOperation, z.strictObject({
        paramsSchema: z.record(z.string(), z.unknown()),
        prompt: z.enum(['none', 'optional', 'required']),
      })).optional(),
      // 0023: frame inputs a video model accepts; absent means none (prompt-only video)
      frameModes: z.array(FrameMode).optional(),
      referenceInputs: ReferenceInputs.optional(),
      // 0045: the known model's pages, else the service type's pages for this media kind; absent when neither exists
      docs: ModelDocs.optional(),
    }).superRefine((model, ctx) => {
      for (const operation of Object.keys(model.operationSpecs ?? {}) as GenerationOperation[]) {
        if (operation === 'generate' || !model.operations?.includes(operation)) {
          ctx.addIssue({ code: 'custom', path: ['operationSpecs', operation], message: 'Operation specs require a declared non-generate operation' })
        }
      }
    })),
  })),
  defaults: ProviderDefaults,
  videoReferences: z.enum(['ready', 'hosting_required']),
  unavailableDefaults: z.array(MediaKind).optional(),
  limits: GenerationLimits.default({ maxConcurrent: 3, dailyImage: 50, dailyVideo: 10, dailyAudio: 20 }),
  // 0022: whether Agents run in an isolated sandbox; for none (Windows), the UI warns before key entry. Defaults to sandbox.
  agentIsolation: z.enum(['sandbox', 'none']).optional(),
})

const KeyStatus = z.strictObject({ providerId: Id, hasKey: z.boolean() })

// Notices arrived after strict decoders of this catalog shipped, so they are opt-in: a response without the flag keeps the
// earlier shape and an older strict decoder still parses it. Structured retirement dates and replacements are gated by a
// second opt-in flag so strict decoders built for basic { kind, text } notices keep parsing includeNotices: true replies.
const includeNotices = z.boolean().optional().describe('Include known-model deprecation and region notices; omitted by default')
const includeNoticeGuidance = z.boolean().optional().describe('Include structured retirement dates and replacement model IDs on deprecated notices; requires includeNotices')
export const providers = {
  list: { params: z.strictObject({ includeNotices, includeNoticeGuidance }), result: ProviderCatalog },
  update: { params: z.strictObject({ config: ProviderConfigSchema, includeNotices, includeNoticeGuidance }), result: ProviderCatalog },
  setKey: {
    params: z.strictObject({ providerId: Id, apiKey: z.string().trim().min(1), expected: ExpectedProvider.optional() }),
    result: KeyStatus,
  },
  clearKey: { params: z.strictObject({ providerId: Id, expected: ExpectedProvider.optional() }), result: KeyStatus },
  test: { params: z.strictObject({ providerId: Id }), result: z.strictObject({ ok: z.literal(true) }) },
} as const

const HostingStatus = z.strictObject({ config: HostingConfigSchema.nullable(), hasSecret: z.boolean() })
const HostingSecretStatus = z.strictObject({ hasSecret: z.boolean() })

export const HostingErrorReason = z.enum(['hosting.not_configured', 'hosting.upload_failed', 'hosting.store_failed', 'hosting.test_failed'])
export type HostingErrorReason = z.infer<typeof HostingErrorReason>

export const hosting = {
  get: { params: z.strictObject({}), result: HostingStatus },
  update: { params: z.strictObject({ config: HostingConfigSchema.nullable() }), result: HostingStatus },
  setSecret: { params: z.strictObject({ secret: z.string().trim().min(1) }), result: HostingSecretStatus },
  clearSecret: { params: z.strictObject({}), result: HostingSecretStatus },
  test: {
    params: z.strictObject({}),
    result: z.discriminatedUnion('ok', [
      z.strictObject({ ok: z.literal(true) }),
      z.strictObject({
        ok: z.literal(false),
        step: z.enum(['upload', 'read', 'delete', 'config']),
        reason: z.enum(['hosting.not_configured', 'hosting.test_failed']),
      }),
    ]),
  },
} as const
