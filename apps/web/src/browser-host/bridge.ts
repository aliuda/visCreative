// W4 §6.5: the same-origin contract between the site page (parent) and this standalone canvas document (child).
// Messages, URLs and Web Storage never carry a ticket, a media or data key, a bearer token or a media URL.

export type HostLocale = 'en' | 'zh'
export type ReviewTarget = { threadId: string | null; review: boolean }
export type ConnectionState = 'connecting' | 'live' | 'reconnecting' | 'offline' | 'ended'

export type ChildToParent = { v: 1 } & (
  | { type: 'ready' }
  | { type: 'connection'; state: ConnectionState; reason?: string }
  | { type: 'target'; threadId: string | null; review: boolean }
  | { type: 'navigate'; path: string }
  | { type: 'usage-changed' }
  | { type: 'reload-required' })
export type ParentToChild = { v: 1 } & (
  | { type: 'target'; threadId: string | null; review: boolean }
  | { type: 'locale'; locale: HostLocale })

export type HostFragment = { projectId: string; locale: HostLocale } & ReviewTarget

const ID = /^[A-Za-z0-9_-]{1,128}$/
export const MAX_MESSAGE_BYTES = 4096
const FRAGMENT_KEYS = new Set(['project', 'locale', 'thread', 'review'])

/**
 * `#project=<id>&locale=<en|zh>[&thread=<threadId>][&review=1]`. Anything unexpected (unknown or repeated keys, a bad
 * id, another review value) rejects the whole fragment, so a mangled link never opens a different project or thread.
 */
export function parseHostFragment(hash: string): HostFragment | null {
  const params = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash)
  const keys = [...params.keys()]
  if (keys.some(key => !FRAGMENT_KEYS.has(key)) || new Set(keys).size !== keys.length) return null
  const projectId = params.get('project')
  const locale = params.get('locale')
  const thread = params.get('thread')
  const review = params.get('review')
  if (!projectId || !ID.test(projectId) || (locale !== 'en' && locale !== 'zh')) return null
  if (thread !== null && !ID.test(thread)) return null
  if (review !== null && review !== '1') return null
  // A review link without a thread stays a review link: the child opens the review list instead of one thread.
  return { projectId, locale, threadId: thread, review: review === '1' }
}

const own = (value: object, keys: readonly string[]) => Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))

/** Strict like z.strictObject: exact keys, exact types, nothing else. */
export function parseParentMessage(data: unknown): ParentToChild | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const value = data as Record<string, unknown>
  if (value.v !== 1) return null
  if (value.type === 'target' && own(value, ['v', 'type', 'threadId', 'review'])
    && (value.threadId === null || (typeof value.threadId === 'string' && ID.test(value.threadId))) && typeof value.review === 'boolean') {
    return { v: 1, type: 'target', threadId: value.threadId, review: value.review }
  }
  if (value.type === 'locale' && own(value, ['v', 'type', 'locale']) && (value.locale === 'en' || value.locale === 'zh')) {
    return { v: 1, type: 'locale', locale: value.locale }
  }
  return null
}

function byteSize(data: unknown): number {
  try { return new TextEncoder().encode(JSON.stringify(data) ?? '').length } catch { return Infinity }
}

type HostWindow = Pick<Window, 'parent' | 'location' | 'addEventListener' | 'removeEventListener'>

export type ParentBridge = {
  /** Whether a parent page embeds this document; standalone, every post is dropped */
  embedded: boolean
  post(message: ChildToParent): void
  listen(handler: (message: ParentToChild) => void): () => void
}

/** Only the embedding page on this exact origin is heard, and only it is spoken to. */
export function createParentBridge(win: HostWindow = window): ParentBridge {
  const embedded = win.parent !== (win as unknown)
  const origin = win.location.origin
  return {
    embedded,
    post(message) {
      if (!embedded || byteSize(message) > MAX_MESSAGE_BYTES) return
      win.parent.postMessage(message, origin)
    },
    listen(handler) {
      const onMessage = (event: MessageEvent) => {
        if (!embedded || event.origin !== origin || event.source !== win.parent || byteSize(event.data) > MAX_MESSAGE_BYTES) return
        const message = parseParentMessage(event.data)
        if (message) handler(message)
      }
      win.addEventListener('message', onMessage as EventListener)
      return () => win.removeEventListener('message', onMessage as EventListener)
    },
  }
}

/** The build's own commit from its served path `/canvas-app/<commit>/`; undefined when served any other way. */
export function buildCommitFromPath(pathname: string): string | undefined {
  return /\/canvas-app\/([0-9a-f]{40})\//.exec(pathname)?.[1]
}
