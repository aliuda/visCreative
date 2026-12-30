import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isMainVideoTrack, timelineDurationMs, commentSpan, type MediaSearchHit, type TimelineCommentThread, type TimelineDoc, type TimelineExportParams, type TimelineExportQuality, type TimelineSnapshotView } from '@vis/protocol'
import { commandSynonyms, commandText, describeError, LOCALES, messagesFor, useCommands, useFormat, useLocale, useMessages, type Command, useSaver } from '@vis/ui-kit'
import { useTimelineDraft } from './draft'
import { subscribePlaybackFrames, usePlaybackClock } from './player'
import { TimelineArea } from './TimelineArea'
import { Inspector, OutputSettings } from './Inspector'
import { MediaBin } from './MediaBin'
import { createPlacementGestures } from './overlay/gesture'
import { Preview, type PicturePreview } from './Preview'
import type { TimelineEditorHost } from './types'
import { timelineShellMessages } from './shell-messages'
import { PlayerIcon } from './player/PlayerIcon'
import { timecode } from './model/geometry'
import { useMediaResources } from './model/resources'
import { latestExport } from './model/media'
import { effectiveFps, outputDescription } from './model/output'
import { TransformEditorContext, useTransformEditorState } from './transform-context'
import { followStep } from './model/playhead'
import { trackPointers } from './model/pointers'
import { applyTransport, innerModal, isTextEntry, rangeAction, tabTarget, transportAction } from './model/shortcuts'
import { clampRange, exportSpan, failedExportRetry, loopRegion, markIn, markOut, NO_RANGE, type ExportRetry, type ReviewRange, type TimeSpan } from './model/review-range'
import type { MonitorRate } from './model/monitor-rate'
import type { ReviewControls } from './Preview'
import { changesLockedTrack, NO_TRACKS, pruneTrackIds, toggled, type TrackModes } from './model/tracks'
import { exportCancelled } from './model/export'
import { sameDocument } from './model/edit'
import { snapshotIssueSummary, viewOnlyDraft } from './model/snapshots'
import { IssueLines, SnapshotsPanel, useSnapshotList } from './SnapshotsPanel'
import { snapshotMessages } from './snapshot-messages'
import { ReviewBanner, ReviewDialog, ReviewNoticeBar, ReviewPanel, useReviewFlow, useReviewList } from './ReviewPanel'
import { reviewMessages } from './review-messages'
import { InterchangeDialog } from './InterchangeDialog'
import { interchangeMessages } from './interchange-messages'
import { QcReportDialog } from './QcReportDialog'
import { qcMessages } from './qc-messages'
import { SourceMonitor } from './SourceMonitor'
import { SourceRelink } from './SourceRelink'
import { CommentsControl, useTimelineComments } from './TimelineComments'
import { commentMessages } from './comment-messages'
import { editMessages } from './edit-messages'
import { marksOf, withMarks, type EditSource, type SourceMarks } from './model/edit-session'
import { captionTime, createShotLibrary } from './model/shots'
import { interchangeEnded, interchangeFormats, interchangeOutcome } from './model/interchange'
import './timeline.css'

/** What the snapshot bar says after a save, a restore or a refusal; errors keep their own description */
type SnapshotNotice =
  | { kind: 'saved'; name: string }
  /** depth and doc identify the restore on the undo stack, so Undo is offered only while it is still the top entry */
  | { kind: 'restored'; name: string; depth: number; doc: TimelineDoc }
  | { kind: 'changed' }
  | { kind: 'identical' }
  | { kind: 'locked' }
  | { kind: 'conflict' }
  | { kind: 'blocked'; view: TimelineSnapshotView }
  | { kind: 'error'; error: unknown }

export const TimelineEditor = memo(function TimelineEditor({ host }: { host: TimelineEditorHost }) {
  // Solo and lock are this session's monitoring and editing aids; the document never stores them (TrackModes).
  const [soloState, setSolo] = useState(NO_TRACKS)
  const [lockedState, setLocked] = useState(NO_TRACKS)
  const lockedRef = useRef(NO_TRACKS)
  const guard = useCallback((before: TimelineDoc, after: TimelineDoc) => changesLockedTrack(before, after, lockedRef.current) ? 'locked' as const : undefined, [])
  const draft = useTimelineDraft(host, guard)
  // RFC 0024 named snapshots (#45). While the author views snapshot B, every part sees B read-only; draft A keeps its
  // document, unsaved edits, undo stack and background saves underneath, and the header save state stays A's.
  const snapshotList = useSnapshotList(host)
  const [snapshotsOpen, setSnapshotsOpen] = useState(false)
  const [compare, setCompare] = useState<{ view: TimelineSnapshotView; side: 'a' | 'b' } | null>(null)
  const [snapshotNotice, setSnapshotNotice] = useState<SnapshotNotice | null>(null)
  // RFC 0058 1.3: an Agent proposal is compared the same way, as a read-only B next to the author's draft A
  const reviewList = useReviewList(host)
  const [reviewOpen, setReviewOpen] = useState(false)
  const proposalReview = useReviewFlow({ host, draft, list: reviewList, onCompare: () => { select([]); editCrop(null); setCompare(null); setSnapshotsOpen(false) } })
  const viewingB = compare?.side === 'b' || proposalReview.compare?.side === 'b'
  const comparedDoc = compare?.side === 'b' ? compare.view.doc : proposalReview.compare?.side === 'b' ? proposalReview.compare.doc : undefined
  const shown = useMemo(() => comparedDoc ? viewOnlyDraft(draft, comparedDoc) : draft, [draft, comparedDoc])
  const picturePreview = useRef<PicturePreview>(null)
  const previewPicture = useCallback<PicturePreview>(sample => picturePreview.current?.(sample), [])
  // A removed track takes its solo and lock with it at once, so no ghost ID can keep the preview silent.
  const solo = pruneTrackIds(soloState, draft.doc)
  const locked = pruneTrackIds(lockedState, draft.doc)
  lockedRef.current = locked
  useEffect(() => { if (solo !== soloState) setSolo(solo) }, [solo, soloState])
  useEffect(() => { if (locked !== lockedState) setLocked(locked) }, [locked, lockedState])
  const toggleSolo = useCallback((id: string) => setSolo(ids => toggled(ids, id)), [])
  const toggleLock = useCallback((id: string) => setLocked(ids => toggled(ids, id)), [])
  const tracks = useMemo<TrackModes>(() => ({ solo, locked, toggleSolo, toggleLock }), [solo, locked, toggleSolo, toggleLock])
  // Switching to B re-times the clock, which clamps the playhead to B's duration
  const clock = usePlaybackClock(shown.doc)
  useEffect(() => clock.setSolo?.(solo), [clock, solo])
  const placementGestures = useMemo(createPlacementGestures, [])
  const [cropId, editCrop] = useState<string | null>(null)
  const transformEditor = useTransformEditorState(cropId, editCrop, shown.doc)
  const [selection, select] = useState<readonly string[]>([])
  // Off by default: watching one clip while editing another must never lose the selection behind the author's back
  const [followPlayhead, setFollowPlayhead] = useState(false)
  const pointers = useRef<ReturnType<typeof trackPointers> | null>(null)
  const afterPointer = useRef<(() => void) | null>(null)
  const followHold = useRef(false)
  const holdFollow = useCallback(() => { followHold.current = true }, [])
  const m = useMessages(timelineShellMessages)
  const sm = useMessages(snapshotMessages)
  const rm = useMessages(reviewMessages)
  const im = useMessages(interchangeMessages)
  const qm = useMessages(qcMessages)
  const em = useMessages(editMessages)
  const format = useFormat()
  const { locale } = useLocale()
  const root = useRef<HTMLDivElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const moreToggle = useRef<HTMLButtonElement>(null)
  const exportToggle = useRef<HTMLButtonElement>(null)
  const snapshotsToggle = useRef<HTMLButtonElement>(null)
  const reviewToggle = useRef<HTMLButtonElement>(null)
  const [title, setTitle] = useState(host.node.title ?? m.timeline)
  const [inspectorOpen, setInspectorOpen] = useState(false)
  const [outputOpen, setOutputOpen] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [interchangeOpen, setInterchangeOpen] = useState(false)
  // RFC 0058 1.4: an editable export finished while its dialog was closed: the toast names it and the dialog reopens
  // on its result until the author has seen it
  const [interchangeFollow, setInterchangeFollow] = useState<string | null>(null)
  const [interchangeToast, setInterchangeToast] = useState<string | null>(null)
  // RFC 0058 2.3: the export task whose measurements are open
  const [qcTaskId, setQcTaskId] = useState<string | null>(null)
  const [split, setSplit] = useState(() => {
    try {
      const saved = Number(localStorage.getItem('vis.timeline.split'))
      return saved >= 200 ? Math.min(saved, window.innerHeight * 0.7) : window.innerHeight * 0.34
    } catch { return window.innerHeight * 0.34 }
  })
  useEffect(() => { if (cropId && !selection.includes(cropId)) editCrop(null) }, [cropId, selection])
  const [error, setError] = useState<unknown>(null)
  const [pendingExit, setPendingExit] = useState<{ nodeId?: string } | null>(null)
  const [exporting, setExporting] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  // The task the running export submitted, known once the host reports it; Cancel stops exactly this task.
  const [submittedTask, setSubmittedTask] = useState<string | null>(null)
  // The author's export this editor follows for progress, error, Cancel and Retry: the last one it submitted, or after
  // reopening the author's newest (no session). An Agent's export of the same node never drives any of them.
  const [ownTask, setOwnTask] = useState<string | null>(null)
  const [exportMenu, setExportMenu] = useState(false)
  const [audioOnly, setAudioOnly] = useState(false)
  const [quality, setQuality] = useState<TimelineExportQuality>('standard')
  const [toast, setToast] = useState<'done' | 'failed' | 'cancelled' | null>(null)
  // Issue #35: In/Out marks and loop are review state of this editor session, never part of the document
  const [range, setRange] = useState<ReviewRange>(NO_RANGE)
  const [loop, setLoop] = useState(false)
  // What Retry repeats. A failed task carries its own range, so a retry after reopening the editor keeps the window.
  const [retry, setRetry] = useState<ExportRetry>({})
  // RFC 0058 2.1: the source monitor and its marks last as long as this editor, never in the document or the browser
  const [source, setSource] = useState<EditSource | null>(null)
  const [monitor, setMonitor] = useState<'source' | 'timeline'>('timeline')
  const [sourceFocus, setSourceFocus] = useState(0)
  const [sourceSeek, setSourceSeek] = useState<{ ms: number } | null>(null)
  // RFC 0058 2.2: detections and unsaved labels last as long as this editor, like the source marks
  const shotsHost = host.shots
  const latestShots = useRef(shotsHost)
  latestShots.current = shotsHost
  const hasShots = !!shotsHost
  // A host object replaced on the way, as by another interface language, must not take unsaved text with it
  const shotLibrary = useMemo(() => hasShots ? createShotLibrary(() => latestShots.current!) : undefined, [hasShots])
  useEffect(() => shotLibrary?.start(), [shotLibrary, shotsHost])
  const [sourceMarks, setSourceMarks] = useState<SourceMarks>(() => new Map())
  const sourceTab = useRef<HTMLButtonElement>(null)
  const timelineTab = useRef<HTMLButtonElement>(null)
  // A snapshot or proposal is compared in the timeline preview, so it takes the monitor back
  const sourceActive = !!source && monitor === 'source' && !viewingB
  useEffect(() => {
    if (!sourceActive) return
    clock.pause()
    // Playing the sequence shows it: it must never run unseen behind the source
    return clock.subscribe(() => { if (clock.playing()) setMonitor('timeline') })
  }, [clock, sourceActive])
  const showSource = () => { editCrop(null); setMonitor('source'); setSourceFocus(count => count + 1) }
  const openSource = (next: EditSource, atMs?: number) => { setSource(next); setSourceSeek(atMs === undefined ? null : { ms: atMs }); showSource() }
  const leaveSource = () => { setMonitor('timeline'); root.current?.focus({ preventScroll: true }) }
  const threePoint = {
    source, marks: marksOf(sourceMarks, source?.assetVersionId),
    clearRange: () => setRange(NO_RANGE),
    // The clock learns the new duration only after a render; without it a seek past the old end would stop there
    seekIn: (doc: TimelineDoc, ms: number) => { clock.update(doc); clock.seek(ms) },
  }
  const durationMs = timelineDurationMs(draft.doc)
  useEffect(() => setRange(previous => clampRange(previous, durationMs)), [durationMs])
  // Marks stay the author's; viewing a shorter B only clamps what is shown and looped, never the stored marks.
  const shownDuration = timelineDurationMs(shown.doc)
  const shownRange = clampRange(range, shownDuration)
  useEffect(() => clock.setLoop(loopRegion(shownRange, loop, shownDuration)), [clock, shownRange, loop, shownDuration])
  const first = shown.doc.tracks.find(isMainVideoTrack)?.clips[0]
  const resources = useMediaResources(host, first ? [first.source.assetVersionId] : [])
  const firstInfo = first ? resources.resolvedInfo(first.source.assetVersionId) : undefined
  const latest = useRef({ host, draft, clock, shown })
  latest.current = { host, draft, clock, shown }
  // Follow playhead selects from what is on screen, so it never picks A's clips while B is shown
  const followState = useRef({ draft: shown, selection })
  followState.current = { draft: shown, selection }
  const exportTasks = host.exportTasks ?? (host.exportTask ? [host.exportTask] : [])
  const tracked = ownTask ? exportTasks.find(task => task.taskId === ownTask) : exportTasks.find(task => !task.sessionId)
  // A task's own transitions end the export; one already finished when the editor opens stays quiet.
  const previousTask = useRef(tracked && { taskId: tracked.taskId, status: tracked.status })
  useEffect(() => {
    const previous = previousTask.current
    previousTask.current = tracked && { taskId: tracked.taskId, status: tracked.status }
    if (!tracked || (previous?.taskId === tracked.taskId && previous.status === tracked.status)) return
    if (tracked.status === 'succeeded') setToast('done')
    if (tracked.status === 'failed') {
      // Cancelling is the author's choice, so it ends quietly instead of as a failure.
      if (exportCancelled(tracked.error)) { setError(null); setToast('cancelled') }
      else {
        setError(tracked.error)
        // Retry repeats the failed task's own record (range and options), also after the editor was reopened.
        setRetry(failedExportRetry(tracked))
        setToast('failed')
      }
    }
  }, [tracked])
  const interchangeTasks = host.interchange?.tasks ?? []
  const latestInterchange = interchangeTasks[0]
  const interchangeRunning = latestInterchange?.status === 'queued' || latestInterchange?.status === 'running'
  // Only a transition seen here counts; an export that had already finished when the editor opened stays quiet
  const previousInterchange = useRef(latestInterchange && { taskId: latestInterchange.taskId, status: latestInterchange.status })
  useEffect(() => {
    const previous = previousInterchange.current
    previousInterchange.current = latestInterchange && { taskId: latestInterchange.taskId, status: latestInterchange.status }
    // With the dialog open the author sees the end there
    if (!latestInterchange || interchangeOpen || !interchangeEnded(previous, latestInterchange)) return
    setInterchangeToast(latestInterchange.taskId)
    setInterchangeFollow(latestInterchange.taskId)
  }, [latestInterchange?.taskId, latestInterchange?.status, interchangeOpen])
  const openInterchange = (follow?: string) => {
    setMenuOpen(false); setExportMenu(false); setSnapshotsOpen(false); setReviewOpen(false)
    if (follow) setInterchangeFollow(follow)
    setInterchangeToast(null)
    setInterchangeOpen(true)
  }
  const closeInterchange = () => { setInterchangeOpen(false); setInterchangeFollow(null) }
  // A toast that goes away without opening the dialog leaves nothing to follow
  const dismissInterchangeToast = () => { setInterchangeToast(null); setInterchangeFollow(null) }
  const revealInterchange = async (taskId: string) => {
    const reveal = latest.current.host.interchange?.reveal
    let revealed = false
    try { revealed = !!reveal && await reveal(taskId) } catch { revealed = false }
    // Where no file manager opens, the result in the dialog has the path to copy
    if (revealed) dismissInterchangeToast()
    else openInterchange(taskId)
  }
  useEffect(() => setTitle(host.node.title ?? m.timeline), [host.node.title, m.timeline])
  useEffect(() => {
    // A drag, trim, marquee or scrub holds a pointer; follow waits for the release and then looks once
    const tracker = trackPointers(window, () => afterPointer.current?.())
    pointers.current = tracker
    return () => { tracker.dispose(); pointers.current = null }
  }, [])
  useEffect(() => {
    if (!followPlayhead) return
    let previous: string | undefined
    const look = () => {
      const { draft, selection } = followState.current
      // A focused field may hold a draft for the selected clip; changing the selection under it would be a surprise
      const interacting = !!pointers.current?.held() || isTextEntry(document.activeElement)
      const step = followStep(draft.doc, clock.now(), { enabled: true, interacting, hold: followHold.current, selection, previous })
      followHold.current = false
      previous = step.previous
      if (step.select) select(step.select)
    }
    afterPointer.current = look
    // Paints per frame only while playing; the comparison against previous keeps select() to clip changes
    const unsubscribe = subscribePlaybackFrames(clock, look)
    return () => { unsubscribe(); afterPointer.current = null }
  }, [clock, followPlayhead])
  useEffect(() => { if (selection.length) setInspectorOpen(true) }, [selection])
  useEffect(() => {
    closeButton.current?.focus()
  }, [])
  useEffect(() => {
    const clamp = () => setSplit(height => Math.max(200, Math.min(height, window.innerHeight * 0.7)))
    window.addEventListener('resize', clamp)
    return () => { window.removeEventListener('resize', clamp) }
  }, [])
  const afterFlush = useCallback(async (retry = false) => {
    if (latest.current.draft.saveError && !retry) throw latest.current.draft.saveError
    await latest.current.draft.flush()
    // The draft's committed revision reaches React before the export reads it.
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    return !latest.current.draft.conflict
  }, [])
  useSaver(async () => {
    await latest.current.draft.flush()
    return latest.current.draft.saveState === 'saved'
  })
  const finishExit = useCallback((nodeId?: string) => {
    latest.current.clock.pause()
    if (nodeId) latest.current.host.showOnCanvas(nodeId)
    else latest.current.host.onClose()
  }, [])
  const leave = useCallback(async (nodeId?: string, retry = false) => {
    setError(null)
    try {
      if (!await afterFlush(retry)) return
      finishExit(nodeId)
    } catch (cause) { setError(cause); setPendingExit(nodeId ? { nodeId } : {}) }
  }, [afterFlush, finishExit])
  const close = () => leave()
  const navigate = (nodeId: string) => leave(nodeId)
  const wrappedHost = useMemo(() => ({ ...host, showOnCanvas: (nodeId: string) => { void leave(nodeId) } }), [host, leave])
  /** A caption found by search: here on the timeline, or its own timeline on the canvas, which saves and closes this one */
  const seekCaption = (hit: Extract<MediaSearchHit, { kind: 'caption' }>) => {
    if (hit.nodeId !== host.node.nodeId) { void navigate(hit.nodeId); return }
    setMonitor('timeline')
    holdFollow()
    clock.pause()
    clock.seek(captionTime(draft.doc, hit))
  }
  // RFC 0058 2.6: review notes; opening one shows its moment on the timeline, never in the source monitor
  const commentList = useTimelineComments(host.comments)
  const [commentsOpen, setCommentsOpen] = useState(false)
  const [activeComment, setActiveComment] = useState<string | null>(null)
  const seekTimeline = (ms: number) => { setMonitor('timeline'); holdFollow(); clock.pause(); clock.seek(ms) }
  const seekComment = (thread: TimelineCommentThread) => { setActiveComment(thread.threadId); seekTimeline(commentSpan(thread).startMs) }
  const openComment = (thread: TimelineCommentThread) => { setMenuOpen(false); setExportMenu(false); setSnapshotsOpen(false); setReviewOpen(false); setCommentsOpen(true); seekComment(thread) }
  // Another header popover takes the place of this one
  useEffect(() => { if (menuOpen || exportMenu || snapshotsOpen || reviewOpen) setCommentsOpen(false) }, [menuOpen, exportMenu, snapshotsOpen, reviewOpen])
  const seekRequest = host.seekRequest
  const sought = useRef<number | null>(null)
  useEffect(() => {
    if (!seekRequest || sought.current === seekRequest.seq) return
    sought.current = seekRequest.seq
    seekTimeline(seekRequest.ms)
    // seekTimeline only reads the clock and state setters
  }, [seekRequest?.seq])
  const parts = { host: wrappedHost, draft: shown, clock, placementGestures, selection, select, holdFollow, tracks }
  const compareSnapshot = async (snapshotId: string) => {
    const snapshots = latest.current.host.snapshots
    if (!snapshots) return
    setSnapshotNotice(null)
    try {
      const view = await snapshots.get(snapshotId)
      select([])
      editCrop(null)
      proposalReview.exit()
      setCompare({ view, side: 'b' })
      setSnapshotsOpen(false)
    } catch (cause) { setSnapshotNotice({ kind: 'error', error: cause }) }
  }
  const showSide = (side: 'a' | 'b') => {
    if (!compare || compare.side === side) return
    // Clip IDs of one side mean nothing on the other; the playhead stays, so the same moment is compared.
    select([])
    editCrop(null)
    setCompare({ ...compare, side })
  }
  const exitCompare = () => { if (compare?.side === 'b') { select([]); editCrop(null) } setCompare(null) }
  /**
   * Replaces draft A with the snapshot as one ordinary edit: one undo step brings A back, and the save goes through
   * timeline.set with A's base revision, so a newer revision elsewhere turns into the usual conflict, never an overwrite.
   * The snapshot is reread first, so a source deleted since the panel opened is reported instead of breaking the draft.
   */
  const restoreSnapshot = async (snapshotId: string) => {
    const snapshots = latest.current.host.snapshots
    if (!snapshots) return
    setSnapshotNotice(null)
    // The A the author chose to replace, captured at the click: the read below is async, and a remote revision the
    // draft adopts or an edit made meanwhile must refuse the restore rather than be overwritten by it.
    const base = latest.current.draft.doc
    let view: TimelineSnapshotView
    try { view = await snapshots.get(snapshotId) } catch (cause) { setSnapshotNotice({ kind: 'error', error: cause }); return }
    if (!view.restorable) {
      setCompare(previous => previous?.view.snapshotId === view.snapshotId ? { ...previous, view } : previous)
      setSnapshotNotice({ kind: 'blocked', view })
      return
    }
    const { status: result, undoDepth } = latest.current.draft.replace(view.doc, base)
    if (result === 'same') { setCompare(null); setSnapshotsOpen(false); setSnapshotNotice({ kind: 'identical' }); return }
    if (result === 'changed') { setSnapshotNotice({ kind: 'changed' }); return }
    if (result === 'locked') { setSnapshotNotice({ kind: 'locked' }); return }
    if (result !== 'replaced') { setSnapshotNotice({ kind: 'conflict' }); return }
    select([])
    editCrop(null)
    setCompare(null)
    setSnapshotsOpen(false)
    setSnapshotNotice({ kind: 'restored', name: view.name, depth: undoDepth, doc: view.doc })
  }
  // A later edit, or an undo of the restore itself, makes the notice's Undo revert something else; it then goes away.
  const restoreOnTop = snapshotNotice?.kind === 'restored' && draft.undoDepth === snapshotNotice.depth && sameDocument(draft.doc, snapshotNotice.doc)
  const compareName = compare ? snapshotList.snapshots.find(snapshot => snapshot.snapshotId === compare.view.snapshotId)?.name ?? compare.view.name : ''
  /** `chosen` replaces the Export options choices, as when Retry repeats a failed task's own options */
  const runExport = async (span?: TimeSpan, chosen?: TimelineExportParams) => {
    if (exporting || busy || !latest.current.host.export) return
    // Options go only to hosts that honour them, and only when changed, so a default export sends what it always sent.
    const picked = chosen ?? (audioOnly ? { audioOnly } : quality !== 'standard' ? { quality } : {})
    const options: TimelineExportParams = latest.current.host.exportOptions ? picked : {}
    setError(null)
    setToast(null)
    setExportMenu(false)
    setExporting(true)
    setRetry({ ...(span ? { range: span } : {}), options })
    setSubmittedTask(null)
    try {
      if (!await afterFlush()) return
      const run = latest.current.host.export
      if (!run) return
      // I1: an In/Out range (issue #35) composes with the options; a default full export passes none at all
      const request = { ...(span ? { range: span } : {}), ...options }
      const started = (taskId: string) => { setSubmittedTask(taskId); setOwnTask(taskId) }
      await run(latest.current.draft.baseRevision, Object.keys(request).length ? request : undefined, started)
      setToast('done')
    } catch (cause) {
      if (exportCancelled(cause)) { setError(null); setToast('cancelled') }
      else { setError(cause); setToast('failed') }
    }
    finally { setExporting(false); setSubmittedTask(null) }
  }
  /** Saves the draft for an editable export; the committed revision, or undefined when the editor shows why not */
  const prepareInterchange = useCallback(async () => {
    setError(null)
    try { return await afterFlush() ? latest.current.draft.baseRevision : undefined } catch (cause) { setError(cause); return undefined }
  }, [afterFlush])
  const activeTask = tracked?.status === 'queued' || tracked?.status === 'running' ? tracked : undefined
  const busy = exporting || !!activeTask
  // While this editor's own export runs, Cancel stops exactly that task; reopened during the author's export, that one.
  const cancelTarget = exporting ? submittedTask : activeTask?.taskId ?? null
  // Idempotent on the server: a task that finished meanwhile stays finished, and its own result decides the toast.
  const cancelExport = async () => {
    const cancel = latest.current.host.cancelExport
    if (!cancel || !cancelTarget || cancelling) return
    setCancelling(true)
    try { await cancel(cancelTarget) } catch (cause) { setError(cause) }
    finally { setCancelling(false) }
  }
  useEffect(() => {
    if (!root.current?.contains(document.activeElement)) closeButton.current?.focus()
  }, [busy, draft.conflict, menuOpen, outputOpen, exportMenu, snapshotsOpen, reviewOpen, proposalReview.step, viewingB, interchangeOpen, qcTaskId])
  const exported = latestExport(host.nodes, host.node.nodeId)
  // Newest first; an Agent's export of this timeline counts too. Tasks of older builds have no report.
  const measuredTask = exportTasks.find(task => task.qcReport)
  const qcTask = qcTaskId ? exportTasks.find(task => task.taskId === qcTaskId) : undefined
  const openQc = (taskId: string) => { setMenuOpen(false); setExportMenu(false); setSnapshotsOpen(false); setReviewOpen(false); setQcTaskId(taskId) }
  const closeQc = () => { setQcTaskId(null); moreToggle.current?.focus() }
  const interchangeAvailable = [...draft.doc.tracks, ...(draft.doc.textTracks ?? [])].some(track => track.clips.length) && !draft.conflict && !viewingB
  // Named for OTIO while it is the only format; neutral once the dialog offers a choice
  const interchangeLabel = interchangeFormats().length > 1 ? im.menuItemAny : im.menuItem
  const interchangeToastTask = interchangeToast ? interchangeTasks.find(task => task.taskId === interchangeToast) : undefined
  const interchangeToastOutcome = interchangeOutcome(interchangeToastTask)
  // The toast names what was just exported, an In/Out excerpt included; the menu keeps the whole-timeline export
  const finished = tracked?.status === 'succeeded' ? host.nodes.find(node => node.nodeId === tracked.nodeIds?.[0]) : undefined
  const justExported = finished ?? latestExport(host.nodes, host.node.nodeId, { excerpts: true })
  const rename = async () => {
    const next = title.trim()
    if (host.rename && next !== (host.node.title ?? m.timeline)) {
      try { await host.rename(next) } catch (cause) { setError(cause) }
    }
  }
  const fps = effectiveFps(shown.doc.output, firstInfo)
  const rangeExport = exportSpan(range, durationMs)
  const review: ReviewControls = {
    range: shownRange, loop,
    toggleLoop: () => setLoop(on => !on),
    markIn: () => setRange(previous => markIn(previous, clock.now(), timelineDurationMs(latest.current.shown.doc))),
    markOut: () => setRange(previous => markOut(previous, clock.now(), timelineDurationMs(latest.current.shown.doc))),
    clear: () => setRange(NO_RANGE),
    setRate: rate => clock.setRate(rate as MonitorRate),
  }
  const canExport = [...draft.doc.tracks, ...(draft.doc.textTracks ?? [])].some(track => track.clips.length) && !draft.conflict && !viewingB
  const toggleSnapshots = () => { setMenuOpen(false); setExportMenu(false); setReviewOpen(false); setSnapshotsOpen(!snapshotsOpen) }
  const toggleReview = () => { setMenuOpen(false); setExportMenu(false); setSnapshotsOpen(false); setReviewOpen(!reviewOpen) }
  const toggleComments = (open: boolean) => { if (open) { setMenuOpen(false); setExportMenu(false); setSnapshotsOpen(false); setReviewOpen(false) } setCommentsOpen(open) }
  const toggleExportMenu = () => { setMenuOpen(false); setSnapshotsOpen(false); setReviewOpen(false); setExportMenu(!exportMenu) }
  // RFC 0060: the header for the command palette; TimelineArea registers the toolbar
  const command = (id: string, text: Pick<Command, 'label' | 'keywords'>, run: () => void, enabled = true): Command =>
    ({ id: `timeline.${id}`, scope: 'timeline', ...text, enabled: () => enabled, run })
  const rangeText = (language: typeof locale) => rangeExport ? messagesFor(timelineShellMessages, language).exportRange(timecode(rangeExport.startMs, fps, format.number), timecode(rangeExport.endMs, fps, format.number)) : ''
  useCommands([
    ...(host.export && !busy ? [
      command('export', commandText(timelineShellMessages, rangeExport ? 'exportFull' : 'export', locale, commandSynonyms.export), () => void runExport(), canExport),
      ...(rangeExport ? [command('export-range', { label: rangeText(locale), keywords: LOCALES.filter(language => language !== locale).map(rangeText).join(', ') }, () => void runExport(rangeExport), !draft.conflict && !viewingB)] : []),
      ...(host.exportOptions ? [command('export-options', commandText(timelineShellMessages, 'exportOptions', locale, commandSynonyms.export), toggleExportMenu, !viewingB)] : []),
    ] : []),
    ...(busy && host.cancelExport ? [command('cancel-export', commandText(timelineShellMessages, 'cancelExport', locale, commandSynonyms.cancel), () => void cancelExport(), !!cancelTarget && !cancelling)] : []),
    command('output', commandText(timelineShellMessages, 'output', locale, commandSynonyms.output), () => setOutputOpen(!outputOpen), !viewingB),
    ...(host.snapshots ? [command('snapshots', commandText(snapshotMessages, 'snapshots', locale, commandSynonyms.snapshots), toggleSnapshots)] : []),
    ...(host.review ? [command('review', commandText(reviewMessages, 'review', locale, commandSynonyms.review), toggleReview)] : []),
    ...(host.comments && commentList.supported ? [command('comments', commandText(commentMessages, 'comments', locale, commandSynonyms.comments), () => toggleComments(!commentsOpen))] : []),
    command('download', commandText(timelineShellMessages, 'download', locale, commandSynonyms.download), () => { if (exported) host.download(exported) }, !!exported),
    command('show-on-canvas', commandText(timelineShellMessages, 'showOnCanvas', locale, commandSynonyms.canvas), () => { if (exported) void navigate(exported.nodeId) }, !!exported),
    command('close', commandText(timelineShellMessages, 'closeEditor', locale, commandSynonyms.close), () => void close()),
  ])
  const resize = (value: number) => {
    const height = Math.max(200, Math.min(window.innerHeight * 0.7, value))
    setSplit(height)
    try { localStorage.setItem('vis.timeline.split', String(height)) } catch {}
  }
  return <TransformEditorContext value={transformEditor}><div ref={root} data-saves-itself="" tabIndex={-1} className="vis-tl-editor" role="dialog" aria-modal="true" aria-label={host.node.title ?? m.timeline}
    onPointerDownCapture={event => {
      if (!(event.target instanceof Element)) return
      const focusable = event.target.closest('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex], [contenteditable="true"]')
      if (!focusable || focusable === root.current) root.current?.focus({ preventScroll: true })
    }} onKeyDown={event => {
    const modal = innerModal<HTMLElement>(root.current)
    // Keys a modal dialog did not use stop here: no transport or range key behind it, and no undo on the canvas
    if (modal) event.stopPropagation()
    if (event.key === 'Tab') {
      const scope = modal ?? root.current!
      const stops = [...scope.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex="0"]')].filter(element => element.getClientRects().length)
      const target = tabTarget<HTMLElement>(scope, stops, document.activeElement as HTMLElement | null, event.shiftKey)
      if (target) { event.preventDefault(); target.focus() }
      return
    }
    if (modal) return
    // The open export options take Escape wherever focus is (often their own toggle), so it never closes the editor.
    if (event.key === 'Escape' && exportMenu && !event.nativeEvent.isComposing) { event.preventDefault(); setExportMenu(false); exportToggle.current?.focus(); return }
    if (event.key === 'Escape' && snapshotsOpen && !event.nativeEvent.isComposing) { event.preventDefault(); setSnapshotsOpen(false); snapshotsToggle.current?.focus(); return }
    if (event.key === 'Escape' && reviewOpen && !event.nativeEvent.isComposing) { event.preventDefault(); setReviewOpen(false); reviewToggle.current?.focus(); return }
    if (event.defaultPrevented || event.nativeEvent.isComposing) return
    if (event.key === 'Escape' && commentsOpen) { event.preventDefault(); setCommentsOpen(false); return }
    if (event.key === 'Escape' && cropId) { event.preventDefault(); editCrop(null); return }
    if (event.key === 'Escape' && document.fullscreenElement) {
      event.preventDefault()
      void document.exitFullscreen()
      return
    }
    // Sliders keep their own arrow keys, so every form control is excluded here, not only text entry
    if (isTextEntry(event.target) || (event.target instanceof HTMLElement && event.target.matches('input, textarea, select'))) return
    const marking = rangeAction(event)
    if (marking) {
      event.preventDefault()
      if (marking === 'in') review.markIn()
      else if (marking === 'out') review.markOut()
      else review.clear()
      return
    }
    if (event.altKey || event.metaKey || event.ctrlKey) return
    const fps = effectiveFps(latest.current.shown.doc.output, firstInfo)
    const transport = transportAction(event, fps)
    if (transport) {
      event.preventDefault()
      applyTransport(clock, transport)
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      clock.seek(event.key === 'Home' ? 0 : timelineDurationMs(shown.doc))
    } else if (event.key === 'Escape' && sourceActive && !selection.length) {
      // Also with the focus outside the monitor, as after a click on the ruler: closing here would drop every source mark
      event.preventDefault()
      leaveSource()
    } else if (event.key === 'Escape' && compare && !selection.length) {
      event.preventDefault()
      exitCompare()
    } else if (event.key === 'Escape' && proposalReview.compare && !selection.length) {
      event.preventDefault()
      if (proposalReview.compare.side === 'b') select([])
      proposalReview.exit()
    } else if (event.key === 'Escape' && !selection.length) {
      event.preventDefault()
      void close()
    }
  }}>
    <header className="vis-tl-header">
      <button ref={closeButton} className="vis-icon-button" aria-label={m.closeEditor} onClick={() => void close()}><PlayerIcon kind="back" /></button>
      <input className="vis-tl-title" aria-label={m.title} value={title} readOnly={!host.rename} onChange={event => setTitle(event.target.value)} onBlur={() => void rename()} onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur() }} />
      <div className="vis-tl-output-anchor">
        <button className="vis-tl-metadata" aria-label={m.output} aria-expanded={outputOpen && !viewingB} disabled={viewingB} onClick={() => setOutputOpen(!outputOpen)}>
          {timecode(shownDuration, fps, format.number)} · {outputDescription(shown.doc.output, firstInfo, format.number, m)}
        </button>
        {outputOpen && !viewingB ? <div className="vis-popover vis-tl-output-popover"><OutputSettings {...parts} onDone={() => setOutputOpen(false)} /></div> : null}
      </div>
      <span className={`vis-tl-save is-${draft.saveState}`} role="status"><i />{m[draft.saveState]}</span>
      {host.snapshots ? <div className="vis-tl-snapshots-anchor">
        <button ref={snapshotsToggle} className="vis-tl-snapshots-toggle" title={sm.snapshotsTitle} aria-haspopup="dialog" aria-expanded={snapshotsOpen} onClick={toggleSnapshots}>
          {sm.snapshots}{snapshotList.snapshots.length ? <span className="vis-tl-snapshots-badge" aria-hidden="true">{format.number(snapshotList.snapshots.length)}</span> : null}
        </button>
        {snapshotsOpen ? <SnapshotsPanel snapshots={host.snapshots} list={snapshotList} current={draft.doc} comparingId={compare?.view.snapshotId}
          duration={ms => timecode(ms, fps, format.number)}
          onCompare={id => void compareSnapshot(id)} onRestore={id => void restoreSnapshot(id)}
          onSaved={name => setSnapshotNotice({ kind: 'saved', name })}
          onClose={() => { setSnapshotsOpen(false); snapshotsToggle.current?.focus() }} /> : null}
      </div> : null}
      {host.review ? <div className="vis-tl-snapshots-anchor">
        <button ref={reviewToggle} className="vis-tl-snapshots-toggle" title={rm.reviewTitle} aria-haspopup="dialog" aria-expanded={reviewOpen} onClick={toggleReview}>
          {rm.review}{reviewList.proposals.length ? <span className="vis-tl-snapshots-badge is-attention" aria-hidden="true">{format.number(reviewList.proposals.length)}</span> : null}
        </button>
        {reviewOpen ? <ReviewPanel review={host.review} list={reviewList} flow={proposalReview} comments={{ list: commentList, seek: seekComment, fps }} onClose={() => { setReviewOpen(false); reviewToggle.current?.focus() }} /> : null}
      </div> : null}
      {host.comments ? <CommentsControl comments={host.comments} list={commentList} clock={clock} range={shownRange} durationMs={shownDuration} fps={fps} viewOnly={viewingB}
        open={commentsOpen} onOpen={toggleComments}
        active={activeComment} onActive={setActiveComment} seek={seekComment} /> : null}
      <div className="vis-tl-more">
        <button ref={moreToggle} className="vis-icon-button" aria-label={m.more} aria-expanded={menuOpen} onClick={() => { setExportMenu(false); setSnapshotsOpen(false); setReviewOpen(false); setMenuOpen(!menuOpen) }}><PlayerIcon kind="more" /></button>
        {menuOpen ? <div className="vis-popover" role="menu">
          <button role="menuitem" disabled={!exported} onClick={() => { if (exported) host.download(exported); setMenuOpen(false) }}>{m.download}</button>
          <button role="menuitem" disabled={!exported} onClick={() => { if (exported) void navigate(exported.nodeId) }}>{m.showOnCanvas}</button>
          {measuredTask ? <button role="menuitem" onClick={() => openQc(measuredTask.taskId)}>{qm.openLatest}</button> : null}
          {/* The editable export lives under Export options; a host without them keeps it here */}
          {host.interchange && !host.exportOptions ? <button role="menuitem" disabled={!interchangeAvailable}
            onClick={() => openInterchange()}>{interchangeLabel}</button> : null}
        </div> : null}
      </div>
      {interchangeRunning && !interchangeOpen ? <button className="vis-tl-interchange-running" onClick={() => openInterchange()}>
        <progress max={1} value={latestInterchange.progress ?? 0} aria-hidden="true" />{im.backgroundRunning(format.number(Math.round((latestInterchange.progress ?? 0) * 100)))}
      </button> : null}
      {busy ? <>
        <span className="vis-tl-export-progress" role="status"><progress max={1} value={tracked?.progress ?? 0} />{m.exporting(format.number(Math.round((tracked?.progress ?? 0) * 100)))}</span>
        {/* Enabled once the task exists; before that the request is still being flushed and submitted */}
        {host.cancelExport ? <button className="vis-tl-export-cancel" disabled={!cancelTarget || cancelling} onClick={() => void cancelExport()}>{m.cancelExport}</button> : null}
      </> :
        host.export ? <div className="vis-tl-export">
          {rangeExport ? <button className="vis-tl-export-range" disabled={!!draft.conflict || viewingB} onClick={() => void runExport(rangeExport)}>
            {m.exportRange(timecode(rangeExport.startMs, fps, format.number), timecode(rangeExport.endMs, fps, format.number))}
          </button> : null}
          <button className="is-primary" disabled={!canExport} onClick={() => void runExport()}>{rangeExport ? m.exportFull : m.export}</button>
          {host.exportOptions ? <>
            <button ref={exportToggle} className="is-primary vis-tl-export-toggle" aria-label={m.exportOptions} aria-haspopup="dialog" aria-expanded={exportMenu} disabled={viewingB} onClick={toggleExportMenu}><PlayerIcon kind="chevron" /></button>
            {exportMenu ? <div className="vis-popover vis-tl-export-popover" role="dialog" aria-label={m.exportOptions} onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setExportMenu(false); exportToggle.current?.focus() } }}>
              <fieldset><legend>{m.exportFormat}</legend>
                <label><input type="radio" name="vis-tl-export-format" checked={!audioOnly} onChange={() => setAudioOnly(false)} />{m.exportVideo}</label>
                <label><input type="radio" name="vis-tl-export-format" checked={audioOnly} onChange={() => setAudioOnly(true)} />{m.exportAudio}</label>
              </fieldset>
              <fieldset disabled={audioOnly}><legend>{m.exportQuality}</legend>
                {(['draft', 'standard', 'high'] as const).map(level => <label key={level}><input type="radio" name="vis-tl-export-quality" checked={quality === level} onChange={() => setQuality(level)} />
                  {level === 'draft' ? m.qualityDraft : level === 'standard' ? m.qualityStandard : m.qualityHigh}</label>)}
                {audioOnly ? <p className="vis-tl-export-hint">{m.qualityAudioHint}</p> : null}
              </fieldset>
              {host.interchange ? <>
                <hr className="vis-tl-export-divider" />
                <button className="vis-tl-export-interchange" disabled={!interchangeAvailable} onClick={() => openInterchange()}>{interchangeLabel}</button>
              </> : null}
            </div> : null}
          </> : null}
        </div> : null}
    </header>
    {(draft.saveError || (error && !toast)) ? <div className="vis-tl-error" role="alert">
      <span>{describeError(draft.saveError || error, locale)}</span>
      {pendingExit ? <>
        <button disabled={draft.saveState === 'saving'} onClick={() => void leave(pendingExit.nodeId, true)}>{m.retry}</button>
        <button disabled={draft.saveState === 'saving'} onClick={() => finishExit(pendingExit.nodeId)}>{m.closeWithoutSaving}</button>
      </> : null}
    </div> : null}
    {compare ? <div className={`vis-tl-compare${viewingB ? ' is-b' : ''}`} role="region" aria-label={sm.compareBanner}>
      <span className="vis-tl-compare-label" role="status">{viewingB ? sm.viewingB(compareName) : sm.viewingA(compareName)}</span>
      <span className="vis-tl-ab" role="group" aria-label={sm.switchSide}>
        <button aria-pressed={!viewingB} aria-label={sm.sideATitle} title={sm.sideATitle} onClick={() => showSide('a')}>{sm.sideA}</button>
        <button aria-pressed={viewingB} aria-label={sm.sideBTitle} title={sm.sideBTitle} onClick={() => showSide('b')}>{sm.sideB}</button>
      </span>
      {viewingB ? <span className="vis-tl-compare-hint">{sm.readOnlyHint}</span> : null}
      <IssueLines issues={snapshotIssueSummary(compare.view.issues)} />
      <span className="vis-tl-compare-actions">
        <button className="is-primary" disabled={!compare.view.restorable || !!draft.conflict} onClick={() => void restoreSnapshot(compare.view.snapshotId)}>{sm.restoreAsCurrent}</button>
        <button onClick={exitCompare}>{sm.exitCompare}</button>
      </span>
    </div> : null}
    {host.relink ? <SourceRelink host={host} relink={host.relink} draft={draft} locked={locked} readOnly={viewingB} /> : null}
    {proposalReview.compare ? <ReviewBanner flow={proposalReview} compare={proposalReview.compare} /> : null}
    {proposalReview.notice ? <ReviewNoticeBar notice={proposalReview.notice} onDismiss={proposalReview.dismiss} /> : null}
    {snapshotNotice ? <div className={`vis-tl-snapshot-notice${snapshotNotice.kind === 'saved' || snapshotNotice.kind === 'restored' || snapshotNotice.kind === 'identical' ? '' : ' is-error'}`}
      role={snapshotNotice.kind === 'saved' || snapshotNotice.kind === 'restored' || snapshotNotice.kind === 'identical' ? 'status' : 'alert'}>
      {snapshotNotice.kind === 'blocked' ? <><span>{sm.restoreBlocked}</span><IssueLines issues={snapshotIssueSummary(snapshotNotice.view.issues)} /></> :
        <span>{snapshotNotice.kind === 'error' ? describeError(snapshotNotice.error, locale) : snapshotNotice.kind === 'identical' ? sm.identical
          : snapshotNotice.kind === 'locked' ? sm.restoreLocked : snapshotNotice.kind === 'changed' ? sm.restoreChanged : snapshotNotice.kind === 'conflict' ? sm.restoreConflict
          : snapshotNotice.kind === 'saved' ? sm.saved(snapshotNotice.name) : sm.restored(snapshotNotice.name)}</span>}
      {restoreOnTop ? <button disabled={viewingB} onClick={() => { latest.current.draft.undo(); setSnapshotNotice(null) }}>{sm.undo}</button> : null}
      <button aria-label={m.dismiss} onClick={() => setSnapshotNotice(null)}>×</button>
    </div> : null}
    <div className={`vis-tl-workspace${viewingB ? ' is-viewing-snapshot' : ''}`}>
      <div className={`vis-tl-upper${inspectorOpen ? ' inspector-open' : ''}`}>
        {/* While B is shown, everything but the preview transport is read-only: inert keeps pointer and focus out */}
        <div className="vis-tl-contents" inert={viewingB}><MediaBin {...parts} onOpenSource={openSource} onSeekCaption={seekCaption} /></div>
        <div className="vis-tl-monitor">
          {source ? <div className="vis-tl-monitor-tabs" role="tablist" aria-label={em.monitor} onKeyDown={event => {
            if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
            event.preventDefault()
            const next = sourceActive ? 'timeline' : 'source'
            if (next === 'source' && viewingB) return
            setMonitor(next)
            ;(next === 'source' ? sourceTab : timelineTab).current?.focus()
          }}>
            {/* Choosing Source hands it the keyboard, so I and O mark what the author now looks at */}
            <button ref={sourceTab} role="tab" aria-selected={sourceActive} aria-controls="vis-tl-source-monitor" tabIndex={sourceActive ? 0 : -1} disabled={viewingB} onClick={showSource}>{em.sourceTab}</button>
            <button ref={timelineTab} role="tab" aria-selected={!sourceActive} tabIndex={sourceActive ? -1 : 0} onClick={() => setMonitor('timeline')}>{em.timelineTab}</button>
          </div> : null}
          <div className="vis-tl-monitor-body">
            <div className="vis-tl-monitor-timeline" inert={sourceActive}><Preview {...parts} ref={picturePreview} review={review} /></div>
            {source ? <SourceMonitor key={source.assetVersionId} host={host} source={source} active={sourceActive} focusRequest={sourceFocus} seekRequest={sourceSeek} shots={shotLibrary?.of(source)} onLeave={leaveSource}
              marks={threePoint.marks} onMarks={marks => setSourceMarks(previous => withMarks(previous, source.assetVersionId, marks))} /> : null}
          </div>
        </div>
        <aside className="vis-tl-inspector-panel" inert={viewingB}>
          <button className="vis-icon-button vis-tl-panel-toggle" aria-label={m.inspector} aria-expanded={inspectorOpen} onClick={() => setInspectorOpen(!inspectorOpen)}><PlayerIcon kind="panel" /></button>
          <Inspector {...parts} previewPicture={previewPicture} />
        </aside>
      </div>
      <div className="vis-tl-splitter" role="separator" tabIndex={0} aria-label={m.resize} aria-orientation="horizontal" aria-valuemin={200} aria-valuemax={Math.round(window.innerHeight * 0.7)} aria-valuenow={Math.round(split)}
        onKeyDown={event => { if (event.key === 'ArrowUp' || event.key === 'ArrowDown') { event.preventDefault(); event.stopPropagation(); resize(split + (event.key === 'ArrowUp' ? 20 : -20)) } }}
        onPointerDown={event => {
          event.currentTarget.setPointerCapture(event.pointerId)
        }} onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) resize(window.innerHeight - event.clientY) }}
        onPointerUp={event => event.currentTarget.releasePointerCapture(event.pointerId)} />
      <div className="vis-tl-bottom" style={{ height: split }} inert={viewingB}><TimelineArea {...parts} followPlayhead={followPlayhead} onFollowPlayhead={setFollowPlayhead} reviewRange={range} threePoint={threePoint} {...(host.comments ? { comments: { list: commentList, active: activeComment, onOpen: openComment } } : {})} /></div>
    </div>
    {toast ? <div className="vis-tl-toast" role={toast === 'failed' ? 'alert' : 'status'}>
      <span>{toast === 'done' ? m.exported : toast === 'cancelled' ? m.exportCancelled : describeError(error, locale)}</span>
      {toast === 'done' ? <button disabled={!justExported} onClick={() => { if (justExported) void navigate(justExported.nodeId) }}>{m.showOnCanvas}</button> : toast === 'failed' && host.export ? <button onClick={() => void runExport(retry.range, retry.options ?? {})}>{m.retry}</button> : null}
      {toast === 'done' && tracked?.status === 'succeeded' && tracked.qcReport ? <button onClick={() => openQc(tracked.taskId)}>{qm.open}</button> : null}
      <button aria-label={m.dismiss} onClick={() => setToast(null)}>×</button>
    </div> : null}
    {interchangeToastTask && !toast ? <div className="vis-tl-toast" role={interchangeToastTask.status === 'succeeded' ? 'status' : 'alert'}>
      <span>{interchangeToastTask.status === 'succeeded' ? im.backgroundDone : im.backgroundFailed(describeError(interchangeToastOutcome?.kind === 'failed' ? interchangeToastOutcome.error : null, locale))}</span>
      {interchangeToastTask.status === 'succeeded' && host.interchange?.reveal ? <button onClick={() => void revealInterchange(interchangeToastTask.taskId)}>{im.openFolder}</button> : null}
      <button onClick={() => openInterchange(interchangeToastTask.taskId)}>{im.viewResult}</button>
      <button aria-label={m.dismiss} onClick={dismissInterchangeToast}>×</button>
    </div> : null}
    <ReviewDialog flow={proposalReview} />
    {qcTask?.qcReport ? <QcReportDialog report={qcTask.qcReport} range={qcTask.range} doc={draft.doc} openRevision={draft.baseRevision}
      time={ms => timecode(ms, fps, format.number)}
      // The dialog covers the picture, so going to a moment also closes it
      onSeek={ms => { clock.seek(ms); closeQc() }}
      copyText={text => host.interchange?.copyText ? host.interchange.copyText(text) : navigator.clipboard.writeText(text)} onClose={closeQc} /> : null}
    {interchangeOpen && host.interchange ? <InterchangeDialog host={host.interchange} prepare={prepareInterchange} onClose={closeInterchange} followTaskId={interchangeFollow ?? undefined} /> : null}
  </div></TransformEditorContext>
})
