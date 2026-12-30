import { z } from 'zod'
import { ActivityCounts } from './runtime'

// The in-app updater (RFC 0065). The feed is read by installed apps for years: change it only by adding optional fields.

/** Longest version the updater reads; a longer one is refused rather than compared. */
export const UPDATE_VERSION_MAX = 64
/** Largest package the updater downloads. */
export const UPDATE_MAX_BYTES = 1024 ** 3

const STRICT_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?$/

/** SemVer 2.0.0 without build metadata, a `v` prefix or leading zeros. */
export function isStrictSemver(value: string): boolean {
  return value.length <= UPDATE_VERSION_MAX && STRICT_SEMVER.test(value)
}

// Numbers can be longer than a double holds, so they are compared as digits: length first, then text.
const compareDigits = (a: string, b: string) => a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0

/** Negative when a is older than b. Throws for anything isStrictSemver refuses. */
export function compareSemver(a: string, b: string): number {
  const parse = (value: string) => {
    const match = isStrictSemver(value) ? STRICT_SEMVER.exec(value) : null
    if (!match) throw new Error('Not a strict version')
    return { core: match.slice(1, 4) as string[], pre: match[4]?.split('.') ?? [] }
  }
  const x = parse(a)
  const y = parse(b)
  for (let i = 0; i < 3; i++) {
    const order = compareDigits(x.core[i]!, y.core[i]!)
    if (order) return order
  }
  // A release is newer than its own previews
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const left = x.pre[i]
    const right = y.pre[i]
    if (left === undefined || right === undefined) return left === undefined ? -1 : 1
    const leftNumber = /^\d+$/.test(left)
    const rightNumber = /^\d+$/.test(right)
    if (leftNumber !== rightNumber) return leftNumber ? -1 : 1
    const order = leftNumber ? compareDigits(left, right) : left < right ? -1 : left > right ? 1 : 0
    if (order) return order
  }
  return 0
}

export const UpdateVersion = z.string().max(UPDATE_VERSION_MAX).refine(isStrictSemver, 'Expected a version without build metadata')
export const Bilingual = z.object({ zh: z.string().min(1).max(280), en: z.string().min(1).max(280) })
export type Bilingual = z.infer<typeof Bilingual>

const artifact = <F extends string>(format: F) => z.object({
  format: z.literal(format),
  url: z.url().max(500),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  size: z.int().positive().max(UPDATE_MAX_BYTES),
})
export const UpdatePlatform = z.enum(['darwin-arm64', 'win32-x64'])
export type UpdatePlatform = z.infer<typeof UpdatePlatform>

/** `/update-manifest.json` on the website: the newest release, retracted or not. Fields this build does not know are dropped. */
export const UpdateManifest = z.object({
  schemaVersion: z.literal(1),
  version: UpdateVersion,
  tag: z.string(),
  channel: z.enum(['preview', 'release']),
  publishedAt: z.iso.datetime(),
  retracted: z.boolean(),
  reason: Bilingual.optional(),
  artifacts: z.object({ 'darwin-arm64': artifact('dmg').optional(), 'win32-x64': artifact('nsis').optional() }),
  notes: Bilingual.optional(),
}).refine(manifest => manifest.tag === `v${manifest.version}`, 'The tag must name the version')
  .refine(manifest => (manifest.channel === 'preview') === manifest.version.includes('-'), 'The channel must match the version')
  .refine(manifest => !manifest.retracted || manifest.reason !== undefined, 'A retraction needs its reason')
export type UpdateManifest = z.infer<typeof UpdateManifest>
export type UpdateArtifact = NonNullable<UpdateManifest['artifacts'][UpdatePlatform]>

/** How many withdrawn versions one app remembers */
export const UPDATE_RETRACTED_MAX = 50
/** What the updater keeps between runs, in its own file. A field that cannot be read falls back alone. */
export const UpdateStore = z.object({
  autoCheck: z.boolean().catch(true),
  lastCheckedAt: z.int().positive().optional().catch(undefined),
  /** Kept together: a 304 is only worth something with the manifest it stands for */
  feed: z.object({ etag: z.string().max(200), manifest: UpdateManifest }).optional().catch(undefined),
  dismissed: UpdateVersion.optional().catch(undefined),
  /** Never offered again, whatever a later feed says */
  retracted: z.array(UpdateVersion).max(UPDATE_RETRACTED_MAX).catch([]),
  currentRetracted: z.object({ version: UpdateVersion, reason: Bilingual }).optional().catch(undefined),
})
export type UpdateStore = z.infer<typeof UpdateStore>

/** How an install leaves the app. The author sees it before choosing. */
export const InstallMode = z.enum(['open_dmg', 'run_installer'])
export type InstallMode = z.infer<typeof InstallMode>

export const UpdateErrorCode = z.enum([
  'offline', 'manifest_invalid', 'redirect_blocked', 'size_mismatch', 'checksum_mismatch', 'checksums_unavailable', 'disk_error',
  'service_stuck', 'service_unconfirmed', 'timed_out', 'install_failed',
])
export type UpdateErrorCode = z.infer<typeof UpdateErrorCode>

/** What stands in the way of an install. Nothing here is ever stopped or discarded for the author. */
export type UpdateBlock =
  | { kind: 'work'; counts: ActivityCounts }
  | { kind: 'transfers'; count: number }
  | { kind: 'unsaved' | 'other_client' | 'other_copy' | 'service_outdated' | 'install_unclear' }

export type UpdatePhase =
  | { kind: 'idle'; result: 'never' | 'current' | 'stale' }
  | { kind: 'checking' }
  | { kind: 'available' }
  | { kind: 'downloading'; received: number; total: number }
  | { kind: 'verifying' }
  | { kind: 'ready_to_install'; blockedBy?: UpdateBlock }
  | { kind: 'installing'; stage: 'preparing' | 'closing' | 'stopping' }
  | { kind: 'error'; code: UpdateErrorCode; retry: 'check' | 'download' | 'install' }

export type UpdateState = {
  currentVersion: string
  /** The background service in use, which outlives the app and can be another version */
  serviceVersion?: string
  phase: UpdatePhase
  /** Without a mode this build installs nothing itself, and the release page is the way to the new version */
  offer?: { version: string; size: number; publishedAt: string; notes?: Bilingual; mode: InstallMode | null }
  /** The running version was withdrawn */
  currentRetracted?: { reason: Bilingual }
  autoCheck: boolean
  lastCheckedAt?: number
  /** An install was called off, but the installer may still open after the app quits. Stays until that is settled or acknowledged. */
  notCalledOff?: true
  /** The author hid the header item for this version */
  dismissed: boolean
}

/** All the page can ask for. It never supplies a URL, a path, a version or a hash. */
export const UpdateAction = z.discriminatedUnion('type', [
  z.strictObject({ type: z.enum(['check', 'download', 'cancel', 'install', 'retry', 'dismiss', 'release_page', 'acknowledge']) }),
  z.strictObject({ type: z.literal('setAutoCheck'), enabled: z.boolean() }),
])
export type UpdateAction = z.infer<typeof UpdateAction>
/** The page's answer to "save everything and stop accepting input". */
export const UpdateReadiness = z.enum(['ready', 'unsaved'])
export type UpdateReadiness = z.infer<typeof UpdateReadiness>
