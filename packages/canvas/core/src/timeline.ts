import { ulid, VisError } from '@vis/domain'
import {
  clipEndMs, Id, imageMaxMs, isOverlayTrack, TEXT_PRESETS, TIMELINE_LIMITS, TIMELINE_PATCH_LIMITS, TimelineDoc, timelineDurationMs, TimelinePatchOps, visibleTextTracks,
  type BuiltinFontId, type MethodParams, type MethodResult, type TimelineIssue, type TimelinePatchOp, type TimelineTrack,
} from '@vis/protocol'
import { and, eq, isNull, spaceSchema as s, type SpaceTx } from '@vis/storage'
import { DURATION_SLACK_MS, patchTimelineDoc, TRACK_SOURCES, type PatchSource } from './timeline-patch'
import { timelineReviewState } from './timeline-review'

const shortId = () => ulid().slice(-12)

function invalid(reason: string, message: string, params: Record<string, string | number> = {}): never {
  throw VisError.of('invalid_params', `timeline.${reason}`, params, `${message}. See guide "timeline".`)
}

export function emptyTimeline(): TimelineDoc {
  return {
    version: 1,
    tracks: (['video', 'audio'] as const).map(kind => ({ id: shortId(), kind, muted: false, volume: 1, clips: [] })),
  }
}

/** One rule a document breaks. params are the ones validateTimeline has always thrown with. */
type Finding = { reason: string; message: string; params: Record<string, string>; path: (string | number)[]; clipId?: string; trackId?: string }

function sourceAsset(tx: SpaceTx, assetVersionId: string) {
  return tx.select({ kind: s.assets.kind, durationMs: s.assetVersions.durationMs, blobHash: s.assetVersions.blobHash, fontFamily: s.assetVersions.fontFamily })
    .from(s.assetVersions).innerJoin(s.assets, eq(s.assets.id, s.assetVersions.assetId))
    .where(eq(s.assetVersions.id, assetVersionId)).get()
}

/**
 * The asset rules of a structurally valid document, in the order validateTimeline has always checked them, so the first
 * finding is the error it throws. Later rules of a clip are skipped once an earlier one fails, as a throw would have.
 */
function writeFindings(tx: SpaceTx, doc: TimelineDoc, timelineNodeId?: string): { findings: Finding[]; inputs: string[] } {
  const findings: Finding[] = []
  const inputs = new Set<string>()
  doc.tracks.forEach((track, ti) => track.clips.forEach((clip, ci) => {
    const path = ['tracks', ti, 'clips', ci]
    const at = { clipId: clip.id, trackId: track.id }
    const add = (reason: string, message: string, params: Record<string, string> = {}, field?: string) =>
      findings.push({ reason, message, params, path: field ? [...path, field] : path, ...at })
    const { nodeId, assetVersionId } = clip.source
    const node = tx.select().from(s.nodes).where(eq(s.nodes.id, nodeId)).get()
    if (!node) return add('source_node_missing', 'The timeline source node does not exist in this project', { nodeId }, 'source')
    const asset = sourceAsset(tx, assetVersionId)
    if (!asset) return add('source_missing', 'The timeline source asset version does not exist in this project', { assetVersionId }, 'source')
    if (!TRACK_SOURCES[track.kind].includes(asset.kind)) return add('source_kind', 'The source asset kind does not match its timeline track', {}, 'source')
    if (asset.kind === 'image') {
      if (clip.speed !== undefined) add('speed_image', 'Image clips cannot change speed', { clipId: clip.id }, 'speed')
      if (clip.inMs !== 0) add('image_in_point', 'Image clips must start at source time zero', {}, 'inMs')
      if (clip.outMs < TIMELINE_LIMITS.imageMinMs || clip.outMs > imageMaxMs(track)) {
        add('image_duration', isOverlayTrack(track)
          ? 'Overlay image duration must be between 500 milliseconds and the timeline limit'
          : 'Image clip duration must be between 500 and 30000 milliseconds', {}, 'outMs')
      }
    } else {
      if (asset.durationMs === null || asset.durationMs <= 0) return add('duration_missing', 'The source asset has no registered duration', {}, 'source')
      if (clip.outMs > asset.durationMs + DURATION_SLACK_MS) add('source_range', 'The clip range exceeds the registered source duration', {}, 'outMs')
    }
    // Tombstoned sources remain valid pins, but do not create visible canvas edges.
    if (node.deletedAt === null && nodeId !== timelineNodeId) inputs.add(nodeId)
  }))
  doc.textTracks?.forEach((track, ti) => track.clips.forEach((clip, ci) => {
    const font = clip.style.font
    if (!font || !('assetVersionId' in font)) return
    if (sourceAsset(tx, font.assetVersionId)?.kind !== 'font') {
      findings.push({ reason: 'font_missing', message: 'The caption font is not a font asset of this project', params: { assetVersionId: font.assetVersionId },
        path: ['textTracks', ti, 'clips', ci, 'style', 'font'], clipId: clip.id, trackId: track.id })
    }
  }))
  return { findings, inputs: [...inputs] }
}

/** Only this project's database can resolve sources; documents never carry filesystem paths. */
export function validateTimeline(tx: SpaceTx, doc: TimelineDoc, timelineNodeId?: string): string[] {
  if (!TimelineDoc.safeParse(doc).success) invalid('invalid_doc', 'The timeline document is invalid')
  const { findings: [first], inputs } = writeFindings(tx, doc, timelineNodeId)
  if (first) invalid(first.reason, first.message, first.params)
  return inputs
}

export function timelineFromNodes(tx: SpaceTx, items: { nodeId: string; durationMs?: number | undefined }[]): TimelineDoc {
  const doc = emptyTimeline()
  for (const { nodeId, durationMs } of items) {
    const node = tx.select().from(s.nodes).where(eq(s.nodes.id, nodeId)).get()
    if (!node || node.deletedAt !== null) invalid('source_node_missing', 'The timeline source node does not exist or has been deleted', { nodeId })
    if (node.kind !== 'video' && node.kind !== 'image' && node.kind !== 'audio') {
      invalid('source_node_kind', 'Only video, image, and audio nodes can initialize a timeline', { nodeId })
    }
    const source = currentMainAsset(tx, nodeId)
    if (!source) invalid('source_asset_required', 'The timeline source node has no current main-slot asset', { nodeId })
    if (durationMs !== undefined && node.kind !== 'image') invalid('duration_image_only', 'Only image sources accept a display duration', { nodeId })
    const duration = node.kind === 'image' ? durationMs ?? 3000 : source.durationMs
    if (duration === null || duration <= 0) invalid('duration_missing', 'The source asset has no registered duration', { nodeId })
    const track = doc.tracks[node.kind === 'audio' ? 1 : 0] as TimelineTrack
    track.clips.push({
      id: shortId(), source: { nodeId, assetVersionId: source.assetVersionId },
      startMs: track.clips.length ? clipEndMs(track.clips[track.clips.length - 1]!) : 0,
      inMs: 0, outMs: duration, volume: 1, fadeInMs: 0, fadeOutMs: 0,
    })
  }
  validateTimeline(tx, doc)
  return doc
}

function currentMainAsset(tx: SpaceTx, nodeId: string) {
  return tx.select({ assetVersionId: s.assetVersions.id, durationMs: s.assetVersions.durationMs })
    .from(s.slots)
    .innerJoin(s.slotRevisions, and(eq(s.slotRevisions.slotId, s.slots.id), eq(s.slotRevisions.revision, s.slots.currentRevision)))
    .innerJoin(s.assetVersions, eq(s.assetVersions.id, s.slotRevisions.assetVersionId))
    .where(and(eq(s.slots.nodeId, nodeId), eq(s.slots.slotKey, 'main'))).get()
}

// -- 0024f: timeline.patch and timeline.validate ---------------------------------------------------

/** Sources of new clips: a live media node and one of its main-slot versions, the current one when none is named. */
function patchSources(tx: SpaceTx) {
  const media = (assetVersionId: string): PatchSource | undefined => {
    const asset = sourceAsset(tx, assetVersionId)
    if (!asset || (asset.kind !== 'video' && asset.kind !== 'image' && asset.kind !== 'audio')) return undefined
    return { assetVersionId, kind: asset.kind, durationMs: asset.durationMs }
  }
  return {
    sourceOf: media,
    resolveSource(source: { nodeId: string; assetVersionId?: string | undefined }, fail: (reason: string, message: string, params: Record<string, string>) => never): PatchSource {
      const { nodeId } = source
      const node = tx.select().from(s.nodes).where(and(eq(s.nodes.id, nodeId), isNull(s.nodes.deletedAt))).get()
      if (!node) return fail('source_node_missing', 'The source node of a new clip does not exist or has been deleted', { nodeId })
      if (node.kind !== 'video' && node.kind !== 'image' && node.kind !== 'audio') return fail('source_node_kind', 'Clips need a video, image or audio node as their source', { nodeId })
      let assetVersionId = source.assetVersionId
      if (assetVersionId === undefined) {
        assetVersionId = currentMainAsset(tx, nodeId)?.assetVersionId
        if (!assetVersionId) return fail('source_asset_required', 'The source node has no current main-slot asset', { nodeId })
      } else {
        const version = tx.select({ revision: s.slotRevisions.revision }).from(s.slotRevisions)
          .innerJoin(s.slots, eq(s.slots.id, s.slotRevisions.slotId))
          .where(and(eq(s.slots.nodeId, nodeId), eq(s.slots.slotKey, 'main'), eq(s.slotRevisions.assetVersionId, assetVersionId))).get()
        if (!version) return fail('source_version_mismatch', 'The asset version is not a version of the source node', { nodeId, assetVersionId })
      }
      return media(assetVersionId) ?? fail('source_kind', 'The source asset is not video, image or audio', { nodeId, assetVersionId })
    },
  }
}

/** Where a zod or asset finding sits: the clip or track its path names, and the last patch op that changed it. */
function locate(doc: unknown, path: readonly PropertyKey[], touched?: ReadonlyMap<string, number>) {
  const at: { clipId?: string; trackId?: string; opIndex?: number } = {}
  const root = doc as { tracks?: unknown; textTracks?: unknown } | null
  const list = path[0] === 'tracks' ? root?.tracks : path[0] === 'textTracks' ? root?.textTracks : undefined
  const track = Array.isArray(list) && typeof path[1] === 'number' ? list[path[1]] as { id?: unknown; clips?: unknown } | undefined : undefined
  const trackId = Id.safeParse(track?.id)
  if (trackId.success) at.trackId = trackId.data
  const clip = path[2] === 'clips' && Array.isArray(track?.clips) && typeof path[3] === 'number' ? track.clips[path[3]] as { id?: unknown } | undefined : undefined
  const clipId = Id.safeParse(clip?.id)
  if (clipId.success) at.clipId = clipId.data
  const opIndex = (at.clipId !== undefined ? touched?.get(at.clipId) : undefined) ?? (at.trackId !== undefined ? touched?.get(at.trackId) : undefined)
  if (opIndex !== undefined) at.opIndex = opIndex
  return at
}

const pathText = (path: readonly PropertyKey[]) => path.map(String).join('.')
const jsonPath = (path: readonly PropertyKey[]) => path.map(part => typeof part === 'number' ? part : String(part))

type Checked = { doc: TimelineDoc; findings: Finding[]; inputs: string[]; touched: ReadonlyMap<string, number> }
// error: an op's own failure, rethrown unchanged by canvas.apply
type Rejected = { issues: TimelineIssue[]; error?: VisError }

function structuralIssues(doc: unknown, issues: readonly { path: PropertyKey[]; message: string }[], touched?: ReadonlyMap<string, number>): TimelineIssue[] {
  return issues.slice(0, TIMELINE_PATCH_LIMITS.issues).map(issue => ({
    severity: 'error', stage: 'write', code: 'timeline.invalid_doc', message: issue.message,
    path: jsonPath(issue.path), ...locate(doc, issue.path, touched),
  }))
}

/** Applies a patch in memory and checks the result as timeline.set would; nothing is written. */
function checkPatch(tx: SpaceTx, current: TimelineDoc | undefined, ops: TimelinePatchOp[], opts: { timelineNodeId: string; linkCaptions?: boolean | undefined }): Checked | Rejected {
  if (!current) return { issues: [{ severity: 'error', stage: 'write', code: 'timeline.invalid_doc', message: 'The slot has no timeline document to patch' }] }
  let patched: { doc: TimelineDoc; touched: ReadonlyMap<string, number> }
  try {
    patched = patchTimelineDoc(current, ops, { ...patchSources(tx), newId: shortId }, { linkCaptions: opts.linkCaptions ?? false })
  } catch (error) {
    if (!(error instanceof VisError) || error.code !== 'invalid_params') throw error
    const params = (error.details?.params ?? {}) as Record<string, string | number>
    const issue: TimelineIssue = { severity: 'error', stage: 'write', code: String(error.details?.reason), message: error.message,
      ...(typeof params.opIndex === 'number' ? { opIndex: params.opIndex } : {}),
      ...(typeof params.clipId === 'string' ? { clipId: params.clipId } : {}),
      ...(typeof params.trackId === 'string' ? { trackId: params.trackId } : {}) }
    return { issues: [issue], error }
  }
  const parsed = TimelineDoc.safeParse(patched.doc)
  if (!parsed.success) {
    return { issues: structuralIssues(patched.doc, parsed.error.issues, patched.touched) }
  }
  const { findings, inputs } = writeFindings(tx, parsed.data, opts.timelineNodeId)
  return { doc: parsed.data, findings, inputs, touched: patched.touched }
}

/** canvas.apply timeline.patch: the resulting document and its node inputs, or the first problem thrown as invalid_params. */
export function applyTimelinePatch(tx: SpaceTx, current: TimelineDoc | undefined, ops: TimelinePatchOp[], opts: { timelineNodeId: string; linkCaptions?: boolean | undefined }): { doc: TimelineDoc; inputs: string[] } {
  const checked = checkPatch(tx, current, ops, opts)
  if ('issues' in checked) {
    if (checked.error) throw checked.error
    const issue = checked.issues[0]!
    const params: Record<string, string | number> = {
      ...(issue.opIndex !== undefined ? { opIndex: issue.opIndex, opKind: ops[issue.opIndex]!.kind } : {}),
      ...(issue.clipId !== undefined ? { clipId: issue.clipId } : {}),
      ...(issue.trackId !== undefined ? { trackId: issue.trackId } : {}),
      ...(issue.path ? { path: pathText(issue.path) } : {}),
    }
    invalid('invalid_doc', issue.path ? `The patched timeline is invalid: ${issue.message} at ${pathText(issue.path)}` : issue.message, params)
  }
  const [first] = checked.findings
  if (first) {
    const at = locate(checked.doc, first.path, checked.touched)
    invalid(first.reason, first.message, {
      ...first.params, ...at, ...(at.opIndex !== undefined ? { opKind: ops[at.opIndex]!.kind } : {}), path: pathText(first.path),
    })
  }
  return { doc: checked.doc, inputs: checked.inputs }
}

/** Host checks that need the file system; hosts without cheap local access omit them and those checks are skipped. */
export type TimelineFileProbe = {
  blobExists?: (blobHash: string) => boolean
  builtinFontExists?: (id: BuiltinFontId) => boolean
}

/** Rules that only timeline.export enforces today, plus warnings; reported by timeline.validate and never by writes. */
function exportFindings(tx: SpaceTx, doc: TimelineDoc, probe: TimelineFileProbe): { errors: Finding[]; warnings: Finding[] } {
  const errors: Finding[] = []
  const warnings: Finding[] = []
  if (timelineDurationMs(doc) === 0) {
    errors.push({ reason: 'empty', message: 'The timeline has no playable duration, so it cannot be exported', params: {}, path: ['tracks'] })
  }
  const blobs = new Map<string, boolean>()
  const fileExists = (hash: string) => {
    if (!probe.blobExists) return true
    if (!blobs.has(hash)) blobs.set(hash, probe.blobExists(hash))
    return blobs.get(hash)!
  }
  const reported = new Set<string>()
  doc.tracks.forEach((track, ti) => track.clips.forEach((clip, ci) => {
    const path = ['tracks', ti, 'clips', ci]
    const at = { clipId: clip.id, trackId: track.id }
    const node = tx.select({ deletedAt: s.nodes.deletedAt }).from(s.nodes).where(eq(s.nodes.id, clip.source.nodeId)).get()
    if (node && node.deletedAt !== null) {
      warnings.push({ reason: 'source_deleted', message: 'The source node was deleted; the pinned version still exports, but the timeline shows no edge to it', params: { nodeId: clip.source.nodeId }, path: [...path, 'source'], ...at })
    }
    const asset = sourceAsset(tx, clip.source.assetVersionId)
    if (!asset) return
    if (!fileExists(asset.blobHash) && !reported.has(clip.source.assetVersionId)) {
      reported.add(clip.source.assetVersionId)
      errors.push({ reason: 'source_missing', message: 'The source file of this asset version is missing on disk', params: { assetVersionId: clip.source.assetVersionId }, path: [...path, 'source'], ...at })
    }
    if (asset.kind !== 'image' && asset.durationMs !== null && asset.durationMs > 0 && clip.inMs >= asset.durationMs) {
      errors.push({ reason: 'source_range', message: 'The clip starts at or after the end of its source', params: {}, path: [...path, 'inMs'], ...at })
    }
  }))
  const fonts = new Set<string>()
  // Export reads only the fonts of drawn text: hidden or empty text tracks need none
  for (const track of visibleTextTracks(doc)) {
    const ti = doc.textTracks!.indexOf(track)
    track.clips.forEach((clip, ci) => {
      const font = clip.style.font ?? { builtin: TEXT_PRESETS[clip.style.preset].font }
      const key = 'builtin' in font ? `builtin:${font.builtin}` : `asset:${font.assetVersionId}`
      if (fonts.has(key)) return
      fonts.add(key)
      const path = ['textTracks', ti, 'clips', ci, 'style']
      const at = { clipId: clip.id, trackId: track.id }
      if ('builtin' in font) {
        if (probe.builtinFontExists && !probe.builtinFontExists(font.builtin)) {
          errors.push({ reason: 'font_missing', message: `The bundled font ${font.builtin} is missing; the maintainer runs pnpm fonts:fetch`, params: { font: font.builtin }, path, ...at })
        }
        return
      }
      const asset = sourceAsset(tx, font.assetVersionId)
      // A non-font reference is already a write-stage error
      if (asset?.kind !== 'font') return
      if (!asset.fontFamily || !fileExists(asset.blobHash)) {
        errors.push({ reason: 'font_missing', message: 'The caption font file is missing or has no readable family name', params: { assetVersionId: font.assetVersionId }, path: [...path, 'font'], ...at })
      }
    })
  }
  return { errors, warnings }
}

const issueOf = (finding: Finding, severity: TimelineIssue['severity'], stage: TimelineIssue['stage'], doc: TimelineDoc, touched?: ReadonlyMap<string, number>): TimelineIssue => {
  const at = locate(doc, finding.path, touched)
  return { severity, stage, code: finding.reason === 'font_missing' && 'font' in finding.params ? 'media.font_missing' : `timeline.${finding.reason}`,
    message: finding.message, path: jsonPath(finding.path), ...at, ...(finding.clipId ? { clipId: finding.clipId } : {}), ...(finding.trackId ? { trackId: finding.trackId } : {}) }
}

function summaryOf(doc: TimelineDoc): MethodResult<'timeline.validate'>['summary'] {
  return {
    durationMs: timelineDurationMs(doc),
    clipCount: doc.tracks.reduce((sum, track) => sum + track.clips.length, 0),
    trackCount: doc.tracks.length + (doc.textTracks?.length ?? 0),
    textCount: (doc.textTracks ?? []).reduce((sum, track) => sum + track.clips.length, 0),
  }
}

/** timeline.validate: runs every check the write and the export would run, without writing or rendering. */
export function validateTimelineRequest(tx: SpaceTx, params: MethodParams<'timeline.validate'>, probe: TimelineFileProbe = {}, caller: 'ui' | 'agent' = 'ui'): MethodResult<'timeline.validate'> {
  let revision: number | undefined
  let timelineNodeId: string | undefined
  let current: TimelineDoc | undefined
  if (params.slotId !== undefined) {
    const slot = tx.select().from(s.slots).where(and(eq(s.slots.id, params.slotId), isNull(s.slots.deletedAt))).get()
    if (!slot) throw VisError.of('not_found', 'canvas.slot_not_found', { slotId: params.slotId }, 'The timeline slot does not exist or has been deleted')
    if (slot.contentType !== 'timeline') throw VisError.of('invalid_params', 'timeline.slot_required', {}, 'Timeline operations require a timeline slot. See guide "timeline".')
    revision = slot.currentRevision
    timelineNodeId = slot.nodeId
    const row = tx.select({ doc: s.slotRevisions.timelineDoc }).from(s.slotRevisions)
      .where(and(eq(s.slotRevisions.slotId, slot.id), eq(s.slotRevisions.revision, slot.currentRevision))).get()
    current = row?.doc ?? undefined
  }
  const rejected = (issues: TimelineIssue[]) => ({ valid: false, writable: false, ...(revision !== undefined ? { revision } : {}), issues: issues.slice(0, TIMELINE_PATCH_LIMITS.issues) })
  if (params.expectedRevision !== undefined && revision !== undefined && params.expectedRevision !== revision) {
    return rejected([{ severity: 'error', stage: 'write', code: 'timeline.revision_conflict',
      message: `The timeline is at revision ${revision}, not ${params.expectedRevision}; read it again and rebuild the change` }])
  }

  let doc: TimelineDoc
  let write: Finding[]
  let touched: ReadonlyMap<string, number> | undefined
  if (params.ops) {
    if (params.ops.length > TIMELINE_PATCH_LIMITS.opsPerPatch) {
      return rejected([{ severity: 'error', stage: 'write', code: 'timeline.invalid_patch', path: ['ops'], message: `Use at most ${TIMELINE_PATCH_LIMITS.opsPerPatch} operations per patch` }])
    }
    const parsed = TimelinePatchOps.safeParse(params.ops)
    if (!parsed.success) return rejected(parsed.error.issues.slice(0, TIMELINE_PATCH_LIMITS.issues).map(issue => ({
      severity: 'error', stage: 'write', code: 'timeline.invalid_patch', message: issue.message,
      path: ['ops', ...jsonPath(issue.path)], ...(typeof issue.path[0] === 'number' ? { opIndex: issue.path[0] } : {}),
    })))
    const checked = checkPatch(tx, current, parsed.data, { timelineNodeId: timelineNodeId!, linkCaptions: params.linkCaptions })
    if ('issues' in checked) return rejected(checked.issues)
    doc = checked.doc
    write = checked.findings
    touched = checked.touched
  } else {
    const parsed = TimelineDoc.safeParse(params.doc)
    if (!parsed.success) {
      return rejected(structuralIssues(params.doc, parsed.error.issues))
    }
    doc = parsed.data
    write = writeFindings(tx, doc, timelineNodeId).findings
  }
  const { errors, warnings } = exportFindings(tx, doc, probe)
  const issues = [
    ...write.map(finding => issueOf(finding, 'error', 'write', doc, touched)),
    ...errors.map(finding => issueOf(finding, 'error', 'export', doc, touched)),
    ...warnings.map(finding => issueOf(finding, 'warning', 'export', doc, touched)),
  ]
  const writable = write.length === 0
  const reviewRequired = caller === 'agent' && params.slotId !== undefined ? timelineReviewState(tx, params.slotId) ?? undefined : undefined
  return {
    valid: writable && errors.length === 0,
    writable: writable && reviewRequired === undefined,
    ...(revision !== undefined ? { revision } : {}),
    issues: issues.slice(0, TIMELINE_PATCH_LIMITS.issues),
    summary: summaryOf(doc),
    ...(params.returnDoc && writable ? { doc } : {}),
    ...(reviewRequired ? { reviewRequired } : {}),
  }
}
