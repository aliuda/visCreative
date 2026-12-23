// RFC 0058 2.4: which sources of the cut are offline, what the author chose for them, and applying that choice as one
// edit. The dialog only shows this; everything that can fail or be repeated is here, without React.
import { relinkTimeline, type MediaKind, type MediaProxyView, type MediaSourceView, type NodeView, type RelinkCandidate, type RelinkIssue, type RelinkMatch, type RelinkReplacement, type TimelineDoc } from '@vis/protocol'
import type { TimelineDraft, TimelineRelinkHost } from '../types'
import { retryableError } from './errors'
import { nodeAsset } from './media'

/** Every media version the cut pins, once each, in document order */
export function clipVersions(doc: Pick<TimelineDoc, 'tracks'>): string[] {
  return [...new Set(doc.tracks.flatMap(track => track.clips.map(clip => clip.source.assetVersionId)))]
}

/** Names a candidate by what it is, so a choice survives another scan */
export const candidateKey = ({ from }: Pick<RelinkCandidate, 'from'>) => from.type === 'file' ? `file:${from.path}` : `version:${from.assetVersionId}`

/** Identical bytes on disk bring the version itself back, so no clip changes */
export const restores = (candidate: RelinkCandidate) => candidate.from.type === 'file' && candidate.matched.includes('content')

/** Choices the author made: a candidate key, or null to leave the source offline */
export type RelinkPicks = ReadonlyMap<string, string | null>

/** What is selected for a source. Only exact and unique preselect; anything ambiguous waits for the author. */
export function pickedCandidate(match: RelinkMatch | undefined, picks: RelinkPicks): RelinkCandidate | undefined {
  if (!match) return undefined
  const pick = picks.get(match.assetVersionId)
  if (pick === null) return undefined
  const chosen = pick === undefined ? undefined : match.candidates.find(candidate => candidateKey(candidate) === pick)
  return chosen ?? (match.state === 'exact' || match.state === 'unique' ? match.candidates[0] : undefined)
}

/** Absolute paths out of pasted text: one per line, without the quotes a file manager puts around a copied path */
export function pastedPaths(text: string): string[] {
  return [...new Set(text.split(/[\r\n]+/).map(line => line.trim().replace(/^(["'])(.*)\1$/, '$2').trim()).filter(Boolean))]
}

type Wait = (ms: number) => Promise<void>
const sleep: Wait = ms => new Promise(resolve => setTimeout(resolve, ms))
/** A pending answer without a sensible delay must not turn into a busy loop */
const MIN_POLL_MS = 250

/** Asks until the scan is finished; undefined once nobody wants the answer any more */
export async function scanSources(relink: Pick<TimelineRelinkHost, 'scan'>, ids: readonly string[], paths: readonly string[], cancelled: () => boolean, wait: Wait = sleep) {
  while (!cancelled()) {
    const result = await relink.scan(ids, paths)
    if (cancelled()) return undefined
    if (result.status === 'ready') return result
    await wait(Math.max(MIN_POLL_MS, result.retryAfterMs))
  }
  return undefined
}

export type RelinkChoice = { source: MediaSourceView; candidate: RelinkCandidate }
type Imported = { assetVersionId: string; kind: MediaKind; durationMs?: number }
/** What one open dialog already imported and placed; a retry takes it from here instead of doing it again */
export type RelinkSession = { imported: Map<string, Imported>; placed: Map<string, string> }
export const newRelinkSession = (): RelinkSession => ({ imported: new Map(), placed: new Map() })

export type RelinkProgress = { step: 'restore' | 'import' | 'place'; index: number; total: number; name?: string }
/** restored: versions whose own file is back. That is kept whatever happens afterwards. */
export type RelinkOutcome = { restored: string[] } & (
  | { status: 'done'; relinked: string[]; clips: number; placed: number }
  | { status: 'conflict' | 'changed' | 'invalid' | 'cancelled' }
  | { status: 'locked'; trackIds: string[] }
  | { status: 'refused'; issues: RelinkIssue[] }
  | { status: 'failed'; error: unknown; name?: string }
)

export type RelinkContext = {
  relink: TimelineRelinkHost
  session: RelinkSession
  draft(): TimelineDraft
  locked(): ReadonlySet<string>
  /** Live canvas nodes, to find one that already shows a version */
  nodes(): readonly NodeView[]
  cancelled(): boolean
  progress?(progress: RelinkProgress): void
}

/** The path and what the scan read there, so a file that was replaced and scanned again is imported again */
const fileKey = (path: string, { durationMs, startTimecode, fps }: RelinkCandidate) => JSON.stringify([path, durationMs, startTimecode, fps])

/**
 * Applies the author's choices. Whatever can refuse the edit is checked before a file is imported, and again with the
 * imported facts before anything reaches the canvas. The cut changes last, in one draft.replace: one revision, one undo.
 */
export async function applyRelink(choices: readonly RelinkChoice[], ctx: RelinkContext): Promise<RelinkOutcome> {
  const restored: string[] = []
  const draft = () => { const current = ctx.draft(); return current.latest?.() ?? current }
  const used = new Set(clipVersions(draft().doc))
  const exact = choices.filter(({ candidate }) => restores(candidate))
  const swaps = choices.filter(({ source, candidate }) => !restores(candidate) && used.has(source.assetVersionId))

  const replacement = ({ source }: RelinkChoice, to: Imported, nodeId: string): RelinkReplacement =>
    ({ fromAssetVersionId: source.assetVersionId, fromKind: source.kind, to: { ...to, nodeId } })
  /** Refusals known without writing anything; facts gives what is known about a choice so far */
  const refusal = (facts: (choice: RelinkChoice) => Imported | undefined): RelinkOutcome | undefined => {
    if (!swaps.length) return undefined
    const { conflict, doc } = draft()
    if (conflict) return { status: 'conflict', restored }
    const replaced = new Set(swaps.map(({ source }) => source.assetVersionId))
    const trackIds = doc.tracks.filter(track => ctx.locked().has(track.id) && track.clips.some(clip => replaced.has(clip.source.assetVersionId))).map(track => track.id)
    if (trackIds.length) return { status: 'locked', trackIds, restored }
    const known = swaps.flatMap(choice => { const to = facts(choice); return to ? [replacement(choice, to, 'unplaced')] : [] })
    const result = relinkTimeline(doc, known)
    return result.ok ? undefined : { status: 'refused', issues: result.issues, restored }
  }
  const factsOf = ({ kind, durationMs }: RelinkCandidate, assetVersionId: string): Imported => ({ assetVersionId, kind, ...(durationMs !== undefined ? { durationMs } : {}) })
  const versionOf = ({ candidate }: RelinkChoice): Imported | undefined => candidate.from.type === 'version'
    ? factsOf(candidate, candidate.from.assetVersionId)
    : ctx.session.imported.get(fileKey(candidate.from.path, candidate))
  const early = refusal(choice => versionOf(choice)
    // A length the scan could not read is judged after the import
    ?? (choice.candidate.kind === 'image' || choice.candidate.durationMs !== undefined ? factsOf(choice.candidate, 'not-imported') : undefined))
  if (early) return early

  let name: string | undefined
  try {
    for (const [index, { source, candidate }] of exact.entries()) {
      if (ctx.cancelled()) return { status: 'cancelled', restored }
      // Versions that share their bytes come back together
      if (candidate.from.type !== 'file' || restored.includes(source.assetVersionId)) continue
      name = candidate.name
      ctx.progress?.({ step: 'restore', index, total: exact.length, ...(name ? { name } : {}) })
      restored.push(...(await ctx.relink.restore(source.assetVersionId, candidate.from.path)).filter(id => !restored.includes(id)))
    }
    const files = new Map(swaps.flatMap(({ candidate }) => candidate.from.type === 'file' ? [[fileKey(candidate.from.path, candidate), { path: candidate.from.path, name: candidate.name }] as const] : []))
    const missing = [...files].filter(([key]) => !ctx.session.imported.has(key))
    for (const [index, [key, file]] of missing.entries()) {
      if (ctx.cancelled()) return { status: 'cancelled', restored }
      name = file.name
      ctx.progress?.({ step: 'import', index, total: missing.length, ...(name ? { name } : {}) })
      ctx.session.imported.set(key, await ctx.relink.importFile(file.path))
    }
    name = undefined
    if (ctx.cancelled()) return { status: 'cancelled', restored }
    const late = refusal(versionOf)
    if (late) return late

    const nodeOf = (version: string) => ctx.nodes().find(node => nodeAsset(node)?.assetVersionId === version)?.nodeId ?? ctx.session.placed.get(version)
    const unplaced = new Map(swaps.flatMap(choice => {
      const to = versionOf(choice)!
      return nodeOf(to.assetVersionId) ? [] : [[to.assetVersionId, { assetVersionId: to.assetVersionId, kind: to.kind, title: choice.candidate.name ?? choice.source.name ?? '' }] as const]
    }))
    if (unplaced.size) {
      ctx.progress?.({ step: 'place', index: 0, total: unplaced.size })
      const items = [...unplaced.values()]
      const nodeIds = await ctx.relink.place(items)
      items.forEach((item, index) => ctx.session.placed.set(item.assetVersionId, nodeIds[index]!))
    }
    if (ctx.cancelled()) return { status: 'cancelled', restored }
    if (!swaps.length) return { status: 'done', restored, relinked: [], clips: 0, placed: 0 }

    // Nothing waits between this read and the replace, so an edit that arrived meanwhile is kept
    const current = draft()
    if (current.conflict) return { status: 'conflict', restored }
    const result = relinkTimeline(current.doc, swaps.map(choice => { const to = versionOf(choice)!; return replacement(choice, to, nodeOf(to.assetVersionId)!) }))
    if (!result.ok) return { status: 'refused', issues: result.issues, restored }
    const { status } = current.replace(result.doc, current.doc)
    if (status === 'locked') return { status, trackIds: [...ctx.locked()], restored }
    if (status !== 'replaced' && status !== 'same') return { status, restored }
    return { status: 'done', restored, relinked: swaps.map(({ source }) => source.assetVersionId), clips: result.clipIds.length, placed: unplaced.size }
  } catch (error) {
    return { status: 'failed', error, restored, ...(name ? { name } : {}) }
  }
}

const STATUS_RETRY_MS = 10_000

/** Keeps the offline sources of the cut current: when its versions change, and when a file comes back */
export function createSourceWatch(relink: TimelineRelinkHost, changed: (offline: MediaSourceView[]) => void) {
  let ids: readonly string[] = []
  let run = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const check = async () => {
    const mine = ++run
    clearTimeout(timer)
    if (!ids.length) { changed([]); return }
    try {
      const sources = await relink.status(ids)
      if (mine === run) changed(sources.filter(source => source.state !== 'online'))
    } catch (error) {
      // Unknown is not offline: what was last known stays, and only a lost connection is worth asking again
      if (mine === run && retryableError(error)) timer = setTimeout(() => void check(), STATUS_RETRY_MS)
    }
  }
  const unsubscribe = relink.subscribe(back => { if (back.some(id => ids.includes(id))) void check() })
  return {
    update(next: readonly string[]) {
      if (next.length === ids.length && next.every((id, index) => id === ids[index])) return
      ids = next
      void check()
    },
    check,
    dispose() { run++; clearTimeout(timer); unsubscribe() },
  }
}

const PROXY_BUSY_MS = 2000
/** Dragging over slow footage queues an encode and nothing announces it, so an idle state is read again too */
const PROXY_IDLE_MS = 10_000

/** Proxy states of every source a panel shows. Panels share one store, so clearing in one updates the other. */
export function createProxyStore(relink: Pick<TimelineRelinkHost, 'proxies' | 'clearProxies'>) {
  const watched = new Map<string, number>()
  const listeners = new Set<() => void>()
  let states: ReadonlyMap<string, MediaProxyView> = new Map()
  let run = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const refresh = async () => {
    const mine = ++run
    clearTimeout(timer)
    const ids = [...watched.keys()]
    if (!ids.length) return
    let next = states
    try { next = new Map((await relink.proxies(ids)).map(proxy => [proxy.assetVersionId, proxy])) } catch { /* the last known states stay */ }
    if (mine !== run) return
    if (JSON.stringify([...next]) !== JSON.stringify([...states])) { states = next; listeners.forEach(listener => listener()) }
    const busy = [...next.values()].some(proxy => proxy.state === 'queued' || proxy.state === 'generating')
    timer = setTimeout(() => void refresh(), busy ? PROXY_BUSY_MS : PROXY_IDLE_MS)
  }
  return {
    snapshot: () => states,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    watch(ids: readonly string[]) {
      const added = ids.filter(id => !watched.has(id)).length > 0
      for (const id of ids) watched.set(id, (watched.get(id) ?? 0) + 1)
      if (added) void refresh()
      return () => {
        for (const id of ids) { const left = watched.get(id)! - 1; if (left) watched.set(id, left); else watched.delete(id) }
        if (!watched.size) { run++; clearTimeout(timer) }
      }
    },
    async clear(ids: readonly string[]) {
      const { freedBytes } = await relink.clearProxies(ids)
      await refresh()
      return freedBytes
    },
  }
}
export type ProxyStore = ReturnType<typeof createProxyStore>
const proxyStores = new WeakMap<TimelineRelinkHost, ProxyStore>()
export function proxyStoreOf(relink: TimelineRelinkHost): ProxyStore {
  let store = proxyStores.get(relink)
  if (!store) { store = createProxyStore(relink); proxyStores.set(relink, store) }
  return store
}
