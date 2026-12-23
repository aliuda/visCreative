// RFC 0058 2.2: what the editor keeps about the shots and labels of the sources opened in it. Nothing here is in the
// document: the analysis is studiod's local cache, labels are stored by media.labelShots, and unsaved text stays here.
import { MEDIA_SEARCH_LIMITS, SHOT_LIMITS, type MediaSearchHit, type NodeView, type ShotFlag, type ShotLabel, type ShotLabelOp, type ShotMetric, type ShotView, type ShotsReady, type TimelineDoc } from '@vis/protocol'
import type { TimelineShotsHost } from '../types'
import type { EditSource } from './edit-session'
import { nodeAsset } from './media'

type Span = { startMs: number; endMs: number }

/** A label being written: a new one, or the text of an existing one. It outlives a source change and a failed save. */
export type LabelDraft = Span & {
  key: string
  text: string
  /** Absent for a new label, and once the label being edited was deleted elsewhere */
  labelId?: string
  /** What a save expects; follows the label once the author has been shown its newer text */
  revision?: number
  /** The text the author started from or was last shown */
  base: string
  agent: boolean
  /** The newer text somebody saved while the author was typing */
  theirs?: string
  /** The label was deleted while the author was typing, so saving adds the text again */
  gone?: true
  busy: boolean
  error?: unknown
}

export type ShotDetection =
  | { status: 'idle' }
  | { status: 'detecting' }
  | { status: 'failed'; error: unknown }
  | { status: 'ready'; reference: ShotsReady['reference']; unavailable: readonly ShotMetric[]; truncated: boolean }

export type ShotState = {
  detection: ShotDetection
  shots: readonly ShotView[]
  nextCursor?: string | undefined
  loadingMore: boolean
  moreError?: unknown
  labels: readonly ShotLabel[]
  labelsError?: unknown
  drafts: ReadonlyMap<string, LabelDraft>
  /** Labels the author deleted here, oldest first; Undo adds the last one again */
  removed: readonly ShotLabel[]
  /** Labels with a delete in flight */
  removing: ReadonlySet<string>
  restoring: boolean
  /** Why the last delete or Undo did nothing; 'changed' asks the author to look at the newer label first */
  problem?: 'changed' | { error: unknown } | undefined
}

export type ShotEntry = Span & { key: string; label?: ShotLabel; draft?: LabelDraft }
export type ShotRow = Span & { key: string; shot?: ShotView; entries: ShotEntry[] }

const EMPTY: ShotState = { detection: { status: 'idle' }, shots: [], loadingMore: false, labels: [], drafts: new Map(), removed: [], removing: new Set(), restoring: false }
/** A pending answer without a sensible delay must not turn into a busy loop */
const MIN_POLL_MS = 250

const reasonOf = (error: unknown): unknown => (error as { data?: { reason?: unknown } } | null)?.data?.reason
const byTime = (a: Span, b: Span) => a.startMs - b.startMs || a.endMs - b.endMs
export const newLabelKey = (span: Span) => `add:${span.startMs}-${span.endMs}`
export const labelKey = (labelId: string) => `label:${labelId}`
export const validLabel = (text: string) => { const length = text.trim().length; return length > 0 && length <= SHOT_LIMITS.labelChars }

/**
 * One row per shot, in source order. Every label and every unsaved text shows exactly once: in the shot it starts in, or
 * in a row of its own when that shot is not loaded, as before the first detection.
 */
export function shotRows(state: Pick<ShotState, 'shots' | 'labels' | 'drafts'>): ShotRow[] {
  const rows: ShotRow[] = state.shots.map(shot => ({ key: `shot:${shot.startMs}`, startMs: shot.startMs, endMs: shot.endMs, shot, entries: [] }))
  const entries: ShotEntry[] = state.labels.map(label => {
    const draft = state.drafts.get(labelKey(label.labelId))
    return { key: labelKey(label.labelId), startMs: label.startMs, endMs: label.endMs, label, ...(draft ? { draft } : {}) }
  })
  for (const draft of state.drafts.values()) if (!draft.labelId) entries.push({ key: draft.key, startMs: draft.startMs, endMs: draft.endMs, draft })
  const alone: ShotRow[] = []
  for (const entry of entries.sort(byTime)) {
    const row = rows.find(row => row.startMs <= entry.startMs && entry.startMs < row.endMs)
    if (row) row.entries.push(entry)
    else alone.push({ key: `own:${entry.key}`, startMs: entry.startMs, endMs: entry.endMs, entries: [entry] })
  }
  return [...rows, ...alone].sort(byTime)
}

/** The measured value behind each flag, in the unit of the reference: percent of the shot, blurdetect, percent of the frame */
export function flagValues(shot: ShotView): { flag: ShotFlag; value: number }[] {
  return shot.flags.flatMap(flag => {
    const value = flag === 'black' ? shot.blackMs === null ? null : shot.blackMs / (shot.endMs - shot.startMs) * 100 : flag === 'blurry' ? shot.blur : shot.shakePercent
    return value === null ? [] : [{ flag, value }]
  })
}

/** Newly read labels under the author's unsaved text: the text stays, and a change to its label is shown, not overwritten */
function rebaseDrafts(drafts: ReadonlyMap<string, LabelDraft>, labels: readonly ShotLabel[]): ReadonlyMap<string, LabelDraft> {
  const live = new Map(labels.map(label => [label.labelId, label]))
  const next = new Map(drafts)
  for (const [key, draft] of drafts) {
    // A save in flight settles against the revision it sent
    if (!draft.labelId || draft.busy) continue
    const label = live.get(draft.labelId)
    if (!label) {
      const { labelId: _label, revision: _revision, theirs: _theirs, error: _error, ...rest } = draft
      next.set(key, { ...rest, gone: true })
    } else if (label.revision !== draft.revision) {
      const { error: _error, ...rest } = draft
      next.set(key, { ...rest, startMs: label.startMs, endMs: label.endMs, revision: label.revision, base: label.text, agent: label.editedBy === 'agent',
        // With the words unchanged there is nothing to compare, so a refused save keeps its own explanation
        ...(label.text !== draft.base ? { theirs: label.text } : draft.error !== undefined ? { error: draft.error } : {}) })
    }
  }
  return next
}

/** Shots and labels of one asset version */
export function createShotStore(host: () => TimelineShotsHost, source: { nodeId: string; assetVersionId: string }) {
  let state = EMPTY
  let run = 0
  let wake: (() => void) | undefined
  let reading: Promise<void> | undefined
  let dirty = false
  const listeners = new Set<() => void>()
  const set = (patch: Partial<ShotState>) => { state = { ...state, ...patch }; listeners.forEach(listener => listener()) }
  const setDraft = (key: string, draft: LabelDraft | undefined) => {
    const drafts = new Map(state.drafts)
    if (draft) drafts.set(key, draft)
    else drafts.delete(key)
    set({ drafts })
  }
  const setRemoving = (labelId: string, on: boolean) => {
    const removing = new Set(state.removing)
    if (on) removing.add(labelId)
    else removing.delete(labelId)
    set({ removing })
  }
  const applyLabels = (labels: readonly ShotLabel[]) => {
    set({ labels: [...labels].sort((a, b) => byTime(a, b) || (a.labelId < b.labelId ? -1 : 1)), drafts: rebaseDrafts(state.drafts, labels) })
  }

  /** One read at a time; a change during a read makes it read again, so an answer from before a write never shows */
  const refresh = (): Promise<void> => {
    if (reading) { dirty = true; return reading }
    reading = (async () => {
      try {
        let labels: ShotLabel[]
        do { dirty = false; labels = await host().labels(source.assetVersionId) } while (dirty)
        applyLabels(labels)
        set({ labelsError: undefined })
      } catch (error) { set({ labelsError: error }) } finally { reading = undefined }
    })()
    return reading
  }
  const write = async (ops: ShotLabelOp[]) => {
    const result = await host().write(source.assetVersionId, ops)
    const labels = new Map(state.labels.map(label => [label.labelId, label]))
    for (const labelId of result.deletedLabelIds) labels.delete(labelId)
    for (const label of result.labels) if ((labels.get(label.labelId)?.revision ?? 0) < label.revision) labels.set(label.labelId, label)
    return [...labels.values()]
  }

  /** Repeats a page until it is ready; undefined once a newer run or stop() replaced this one */
  const page = async (token: number, cursor?: string): Promise<ShotsReady | undefined> => {
    while (true) {
      const result = await host().analyze({ ...source }, cursor)
      if (token !== run) return undefined
      if (result.status === 'ready') return result
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, Math.max(MIN_POLL_MS, result.retryAfterMs))
        wake = () => { clearTimeout(timer); resolve() }
      })
      if (token !== run) return undefined
    }
  }
  const detect = async () => {
    if (state.detection.status === 'detecting') return
    const token = ++run
    set({ detection: { status: 'detecting' }, loadingMore: false, moreError: undefined })
    try {
      const result = await page(token)
      if (result) set({ shots: result.shots, nextCursor: result.nextCursor,
        detection: { status: 'ready', reference: result.reference, unavailable: result.unavailable, truncated: result.truncated } })
    } catch (error) { if (token === run) set({ detection: { status: 'failed', error } }) }
  }

  return {
    source,
    state: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    refresh,
    detect,
    async more() {
      if (!state.nextCursor || state.loadingMore || state.detection.status !== 'ready') return
      const token = ++run
      set({ loadingMore: true, moreError: undefined })
      try {
        const result = await page(token, state.nextCursor)
        if (result) set({ shots: [...state.shots, ...result.shots], nextCursor: result.nextCursor, loadingMore: false })
      } catch (error) {
        if (token !== run) return
        set({ loadingMore: false })
        // Another analysis replaced the one these pages came from
        if (reasonOf(error) === 'media.cursor_stale') await detect()
        else set({ moreError: error })
      }
    },
    /** Ends the polling; an unfinished detection can be started again */
    stop() {
      run++
      wake?.()
      if (state.detection.status === 'detecting') set({ detection: { status: 'idle' } })
      if (state.loadingMore) set({ loadingMore: false })
    },

    startAdd(span: Span) {
      const key = newLabelKey(span)
      if (!state.drafts.has(key)) setDraft(key, { key, startMs: span.startMs, endMs: span.endMs, text: '', base: '', agent: false, busy: false })
      return key
    },
    startEdit(label: ShotLabel) {
      const key = labelKey(label.labelId)
      if (!state.drafts.has(key)) setDraft(key, { key, labelId: label.labelId, startMs: label.startMs, endMs: label.endMs, revision: label.revision, text: label.text, base: label.text, agent: label.editedBy === 'agent', busy: false })
      return key
    },
    type(key: string, text: string) {
      const draft = state.drafts.get(key)
      if (draft && !draft.busy) setDraft(key, { ...draft, text })
    },
    cancel(key: string) { if (!state.drafts.get(key)?.busy) setDraft(key, undefined) },
    /** True when the text is stored, or was the label's own text already */
    async save(key: string): Promise<boolean> {
      const draft = state.drafts.get(key)
      if (!draft || draft.busy || !validLabel(draft.text)) return false
      const text = draft.text.trim()
      // Storing the same words would only take an Agent's label over by accident
      if (draft.labelId && text === draft.base) { setDraft(key, undefined); return true }
      const { error: _error, ...sending } = draft
      setDraft(key, { ...sending, busy: true })
      try {
        const labels = await write([draft.labelId ? { op: 'update', labelId: draft.labelId, expectedRevision: draft.revision!, text } : { op: 'add', startMs: draft.startMs, endMs: draft.endMs, text }])
        const drafts = new Map(state.drafts)
        drafts.delete(key)
        set({ drafts })
        applyLabels(labels)
        void refresh()
        return true
      } catch (error) {
        setDraft(key, { ...sending, busy: false, error })
        const reason = reasonOf(error)
        if (reason === 'media.label_revision_conflict' || reason === 'media.label_not_found') await refresh()
        return false
      }
    },

    async remove(label: ShotLabel): Promise<boolean> {
      if (state.removing.has(label.labelId)) return false
      setRemoving(label.labelId, true)
      set({ problem: undefined })
      try {
        const labels = await write([{ op: 'delete', labelId: label.labelId, expectedRevision: label.revision }])
        set({ removed: [...state.removed, label] })
        applyLabels(labels)
        void refresh()
        return true
      } catch (error) {
        const reason = reasonOf(error)
        if (reason === 'media.label_revision_conflict') set({ problem: 'changed' })
        // Somebody else deleted it first, which is what the author asked for
        else if (reason !== 'media.label_not_found') set({ problem: { error } })
        if (reason === 'media.label_revision_conflict' || reason === 'media.label_not_found') await refresh()
        return false
      } finally { setRemoving(label.labelId, false) }
    },
    /** Adds the last deleted text again. It is a new label, and the author's: the contract gives back no old identity. */
    async undoRemove(): Promise<boolean> {
      const label = state.removed.at(-1)
      if (!label || state.restoring) return false
      set({ restoring: true, problem: undefined })
      try {
        const labels = await write([{ op: 'add', startMs: label.startMs, endMs: label.endMs, text: label.text }])
        set({ removed: state.removed.filter(other => other !== label) })
        applyLabels(labels)
        void refresh()
        return true
      } catch (error) { set({ problem: { error } }); return false } finally { set({ restoring: false }) }
    },
    dismiss() { set({ removed: [], problem: undefined }) },
  }
}
export type ShotStore = ReturnType<typeof createShotStore>

/** The stores of one open editor, so a detection and unsaved labels survive opening another source */
export function createShotLibrary(host: () => TimelineShotsHost) {
  const stores = new Map<string, ShotStore>()
  return {
    of(source: { nodeId: string; assetVersionId: string }): ShotStore {
      const known = stores.get(source.assetVersionId)
      if (known) {
        // The same version can be opened from another node after the first one is gone
        known.source.nodeId = source.nodeId
        return known
      }
      const store = createShotStore(host, { nodeId: source.nodeId, assetVersionId: source.assetVersionId })
      stores.set(source.assetVersionId, store)
      return store
    },
    /** Follows label changes made elsewhere until the returned stop, which also ends every polling */
    start(): () => void {
      const unsubscribe = host().subscribe(assetVersionId => { void stores.get(assetVersionId)?.refresh() })
      return () => { unsubscribe(); for (const store of stores.values()) store.stop() }
    },
  }
}
export type ShotLibrary = ReturnType<typeof createShotLibrary>

// -- footage search ---------------------------------------------------

export type FootageResults = { status: 'searching' | 'ready' | 'failed'; hits: readonly MediaSearchHit[]; truncated: boolean; error?: unknown }
export const SEARCH_DELAY_MS = 250

/** Searches once typing pauses. Only the newest query may answer; its predecessor's hits stay until then. */
export function createFootageSearch(search: (query: string) => Promise<{ hits: MediaSearchHit[]; truncated: boolean }>, emit: (results: FootageResults | null) => void) {
  let query = ''
  let token = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let results: FootageResults | null = null
  const show = (next: FootageResults | null) => { results = next; emit(next) }
  const schedule = () => {
    const mine = ++token
    clearTimeout(timer)
    timer = setTimeout(() => {
      search(query).then(
        found => { if (mine === token) show({ status: 'ready', hits: found.hits, truncated: found.truncated }) },
        error => { if (mine === token) show({ status: 'failed', hits: [], truncated: false, error }) })
    }, SEARCH_DELAY_MS)
  }
  return {
    update(text: string) {
      const next = text.trim().slice(0, MEDIA_SEARCH_LIMITS.query).trim()
      if (next === query) return
      query = next
      if (!query) { token++; clearTimeout(timer); show(null); return }
      show({ status: 'searching', hits: results?.hits ?? [], truncated: results?.truncated ?? false })
      schedule()
    },
    /** Labels changed: the same query may now find something else */
    again() { if (query) schedule() },
    dispose() { token++; clearTimeout(timer) },
  }
}

/** What a transcript or label hit opens: its own node, or another one that holds the version now; null when none is left */
export function hitSource(nodes: readonly NodeView[], hit: Exclude<MediaSearchHit, { kind: 'caption' }>): EditSource | null {
  const playable = (node: NodeView | undefined) => node?.kind === 'video' || node?.kind === 'audio' ? node : undefined
  const node = playable(nodes.find(node => node.nodeId === hit.nodeId)) ?? nodes.find(node => playable(node) && nodeAsset(node)?.assetVersionId === hit.assetVersionId)
  return node ? { nodeId: node.nodeId, assetVersionId: hit.assetVersionId, kind: node.kind as 'video' | 'audio' } : null
}

/** Where a caption hit is in the open draft, which may have moved the caption since the revision that was searched */
export function captionTime(doc: TimelineDoc, hit: Extract<MediaSearchHit, { kind: 'caption' }>): number {
  for (const track of doc.textTracks ?? []) for (const clip of track.clips) if (clip.id === hit.clipId) return clip.startMs
  return hit.startMs
}
