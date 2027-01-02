import { Id, People, RuntimeCapabilities, UserId, type CommentAnchor, type CommentChanged, type CommentThreadView, type PresenceChanged, type PresenceState } from '@vis/protocol'

// RFC 0053 client side: host identity, people colors, presence throttling, thread filters and @mentions.
// Everything here is inert until a host announces collaboration: true, so local projects never reach it.

/** A hosted project's role and flags (W4 §5.9): the effective variant of the handshake capabilities. */
export type EffectiveCapabilities = Pick<Extract<RuntimeCapabilities, { role: string }>, 'role' | 'write' | 'exportReady' | 'assetUpload'>

/**
 * Each key is present only when the notification carried it, so a partial update leaves the rest as it was.
 * effective is a hosted project's role and flags (W4 §5.9); a live downgrade may carry them without collaboration.
 */
export type HostInfo = { collaboration?: boolean; effective?: EffectiveCapabilities; people?: People; userId?: UserId; runtimeEpoch?: string }

/** The four effective flags of a parsed handshake or downgrade, or undefined for a collaboration-only advertisement. */
export function effectiveOf(capabilities: RuntimeCapabilities | undefined): EffectiveCapabilities | undefined {
  return capabilities && 'role' in capabilities && capabilities.role !== undefined
    ? { role: capabilities.role, write: capabilities.write!, exportReady: capabilities.exportReady!, assetUpload: capabilities.assetUpload! }
    : undefined
}

const HOST_KEYS = new Set(['capabilities', 'people', 'userId', 'runtimeEpoch'])

/**
 * Parses the browser-side `runtime.hostChanged` notification, which carries host metadata from the handshake
 * (collaboration identity and runtimeEpoch). Strict like z.strictObject: unknown keys or an invalid field reject
 * the whole payload.
 */
export function parseHostChanged(params: unknown): HostInfo | null {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return null
  const value = params as Record<string, unknown>
  if (Object.keys(value).some(key => !HOST_KEYS.has(key))) return null
  const capabilities = value.capabilities === undefined ? undefined : RuntimeCapabilities.safeParse(value.capabilities)
  const people = value.people === undefined ? undefined : People.safeParse(value.people)
  const userId = value.userId === undefined ? undefined : UserId.safeParse(value.userId)
  const runtimeEpoch = value.runtimeEpoch === undefined ? undefined : Id.safeParse(value.runtimeEpoch)
  if (capabilities?.success === false || people?.success === false || userId?.success === false || runtimeEpoch?.success === false) return null
  const effective = effectiveOf(capabilities?.data)
  return {
    ...(capabilities?.data?.collaboration !== undefined ? { collaboration: capabilities.data.collaboration } : {}),
    ...(effective ? { effective } : {}),
    ...(people?.data ? { people: people.data } : {}),
    ...(userId?.data ? { userId: userId.data } : {}),
    ...(runtimeEpoch?.data ? { runtimeEpoch: runtimeEpoch.data } : {}),
  }
}

// -- People and colors -------------------------------------------------

/** Own keys only: a user id such as "constructor" must not resolve to an Object.prototype member. */
export function personOf(people: People | undefined, userId: string): People[string] | undefined {
  return people && Object.hasOwn(people, userId) ? people[userId] : undefined
}

/** Eight theme tokens; app.css/theme.css define them so they read on dark and light canvases. */
export const PERSON_PALETTE = Array.from({ length: 8 }, (_, index) => `var(--vis-person-${index + 1})`)
/** The same tones as hex, for contrast checks and places without theme variables. */
export const PERSON_PALETTE_HEX = ['#ff8a65', '#ffb74d', '#81c784', '#4dd0e1', '#64b5f6', '#b39ddb', '#f48fb1', '#c5e1a5'] as const
export const FORMER_MEMBER_COLOR = 'var(--vis-person-former)'

// Host colors go straight into inline styles, so only plain hex values and our own tokens pass; anything else
// (url(), expressions, named colors with odd casing) falls back to the palette.
const SAFE_COLOR = /^(?:#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})|var\(--vis-person-[1-8]\))$/i
export function isSafeColor(color: string | undefined): color is string {
  return typeof color === 'string' && SAFE_COLOR.test(color.trim())
}

/** FNV-1a: stable across sessions and browsers, so a person keeps the same preferred color. */
export function paletteIndex(userId: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < userId.length; index++) {
    hash ^= userId.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0) % PERSON_PALETTE.length
}

/**
 * Colors for people active in this project, in join order: each takes its preferred palette slot or the next free
 * one, so two people present at once differ while there are at most eight. A valid host color always wins.
 */
export function assignColors(joinOrder: readonly string[], people: People | undefined): Map<string, string> {
  const colors = new Map<string, string>()
  const taken = new Set<number>()
  for (const userId of joinOrder) {
    if (colors.has(userId)) continue
    const hosted = personOf(people, userId)?.color
    if (isSafeColor(hosted)) { colors.set(userId, hosted.trim()); continue }
    const preferred = paletteIndex(userId)
    let slot = preferred
    for (let step = 0; step < PERSON_PALETTE.length; step++) {
      const candidate = (preferred + step) % PERSON_PALETTE.length
      if (!taken.has(candidate)) { slot = candidate; break }
    }
    taken.add(slot)
    colors.set(userId, PERSON_PALETTE[slot]!)
  }
  return colors
}

export type PersonInfo = { userId: string; name: string; color: string; avatar?: string; former: boolean }

/** A userId missing from people is a former member: never show the raw id. */
export function personInfo(userId: string, people: People | undefined, colors: ReadonlyMap<string, string>, formerLabel: string): PersonInfo {
  const person = personOf(people, userId)
  if (!person) return { userId, name: formerLabel, color: FORMER_MEMBER_COLOR, former: true }
  const hosted = isSafeColor(person.color) ? person.color.trim() : undefined
  return {
    userId, name: person.name, former: false,
    color: hosted ?? colors.get(userId) ?? PERSON_PALETTE[paletteIndex(userId)]!,
    // Avatars render as <img src>; only http(s) and data images, never javascript: or other schemes.
    ...(person.avatar && /^(?:https?:\/\/|data:image\/)/i.test(person.avatar) ? { avatar: person.avatar } : {}),
  }
}

/** One or two letters for an avatar without an image. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean)
  if (!words.length) return '?'
  const chars = [...words[0]!]
  if (words.length === 1) return chars.slice(0, /^[\x00-\x7f]+$/.test(words[0]!) ? 2 : 1).join('').toUpperCase()
  return `${chars[0]}${[...words.at(-1)!][0]}`.toUpperCase()
}

// -- Presence -----------------------------------------------------------

/** Schema limit; a larger selection still shows locally but only the first ids are shared. */
export const PRESENCE_SELECTION_MAX = 200
/** At most ten updates per second (RFC 0053 §4 leaves the rate to the client). */
export const PRESENCE_INTERVAL_MS = 100

export type PresenceSender = {
  update(patch: PresenceState): void
  /** Sends a pending update now, e.g. before leaving the project. */
  flush(): void
  /** Sends the merged state again even if nothing changed, e.g. to a host that lost it when we reconnected. */
  resend(patch?: PresenceState): void
  /** Forget the merged state (new project) without sending. */
  reset(): void
  dispose(): void
}

type Timers = { now(): number; setTimeout(callback: () => void, ms: number): unknown; clearTimeout(handle: unknown): void }
const realTimers: Timers = { now: () => Date.now(), setTimeout: (callback, ms) => setTimeout(callback, ms), clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>) }

/**
 * Merges presence patches and sends the whole state at most once per interval: the first change after a quiet
 * period goes out immediately, later ones collapse into one trailing send. Each send carries the full state, so a
 * host can replace what it stored and a lost update is repaired by the next one.
 */
export function createPresenceSender(send: (state: PresenceState) => void, intervalMs = PRESENCE_INTERVAL_MS, timers: Timers = realTimers): PresenceSender {
  let state: PresenceState = {}
  let dirty = false
  let lastSent = -Infinity
  let timer: unknown = null
  const fire = () => {
    timer = null
    if (!dirty) return
    dirty = false
    lastSent = timers.now()
    send({ ...state })
  }
  const merge = (patch: PresenceState): PresenceState => {
    const next: PresenceState = { ...state, ...patch }
    if (next.selection && next.selection.length > PRESENCE_SELECTION_MAX) next.selection = next.selection.slice(0, PRESENCE_SELECTION_MAX)
    return next
  }
  const schedule = () => {
    dirty = true
    if (timer !== null) return
    const wait = lastSent + intervalMs - timers.now()
    if (wait <= 0) fire()
    else timer = timers.setTimeout(fire, wait)
  }
  return {
    update(patch) {
      const next = merge(patch)
      if (JSON.stringify(next) === JSON.stringify(state)) return
      state = next
      schedule()
    },
    resend(patch = {}) {
      // Nothing shared yet means nothing to repeat; the canvas sends its first state on its own.
      if (!Object.keys(state).length) return
      state = merge(patch)
      schedule()
    },
    flush() {
      if (timer !== null) { timers.clearTimeout(timer); timer = null }
      fire()
    },
    reset() {
      if (timer !== null) { timers.clearTimeout(timer); timer = null }
      state = {}
      dirty = false
    },
    dispose() {
      if (timer !== null) timers.clearTimeout(timer)
      timer = null
      dirty = false
    },
  }
}

export type Presence = { states: ReadonlyMap<string, PresenceState>; joinOrder: readonly string[] }
export const emptyPresence = (): Presence => ({ states: new Map(), joinOrder: [] })

/** Applies presence.changed for the current project; null removes the person at once, and our own echo is ignored. */
export function applyPresence(presence: Presence, changed: PresenceChanged, spaceId: string | undefined, me: string | undefined): Presence {
  if (changed.spaceId !== spaceId || changed.userId === me) return presence
  const states = new Map(presence.states)
  if (changed.state === null) {
    if (!states.delete(changed.userId)) return presence
    return { states, joinOrder: presence.joinOrder.filter(id => id !== changed.userId) }
  }
  states.set(changed.userId, changed.state)
  return { states, joinOrder: presence.joinOrder.includes(changed.userId) ? presence.joinOrder : [...presence.joinOrder, changed.userId] }
}

// -- Comment threads ------------------------------------------------------

export type Threads = ReadonlyMap<string, CommentThreadView>

/** A thread is replaced only by an equal or newer revision, so a late list response cannot undo a live change. */
export function upsertThread(threads: Threads, thread: CommentThreadView): Threads {
  const current = threads.get(thread.threadId)
  if (current && current.revision > thread.revision) return threads
  return new Map(threads).set(thread.threadId, thread)
}

/**
 * Applies a comment.changed that carries the thread. An ID-only one (RFC C019 §7.5: the host only names the thread, e.g.
 * after an MCP agent created or replied to it) says nothing about the thread's state, so it is left alone here and the
 * store rereads comment.list instead; that reread is also what removes a thread that is really gone.
 */
export function applyCommentChanged(threads: Threads, changed: CommentChanged, spaceId: string | undefined): Threads {
  if (changed.spaceId !== spaceId || !changed.thread) return threads
  return upsertThread(threads, changed.thread)
}

export type ThreadFilter = { status: 'open' | 'resolved'; mentionsMe: boolean; assignedToMe: boolean }

export function threadMentions(thread: CommentThreadView, userId: string): boolean {
  return thread.comments.some(comment => !comment.deletedAt && comment.mentions?.includes(userId))
}

export function threadAssigned(thread: CommentThreadView, userId: string): boolean {
  return Boolean(thread.review && thread.review.status === 'open' && thread.review.reviewers.some(reviewer => reviewer.userId === userId))
}

/** Newest activity first. */
export function filterThreads(threads: Threads, filter: ThreadFilter, me: string | undefined): CommentThreadView[] {
  return [...threads.values()].filter(thread => {
    if ((filter.status === 'resolved') !== (thread.resolvedAt !== undefined)) return false
    if (filter.mentionsMe && (!me || !threadMentions(thread, me))) return false
    if (filter.assignedToMe && (!me || !threadAssigned(thread, me))) return false
    return true
  }).sort((a, b) => lastActivity(b) - lastActivity(a) || a.threadId.localeCompare(b.threadId))
}

function lastActivity(thread: CommentThreadView): number {
  return Math.max(thread.resolvedAt ?? 0, ...thread.comments.map(comment => comment.editedAt ?? comment.createdAt))
}

export function anchorNodeId(anchor: CommentAnchor): string | undefined {
  return anchor.kind === 'node' ? anchor.nodeId : undefined
}

// -- @mentions --------------------------------------------------------------

/** The @query being typed at the caret: from an @ at the start or after whitespace, up to the caret, with no whitespace. */
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret)
  const match = /(^|\s)@([^\s@]{0,40})$/u.exec(before)
  if (!match) return null
  return { start: caret - match[2]!.length - 1, query: match[2]! }
}

export function insertMention(text: string, caret: number, name: string): { text: string; caret: number } | null {
  const query = mentionQuery(text, caret)
  if (!query) return null
  const inserted = `@${name} `
  return { text: text.slice(0, query.start) + inserted + text.slice(caret), caret: query.start + inserted.length }
}

/** People whose name starts with (or contains) the query; the caller already excludes nobody, authors may mention themselves. */
export function mentionCandidates(people: People | undefined, query: string, limit = 8): { userId: string; name: string }[] {
  const lower = query.toLocaleLowerCase()
  const entries = Object.entries(people ?? {}).map(([userId, person]) => ({ userId, name: person.name }))
  const starts = entries.filter(entry => entry.name.toLocaleLowerCase().startsWith(lower))
  const contains = entries.filter(entry => !starts.includes(entry) && entry.name.toLocaleLowerCase().includes(lower))
  return [...starts, ...contains].slice(0, limit)
}

/** Mentions submitted with a body: picked people whose @name is still in the text, deduplicated and capped at the schema limit. */
export function mentionsIn(body: string, picked: Iterable<string>, people: People | undefined): string[] {
  const ids: string[] = []
  for (const userId of picked) {
    const name = personOf(people, userId)?.name
    if (name && mentionsName(body, name) && !ids.includes(userId)) ids.push(userId)
  }
  return ids.slice(0, 50)
}

// "@Al" must not count as a mention of Alice: the name has to end at whitespace, punctuation or the end of the text.
function mentionsName(body: string, name: string): boolean {
  return mentionAt(body, name, 0) >= 0
}

function mentionAt(body: string, name: string, from: number): number {
  const token = `@${name}`
  for (let at = body.indexOf(token, from); at >= 0; at = body.indexOf(token, at + 1)) {
    const before = at === 0 ? '' : body[at - 1]!
    const after = body.slice(at + token.length, at + token.length + 1)
    if ((!before || /\s/u.test(before)) && (!after || /[\s\p{P}]/u.test(after))) return at
  }
  return -1
}

export type BodySegment = { text: string; userId?: string }
/**
 * Splits a comment body into plain text and the "@Name" of each mentioned person, so the panel can tint mentions as
 * React text nodes. Only people the comment actually mentions count; the body is never parsed as markup.
 */
export function mentionSegments(body: string, mentions: readonly string[] | undefined, people: People | undefined): BodySegment[] {
  // Longer names first, so "@Ann Lee" wins over "@Ann" at the same position.
  const named = (mentions ?? []).flatMap(userId => {
    const name = personOf(people, userId)?.name
    return name ? [{ userId, name }] : []
  }).sort((a, b) => b.name.length - a.name.length)
  const segments: BodySegment[] = []
  let rest = 0
  for (;;) {
    let next: { at: number; userId: string; length: number } | undefined
    for (const person of named) {
      const at = mentionAt(body, person.name, rest)
      if (at >= 0 && (!next || at < next.at)) next = { at, userId: person.userId, length: person.name.length + 1 }
    }
    if (!next) break
    if (next.at > rest) segments.push({ text: body.slice(rest, next.at) })
    segments.push({ text: body.slice(next.at, next.at + next.length), userId: next.userId })
    rest = next.at + next.length
  }
  if (rest < body.length || !segments.length) segments.push({ text: body.slice(rest) })
  return segments
}

export const collaborationRequestId = () => `web-${crypto.randomUUID()}`
export function keepsRequestId(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'unavailable'
}

export type RequestIds = {
  /** The id for an attempt: the kept one when the same call failed with unavailable, otherwise a fresh one. */
  idFor(key: string): string
  settle(key: string, id: string, error?: unknown): void
}

/**
 * Request ids keyed by method and parameters. Only a transport failure (unavailable) keeps an id, and only for the
 * exact same call, so resending cannot duplicate a write the host may have applied. Any other outcome, or any change
 * to the call (a new body, a newer expectedRevision), gets a fresh id.
 */
export function createRequestIds(make: () => string = collaborationRequestId): RequestIds {
  const kept = new Map<string, string>()
  return {
    idFor: key => kept.get(key) ?? make(),
    settle(key, id, error) {
      if (error !== undefined && keepsRequestId(error)) kept.set(key, id)
      else kept.delete(key)
    },
  }
}

export async function withRequestId<T>(ids: RequestIds, method: string, params: unknown, call: (requestId: string) => Promise<T>): Promise<T> {
  const key = JSON.stringify([method, params])
  const id = ids.idFor(key)
  try {
    const result = await call(id)
    ids.settle(key, id)
    return result
  } catch (error) {
    ids.settle(key, id, error ?? new Error('Request failed'))
    throw error
  }
}
