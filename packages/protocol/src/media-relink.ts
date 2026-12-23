import { z } from 'zod'
import { Id, MediaKind, RequestId } from './common'
import type { TimelineDoc } from './timeline'

// RFC 0058 2.4: which sources are offline, which files can stand in for them, and the preview proxies derived from a
// source. A timeline clip always pins the original version; a proxy has no asset version, so nothing can pin one.

export const RELINK_LIMITS = {
  /** Sources one call asks about; a timeline at today's caps stays below it */
  sources: 500,
  /** Files or folders one scan starts from */
  paths: 50,
  /** Entries one scan looks at, how deep it goes, and how many files it reads with ffprobe */
  entries: 5000,
  depth: 8,
  probes: 300,
  /** Candidates listed per source */
  candidates: 20,
  /** Registered durations differ by this much between containers; the timeline's own range check allows the same */
  durationToleranceMs: 50,
  proxyRanges: 50,
  filename: 255,
} as const

/**
 * Start timecode as the file states it: HH:MM:SS, then `:` for non-drop or `;` `.` `,` for drop-frame, then frames.
 * Its rate is the version's fps.
 */
export const SourceTimecode = z.string().regex(/^\d{2}:\d{2}:\d{2}[:;.,]\d{2,3}$/)
/** Stored value: '' says the file was read and states no timecode, null that nobody looked */
export const StoredTimecode = z.union([z.literal(''), SourceTimecode])
/** A file name only. Folders of the author's disk are never stored. */
export const SourceFilename = z.string().min(1).max(RELINK_LIMITS.filename).regex(/^[^/\\\x00-\x1f]+$/)

/** The storable name of an imported file, from a path or name of any platform; undefined when nothing is left */
export function sourceFilenameOf(path: string): string | undefined {
  const name = (path.split(/[\\/]/).pop() ?? '').replace(/[\x00-\x1f]/g, '').slice(0, RELINK_LIMITS.filename)
  return SourceFilename.safeParse(name).success ? name : undefined
}

const Ms = z.int().nonnegative()
const facts = {
  kind: MediaKind,
  name: z.string().max(RELINK_LIMITS.filename).optional(),
  durationMs: Ms.optional(),
  startTimecode: SourceTimecode.optional(),
  fps: z.number().positive().optional(),
}

/** missing: no file for this version. damaged: a file of another size sits in its place. */
export const MediaSourceState = z.enum(['online', 'missing', 'damaged'])
export type MediaSourceState = z.infer<typeof MediaSourceState>
export const MediaSourceView = z.strictObject({ assetVersionId: Id, state: MediaSourceState, ...facts })
export type MediaSourceView = z.infer<typeof MediaSourceView>

/** Preview proxies of one original. They are cache files: clearing them costs only a new encode. */
export const MediaProxyView = z.strictObject({
  assetVersionId: Id,
  state: z.enum(['none', 'queued', 'generating', 'ready']),
  /** Source milliseconds covered by finished files, ascending */
  ranges: z.array(z.strictObject({ startMs: Ms, endMs: Ms.positive(), height: z.int().positive() })).max(RELINK_LIMITS.proxyRanges),
  bytes: z.int().nonnegative(),
})
export type MediaProxyView = z.infer<typeof MediaProxyView>

export const RelinkEvidence = z.enum(['content', 'name', 'duration', 'timecode'])
export type RelinkEvidence = z.infer<typeof RelinkEvidence>
export const RelinkCandidate = z.strictObject({
  candidateId: z.string().min(1).max(64),
  ...facts,
  /** file: on the author's disk. version: already in this project; nodeId when a live node shows exactly this version. */
  from: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('file'), path: z.string().min(1) }),
    z.strictObject({ type: z.literal('version'), assetVersionId: Id, nodeId: Id.optional() }),
  ]),
  /** What agrees and what contradicts. A fact either side does not know is in neither. */
  matched: z.array(RelinkEvidence).max(4),
  conflicts: z.array(RelinkEvidence).max(4),
})
export type RelinkCandidate = z.infer<typeof RelinkCandidate>

/**
 * exact: a file with the same bytes, so the version itself comes back. unique: one candidate agrees and nothing
 * contradicts it. ambiguous: the author has to choose. Only exact and unique may be preselected.
 */
export const RelinkMatch = z.strictObject({
  assetVersionId: Id,
  state: z.enum(['exact', 'unique', 'ambiguous', 'none']),
  candidates: z.array(RelinkCandidate).max(RELINK_LIMITS.candidates),
})
export type RelinkMatch = z.infer<typeof RelinkMatch>

export type RelinkTarget = z.infer<z.ZodObject<typeof facts>> & { assetVersionId: string; contentHash: string }
/** contentHash only where the file size made the same content possible */
export type RelinkFound = Omit<RelinkCandidate, 'matched' | 'conflicts'> & { contentHash?: string }

const stem = (name: string) => name.normalize('NFC').toLowerCase().replace(/\.[^.]*$/, '')
/** Drop-frame separators are spellings of one thing; the rate decides what the label means */
const label = (timecode: string) => timecode.replace(/[;.,](\d+)$/, ';$1')

function compare(target: RelinkTarget, found: RelinkFound): Pick<RelinkCandidate, 'matched' | 'conflicts'> {
  const matched: RelinkEvidence[] = []
  const conflicts: RelinkEvidence[] = []
  const note = (evidence: RelinkEvidence, agrees: boolean) => { (agrees ? matched : conflicts).push(evidence) }
  if (found.contentHash === target.contentHash) matched.push('content')
  if (target.name && found.name) note('name', stem(target.name) === stem(found.name))
  if (target.kind !== 'image' && target.durationMs !== undefined && found.durationMs !== undefined) {
    note('duration', Math.abs(target.durationMs - found.durationMs) <= RELINK_LIMITS.durationToleranceMs)
  }
  if (target.startTimecode && found.startTimecode) {
    const sameRate = target.fps === undefined || found.fps === undefined || Math.abs(target.fps - found.fps) < 0.01
    note('timecode', sameRate && label(target.startTimecode) === label(found.startTimecode))
  }
  return { matched, conflicts }
}

/**
 * Pairs offline sources with candidates, one result per target in order. A candidate is listed when its bytes or its
 * name agree, or both its duration and timecode do. It is unique only alone: two or more facts agree (for a still, its
 * name), none contradicts, no other candidate does as well, and no source with other bytes claims it too.
 * relink-vectors.ts states every rule.
 */
export function matchRelinkSources(targets: readonly RelinkTarget[], candidates: readonly RelinkFound[]): RelinkMatch[] {
  const claims = new Map<string, Set<string>>()
  const drafts = targets.map(target => {
    const listed = candidates.filter(found => found.kind === target.kind).map(found => ({ found, ...compare(target, found) }))
      .filter(({ matched }) => matched.includes('content') || matched.includes('name') || (matched.includes('duration') && matched.includes('timecode')))
      // A stable sort, so candidates that agree equally keep the order they were given in
      .sort((a, b) => Number(b.matched.includes('content')) - Number(a.matched.includes('content')) || b.matched.length - a.matched.length || a.conflicts.length - b.conflicts.length)
    const safe = listed.filter(({ matched, conflicts }) => !conflicts.length && matched.length >= (target.kind === 'image' ? 1 : 2))
    if (safe.length === 1) claims.set(safe[0]!.found.candidateId, (claims.get(safe[0]!.found.candidateId) ?? new Set()).add(target.contentHash))
    return { target, listed, safe }
  })
  return drafts.map(({ target, listed, safe }) => {
    const exact = !!listed[0]?.matched.includes('content')
    const unique = safe.length === 1 && claims.get(safe[0]!.found.candidateId)!.size === 1
    return {
      assetVersionId: target.assetVersionId,
      state: exact ? 'exact' as const : unique ? 'unique' as const : listed.length ? 'ambiguous' as const : 'none' as const,
      // The only safe candidate leads even when a contradicted one agrees on as many facts
      candidates: (unique && !exact ? [safe[0]!, ...listed.filter(item => item !== safe[0])] : listed).slice(0, RELINK_LIMITS.candidates)
        .map(({ found: { contentHash: _hash, ...found }, matched, conflicts }) => ({ ...found, matched, conflicts })),
    }
  })
}

export type RelinkReplacement = {
  fromAssetVersionId: string
  fromKind: MediaKind
  to: { nodeId: string; assetVersionId: string; kind: MediaKind; durationMs?: number }
}
export type RelinkIssue = {
  clipId: string
  fromAssetVersionId: string
  reason: 'kind_mismatch' | 'duration_missing' | 'source_too_short'
  /** source_too_short: source time the clip needs and the replacement has */
  needMs?: number
  haveMs?: number
}
export type RelinkResult = { ok: true; doc: TimelineDoc; clipIds: string[] } | { ok: false; issues: RelinkIssue[] }

/**
 * Points every clip of the replaced versions at its new source and changes nothing else: inMs, outMs, position, speed,
 * fades and transitions stay. All or nothing, so the caller writes one timeline.set, which is one revision and one undo
 * step. Pure; the input document is never modified, and comes back itself when no clip uses a replaced version.
 */
export function relinkTimeline(doc: TimelineDoc, replacements: readonly RelinkReplacement[]): RelinkResult {
  const byVersion = new Map(replacements.map(replacement => [replacement.fromAssetVersionId, replacement]))
  const issues: RelinkIssue[] = []
  const clipIds: string[] = []
  const tracks = doc.tracks.map(track => ({
    ...track,
    clips: track.clips.map(clip => {
      const replacement = byVersion.get(clip.source.assetVersionId)
      if (!replacement) return clip
      const { to, fromKind, fromAssetVersionId } = replacement
      const refuse = (issue: Pick<RelinkIssue, 'reason' | 'needMs' | 'haveMs'>) => { issues.push({ clipId: clip.id, fromAssetVersionId, ...issue }); return clip }
      if (to.kind !== fromKind) return refuse({ reason: 'kind_mismatch' })
      if (to.kind !== 'image') {
        if (!to.durationMs) return refuse({ reason: 'duration_missing' })
        if (clip.outMs > to.durationMs + RELINK_LIMITS.durationToleranceMs || clip.inMs >= to.durationMs) return refuse({ reason: 'source_too_short', needMs: clip.outMs, haveMs: to.durationMs })
      }
      clipIds.push(clip.id)
      return { ...clip, source: { nodeId: to.nodeId, assetVersionId: to.assetVersionId } }
    }),
  }))
  if (issues.length) return { ok: false, issues }
  return { ok: true, doc: clipIds.length ? { ...doc, tracks } : doc, clipIds }
}

const Ids = z.array(Id).min(1).max(RELINK_LIMITS.sources)
export const mediaRelink = {
  /** Compares the files on disk by presence and size only. Unknown ids and versions that are not media are left out. */
  sourceStatus: {
    params: z.strictObject({ assetVersionIds: Ids }),
    result: z.strictObject({ sources: z.array(MediaSourceView).max(RELINK_LIMITS.sources) }),
  },
  /**
   * Reads candidates and writes nothing. paths are absolute files or folders; without any, only versions already in the
   * project are compared. A long scan answers pending; the same call later picks it up.
   */
  relinkScan: {
    params: z.strictObject({ assetVersionIds: Ids, paths: z.array(z.string().min(1).max(4096)).max(RELINK_LIMITS.paths), waitMs: z.int().min(0).max(25_000).optional() }),
    result: z.discriminatedUnion('status', [
      z.strictObject({ status: z.literal('ready'), matches: z.array(RelinkMatch).max(RELINK_LIMITS.sources), files: z.int().nonnegative(), truncated: z.boolean() }),
      z.strictObject({ status: z.literal('pending'), retryAfterMs: z.int().positive() }),
    ]),
  },
  /** Puts back the bytes of a version from a file with the same content hash. No clip, node or revision changes. */
  restoreSource: {
    params: z.strictObject({ requestId: RequestId, assetVersionId: Id, path: z.string().min(1).max(4096) }),
    /** Every version that shares the restored bytes */
    result: z.strictObject({ assetVersionIds: z.array(Id).min(1) }),
  },
  proxyStatus: {
    params: z.strictObject({ assetVersionIds: Ids }),
    result: z.strictObject({ proxies: z.array(MediaProxyView).max(RELINK_LIMITS.sources) }),
  },
  /** Removes finished proxies of these originals, or of the whole project. An encode already running still finishes. */
  proxyClear: {
    params: z.strictObject({ assetVersionIds: Ids.optional() }),
    result: z.strictObject({ freedBytes: z.int().nonnegative() }),
  },
} as const
