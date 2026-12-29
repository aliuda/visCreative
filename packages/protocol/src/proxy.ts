import { z } from 'zod'
import { Id } from './common'
import { ExpectedProvider } from './providers'

/** RFC 0056: outbound HTTP(S) proxy settings for remote generation services and media hosting. UI-only; never in providers.list. */

export type ParsedProxyUrl = { origin: string; username: string; password: string }

/**
 * Accepts only an http:// or https:// origin, optionally with userinfo. Paths, queries and fragments are refused rather than
 * dropped, so a pasted URL never silently means something else. Credentials come back percent-decoded and never in `origin`.
 */
export function parseProxyUrl(value: string): ParsedProxyUrl | undefined {
  const text = value.trim()
  if (text.length > 2048 || !/^https?:\/\/[^/?#]/i.test(text) || /[?#\s\\]/.test(text)) return undefined
  let url: URL
  try { url = new URL(text) } catch { return undefined }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname || (url.pathname !== '' && url.pathname !== '/')) return undefined
  // `http://host//` normalizes to pathname '//' and is refused above; a lone trailing slash is the origin itself.
  const rest = text.slice(text.indexOf('//') + 2)
  const slash = rest.indexOf('/')
  if (slash !== -1 && slash !== rest.length - 1) return undefined
  try {
    return { origin: url.origin, username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) }
  } catch { return undefined }
}

const PROXY_URL_MESSAGE = 'Proxy addresses must be http:// or https:// origins without a path, query or fragment'

/** A normalized origin as stored and returned: scheme, host and port only. */
export const ProxyOrigin = z.string().max(2048).refine(value => {
  const parsed = parseProxyUrl(value)
  return parsed !== undefined && parsed.origin === value && !parsed.username && !parsed.password
}, { message: PROXY_URL_MESSAGE })

// `auth` only records that a credential was stored for the scope; the credential itself lives in the system store.
const CustomProxy = z.strictObject({ origin: ProxyOrigin, auth: z.boolean() })
const ServiceProxyRule = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('direct') }),
  CustomProxy.safeExtend({ mode: z.literal('custom') }),
])
export type ServiceProxyRule = z.infer<typeof ServiceProxyRule>

/** Complete `<dataDir>/proxy.json` contents: origins only, never userinfo. Services without a rule inherit. */
export const ProxyConfigSchema = z.strictObject({
  global: CustomProxy.nullable().default(null),
  hosting: ServiceProxyRule.optional(),
  providers: z.record(Id, ServiceProxyRule).default({}),
})
export type ProxyConfig = z.infer<typeof ProxyConfigSchema>

export const ProxyScope = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('global') }),
  z.strictObject({ kind: z.literal('provider'), providerId: Id }),
  z.strictObject({ kind: z.literal('hosting') }),
])
export type ProxyScope = z.infer<typeof ProxyScope>

/** inherit follows the global proxy, then the launcher environment; direct ignores both; custom uses its own origin. */
export const ProxyMode = z.enum(['inherit', 'direct', 'custom'])
export type ProxyMode = z.infer<typeof ProxyMode>

const ScopeStatus = z.strictObject({ mode: ProxyMode, origin: ProxyOrigin.optional(), hasSecret: z.boolean() })
export const ProxyStatus = z.strictObject({
  global: z.strictObject({ mode: z.enum(['inherit', 'custom']), origin: ProxyOrigin.optional(), hasSecret: z.boolean() }),
  hosting: ScopeStatus,
  /** Services without an entry inherit. */
  providers: z.record(Id, ScopeStatus),
})
export type ProxyStatus = z.infer<typeof ProxyStatus>

const Credential = z.string().max(1024).refine(value => !/[\r\n\0]/.test(value), { message: 'Proxy credentials cannot contain newlines or null characters' })
const ProxyCredentials = z.strictObject({ username: Credential.pipe(z.string().min(1)), password: Credential })

export const proxy = {
  get: { params: z.strictObject({}), result: ProxyStatus },
  update: {
    // Credentials arrive either as user:password@ in url or as `credentials`, never both. studiod moves them to the system
    // credential store bound to this origin and keeps only the origin; one call means no second request can pair them differently.
    params: z.strictObject({ scope: ProxyScope, mode: ProxyMode, url: z.string().max(2048).optional(), credentials: ProxyCredentials.optional(), expected: ExpectedProvider.optional() }).superRefine((value, ctx) => {
      if (value.scope.kind === 'global' && value.mode === 'direct') ctx.addIssue({ code: 'custom', path: ['mode'], message: 'The global proxy is either inherited from the environment or custom' })
      const parsed = value.url === undefined ? undefined : parseProxyUrl(value.url)
      if (value.mode === 'custom' ? !parsed : value.url !== undefined) ctx.addIssue({ code: 'custom', path: ['url'], message: PROXY_URL_MESSAGE })
      if (value.credentials && (value.mode !== 'custom' || parsed?.username || parsed?.password)) ctx.addIssue({ code: 'custom', path: ['credentials'], message: 'Proxy credentials need a custom address without user information' })
    }),
    result: ProxyStatus,
  },
  setSecret: {
    // `origin` is the address the credentials were entered for; a different saved address refuses them (proxy.origin_changed).
    params: z.strictObject({ scope: ProxyScope, origin: ProxyOrigin, username: Credential.pipe(z.string().min(1)), password: Credential }),
    result: ProxyStatus,
  },
  clearSecret: { params: z.strictObject({ scope: ProxyScope, expected: ExpectedProvider.optional() }), result: ProxyStatus },
} as const
