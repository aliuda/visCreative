import type { TimelineDoc } from './timeline'
import type { RelinkFound, RelinkIssue, RelinkMatch, RelinkReplacement, RelinkTarget } from './media-relink'

// RFC 0058 2.4: the rules of matchRelinkSources and relinkTimeline as data. Every vector must hold.

const video = (id: string, hash: string, extra: Partial<RelinkTarget> = {}): RelinkTarget => ({ assetVersionId: id, contentHash: hash, kind: 'video', ...extra })
const file = (id: string, extra: Partial<RelinkFound> = {}): RelinkFound => ({ candidateId: id, kind: 'video', from: { type: 'file', path: `/media/${id}` }, ...extra })
const shot = { name: 'A001_C002.mov', durationMs: 10_000, startTimecode: '01:00:00:00', fps: 25 }

export type RelinkMatchVector = {
  name: string
  targets: RelinkTarget[]
  candidates: RelinkFound[]
  /** Per target: the state and, best first, each listed candidate with what agrees and what contradicts */
  expect: { state: RelinkMatch['state']; candidates: { id: string; matched: string[]; conflicts?: string[] }[] }[]
}

export const RELINK_MATCH_VECTORS: RelinkMatchVector[] = [
  { name: 'the same bytes win over everything else, whatever the file is called',
    targets: [video('v', 'h1', shot)], candidates: [file('named', shot), file('renamed', { name: 'copy (2).mov', durationMs: 10_000, contentHash: 'h1' })],
    expect: [{ state: 'exact', candidates: [{ id: 'renamed', matched: ['content', 'duration'], conflicts: ['name'] }, { id: 'named', matched: ['name', 'duration', 'timecode'] }] }] },
  { name: 'several files with the same bytes are still exact',
    targets: [video('v', 'h1', shot)], candidates: [file('a', { ...shot, contentHash: 'h1' }), file('b', { ...shot, contentHash: 'h1' })],
    expect: [{ state: 'exact', candidates: [{ id: 'a', matched: ['content', 'name', 'duration', 'timecode'] }, { id: 'b', matched: ['content', 'name', 'duration', 'timecode'] }] }] },
  { name: 'one candidate with name, duration and timecode is unique',
    targets: [video('v', 'h1', shot)], candidates: [file('a', shot), file('other', { name: 'B001.mov', durationMs: 3000 })],
    expect: [{ state: 'unique', candidates: [{ id: 'a', matched: ['name', 'duration', 'timecode'] }] }] },
  { name: 'names compare without case, Unicode form or extension, so a transcode is found',
    targets: [video('v', 'h1', { name: 'Cafe\u0301 Take.MOV', durationMs: 10_000 })], candidates: [file('a', { name: 'caf\u00e9 take.mp4', durationMs: 10_050 })],
    expect: [{ state: 'unique', candidates: [{ id: 'a', matched: ['name', 'duration'] }] }] },
  { name: 'a duration more than 50 ms away contradicts',
    targets: [video('v', 'h1', { name: 'a.mov', durationMs: 10_000 })], candidates: [file('a', { name: 'a.mov', durationMs: 10_051 })],
    expect: [{ state: 'ambiguous', candidates: [{ id: 'a', matched: ['name'], conflicts: ['duration'] }] }] },
  { name: 'a renamed file with the same timecode and duration needs the author',
    targets: [video('v', 'h1', shot)], candidates: [file('a', { ...shot, name: 'final-final.mov' })],
    expect: [{ state: 'ambiguous', candidates: [{ id: 'a', matched: ['duration', 'timecode'], conflicts: ['name'] }] }] },
  { name: 'cards that repeat a file name are told apart by timecode',
    targets: [video('v', 'h1', shot)], candidates: [file('day2', { ...shot, startTimecode: '09:30:00:00' }), file('day1', shot)],
    expect: [{ state: 'unique', candidates: [{ id: 'day1', matched: ['name', 'duration', 'timecode'] }, { id: 'day2', matched: ['name', 'duration'], conflicts: ['timecode'] }] }] },
  { name: 'two candidates that agree equally need the author',
    targets: [video('v', 'h1', shot)], candidates: [file('b', shot), file('a', shot)],
    expect: [{ state: 'ambiguous', candidates: [{ id: 'b', matched: ['name', 'duration', 'timecode'] }, { id: 'a', matched: ['name', 'duration', 'timecode'] }] }] },
  { name: 'a better candidate does not make an uncontradicted second one go away',
    targets: [video('v', 'h1', shot)], candidates: [file('no-timecode', { name: shot.name, durationMs: 10_000 }), file('full', shot)],
    expect: [{ state: 'ambiguous', candidates: [{ id: 'full', matched: ['name', 'duration', 'timecode'] }, { id: 'no-timecode', matched: ['name', 'duration'] }] }] },
  { name: 'a name alone is only a suggestion',
    targets: [video('v', 'h1', { name: 'a.mov' })], candidates: [file('a', { name: 'a.mov', durationMs: 5000 })],
    expect: [{ state: 'ambiguous', candidates: [{ id: 'a', matched: ['name'] }] }] },
  { name: 'a duration alone is no candidate',
    targets: [video('v', 'h1', { durationMs: 10_000 })], candidates: [file('a', { name: 'x.mov', durationMs: 10_000 })],
    expect: [{ state: 'none', candidates: [] }] },
  { name: 'the frame separator tells drop-frame from non-drop, and its spelling does not matter',
    targets: [video('v', 'h1', { ...shot, fps: 29.97, startTimecode: '01:00:00;02' })],
    candidates: [file('dot', { ...shot, fps: 29.97, startTimecode: '01:00:00.02' }), file('ndf', { ...shot, fps: 29.97, startTimecode: '01:00:00:02' })],
    expect: [{ state: 'unique', candidates: [{ id: 'dot', matched: ['name', 'duration', 'timecode'] }, { id: 'ndf', matched: ['name', 'duration'], conflicts: ['timecode'] }] }] },
  { name: 'the same timecode at another frame rate contradicts',
    targets: [video('v', 'h1', shot)], candidates: [file('a', { ...shot, fps: 24 })],
    expect: [{ state: 'ambiguous', candidates: [{ id: 'a', matched: ['name', 'duration'], conflicts: ['timecode'] }] }] },
  { name: 'another kind of media is never a candidate, even with the same name',
    targets: [video('v', 'h1', shot)], candidates: [file('a', { ...shot, kind: 'audio', name: 'A001_C002.wav' })],
    expect: [{ state: 'none', candidates: [] }] },
  { name: 'a still has no duration, so its name alone is unique',
    targets: [{ assetVersionId: 'v', contentHash: 'h1', kind: 'image', name: 'board.png' }], candidates: [file('a', { kind: 'image', name: 'board.png' })],
    expect: [{ state: 'unique', candidates: [{ id: 'a', matched: ['name'] }] }] },
  { name: 'one file cannot stand in for two different sources',
    targets: [video('v1', 'h1', shot), video('v2', 'h2', shot)], candidates: [file('a', shot)],
    expect: [{ state: 'ambiguous', candidates: [{ id: 'a', matched: ['name', 'duration', 'timecode'] }] }, { state: 'ambiguous', candidates: [{ id: 'a', matched: ['name', 'duration', 'timecode'] }] }] },
  { name: 'two versions with the same bytes share one file',
    targets: [video('v1', 'h1', shot), video('v2', 'h1', shot)], candidates: [file('a', shot)],
    expect: [{ state: 'unique', candidates: [{ id: 'a', matched: ['name', 'duration', 'timecode'] }] }, { state: 'unique', candidates: [{ id: 'a', matched: ['name', 'duration', 'timecode'] }] }] },
  { name: 'nothing to compare with',
    targets: [video('v', 'h1', shot)], candidates: [], expect: [{ state: 'none', candidates: [] }] },
]

const clip = (id: string, source: string, extra: Partial<TimelineDoc['tracks'][number]['clips'][number]> = {}) =>
  ({ id, source: { nodeId: `n-${source}`, assetVersionId: source }, startMs: 0, inMs: 1000, outMs: 4000, volume: 0.5, fadeInMs: 100, fadeOutMs: 0, ...extra })
/** gone is used three times, on two tracks and at another speed; kept once */
export const RELINK_DOC: TimelineDoc = {
  version: 1,
  tracks: [
    { id: 'main', kind: 'video', muted: false, volume: 1, clips: [
      clip('c1', 'gone'), clip('c2', 'kept', { startMs: 3000 }), clip('c3', 'gone', { startMs: 6000, inMs: 5000, outMs: 9000, speed: 2 }),
    ] },
    { id: 'over', kind: 'overlay', muted: false, volume: 1, clips: [clip('c4', 'gone', { startMs: 500, overlay: { x: 0.5, y: 0.5, width: 0.3, opacity: 1 } })] },
    { id: 'sound', kind: 'audio', muted: false, volume: 1, clips: [] },
  ],
}

const swap = (from: string, to: string, extra: Partial<RelinkReplacement['to']> = {}, fromKind: RelinkReplacement['fromKind'] = 'video'): RelinkReplacement =>
  ({ fromAssetVersionId: from, fromKind, to: { nodeId: `n-${to}`, assetVersionId: to, kind: 'video', durationMs: 10_000, ...extra } })

export type RelinkTimelineVector = {
  name: string
  replacements: RelinkReplacement[]
  /** Clip id to its new version; every other byte of the document is unchanged */
  expect: { clips: Record<string, string> } | { issues: RelinkIssue[] }
}

export const RELINK_TIMELINE_VECTORS: RelinkTimelineVector[] = [
  { name: 'every clip of the version moves in one document', replacements: [swap('gone', 'new')], expect: { clips: { c1: 'new', c3: 'new', c4: 'new' } } },
  { name: 'several versions move together', replacements: [swap('gone', 'new'), swap('kept', 'new2')], expect: { clips: { c1: 'new', c2: 'new2', c3: 'new', c4: 'new' } } },
  { name: 'replacements read the original document, so a swap is not applied twice', replacements: [swap('gone', 'kept'), swap('kept', 'gone')], expect: { clips: { c1: 'kept', c2: 'gone', c3: 'kept', c4: 'kept' } } },
  { name: 'a version no clip uses changes nothing', replacements: [swap('unused', 'new')], expect: { clips: {} } },
  { name: 'a source up to 50 ms short is accepted, as timeline.set accepts it', replacements: [swap('gone', 'new', { durationMs: 8950 })], expect: { clips: { c1: 'new', c3: 'new', c4: 'new' } } },
  { name: 'one clip past the end refuses the whole edit', replacements: [swap('gone', 'new', { durationMs: 8949 }), swap('kept', 'new2')],
    expect: { issues: [{ clipId: 'c3', fromAssetVersionId: 'gone', reason: 'source_too_short', needMs: 9000, haveMs: 8949 }] } },
  { name: 'every short clip is named, in document order', replacements: [swap('gone', 'new', { durationMs: 2000 })],
    expect: { issues: [
      { clipId: 'c1', fromAssetVersionId: 'gone', reason: 'source_too_short', needMs: 4000, haveMs: 2000 },
      { clipId: 'c3', fromAssetVersionId: 'gone', reason: 'source_too_short', needMs: 9000, haveMs: 2000 },
      { clipId: 'c4', fromAssetVersionId: 'gone', reason: 'source_too_short', needMs: 4000, haveMs: 2000 },
    ] } },
  { name: 'a video without a known duration is refused', replacements: [{ ...swap('kept', 'new'), to: { nodeId: 'n-new', assetVersionId: 'new', kind: 'video' } }],
    expect: { issues: [{ clipId: 'c2', fromAssetVersionId: 'kept', reason: 'duration_missing' }] } },
  { name: 'a still cannot replace a video', replacements: [swap('kept', 'new', { kind: 'image' })], expect: { issues: [{ clipId: 'c2', fromAssetVersionId: 'kept', reason: 'kind_mismatch' }] } },
  { name: 'a still for a still needs no duration', replacements: [{ fromAssetVersionId: 'kept', fromKind: 'image', to: { nodeId: 'n-new', assetVersionId: 'new', kind: 'image' } }], expect: { clips: { c2: 'new' } } },
]
