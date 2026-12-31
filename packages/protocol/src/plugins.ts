import { z } from 'zod'
import { RequestId, Revision } from './common'

// RFC 0067. This version can describe host-rendered data only, even after a future API supports code.
export const PLUGIN_MAX_BYTES = 64 * 1024
export const PluginId = z.string().max(96)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?){1,3}$/)
  .refine(id => !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./.test(id))
export type PluginId = z.infer<typeof PluginId>
export const LocalPluginId = PluginId.refine(id => !id.startsWith('vis.'))
export const PluginSource = z.enum(['bundled', 'local'])
export type PluginSource = z.infer<typeof PluginSource>
export const PluginDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/)
export type PluginDigest = z.infer<typeof PluginDigest>
export const PluginCapability = z.enum(['theme', 'metrics.outputSpeed'])
export type PluginCapability = z.infer<typeof PluginCapability>
const unique = (values: unknown[]) => new Set(values).size === values.length
const capabilities = z.array(PluginCapability).max(2).refine(unique)
const contributionId = z.string().regex(/^[a-z0-9-]{1,32}$/)
const version = z.string().max(64).regex(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/)
function localized(max: number) {
  const text = z.string().min(1).max(max).regex(/^[^\p{Cc}\p{Bidi_Control}]+$/u).refine(value => value.trim().length > 0)
  return z.strictObject({ en: text, 'zh-CN': text.optional() })
}
const contribution = { id: contributionId, name: localized(60) }

export const PluginColorKey = z.enum([
  'surface-canvas', 'surface-chrome', 'surface-card', 'surface-hud', 'surface-modal',
  'text', 'text-dim', 'text-faint', 'accent', 'accent-hover', 'accent-text', 'on-accent',
  'ok', 'warn', 'danger', 'edge', 'input-edge', 'border-strong',
])
export const PluginTheme = z.strictObject({
  ...contribution, base: z.literal('dark'),
  colors: z.partialRecord(PluginColorKey, z.string().regex(/^#[a-fA-F0-9]{6}$/)),
})
export type PluginTheme = z.infer<typeof PluginTheme>

export const PluginSurface = z.enum(['chat.statusChip', 'canvas.hudChip', 'sidebar.panel'])
export type PluginSurface = z.infer<typeof PluginSurface>
export const PLUGIN_SURFACES = {
  'chat.statusChip': { capacity: 1, popover: 'chat.popover' },
  'canvas.hudChip': { capacity: 1, popover: 'overlay.popover' },
  'sidebar.panel': { capacity: 4 },
} as const
const metric = z.enum(['speed.live', 'speed.average', 'latency.firstOutput', 'usage.outputTokens', 'time.active'])
const chip = z.strictObject({ live: metric, idle: metric })
const rows = z.strictObject({ rows: z.array(metric).min(1).max(6).refine(unique) })
const surfaces = z.strictObject({
  'chat.statusChip': chip.optional(),
  'chat.popover': rows.optional(),
  'canvas.hudChip': chip.optional(),
  'overlay.popover': rows.optional(),
  'sidebar.panel': rows.optional(),
}).refine(value => PluginSurface.options.some(surface => value[surface])
  && (!value['chat.popover'] || !!value['chat.statusChip'])
  && (!value['overlay.popover'] || !!value['canvas.hudChip']))
export const PluginView = z.strictObject({ ...contribution, surfaces })
export type PluginView = z.infer<typeof PluginView>

const settingKey = z.string().regex(/^[a-z0-9-]{1,48}$/)
const optionValue = z.string().min(1).max(64).regex(/^[^\p{Cc}\p{Bidi_Control}]+$/u)
const settingValue = z.union([z.boolean(), optionValue])
const setting = { key: settingKey, label: localized(60), description: localized(240).optional() }
export const PluginSetting = z.discriminatedUnion('type', [
  z.strictObject({ ...setting, type: z.literal('boolean'), default: z.boolean() }),
  z.strictObject({
    ...setting, type: z.literal('select'), default: optionValue,
    options: z.array(z.strictObject({ value: optionValue, label: localized(60) })).min(1).max(16),
  }),
]).refine(field => field.type === 'boolean' || (unique(field.options.map(option => option.value))
  && field.options.some(option => option.value === field.default)))
export type PluginSetting = z.infer<typeof PluginSetting>

export const PluginManifest = z.strictObject({
  apiVersion: z.literal('vis.plugin/1'),
  id: PluginId,
  version,
  name: localized(60),
  description: localized(240).optional(),
  capabilities,
  settings: z.array(PluginSetting).max(16).refine(fields => unique(fields.map(field => field.key))).optional(),
  contributes: z.strictObject({
    themes: z.array(PluginTheme).max(8).optional(),
    views: z.array(PluginView).max(4).optional(),
  }),
}).refine(({ capabilities, contributes: { themes = [], views = [] } }) => {
  const entries = [...themes, ...views]
  return entries.length > 0 && unique(entries.map(entry => entry.id))
    && capabilities.includes('theme') === (themes.length > 0)
    && capabilities.includes('metrics.outputSpeed') === (views.length > 0)
})
export type PluginManifest = z.infer<typeof PluginManifest>
export const PluginProblem = z.strictObject({
  code: z.enum(['invalid_json', 'duplicate_key', 'too_deep', 'too_large', 'invalid_manifest', 'invalid_id',
    'invalid_version', 'reserved_surface', 'unsafe_file', 'unsafe_root', 'overflow', 'changed', 'missing', 'recovery']),
  path: z.string().max(240).optional(),
})
export type PluginProblem = z.infer<typeof PluginProblem>

// JSON.parse discards earlier keys. Inspect complete string tokens (including escapes) before parsing the document.
// Only the JSON parser validates grammar. Each container has its own key set, including inside arrays.
function inspectJson(text: string): PluginProblem['code'] | undefined {
  const containers: Set<string>[] = []
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}[\]]|"/g)) {
    if (token === '"') return 'invalid_json'
    if (token === '{' || token === '[') {
      if (containers.push(new Set()) > 8) return 'too_deep'
    } else if (token === '}' || token === ']') containers.pop()
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1)) as string
      if (key === '__proto__') return 'invalid_manifest'
      const keys = containers.at(-1)
      if (keys?.has(key)) return 'duplicate_key'
      keys?.add(key)
    }
  }
}

// Never echo an unknown key, user text, filename or a schema library's message into Settings.
const fields = new Set([
  'apiVersion', 'id', 'version', 'name', 'description', 'en', 'zh-CN', 'capabilities', 'contributes',
  'settings', 'key', 'type', 'label', 'default', 'options', 'value',
  'themes', 'views', 'base', 'colors', 'surfaces', 'live', 'idle', 'rows', ...PluginColorKey.options, ...Object.keys(surfaces.shape),
])
function fieldPath(path: PropertyKey[]) {
  return path.map(field => typeof field === 'number' ? `[${field}]`
    : typeof field === 'string' && fields.has(field) ? `.${field}` : '').join('').slice(1)
}

type ParsedPlugin = { manifest: PluginManifest, problems: [] } | { manifest?: undefined, problems: PluginProblem[] }
export function parsePluginManifest(bytes: Uint8Array, source: PluginSource, folder?: string): ParsedPlugin {
  if (bytes.length > PLUGIN_MAX_BYTES) return { problems: [{ code: 'too_large' }] }
  let value: unknown
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const code = inspectJson(text)
    if (code) return { problems: [{ code }] }
    value = JSON.parse(text)
  } catch {
    return { problems: [{ code: 'invalid_json' }] }
  }
  const result = PluginManifest.safeParse(value)
  if (!result.success) {
    const problems = result.error.issues.slice(0, 8).map((issue): PluginProblem => {
      const path = fieldPath(issue.path)
      if (issue.code === 'unrecognized_keys' && issue.keys.includes('overlay.modal') && issue.path.at(-1) === 'surfaces') {
        return { code: 'reserved_surface', path }
      }
      if (path === 'apiVersion') return { code: 'invalid_version', path }
      if (path === 'id') return { code: 'invalid_id', path }
      return { code: 'invalid_manifest', ...(path && { path }) }
    })
    return { problems }
  }
  const { id } = result.data
  if ((folder !== undefined && folder !== id) || (source === 'local' && !LocalPluginId.safeParse(id).success)) {
    return { problems: [{ code: 'invalid_id', path: 'id' }] }
  }
  return { manifest: result.data, problems: [] }
}

export const PluginGrant = z.strictObject({
  source: PluginSource, digest: PluginDigest, capabilities,
  contributions: z.array(z.string().regex(/^(?:theme|view):[a-z0-9-]{1,32}$/)).min(1).max(12).refine(unique),
})
export type PluginGrant = z.infer<typeof PluginGrant>
const view = z.strictObject({ plugin: PluginId, view: contributionId })
const theme = z.strictObject({ plugin: PluginId, theme: contributionId })
const placements = (surface: PluginSurface) => z.array(view).max(PLUGIN_SURFACES[surface].capacity)
  .refine(entries => unique(entries.map(entry => entry.plugin + '/' + entry.view)))
export const PluginPlacement = z.strictObject({
  theme: theme.nullable(),
  surfaces: z.strictObject({
    'chat.statusChip': placements('chat.statusChip'),
    'canvas.hudChip': placements('canvas.hudChip'),
    'sidebar.panel': placements('sidebar.panel'),
  }),
})
export type PluginPlacement = z.infer<typeof PluginPlacement>
const config = z.record(PluginId, z.record(settingKey, settingValue).refine(values => Object.keys(values).length <= 16))
const state = { revision: Revision, grants: z.record(PluginId, PluginGrant), placement: PluginPlacement, config }
export const PluginState = z.strictObject({
  schema: z.literal(1), ...state, config: config.default({}),
  pending: z.strictObject({
    id: LocalPluginId, oldDigest: PluginDigest.nullable(), newDigest: PluginDigest.nullable(),
    recovery: z.uuid(), requestId: RequestId, fingerprint: z.string(),
  }).nullable(),
})
export type PluginState = z.infer<typeof PluginState>
export const PluginCatalog = z.strictObject({
  ...state,
  plugins: z.array(z.strictObject({ manifest: PluginManifest, source: PluginSource, digest: PluginDigest, granted: z.boolean() })),
  problems: z.array(z.strictObject({ id: PluginId.optional(), digest: PluginDigest.optional(), problems: z.array(PluginProblem).max(8) })).max(64),
})
export type PluginCatalog = z.infer<typeof PluginCatalog>
export const PluginPreview = z.strictObject({
  handle: z.uuid(), manifest: PluginManifest, digest: PluginDigest,
  installedDigest: PluginDigest.nullable(), installedVersion: version.nullable(), added: capabilities, removed: capabilities,
})
export type PluginPreview = z.infer<typeof PluginPreview>

const mutation = { requestId: RequestId, expectedRevision: Revision }
const changed = z.strictObject({ revision: Revision })
export const plugins = {
  list: { params: z.strictObject({}), result: PluginCatalog },
  rescan: { params: z.strictObject(mutation), result: changed },
  previewImport: { params: z.strictObject({ path: z.string().min(1).max(32768) }), result: PluginPreview },
  commitImport: {
    params: z.strictObject({ ...mutation, handle: z.uuid(), installedDigest: PluginDigest.nullable() }), result: changed,
  },
  remove: { params: z.strictObject({ ...mutation, id: LocalPluginId, digest: PluginDigest }), result: changed },
  setConfig: {
    params: z.strictObject({ ...mutation, plugin: PluginId, digest: PluginDigest, key: settingKey, value: settingValue }),
    result: changed,
  },
  setActive: {
    params: z.strictObject({
      ...mutation,
      change: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('theme'), target: theme.extend({ digest: PluginDigest }).nullable() }),
        view.extend({ kind: z.literal('view'), digest: PluginDigest, surface: PluginSurface, active: z.boolean() }),
        z.strictObject({ kind: z.literal('disable'), plugin: PluginId, digest: PluginDigest }),
        z.strictObject({ kind: z.literal('grant'), plugin: PluginId, digest: PluginDigest }),
      ]),
    }),
    result: changed,
  },
} as const
