import { z } from 'zod'
import { mediaShots, ShotsParams, ShotsReady } from './media-shots'
import { mediaRelink } from './media-relink'
import { Id, MediaKind, NodeKind, RequestId, Revision } from './common'
import { TIMELINE_LIMITS, TimelineExportRange } from './timeline'

// 0021: node operation catalog. Components know only these operation IDs, never providers or models.

// Local operations: studiod runs them with ffmpeg; free, and they use neither generation concurrency nor execution slots
export const LocalOperation = z.enum([
  'image.crop', 'image.gridSplit',
  'video.trim', 'video.frame', 'video.extractAudio', 'video.exportMov',
  'audio.trim', 'audio.split', 'audio.speed', 'audio.fade', 'audio.gain', 'audio.normalize',
  // 0024: render a timeline node to a new video / audio node
  'timeline.export',
])
export type LocalOperation = z.infer<typeof LocalOperation>

// Generation operations: available only when a model declares them in providers.list; generate is prompt-based generation for every media kind
export const GenerationOperation = z.enum([
  'generate',
  'image.upscale', 'image.outpaint', 'image.matting', 'image.multiview',
  'video.upscale', 'video.removeSubtitles', 'video.reshoot',
])
export type GenerationOperation = z.infer<typeof GenerationOperation>

/** Node kind an operation applies to; generate applies to all kinds and returns undefined */
export function operationKind(operation: LocalOperation | GenerationOperation): NodeKind | undefined {
  if (operation === 'generate') return undefined
  return NodeKind.parse(operation.slice(0, operation.indexOf('.')))
}

/** A model without declared operations supports only generate (older configs and Ark models) */
export function modelOperations(model: { operations?: readonly GenerationOperation[] | undefined }): readonly GenerationOperation[] {
  return model.operations ?? ['generate']
}

// Times and pixels are integers; the server checks them against the asset duration and size
const Ms = z.int().nonnegative()
const TimeRange = z.strictObject({ startMs: Ms, endMs: Ms.positive() })
  .refine(p => p.endMs > p.startMs, { message: 'endMs must be greater than startMs' })

/** Whether a range lies inside a timeline of this duration; renderers and submitters share one rule */
export function exportRangeFits(range: TimelineExportRange, durationMs: number): boolean {
  return range.startMs < durationMs && range.endMs <= durationMs
}

/** A range covering [0, duration] is the whole timeline: it is dropped so the export is not labeled an excerpt */
export function partialExportRange(range: TimelineExportRange | undefined, durationMs: number): TimelineExportRange | undefined {
  return range && (range.startMs > 0 || range.endMs < durationMs) ? range : undefined
}

/** Video encoder effort and size for timeline export; standard keeps the encoder settings used before these options existed */
export const TimelineExportQuality = z.enum(['draft', 'standard', 'high'])
export type TimelineExportQuality = z.infer<typeof TimelineExportQuality>
// What the author chooses in Export options. Every field is optional and an omitted field means the original behavior,
// so `{}` exports exactly as before. The In/Out range (issue #35) is a separate param that composes with both.
export const TimelineExportParams = z.strictObject({
  // Mix the timeline's sound into an M4A even when it has pictures; silent timelines give a silent track
  audioOnly: z.boolean().optional(),
  quality: TimelineExportQuality.optional(),
})
export type TimelineExportParams = z.infer<typeof TimelineExportParams>

/**
 * Export options from a stored task's params. Tasks written before these options, or by hosts that store other keys
 * (a grant's `origin`, a `range`), read as the defaults for what they lack; this never throws, because a running task
 * cannot be re-validated.
 */
export function timelineExportOptions(params: unknown): { audioOnly: boolean; quality: TimelineExportQuality } {
  const record = params && typeof params === 'object' ? params as Record<string, unknown> : {}
  return { audioOnly: record.audioOnly === true, quality: TimelineExportQuality.safeParse(record.quality).data ?? 'standard' }
}

/** Single-clip audio local operation bounds (RFC 0024 D3) */
export const AUDIO_FADE_MAX_MS = 30_000
export const AUDIO_GAIN_MIN_DB = -36
export const AUDIO_GAIN_MAX_DB = 24
export const AUDIO_NORMALIZE_MIN_LUFS = TIMELINE_LIMITS.loudnessMinLufs
export const AUDIO_NORMALIZE_MAX_LUFS = TIMELINE_LIMITS.loudnessMaxLufs
export const AUDIO_NORMALIZE_DEFAULT_LUFS = -16
export const AUDIO_NORMALIZE_PRESETS = [-14, -16] as const

export const LOCAL_OPERATION_PARAMS = {
  'image.crop': z.strictObject({ x: z.int().nonnegative(), y: z.int().nonnegative(), w: z.int().positive(), h: z.int().positive() }),
  'image.gridSplit': z.strictObject({ rows: z.int().min(2).max(3), cols: z.int().min(2).max(3) }),
  'video.trim': TimeRange,
  'video.frame': z.strictObject({ atMs: Ms }),
  'video.extractAudio': z.strictObject({}),
  // UI-only delivery artifact; never registers a canvas asset or version.
  'video.exportMov': z.strictObject({}),
  'audio.trim': TimeRange,
  'audio.split': z.strictObject({ pointsMs: z.array(Ms.positive()).min(1).max(20) })
    .refine(p => p.pointsMs.every((ms, i) => i === 0 || ms > p.pointsMs[i - 1]!), { message: 'pointsMs must be strictly increasing' }),
  // Pitch-preserving speed change in 0.25 steps; 1x is meaningless
  'audio.speed': z.strictObject({ rate: z.literal([0.5, 0.75, 1.25, 1.5, 1.75, 2]) }),
  // Single-clip fade in/out in integer milliseconds; execution also checks fadeInMs + fadeOutMs <= source duration
  'audio.fade': z.strictObject({
    fadeInMs: z.int().min(0).max(AUDIO_FADE_MAX_MS).optional(),
    fadeOutMs: z.int().min(0).max(AUDIO_FADE_MAX_MS).optional(),
  }).refine(p => (p.fadeInMs ?? 0) > 0 || (p.fadeOutMs ?? 0) > 0, { message: 'fadeInMs or fadeOutMs must be greater than 0' }),
  // Single-clip gain adjustment in dB; 0 dB is a no-op
  'audio.gain': z.strictObject({
    gainDb: z.number().min(AUDIO_GAIN_MIN_DB).max(AUDIO_GAIN_MAX_DB).refine(db => db !== 0, { message: 'gainDb must not be 0' }),
  }),
  // Single-clip integrated loudness normalization (LUFS); omitted targetLufs uses AUDIO_NORMALIZE_DEFAULT_LUFS
  'audio.normalize': z.strictObject({
    targetLufs: z.number().min(AUDIO_NORMALIZE_MIN_LUFS).max(AUDIO_NORMALIZE_MAX_LUFS).optional(),
  }),
  // Exports the revision named by expectedRevision; later edits do not conflict. range narrows it to an In/Out window;
  // audioOnly and quality apply to a range export as to the whole timeline.
  'timeline.export': TimelineExportParams.extend({ range: TimelineExportRange.optional() }),
} as const satisfies Record<LocalOperation, z.ZodType>

/** replace: replace the node asset (new version); new_nodes: create nodes whose inputs link to the source node, which stays unchanged */
export const LOCAL_OPERATION_OUTPUT = {
  'image.crop': 'replace',
  'image.gridSplit': 'new_nodes',
  'video.trim': 'replace',
  'video.frame': 'new_nodes',
  'video.extractAudio': 'new_nodes',
  'video.exportMov': 'download',
  'audio.trim': 'replace',
  'audio.split': 'new_nodes',
  'audio.speed': 'replace',
  'audio.fade': 'replace',
  'audio.gain': 'replace',
  'audio.normalize': 'replace',
  'timeline.export': 'new_nodes',
} as const satisfies Record<LocalOperation, 'replace' | 'new_nodes' | 'download'>

export const MEDIA_EXPORT_RETENTION_MS = 60 * 60_000

export const MEDIA_MAX_WAIT_MS = 30_000
/** Issue #28: most beats one media.preview beats answer carries (30 minutes at 200 BPM is 6000) */
export const MEDIA_BEATS_MAX = 10_000
/** Time limit for one local task; on timeout ffmpeg is stopped and the task fails */
export const MEDIA_TASK_TIMEOUT_MS = 30 * 60_000

// MCP requires tool input to be a top-level object, so no union discriminated by operation; params are validated per operation in a refine
const ProcessParams = z.object({
  requestId: RequestId,
  operation: LocalOperation,
  nodeId: Id,
  slotId: Id,
  // Read before write; checked again when the task writes back, failing with revision_conflict if the node changed meanwhile
  expectedRevision: Revision,
  params: z.record(z.string(), z.unknown()),
  waitMs: z.int().min(0).max(MEDIA_MAX_WAIT_MS).optional(),
}).superRefine((p, ctx) => {
  const parsed = LOCAL_OPERATION_PARAMS[p.operation].safeParse(p.params)
  if (!parsed.success) {
    for (const issue of parsed.error.issues) ctx.addIssue({ code: 'custom', path: ['params', ...issue.path], message: issue.message })
  }
})

/**
 * What a media task can be. LocalOperation stays the media.process input (Agent-visible); RFC 0058 1.4 adds the UI-only
 * editable timeline export, which has its own method and never appears in that schema.
 */
export const MediaTaskOperation = z.enum([...LocalOperation.options, 'timeline.exportInterchange'])
export type MediaTaskOperation = z.infer<typeof MediaTaskOperation>

// RFC 0058 1.4: editable interchange export. OTIO first; FCPXML stays behind its Final Cut Pro sign-off.
export const InterchangeFormat = z.enum(['otio', 'fcpxml'])
export type InterchangeFormat = z.infer<typeof InterchangeFormat>
export const TimelineInterchangeParams = z.strictObject({
  requestId: RequestId,
  nodeId: Id,
  slotId: Id,
  // The pinned revision; later edits do not conflict
  expectedRevision: Revision,
  format: InterchangeFormat,
  // An existing absolute folder outside the app data and project directories (from fs.pickDirectory); the bundle is a new folder inside it
  targetDir: z.string().min(1).max(1024),
  // Copy pinned media into the bundle with relative references; off references the library files by absolute URL (OTIO only)
  copyMedia: z.boolean().default(true),
  // A draft render of the same revision beside the document, for conform checks
  referenceRender: z.boolean().default(false),
  // Language of translation-report.md
  locale: z.enum(['zh', 'en']),
})
export type TimelineInterchangeParams = z.infer<typeof TimelineInterchangeParams>
export const InterchangeOutput = z.strictObject({
  // Absolute final folder
  bundleDir: z.string(),
  // Bundle-relative, sorted; includes reference-render.mp4 or .m4a when one was made
  files: z.array(z.string()),
  summary: z.strictObject({
    format: InterchangeFormat,
    rate: z.strictObject({ num: z.int().positive(), den: z.int().positive() }),
    durationFrames: z.int().nonnegative(),
    clips: z.int().nonnegative(),
    transitions: z.int().nonnegative(),
    lost: z.int().nonnegative(),
    approximated: z.int().nonnegative(),
    warnings: z.int().nonnegative(),
    maxAudioDriftMs: z.number().nonnegative(),
  }),
  // What did not carry over, grouped by code and labelled in the request locale (as in translation-report.md), most
  // severe first; at most eight groups, so the result stays short and the report keeps the full list
  issues: z.array(z.strictObject({
    severity: z.enum(['lost', 'approximated', 'warning']),
    code: z.string().min(1).max(64),
    label: z.string().min(1).max(200),
    count: z.int().positive(),
  })).max(8).optional(),
})
export type InterchangeOutput = z.infer<typeof InterchangeOutput>

// RFC 0058 2.3: what an exported file measures. Facts only: no verdicts, scores or platform names, and thresholds that
// decide what is acceptable belong to the author.
export const QC_LIMITS = { items: 50, blackMinMs: 100, freezeMinMs: 500, gapMaxMs: 1000, safeWidthPct: 90 } as const

const QcMs = z.int().nonnegative()
// total counts everything found; items holds the first QC_LIMITS.items in time order
const qcList = <T extends z.ZodType>(item: T) => z.strictObject({ items: z.array(item).max(QC_LIMITS.items), total: QcMs })

// All times are on the exported file's clock, starting at 0 even for an In/Out export
export const QcSpan = z.strictObject({ startMs: QcMs, endMs: z.int().positive() })
export type QcSpan = z.infer<typeof QcSpan>
export const QcFrozenSpan = QcSpan.extend({ overlapsStill: z.boolean(), overlapsBlack: z.boolean() })
export type QcFrozenSpan = z.infer<typeof QcFrozenSpan>
export const QcCaptionOverflow = z.strictObject({
  trackId: Id, clipId: Id, startMs: QcMs, endMs: z.int().positive(),
  axis: z.enum(['width', 'height']),
  // 0-based line for width; null for height, which concerns the whole caption
  lineIndex: QcMs.nullable(),
  sizePx: QcMs, limitPx: z.int().positive(),
  // Past the picture edge, not only past the reference line
  beyondFrame: z.boolean(),
})
export type QcCaptionOverflow = z.infer<typeof QcCaptionOverflow>
export const QcGap = QcSpan.extend({
  trackId: Id, trackKind: z.enum(['overlay', 'audio', 'text']), previousClipId: Id, nextClipId: Id,
})
export type QcGap = z.infer<typeof QcGap>

export const TimelineExportQcReport = z.strictObject({
  version: z.literal(1),
  timelineRevision: Revision,
  durationMs: QcMs,
  // The reference values used, so a reader can compare against their own
  settings: z.strictObject({
    blackMinMs: z.int().positive(), freezeMinMs: z.int().positive(), gapMaxMs: z.int().positive(), safeWidthPct: z.number().positive().max(100),
  }),
  // null: no audio stream, or not measured (then listed in unavailable)
  audio: z.strictObject({
    integratedLufs: z.number().nullable(), loudnessRangeLu: z.number().nullable(),
    maxShortTermLufs: z.number().nullable(), truePeakDbtp: z.number().nullable(),
  }).nullable(),
  // null: audio-only file, or neither detector ran
  video: z.strictObject({ black: qcList(QcSpan).nullable(), frozen: qcList(QcFrozenSpan).nullable() }).nullable(),
  // null: audio-only export
  captions: qcList(QcCaptionOverflow).nullable(),
  gaps: qcList(QcGap),
  unavailable: z.array(z.enum(['audio', 'truePeak', 'black', 'frozen', 'captionMetrics'])).max(5),
})
export type TimelineExportQcReport = z.infer<typeof TimelineExportQcReport>

export const MediaTaskStatus = z.enum(['queued', 'running', 'succeeded', 'failed'])
export type MediaTaskStatus = z.infer<typeof MediaTaskStatus>

export const MediaTaskView = z.object({
  taskId: Id,
  // Absent for user tasks and legacy events; UI stop confirmation follows session ownership.
  sessionId: Id.optional(),
  status: MediaTaskStatus,
  operation: MediaTaskOperation,
  nodeId: Id,
  slotId: Id,
  createdAt: z.number(),
  // 0–1, from ffmpeg -progress; absent when unavailable
  progress: z.number().min(0).max(1).optional(),
  // succeeded only: newly registered asset versions; new nodes of new_nodes operations, in output order
  assetVersionIds: z.array(Id).optional(),
  nodeIds: z.array(Id).optional(),
  // UI delivery only; the filesystem path is available only through media.exportDownload.
  download: z.object({ filename: z.string(), byteSize: z.int().nonnegative(), expiresAt: z.number() }).optional(),
  // Only for successful user-initiated tasks: the matching undo batch
  operationId: Id.optional(),
  // failed only; media.timeout on timeout, media.interrupted when a restart interrupted it
  error: z.object({ code: z.string(), message: z.string() }).optional(),
  // timeline.export only: the In/Out window it renders (issue #35), so a retry after reopening the editor keeps it
  range: TimelineExportRange.optional(),
  // timeline.export only, when the task was submitted with options: what Retry resubmits after the editor reopens
  exportOptions: TimelineExportParams.optional(),
  // timeline.exportInterchange only, once it succeeded: the bundle folder, its files and the report counts
  interchange: InterchangeOutput.optional(),
  // timeline.export only, once it succeeded: measurements of the exported file; absent on tasks from older builds
  qcReport: TimelineExportQcReport.optional(),
}).refine(task => !task.interchange || task.operation === 'timeline.exportInterchange', { message: 'interchange belongs to timeline.exportInterchange tasks', path: ['interchange'] })
  .refine(task => !task.qcReport || task.operation === 'timeline.export', { message: 'qcReport belongs to timeline.export tasks', path: ['qcReport'] })
export type MediaTaskView = z.infer<typeof MediaTaskView>

// #44 Part B: speech transcription of a node's audio, or a video's soundtrack, with word timing. Times are source
// milliseconds of the analyzed asset version, so a timeline maps them through each clip's inMs and speed.
export const TRANSCRIPT_LIMITS = { segments: 5000, wordsPerSegment: 1000, segmentChars: 4000, wordChars: 200 } as const
export const TranscribeEngine = z.enum(['openai', 'local'])
export type TranscribeEngine = z.infer<typeof TranscribeEngine>
// Every span is positive, and words are ascending and disjoint, so a cut between two words never removes part of either
export const TranscriptWord = z.strictObject({ startMs: Ms, endMs: Ms, word: z.string().min(1).max(TRANSCRIPT_LIMITS.wordChars) })
  .refine(word => word.endMs > word.startMs, { message: 'endMs must be greater than startMs' })
export type TranscriptWord = z.infer<typeof TranscriptWord>
export const TranscriptSegment = z.strictObject({
  startMs: Ms, endMs: Ms, text: z.string().max(TRANSCRIPT_LIMITS.segmentChars),
  words: z.array(TranscriptWord).max(TRANSCRIPT_LIMITS.wordsPerSegment).optional(),
}).refine(segment => segment.endMs > segment.startMs, { message: 'endMs must be greater than startMs' })
  .refine(segment => (segment.words ?? []).every((word, i, words) => i === 0 || word.startMs >= words[i - 1]!.endMs), { message: 'words must be ascending and must not overlap' })
export type TranscriptSegment = z.infer<typeof TranscriptSegment>
export const Transcript = z.strictObject({
  engine: TranscribeEngine,
  language: z.string().max(32).optional(),
  /** Length of the transcribed audio: the requested range, or the whole source */
  durationMs: Ms,
  segments: z.array(TranscriptSegment).max(TRANSCRIPT_LIMITS.segments),
})
export type Transcript = z.infer<typeof Transcript>

/** Most clips one media.scrub call names: the clip under the playhead and its neighbours, with room to spare */
export const SCRUB_MAX_CLIPS = 8

/**
 * A ready scrub proxy (edit-perf Phase 2): a silent all-intra file sized to the preview, never an asset. Times are
 * source milliseconds in the original element's currentTime domain; `file` is a name for the local web host's scrub
 * route, which asks media.scrubFile for its path. Map times with scrubProxySeconds.
 */
export const ScrubProxy = z.strictObject({
  file: z.string().regex(/^[\w.-]+\.mp4$/).max(160),
  rangeStartMs: z.int().nonnegative(),
  /** End of the encoded range, exclusive */
  rangeEndMs: z.int().positive(),
  /** Source time of the first frame the proxy holds; earlier times are not covered */
  firstMs: z.number().nonnegative(),
  /** Signed offset of the proxy's timestamps from source time minus rangeStartMs */
  offsetMs: z.number().finite(),
  height: z.int().positive(),
})
export type ScrubProxy = z.infer<typeof ScrubProxy>

/** Seconds on a proxy element that show the frame the original shows at source time `sourceMs`; studiod checks its output with the same map */
export function scrubProxySeconds(proxy: Pick<ScrubProxy, 'rangeStartMs' | 'offsetMs' | 'firstMs'>, sourceMs: number): number {
  return (Math.max(sourceMs, proxy.firstMs) - proxy.rangeStartMs + proxy.offsetMs) / 1000
}

/** Inverse of scrubProxySeconds: the source time a proxy timestamp stands for */
export function scrubSourceMs(proxy: Pick<ScrubProxy, 'rangeStartMs' | 'offsetMs'>, seconds: number): number {
  return seconds * 1000 - proxy.offsetMs + proxy.rangeStartMs
}

export const SilenceParams = z.strictObject({
  minSilenceMs: z.int().min(100).max(5000).optional(),
  thresholdDb: z.number().min(-90).max(-10).optional(),
})
export const EvidenceWaitMs = z.int().min(0).max(25000)
const Cursor = z.string().max(64)
const BeatsParams = z.strictObject({ range: TimeRange.optional(), cursor: Cursor.optional() })
const TranscriptParams = BeatsParams.extend({ language: z.string().regex(/^[a-z]{2,3}$/).optional() })
const analyzeSource = {
  nodeId: Id, slotId: Id,
  // A timeline clip can pin an earlier version held by this slot.
  assetVersionId: Id.optional(),
  waitMs: EvidenceWaitMs.optional(),
}
const AnalyzeParams = z.discriminatedUnion('operation', [
  z.object({ ...analyzeSource, operation: z.literal('audio.silence'), params: SilenceParams.optional() }),
  z.strictObject({ ...analyzeSource, operation: z.literal('audio.beats'), params: BeatsParams.optional() }),
  z.strictObject({ ...analyzeSource, operation: z.literal('speech.transcript'), params: TranscriptParams.optional() }),
  z.strictObject({ ...analyzeSource, operation: z.literal('video.shots'), params: ShotsParams.optional() }),
])

// MCP clients require an object at the root. The runtime union also checks which options belong to each operation.
export const AnalyzeToolParams = z.strictObject({
  ...analyzeSource,
  operation: z.enum(['audio.silence', 'audio.beats', 'speech.transcript', 'video.shots']),
  params: z.union([SilenceParams, TranscriptParams, ShotsParams]).optional(),
})

const page = { status: z.literal('ready'), assetVersionId: Id, nextCursor: Cursor.optional() }
const AnalyzeResult = z.union([
  // Silence stays untagged. Midpoints are candidate split points in ascending order.
  z.object({
    durationMs: Ms, pointsMs: z.array(Ms),
    intervals: z.array(z.strictObject({ startMs: Ms, endMs: Ms })).optional(),
  }),
  z.strictObject({
    ...page, operation: z.literal('audio.beats'), durationMs: Ms,
    bpm: z.number().positive().optional(), confidence: z.number().min(0).max(1).optional(),
    beatsMs: z.array(Ms).max(2000),
  }),
  z.strictObject({
    ...page, operation: z.literal('speech.transcript'),
    provenance: z.strictObject({ engine: TranscribeEngine, language: z.string().optional(), cached: z.boolean() }),
    coverage: TimeRange, truncated: z.boolean(),
    segments: z.array(TranscriptSegment).max(300)
      .refine(items => items.reduce((n, item) => n + (item.words?.length ?? 0), 0) <= 3000, 'Too many words in transcript page')
      .refine(items => items.reduce((n, item) => n + item.text.length, 0) <= 48000, 'Too much text in transcript page'),
  }),
  ShotsReady,
  z.strictObject({
    operation: z.enum(['audio.beats', 'speech.transcript', 'video.shots']), status: z.literal('pending'),
    assetVersionId: Id, retryAfterMs: Ms, progress: z.number().optional(),
  }),
])

export const media = {
  ...mediaShots,
  ...mediaRelink,
  // edit-perf Phase 2: scrub proxies for slow-to-seek footage. A read plus a request: a ready covering file comes
  // back, a slow clip without one is queued. Missing just means the drag uses the original.
  scrub: {
    params: z.strictObject({
      clips: z.array(z.strictObject({
        assetVersionId: Id,
        fromMs: z.int().nonnegative(),
        toMs: z.int().positive(),
        /** Device-pixel height of the picture the preview shows */
        height: z.int().positive().max(8640),
      }).refine(clip => clip.fromMs < clip.toMs, { message: 'fromMs must be less than toMs' })).min(1).max(SCRUB_MAX_CLIPS),
    }),
    result: z.strictObject({
      clips: z.array(z.strictObject({ state: z.enum(['fast', 'slow', 'excluded']), proxy: ScrubProxy.optional() })),
    }),
  },
  /** For the local web host's scrub route only: the path of a ready proxy file, refreshing its last access */
  scrubFile: {
    params: z.strictObject({ assetVersionId: Id, file: ScrubProxy.shape.file }),
    result: z.strictObject({ path: z.string() }),
  },
  process: {
    params: ProcessParams,
    result: MediaTaskView,
  },
  get: {
    params: z.object({ taskId: Id, waitMs: z.int().min(0).max(MEDIA_MAX_WAIT_MS).optional() }),
    result: MediaTaskView,
  },
  cancel: { params: z.strictObject({ taskId: Id }), result: MediaTaskView },
  dismiss: { params: z.strictObject({ taskId: Id }), result: MediaTaskView },
  // RFC 0058 1.4: UI-only; registered in methods.ts as timeline.exportInterchange
  exportInterchange: { params: TimelineInterchangeParams, result: MediaTaskView },
  exportDownload: {
    params: z.strictObject({ taskId: Id }),
    result: z.object({ path: z.string(), filename: z.string(), mime: z.literal('video/quicktime'), byteSize: z.int().nonnegative() }),
  },
  analyze: { params: AnalyzeParams, result: AnalyzeResult },
  // #44 Part B: read-only, but the openai engine is a paid call made with the author's own OpenAI service key, so only
  // the UI may start it. auto prefers a locally installed whisper CLI (free, and the audio
  // stays on this computer), then the configured OpenAI service.
  transcribe: {
    params: z.strictObject({
      nodeId: Id,
      slotId: Id,
      // A timeline clip's pinned source; only versions this slot has held may be read, as with media.analyze
      assetVersionId: Id.optional(),
      engine: z.enum(['auto', 'openai', 'local']).optional(),
      // An explicit repeat skips saved text but keeps Auto's normal engine selection.
      refresh: z.boolean().optional(),
      // Source milliseconds to transcribe, such as a clip's inMs..outMs; the whole source when absent
      range: TimeRange.optional(),
      // ISO 639-1 hint; detected when absent
      language: z.string().regex(/^[a-z]{2,3}$/).optional(),
    }),
    result: Transcript,
  },
  /** Which transcription engines this studiod can use now; never reveals keys, paths or provider settings */
  transcribeEngines: {
    params: z.strictObject({}),
    result: z.strictObject({ openai: z.boolean(), local: z.boolean() }),
  },
  // 0024b: cached waveform peaks, filmstrips, video posters and image thumbnails; asset versions are immutable, so results never change.
  // Issue #28 adds beats, detected from the same 8 kHz decode as peaks and cached the same way.
  preview: {
    params: z.object({ assetVersionId: Id, kind: z.enum(['peaks', 'filmstrip', 'poster', 'thumbnail', 'beats']) }),
    result: z.discriminatedUnion('kind', [
      // peaks are 0–1, at most 90000; binsPerSecond is the actual density and may be below the requested 50
      z.object({ kind: z.literal('peaks'), durationMs: z.number().nonnegative(), binsPerSecond: z.number().positive(), peaks: z.array(z.number().min(0).max(1)) }),
      // One frame at 0.001 seconds, fit within 960 x 960 without upscaling. The web host alone uses path.
      z.object({ kind: z.literal('poster'), width: z.int().positive().max(960), height: z.int().positive().max(960), path: z.string().optional() }),
      // Image-only preview using the same size bound and local cache as video posters.
      z.object({ kind: z.literal('thumbnail'), width: z.int().positive().max(960), height: z.int().positive().max(960), path: z.string().optional() }),
      // One horizontal JPEG strip of `frames` frames, `intervalMs` apart. Like asset.get, `path` is for the web host's
      // preview route; the browser loads the strip from that route, never from the path
      z.object({ kind: z.literal('filmstrip'), durationMs: z.number().nonnegative(), frameWidth: z.int().positive(), frameHeight: z.int().positive(), intervalMs: z.number().positive(), frames: z.int().positive(), path: z.string().optional() }),
      // Source milliseconds of each beat, ascending. Silent, very short or arrhythmic audio has no beats and no bpm;
      // confidence (0–1) is how regular the onsets are. Audio assets and video soundtracks; media.no_audio without sound.
      z.object({ kind: z.literal('beats'), durationMs: z.number().nonnegative(), bpm: z.number().positive().max(300).optional(), beatsMs: z.array(z.int().nonnegative()).max(MEDIA_BEATS_MAX), confidence: z.number().min(0).max(1).optional() }),
    ]),
  },
} as const
export type MediaPreview = z.infer<typeof media.preview.result>
export type MediaBeats = Extract<MediaPreview, { kind: 'beats' }>

// Reference markers in prompts (0021 §8): store node IDs; numbers are computed from the current input order when shown and submitted
export const PROMPT_REF_PATTERN = /\{\{ref:([^{}\s]{1,64})\}\}/g
/** Number unique media nodes with assets separately per media type, in input order. */
export function numberReferences(inputs: readonly { nodeId: string; kind: string; hasAsset: boolean }[]): { nodeId: string; kind: MediaKind; number: number }[] {
  const seen = new Set<string>()
  const counts = new Map<MediaKind, number>()
  const references: { nodeId: string; kind: MediaKind; number: number }[] = []
  for (const input of inputs) {
    if (!input.hasAsset || !MediaKind.options.includes(input.kind as MediaKind) || seen.has(input.nodeId)) continue
    seen.add(input.nodeId)
    const kind = input.kind as MediaKind
    const number = (counts.get(kind) ?? 0) + 1
    counts.set(kind, number)
    references.push({ nodeId: input.nodeId, kind, number })
  }
  return references
}
export function promptRef(nodeId: string): string {
  return `{{ref:${nodeId}}}`
}
/** Node IDs referenced in a prompt, in order of appearance, deduplicated */
export function promptRefs(prompt: string): string[] {
  return [...new Set(Array.from(prompt.matchAll(PROMPT_REF_PATTERN), match => match[1]!))]
}
