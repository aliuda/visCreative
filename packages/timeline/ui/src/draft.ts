import { useEffect, useRef, useSyncExternalStore } from 'react'
import { TimelineDoc } from '@vis/protocol'
import type { ReplaceResult, TimelineDraft, TimelineEditorHost } from './types'
import { sameDocument as equal } from './model/edit'
import { linkCaptions } from './model/linkage'
import { retryableError } from './model/errors'

// Per timeline node and local to this browser, never in the document (RFC 0024 d.4)
const linkageKey = (nodeId: string) => `vis.timeline.captionLinkage.${nodeId}`
function readLinkage(nodeId: string) {
  try { return localStorage.getItem(linkageKey(nodeId)) !== 'off' } catch { return true }
}

function committed(host: TimelineEditorHost) {
  const slot = host.node.slots.find(slot => slot.slotKey === 'main')
  return { doc: slot?.content.type === 'timeline' ? slot.content.doc : { version: 1 as const, tracks: [] }, revision: slot?.revision ?? 0 }
}

/** Decides whether an edit may apply, given the document before and after caption linkage; undo and redo are history, not edits */
export type EditGuard = (before: TimelineDoc, after: TimelineDoc) => 'locked' | undefined

/** Kept independent of React so save races can be exercised with controlled promises and timers. */
export function createTimelineDraft(initialHost: TimelineEditorHost) {
  let host = initialHost
  let latest = committed(host)
  let doc = latest.doc
  let saved = doc
  let baseRevision = latest.revision
  let saveState: TimelineDraft['saveState'] = 'saved'
  let saveError: unknown = null
  let conflict: TimelineDraft['conflict'] = null
  let edited = false
  let undo: TimelineDoc[] = []
  let redo: TimelineDoc[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let retry = 0
  let inFlight: Promise<void> | null = null
  let sending: TimelineDoc | null = null
  let pendingImmediate = false
  let captionLinkage = readLinkage(host.node.nodeId)
  let active = true
  // RFC 0058 1.3: set while discard waits for a save in flight, so that save never chains the discarded edits after it
  let discarding = false
  // The revision of an author-confirmed server write the clean draft loads instead of treating as a conflict
  let adopting: number | null = null
  // Refuses edits after caption linkage, so a linked caption can never move on a locked text track either.
  let guard: EditGuard | undefined
  const own = new Map<number, TimelineDoc>()
  const listeners = new Set<() => void>()
  let snapshot: TimelineDraft

  // A rendered snapshot goes stale as soon as anything edits; async work reads the newest one through this
  const newest = () => snapshot
  const cancelTimer = () => { clearTimeout(timer); timer = undefined }
  const publish = () => {
    snapshot = { doc, baseRevision, saveState, saveError, conflict, edit, replace, undo: undoEdit, redo: redoEdit, canUndo: undo.length > 0, canRedo: redo.length > 0, undoDepth: undo.length, loadTheirs, keepMine, flush, discard, adopt, captionLinkage, setCaptionLinkage, latest: newest }
    if (active) listeners.forEach(listener => listener())
  }
  const schedule = (delay: number) => {
    cancelTimer()
    if (active) timer = setTimeout(() => { timer = undefined; void commit() }, delay)
  }
  const markConflict = () => {
    cancelTimer()
    conflict = { theirs: latest.doc, revision: latest.revision }
    saveState = 'conflict'
    saveError = null
    publish()
  }

  async function commit(): Promise<void> {
    if (conflict || discarding) return
    if (inFlight) { pendingImmediate = true; return inFlight }
    if (equal(doc, saved)) {
      cancelTimer()
      if (saveState !== 'saved' || saveError) { saveState = 'saved'; saveError = null; publish() }
      return
    }
    pendingImmediate = false
    cancelTimer()
    const payload = doc
    const revision = baseRevision
    const previousSaved = saved
    sending = payload
    saveState = 'saving'
    saveError = null
    publish()
    // This marker also recognizes an own canvas event arriving before the RPC response.
    own.set(revision + 1, payload)
    const operation = (async () => {
      try {
        const result = await host.commit(payload, revision)
        if (result === 'conflict') {
          own.delete(revision + 1)
          markConflict()
          return
        }
        saved = payload
        baseRevision = Math.max(baseRevision, revision + 1)
        retry = 0
        if (!conflict) saveState = equal(doc, saved) ? 'saved' : 'saving'
      } catch (error) {
        // An event confirming the write wins over a lost response.
        if (latest.revision === revision + 1 && equal(latest.doc, payload) && !equal(previousSaved, payload)) {
          saved = payload
          baseRevision = latest.revision
          saveState = equal(doc, saved) ? 'saved' : 'saving'
        } else {
          own.delete(revision + 1)
          saveError = error
          if (!conflict) {
            saveState = 'unsaved'
            if (retryableError(error)) schedule(Math.min(30_000, 1000 * 2 ** retry++))
          }
        }
      }
    })()
    inFlight = operation
    await operation
    inFlight = null
    sending = null
    publish()
    if (!conflict && !saveError && !equal(doc, saved)) {
      const immediate = pendingImmediate
      pendingImmediate = false
      if (immediate || timer === undefined) await commit()
    }
  }

  function edit(next: TimelineDoc, opts?: { immediate?: boolean; captionsLinked?: boolean }): 'captions' | 'locked' | undefined {
    if (conflict) return
    const linked = captionLinkage && !opts?.captionsLinked ? linkCaptions(doc, next) : { ok: true as const, doc: next }
    if (!linked.ok) return linked.reason
    const parsed = TimelineDoc.safeParse(linked.doc)
    if (!parsed.success || equal(doc, parsed.data)) return
    const refused = guard?.(doc, parsed.data)
    if (refused) return refused
    apply(parsed.data, !!opts?.immediate)
  }

  function apply(next: TimelineDoc, immediate: boolean) {
    undo.push(doc)
    redo = []
    doc = next
    edited = true
    if (saveState !== 'unsaved') saveState = 'saving'
    publish()
    if (immediate) { cancelTimer(); pendingImmediate = true; void commit() }
    else schedule(500)
  }

  /**
   * Replaces the whole document (a snapshot restore) only if it is still `base`, the document the author chose to
   * replace. Checked here, against the live document rather than a rendered copy, so a remote revision adopted or a
   * local edit made while the caller awaited something refuses the replace instead of being overwritten. An
   * acknowledged save of the same document only moves the base revision, which is safe. Caption linkage is not
   * reapplied (a saved document already holds it); locked tracks still refuse.
   */
  function replace(next: TimelineDoc, base: TimelineDoc): ReplaceResult {
    const result = (status: ReplaceResult['status']) => ({ status, undoDepth: undo.length })
    if (conflict) return result('conflict')
    if (!equal(doc, base)) return result('changed')
    const parsed = TimelineDoc.safeParse(next)
    if (!parsed.success) return result('invalid')
    if (equal(doc, parsed.data)) return result('same')
    if (guard?.(doc, parsed.data)) return result('locked')
    apply(parsed.data, true)
    return result('replaced')
  }

  function setCaptionLinkage(on: boolean) {
    captionLinkage = on
    try { localStorage.setItem(linkageKey(host.node.nodeId), on ? 'on' : 'off') } catch {}
    publish()
  }

  function undoEdit() {
    if (conflict || !undo.length) return
    redo.push(doc)
    doc = undo.pop()!
    edited = true
    saveState = equal(doc, saved) && !inFlight ? 'saved' : 'saving'
    publish()
    pendingImmediate = true
    void commit()
  }
  function redoEdit() {
    if (conflict || !redo.length) return
    undo.push(doc)
    doc = redo.pop()!
    edited = true
    saveState = 'saving'
    publish()
    pendingImmediate = true
    void commit()
  }
  /** RFC 0053: write the preserved draft over the latest revision; the author chose it after seeing the other version. */
  function keepMine() {
    if (inFlight || !conflict) return
    // Until the newer revision arrives, overwriting would only send the same stale revision again.
    if (latest.revision <= baseRevision) return
    saved = latest.doc
    baseRevision = latest.revision
    conflict = null
    saveError = null
    retry = 0
    saveState = equal(doc, saved) ? 'saved' : 'saving'
    publish()
    pendingImmediate = true
    void commit()
  }
  function loadTheirs() {
    if (inFlight) return
    if (conflict && latest.revision <= baseRevision) return
    cancelTimer()
    doc = saved = latest.doc
    baseRevision = latest.revision
    undo = []
    redo = []
    own.clear()
    edited = false
    conflict = null
    saveError = null
    retry = 0
    saveState = 'saved'
    publish()
  }
  async function flush() {
    cancelTimer()
    pendingImmediate = true
    if (inFlight) await inFlight
    if (!conflict) await commit()
    if (saveError) throw saveError
  }

  /** Starts from a clean copy of the given revision, as a fresh open would */
  function load(next: TimelineDoc, revision: number) {
    cancelTimer()
    doc = saved = next
    baseRevision = revision
    undo = []
    redo = []
    edited = false
    conflict = null
    saveError = null
    retry = 0
    saveState = 'saved'
    publish()
  }
  async function discard() {
    discarding = true
    cancelTimer()
    try { while (inFlight) await inFlight } finally { discarding = false }
    // An acknowledged save stays; a conflict or a newer remote revision is what the author now starts from.
    if (conflict || latest.revision > baseRevision) load(latest.doc, latest.revision)
    else load(saved, baseRevision)
  }
  /** Loads the adopted revision once it has arrived, while nothing local is pending; true when it did */
  function settleAdopt(): boolean {
    if (adopting === null || latest.revision < adopting || inFlight || !equal(doc, saved)) return false
    adopting = null
    load(latest.doc, latest.revision)
    return true
  }
  function adopt(revision: number) {
    adopting = Math.max(adopting ?? 0, revision)
    settleAdopt()
  }

  function updateHost(next: TimelineEditorHost) {
    host = next
    const incoming = committed(next)
    if (incoming.revision === latest.revision && equal(incoming.doc, latest.doc)) return
    latest = incoming
    if (settleAdopt()) return
    if (incoming.revision < baseRevision) return
    const ownDoc = own.get(incoming.revision)
    if ((ownDoc && equal(ownDoc, incoming.doc)) || (sending && incoming.revision === baseRevision + 1 && equal(sending, incoming.doc))) {
      baseRevision = incoming.revision
      return
    }
    if (!edited && !inFlight) {
      doc = saved = incoming.doc
      baseRevision = incoming.revision
      saveState = 'saved'
      publish()
    } else markConflict()
  }
  publish()
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    updateHost,
    setGuard(next: EditGuard | undefined) { guard = next },
    activate() { active = true; if (!conflict && !equal(doc, saved)) schedule(500) },
    dispose() { active = false; cancelTimer() },
  }
}

export function useTimelineDraft(host: TimelineEditorHost, guard?: EditGuard): TimelineDraft {
  const ref = useRef<ReturnType<typeof createTimelineDraft> | null>(null)
  if (!ref.current) ref.current = createTimelineDraft(host)
  const controller = ref.current
  // A plain assignment: edits made from event handlers always see the guard of the latest render.
  controller.setGuard(guard)
  useEffect(() => { controller.updateHost(host) }, [controller, host])
  useEffect(() => { controller.activate(); return () => controller.dispose() }, [controller])
  return useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot)
}
