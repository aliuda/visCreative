import { z } from 'zod'

/** Empty by default. Keep this parser shared by the desktop, daemon and host. Never echo rejected input. */
export function parseCloudApiBase(input: string | undefined): { base?: string; warning?: 'cloud.invalid_base' } {
  if (!input) return {}
  const invalid = { warning: 'cloud.invalid_base' } as const
  if (/[\s\\\x00-\x1f\x7f?#@]/.test(input) || /%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(input)) return invalid
  try {
    const url = new URL(input)
    const authority = input.match(/^https?:\/\/([^/]+)/i)?.[1]
    if (!authority || !url.hostname || url.username || url.password || url.search || url.hash) return invalid
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?$/i.test(authority))) return invalid
    return { base: url.href.replace(/\/+$/, '') }
  } catch { return invalid }
}

/** Validate the entire browser destination before passing it to an external URL handler. */
export function parseVerificationUri(input: string, apiBase?: string): string | undefined {
  if (!input || input.length > 2048 || /[\s\\\x00-\x1f\x7f]/.test(input) || /%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(input)) return undefined
  try {
    const url = new URL(input)
    const authority = input.match(/^https?:\/\/([^/?#]+)/i)?.[1]
    if (!authority || !url.hostname || authority.includes('@') || url.username || url.password) return undefined
    const secureBase = apiBase !== undefined && new URL(apiBase).protocol === 'https:'
    if (url.protocol !== 'https:' && (secureBase || url.protocol !== 'http:' || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?$/i.test(authority))) return undefined
    return url.href.length > 2048 ? undefined : url.href
  } catch { return undefined }
}

/**
 * The cloud canvas socket meets the same bar as the API base: wss, or plain ws only on an exact loopback authority, with
 * no credentials, query, fragment, whitespace, backslash or (encoded) control character, and the /v1/canvas/ws path.
 */
export function parseCloudCanvasWebSocketUrl(input: string): string | undefined {
  if (!input || input.length > 4096 || /[\s\\\x00-\x1f\x7f?#@]/.test(input) || /%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(input)) return undefined
  try {
    const url = new URL(input)
    const authority = input.match(/^wss?:\/\/([^/]+)/i)?.[1]
    if (!authority || !url.hostname || url.username || url.password || url.search || url.hash) return undefined
    if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?$/i.test(authority))) return undefined
    if (!url.pathname.endsWith('/v1/canvas/ws')) return undefined
    return url.href
  } catch { return undefined }
}

export const CloudKey = z.string().min(1).max(128).refine(value => value !== '.' && value !== '..' && !/[/\\\x00-\x1f\x7f]/.test(value), 'Invalid cloud identifier')
const Key = CloudKey
const Label = z.string().min(1).max(200)
const Empty = z.strictObject({})
export const CloudUser = z.strictObject({ id: Key, name: Label })
export type CloudUser = z.infer<typeof CloudUser>
export const CloudStatus = z.strictObject({
  configured: z.boolean(),
  signedIn: z.boolean(),
  user: CloudUser.optional(),
  warning: z.enum(['cloud.invalid_base', 'cloud.credentials_unavailable']).optional(),
})
export type CloudStatus = z.infer<typeof CloudStatus>
export const CloudSignIn = z.strictObject({
  userCode: z.string().min(1).max(128),
  verificationUri: z.string().transform((value, context) => {
    const uri = parseVerificationUri(value)
    if (uri) return uri
    context.addIssue({ code: 'custom', message: 'Invalid verification URI' })
    return z.NEVER
  }),
  expiresAt: z.int().nonnegative(),
  intervalMs: z.int().positive(),
})
export type CloudSignIn = z.infer<typeof CloudSignIn>
export const CloudPoll = z.strictObject({
  status: z.enum(['pending', 'slow_down', 'approved', 'denied', 'expired', 'cancelled']),
  intervalMs: z.int().positive().optional(),
})
export type CloudPoll = z.infer<typeof CloudPoll>
export const CloudProject = z.strictObject({
  id: Key, name: Label, teamId: Key, teamName: Label, role: Label,
})
export type CloudProject = z.infer<typeof CloudProject>
export const CloudCanvasTicket = z.strictObject({
  ticket: z.string().min(1).max(4096),
  webSocketUrl: z.string().transform((value, context) => {
    const url = parseCloudCanvasWebSocketUrl(value)
    if (url) return url
    context.addIssue({ code: 'custom', message: 'Invalid canvas WebSocket URL' })
    return z.NEVER
  }),
  expiresAt: z.int().nonnegative(),
})
export type CloudCanvasTicket = z.infer<typeof CloudCanvasTicket>

export const TeamInboxItem = z.strictObject({
  id: Key, projectId: Key.optional(), projectName: Label.optional(), teamName: Label.optional(),
  kind: z.enum(['team.invitation', 'team.join_request', 'review.requested', 'review.answered', 'review.completed', 'comment.mention', 'comment.reply', 'team.role_changed']),
  title: z.string().min(1).max(1000).optional(),
  createdAt: z.int().nonnegative(),
  read: z.boolean(), done: z.boolean(),
})
export type TeamInboxItem = z.infer<typeof TeamInboxItem>
export const TeamInboxView = z.strictObject({
  items: z.array(TeamInboxItem).max(1000),
  unreadCount: z.int().nonnegative(),
  mutedProjectIds: z.array(Key).max(1000),
})
export type TeamInboxView = z.infer<typeof TeamInboxView>
export const TeamInboxChanged = z.strictObject({})
export const CloudChanged = z.strictObject({})

export const cloud = {
  status: { params: Empty, result: CloudStatus },
  signInStart: { params: Empty, result: CloudSignIn },
  signInPoll: { params: Empty, result: CloudPoll },
  signInCancel: { params: Empty, result: Empty },
  signOut: { params: Empty, result: Empty },
  listProjects: { params: Empty, result: z.strictObject({ projects: z.array(CloudProject).max(10000) }) },
  canvasTicket: { params: z.strictObject({ projectId: Key }), result: CloudCanvasTicket },
} as const
export const teamInbox = {
  list: { params: z.strictObject({ filter: z.enum(['open', 'done', 'all']).optional() }), result: TeamInboxView },
  markRead: { params: z.strictObject({ id: Key }), result: Empty },
  setDone: { params: z.strictObject({ id: Key, done: z.boolean() }), result: Empty },
  markAllRead: { params: Empty, result: Empty },
  setProjectMuted: { params: z.strictObject({ projectId: Key, muted: z.boolean() }), result: Empty },
} as const

export const CLOUD_METHOD_NAMES = [
  'cloud.status', 'cloud.signInStart', 'cloud.signInPoll', 'cloud.signInCancel', 'cloud.signOut',
  'cloud.listProjects', 'cloud.canvasTicket',
  'teamInbox.list', 'teamInbox.markRead', 'teamInbox.setDone', 'teamInbox.markAllRead', 'teamInbox.setProjectMuted',
] as const
export type CloudMethodName = (typeof CLOUD_METHOD_NAMES)[number]
export function isCloudMethod(name: string): name is CloudMethodName {
  return (CLOUD_METHOD_NAMES as readonly string[]).includes(name)
}
