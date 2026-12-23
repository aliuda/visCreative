import type { PlacementGestures } from './overlay/gesture'
import type { AssetKind, FontRef, FontView, InterchangeFormat, MediaBeats, MediaKind, MediaPreview, MediaProxyView, MediaSearchHit, MediaSearchKind, MediaSourceView, MediaTaskView, NodeView, RelinkMatch, ScrubProxy, ShotLabel, ShotLabelOp, ShotsReady, TimelineDoc, TimelineExportParams, TimelineExportRange, TimelineAgentEdit, TimelineCommentThread, TimelineProposalView, TimelineSnapshotSummary, TimelineSnapshotView, Transcript } from '@vis/protocol'
import type { TrackModes } from './model/tracks'

/**
 * Everything the editor needs from its host (apps/web today, apps/desktop later). timeline-ui never
 * calls RPC itself, so the same editor mounts in either shell.
 */
export type TimelineEditorHost = {
  /** The timeline node, live from the canvas view; its main slot holds the committed document and revision */
  node: NodeView
  /** Live project nodes for the media bin, clip sources and exports of this timeline. Hosts may omit unrelated nodes and retain this array when its members are unchanged. */
  nodes: readonly NodeView[]
  /** The most recent export task of this node, if the host knows one (progress, failure) */
  exportTask?: MediaTaskView | undefined
  /**
   * Every timeline.export task of this node the host knows, newest first. The editor follows the author's own task
   * among them, so an Agent's concurrent export never drives its progress, error or Retry. Hosts without it pass
   * exportTask only.
   */
  exportTasks?: readonly MediaTaskView[]
  assetUrl(assetVersionId: string): string
  /** Host route serving a cached filmstrip JPEG; call preview(id, 'filmstrip') first so it exists */
  filmstripUrl(assetVersionId: string): string
  preview(assetVersionId: string, kind: 'peaks' | 'filmstrip'): Promise<MediaPreview>
  /**
   * edit-perf Phase 2: media.scrub when a pointer drag of the playhead begins, for the clips it may cross (later clips
   * are more urgent). A slow clip's answer carries a ready proxy with a playable URL, or none yet. Absent on hosted
   * projects, which always scrub originals.
   */
  scrub?(clips: readonly ScrubRequest[]): Promise<ScrubAnswer[]>
  assetInfo(assetVersionId: string): Promise<{ durationMs?: number; width?: number; height?: number; version?: number; kind?: AssetKind; fps?: number }>
  /** canvas.apply timeline.set; 'conflict' on revision_conflict, rejects on any other error */
  commit(doc: TimelineDoc, expectedRevision: number): Promise<'ok' | 'conflict'>
  /**
   * media.process timeline.export of the given committed revision. Renders the timeline to a video (or audio with
   * options.audioOnly); without it the editor offers no export, as when the host cannot export right now.
   * options.range (issue #35) asks for the In/Out window only and composes with audioOnly and quality; hosts that
   * ignore options export the whole timeline. Settles when the task finishes; rejects with code media.cancelled after
   * cancelExport. `onStarted` receives the submitted task's ID once it exists, which is the only task the editor's
   * Cancel, progress, error and Retry follow.
   */
  export?(expectedRevision: number, options?: TimelineExportRequest, onStarted?: (taskId: string) => void): Promise<void>
  /** True when export honours audioOnly and quality; otherwise the editor offers the default export only */
  exportOptions?: boolean
  /** media.cancel of a queued or running export task; idempotent. Absent: the editor offers no Cancel. */
  cancelExport?(taskId: string): Promise<void>
  /** RFC 0058 1.4: editable timeline export (OTIO) into a folder the author picks. Absent: the editor offers none, as on hosted projects. */
  interchange?: TimelineInterchangeHost
  download(node: NodeView): void
  rename?(title: string): Promise<void>
  /** Close the editor and focus the node on the canvas */
  showOnCanvas(nodeId: string): void
  /** Name of the session that wrote the current revision, when the host can tell; the banner falls back to generic copy */
  lastWriter?(): string | undefined
  /**
   * An undo or redo of the timeline draft went through; the host shows it briefly with `reverse` as the way back. Only for
   * steps that changed the document. The canvas history is another one and must not be touched.
   */
  onHistory?(direction: 'undo' | 'redo', reverse: () => void): void
  /** 0024d: font.list — built-in fonts and the project's font assets (D2) */
  listFonts?(): Promise<FontView[]>
  /** 0024d: URL of a font file for FontFace in the preview, the same file export uses (D2) */
  fontUrl?(font: FontRef): string
  uploadFont?(): Promise<FontView | undefined>
  /** Opens the existing upload flow; absent hides the media bin's Upload button */
  upload?(): void
  /**
   * Pack C: media.analyze audio.silence of a clip's pinned source (audio or a video's soundtrack). Absent when the
   * host cannot analyze; the editor then says so. intervals is null from a backend that predates them.
   */
  analyzeSilence?(source: { nodeId: string; assetVersionId: string }, params: { thresholdDb: number; minSilenceMs: number }): Promise<{ durationMs: number; intervals: { startMs: number; endMs: number }[] | null }>
  /**
   * Issue #28: media.preview beats of an asset version (an audio asset or a video's soundtrack), cached by the host's
   * backend per immutable version. Absent: the editor offers no Detect beats, as on hosts without local analysis.
   */
  detectBeats?(assetVersionId: string): Promise<MediaBeats>
  /**
   * Issue #29: the project library's audio (asset.list kind audio, not archived, used or not). Offered only together
   * with ensureAudioNode; a host with neither shows canvas audio only, with no Library toggle.
   */
  libraryAudio?(): Promise<LibraryAudioItem[]>
  /**
   * Issue #29: a live canvas node whose main slot holds exactly this version: an existing one is reused, otherwise the
   * host creates one first. Clips pin { nodeId, assetVersionId }, and the backend requires the node to exist.
   * Concurrent calls for one version share a single creation. The editor calls release once per resolved call with
   * whether it placed a clip; a node the host created for calls that all placed nothing is removed again.
   */
  ensureAudioNode?(item: LibraryAudioItem): Promise<LibraryAudioSource>
  /** RFC 0024 named snapshots (#45) of this timeline. Absent hides the Snapshots button, as on a hosted project. */
  snapshots?: TimelineSnapshotsHost
  /** RFC 0058 1.3 review of Agent proposals and Agent edits to this timeline. Absent hides the Review button. */
  review?: TimelineReviewHost
  /** Opens the editor straight into reviewing one proposal or undoing one Agent edit; a new seq repeats the request */
  reviewRequest?: TimelineReviewRequest | undefined
  /**
   * #44 Part B: media.transcribe of a clip's pinned source over a source range (the clip's inMs..outMs). Absent on
   * hosts that cannot transcribe, such as a collaboration host; the editor then shows no Transcript panel. Rejects with
   * the backend's reason (media.asr_unavailable and friends) for the editor to explain.
   */
  transcribe?(source: { nodeId: string; assetVersionId: string }, options: { engine: TranscribeChoice; refresh?: boolean; range: { startMs: number; endMs: number } }): Promise<Transcript>
  /** Engines that can run now; absent means unknown, and the editor offers Auto only */
  transcribeEngines?(): Promise<{ openai: boolean; local: boolean }>
  /** RFC 0058 2.2: shots and labels of a video source, and search over timed text. Absent hides both, as on a hosted project. */
  shots?: TimelineShotsHost
  /** RFC 0058 2.4: offline sources, relinking and preview proxies; absent on hosted projects, which then show none of it */
  relink?: TimelineRelinkHost | undefined
  /** RFC 0058 2.6: the author's timed review notes; absent on hosted projects, whose comments live beside the canvas */
  comments?: TimelineCommentsHost | undefined
  /** RFC 0058 2.6: a timed comment opened the editor; each new seq seeks once */
  seekRequest?: { ms: number; seq: number } | undefined
  onClose(): void
}

/**
 * RFC 0058 2.4. Hosts keep one object while the editor is open. None of these calls changes the timeline: the editor
 * does that once, through its draft. Proxies are named by their original version and have no id of their own.
 */
export type TimelineRelinkHost = {
  status(assetVersionIds: readonly string[]): Promise<MediaSourceView[]>
  /** Files or folders by absolute path; none compares only versions already in the project. pending: ask again. */
  scan(assetVersionIds: readonly string[], paths: readonly string[]): Promise<{ status: 'ready'; matches: RelinkMatch[]; files: number; truncated: boolean } | { status: 'pending'; retryAfterMs: number }>
  /** Puts back identical bytes; resolves to every version that is online again */
  restore(assetVersionId: string, path: string): Promise<string[]>
  /** Registers a file as a new version. It has no canvas node yet, so no clip can use it before place. */
  importFile(path: string): Promise<{ assetVersionId: string; kind: MediaKind; durationMs?: number }>
  /** Canvas nodes beside the timeline for versions that no live node shows, all in one canvas step; ids in order */
  place(items: readonly { assetVersionId: string; kind: MediaKind; title: string }[]): Promise<string[]>
  /** The system folder dialog; undefined when closed without choosing, unsupported where none can open */
  pickFolder(): Promise<string | undefined | { unsupported: true }>
  proxies(assetVersionIds: readonly string[]): Promise<MediaProxyView[]>
  /** Without ids, every proxy of the project */
  clearProxies(assetVersionIds?: readonly string[]): Promise<{ freedBytes: number }>
  /** Fires with versions whose file came back, here or elsewhere; returns the unsubscribe */
  subscribe(listener: (assetVersionIds: readonly string[]) => void): () => void
}

/**
 * RFC 0058 2.6 for one timeline slot. Hosts keep one object while the editor is open. Every write is the author's. The
 * calls that change a note carry the revision the author saw; a refusal means reread and keep what was typed.
 */
export type TimelineCommentsHost = {
  /** Every note, resolved ones included, in time order; the host follows nextCursor */
  list(): Promise<{ threads: TimelineCommentThread[]; revision: number }>
  create(input: ({ timeMs: number } | { range: { startMs: number; endMs: number } }) & { body: string }): Promise<TimelineCommentThread>
  edit(threadId: string, expectedRevision: number, body: string): Promise<TimelineCommentThread>
  setResolved(threadId: string, expectedRevision: number, resolved: boolean): Promise<TimelineCommentThread>
  delete(threadId: string, expectedRevision: number): Promise<void>
  /** Fires when a note of this timeline changes, here or elsewhere; returns the unsubscribe */
  subscribe(listener: () => void): () => void
}

/**
 * RFC 0058 2.2. Hosts keep one object while the editor is open. analyze answers one page of media.analyze video.shots;
 * pending asks for the same call again after retryAfterMs. Every write made here is the author's.
 */
export type TimelineShotsHost = {
  analyze(source: { nodeId: string; assetVersionId: string }, cursor?: string): Promise<ShotsReady | { status: 'pending'; retryAfterMs: number }>
  labels(assetVersionId: string): Promise<ShotLabel[]>
  /** The labels this call wrote, not every label of the version */
  write(assetVersionId: string, ops: ShotLabelOp[]): Promise<{ labels: ShotLabel[]; deletedLabelIds: string[] }>
  search(query: string, kinds?: MediaSearchKind[]): Promise<{ hits: MediaSearchHit[]; truncated: boolean }>
  /** Fires with the asset version whose labels changed, here or elsewhere; returns the unsubscribe */
  subscribe(listener: (assetVersionId: string) => void): () => void
}

export type TranscribeChoice = 'auto' | 'openai' | 'local'

/** height is the device-pixel height of the picture the preview shows */
export type ScrubRequest = { assetVersionId: string; fromMs: number; toMs: number; height: number }
export type ScrubAnswer = { state: 'fast' | 'slow' | 'excluded'; proxy?: ScrubProxy & { url: string } }

/** Issue #29: the canvas node a library add pins its clip to */
export type LibraryAudioSource = { nodeId: string; assetVersionId: string; release?(placed: boolean): void }

/** Issue #29: one library audio asset as the media bin lists it; the newest version is what gets added */
export type LibraryAudioItem = {
  assetId: string
  assetVersionId: string
  title: string
  tags: readonly string[]
  durationMs?: number
  /** True when a live canvas node already shows this asset */
  onCanvas: boolean
  /** Every node using the asset when the list was read, if the host knows them all; lets the badge follow removals */
  usageNodeIds?: readonly string[]
}

/**
 * timeline.snapshot* for one timeline slot. Snapshots live beside revision history: saving, renaming or deleting one
 * never changes the document, and the editor restores one as an ordinary, undoable edit of its own draft.
 */
export type TimelineSnapshotsHost = {
  /** Newest first, with the per-timeline cap */
  list(): Promise<{ snapshots: TimelineSnapshotSummary[]; limit: number }>
  /** The document with issues checked against the project now */
  get(snapshotId: string): Promise<TimelineSnapshotView>
  /** Saves `doc`, the editor's working draft, which may be ahead of the committed revision */
  create(input: { name: string; note?: string; doc: TimelineDoc }): Promise<TimelineSnapshotSummary>
  /** note omitted keeps it; null or '' removes it */
  rename(snapshotId: string, input: { name: string; note?: string | null }): Promise<TimelineSnapshotSummary>
  delete(snapshotId: string): Promise<void>
  /** Fires when a snapshot of this timeline is saved, renamed or deleted, here or elsewhere; returns the unsubscribe */
  subscribe(listener: () => void): () => void
}

export type TimelineReviewRequest = ({ proposalId: string } | { operationId: string }) & { seq: number }

/**
 * RFC 0058 1.3 for one timeline slot. Accept and Undo Agent edit run only from the editor, after its draft guard, so an
 * unsaved author draft is never overwritten in the background. Every write carries the revision the author confirmed.
 */
export type TimelineReviewHost = {
  /** Open proposals (pending and stale) and Agent edits of this slot, newest first */
  list(): Promise<{ proposals: TimelineProposalView[]; edits: TimelineAgentEdit[] }>
  /** The candidate document and the live revision it is compared against */
  proposal(proposalId: string): Promise<{ proposal: TimelineProposalView; doc: TimelineDoc; currentRevision: number }>
  accept(proposalId: string, input: { expectedRevision: number; overwrite?: true }): Promise<{ revision?: number | undefined }>
  reject(proposalId: string): Promise<void>
  revert(operationId: string, input: { expectedRevision: number; overwrite?: true }): Promise<{ revision?: number | undefined; removedNodeId?: string | undefined }>
  /** Display name of the session that made a proposal or edit */
  sessionTitle?(sessionId: string | null): string | undefined
  /** Fires when a proposal or the timeline changes, here or elsewhere; returns the unsubscribe */
  subscribe(listener: () => void): () => void
}

/** RFC 0058 1.4: the author's choices for an editable timeline export; the host adds the interface locale */
export type TimelineInterchangeRequest = { format: InterchangeFormat; targetDir: string; referenceRender: boolean }

export type TimelineInterchangeHost = {
  /**
   * The system folder dialog, opened at defaultPath when given; undefined when the author closes it without choosing,
   * unsupported where no system dialog can open (the author pastes a path instead)
   */
  pickFolder(defaultPath?: string): Promise<string | undefined | { unsupported: true }>
  /**
   * timeline.exportInterchange of a committed revision. onStarted receives the task once it exists; settles with the
   * finished task and rejects with the task's error, code media.cancelled after cancel.
   */
  export(expectedRevision: number, request: TimelineInterchangeRequest, onStarted: (taskId: string) => void): Promise<MediaTaskView>
  /** media.cancel; idempotent */
  cancel(taskId: string): Promise<void>
  /** This node's editable export tasks the host knows, newest first; the dialog reads progress from them */
  tasks: readonly MediaTaskView[]
  /** Copies the bundle path; absent hides Copy path */
  copyText?(text: string): Promise<void>
  /**
   * Opens the folder of a succeeded export (fs.reveal by task ID; the server resolves the folder). False where no file
   * manager can be opened; absent hides Open folder
   */
  reveal?(taskId: string): Promise<boolean>
}

/** What the editor asks a host to export: the author's options and, for Export range, the In/Out window */
export type TimelineExportRequest = TimelineExportParams & { range?: TimelineExportRange }

/**
 * Playback position shared by the timeline (playhead, ruler) and the preview player. Readers poll now()
 * from requestAnimationFrame; subscribe only fires on play / pause / seek / end, never per frame.
 */
export type PlaybackClock = {
  now(): number
  playing(): boolean
  play(): void
  pause(): void
  /** Seeks and, while paused, shows the frame under the playhead without audio (scrubbing) */
  seek(ms: number): void
  subscribe(listener: () => void): () => void
  /** Issue #35: monitoring rate the clock advances at; absent means 1x. Never stored in the document. */
  rate?(): number
  /**
   * edit-perf Phase 2: a pointer drag of the ruler or playhead while paused. The preview may show a scrub proxy only
   * between scrub(true) and scrub(false); play also ends it. Notifies on change. Absent: no proxies.
   */
  scrub?(active: boolean): void
  scrubbing?(): boolean
}

export type SaveState = 'saved' | 'saving' | 'unsaved' | 'conflict'
/** undoDepth after the call; with 'replaced' it identifies the replace as the top undo entry */
export type ReplaceResult = { status: 'replaced' | 'same' | 'changed' | 'conflict' | 'locked' | 'invalid'; undoDepth: number }

/** The editor's working copy. Edits apply locally at once and are committed in the background (RFC 0024 §2). */
export type TimelineDraft = {
  doc: TimelineDoc
  /** Revision the local document is based on */
  baseRevision: number
  saveState: SaveState
  saveError: unknown
  /** Set while a commit hit revision_conflict; editing stays disabled until loadTheirs() */
  conflict: { theirs: TimelineDoc; revision: number } | null
  /**
   * Replace the document with an edited copy. `immediate` commits now (pointer-up); otherwise after 500 ms idle (typing).
   * Caption linkage is applied first; returns 'captions' when it refuses the edit, so callers show m.captions, and
   * 'locked' when the linked result would change a locked track's clips. `captionsLinked` marks a document whose
   * caption linkage the caller already applied (paste places new text after the ripple), so it is not applied twice.
   */
  edit(next: TimelineDoc, opts?: { immediate?: boolean; captionsLinked?: boolean }): 'captions' | 'locked' | undefined
  /**
   * Issue #45 restore: replace the whole document with `next` as one undoable, immediately saved edit, but only while
   * the document is still `base`. 'changed' means a remote revision or a local edit arrived since `base` was read.
   */
  replace(next: TimelineDoc, base: TimelineDoc): ReplaceResult
  /** Set while the parts show a read-only snapshot (A/B compare); editing shortcuts then do nothing */
  readOnly?: boolean
  /** Undo entries; a caller that made an edit can tell whether it is still the one Undo would revert */
  undoDepth: number
  /** RFC 0024 d.4 caption linkage toggle, on by default, remembered per timeline node in this browser */
  captionLinkage: boolean
  setCaptionLinkage(on: boolean): void
  undo(): void
  redo(): void
  canUndo: boolean
  canRedo: boolean
  loadTheirs(): void
  /** RFC 0053: keep the local draft and write it over the latest revision */
  keepMine(): void
  /** Commit any pending edit now; the shell awaits it before closing */
  flush(): Promise<void>
  /**
   * RFC 0058 1.3 draft guard: drop unsaved edits and the undo stack after any save in flight settles, keeping what the
   * server acknowledged (or the newer revision a conflict found).
   */
  discard(): Promise<void>
  /**
   * The author confirmed a server-side write (accept, Undo Agent edit) that produced this revision. When it arrives the
   * clean draft loads it like a fresh open instead of reporting a conflict; a draft edited meanwhile still conflicts.
   */
  adopt(revision: number): void
  /**
   * The newest snapshot, including edits made since this one rendered. Async editor actions read the draft through it
   * after an await, so two adds resuming in one turn each see the other's edit. Optional for hand-built drafts in tests.
   */
  latest?(): TimelineDraft
}

/** Props the shell passes to every editor part; selection holds clip IDs */
export type EditorPartProps = {
  host: TimelineEditorHost
  draft: TimelineDraft
  clock: PlaybackClock
  placementGestures?: PlacementGestures
  selection: readonly string[]
  select(clipIds: readonly string[]): void
  /** The next playhead move is an explicit seek (Jump to selected) that follow playhead must not turn into a selection */
  holdFollow?(): void
  /** Solo and lock of this editor session; absent in hosts and tests that mount a part without them */
  tracks?: TrackModes
}
