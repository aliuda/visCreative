import type { TextClip, TimelineClip, TimelineDoc, TimelineTrack } from './timeline'
import type { EditSourceBounds, ThreePoint, ThreePointInput, TimelineEdit, TimelineEditReason } from './timeline-edit'
import type { TimelinePatchOp } from './timeline-patch'

// RFC 0058 2.1: one table for the pure edits (protocol) and for the patches Agents compose (canvas-core).

/** One clip per line: id @start in-out, then *speed and ~transition when set */
export function describeClips(clips: readonly TimelineClip[]): string[] {
  return clips.map(clip => `${clip.id} @${clip.startMs} ${clip.inMs}-${clip.outMs}${clip.speed ? ` *${clip.speed}` : ''}${clip.transitionIn ? ` ~${clip.transitionIn.durationMs}` : ''}`)
}
/** Tracks by id, text tracks included as id @start +length */
export function describeTimeline(doc: TimelineDoc): Record<string, string[]> {
  return Object.fromEntries([...doc.tracks.map(track => [track.id, describeClips(track.clips)]),
    ...(doc.textTracks ?? []).map(track => [track.id, track.clips.map(clip => `${clip.id} @${clip.startMs} +${clip.durationMs}`)])])
}

const clip = (id: string, startMs: number, inMs: number, outMs: number, over: Partial<TimelineClip> = {}): TimelineClip =>
  ({ id, source: { nodeId: `n_${id}`, assetVersionId: `v_${id}` }, startMs, inMs, outMs, volume: 1, fadeInMs: 0, fadeOutMs: 0, ...over })
const track = (id: string, kind: TimelineTrack['kind'], clips: TimelineClip[]): TimelineTrack => ({ id, kind, muted: false, volume: 1, clips })
const text = (id: string, startMs: number): TextClip => ({ id, startMs, durationMs: 500, text: id, style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 })
const cross = (durationMs: number) => ({ transitionIn: { kind: 'crossfade' as const, durationMs } })

const music = () => track('music', 'audio', [clip('M1', 0, 0, 6000), clip('M2', 6000, 0, 3000)])
/** A 4 s, B 5 s, C 3 s from the middle of 10 s sources, with music and a caption in each shot */
const plain: TimelineDoc = {
  version: 1,
  tracks: [track('main', 'video', [clip('A', 0, 2000, 6000), clip('B', 4000, 2000, 7000), clip('C', 9000, 2000, 5000)]), music()],
  textTracks: [{ id: 'text', hidden: false, clips: [text('tA', 1000), text('tB', 5000), text('tC', 10_000)] }],
}
/** A 4 s, B 5 s and C 3 s; B enters over the last second of A */
const crossfade: TimelineDoc = { version: 1, tracks: [track('main', 'video', [clip('A', 0, 2000, 6000), clip('B', 3000, 2000, 7000, cross(1000)), clip('C', 8000, 2000, 5000)])] }
/** A still on the main track after a shot */
const still: TimelineDoc = { version: 1, tracks: [track('main', 'video', [clip('A', 0, 2000, 6000), clip('I', 4000, 0, 3000)])] }
/** B plays at double speed */
const fast: TimelineDoc = { version: 1, tracks: [track('main', 'video', [clip('A', 0, 2000, 6000), clip('B', 4000, 2000, 8000, { speed: 2 }), clip('C', 7000, 2000, 5000)])] }
const empty: TimelineDoc = { version: 1, tracks: [] }
export const timelineEditDocs = { plain, crossfade, still, fast, empty }

/** Every source is 10 s long, except the still I and the new still P */
export function vectorBounds(source: TimelineClip['source']): EditSourceBounds {
  return source.assetVersionId === 'v_I' || source.assetVersionId === 'v_P' ? { kind: 'image' } : { kind: 'video', durationMs: 10_000 }
}
/** new1, new2, … in the order ids are needed: a created track, the placed clip, then the remainders in track order */
export function vectorIds(): () => string {
  let serial = 0
  return () => `new${++serial}`
}

const shot = (inMs: number, outMs: number) => ({ source: { nodeId: 'n_N', assetVersionId: 'v_N' }, media: 'video' as const, inMs, outMs })

export type TimelineEditVector = {
  name: string
  doc: keyof typeof timelineEditDocs
  edit: TimelineEdit
  /** Omitted: true */
  linkCaptions?: boolean
  /** tracks lists only the tracks that change; every other track must stay as it was. boundHit omitted: false */
  expected: { ok: true; tracks: Record<string, string[]>; valueMs?: number; boundHit?: boolean } | { ok: false; reason: TimelineEditReason }
  /** The same edit as an Agent composes it, in one timeline.patch */
  patch?: { ops: TimelinePatchOp[]; linkCaptions: boolean }
}

export const timelineEditVectors: TimelineEditVector[] = [
  { name: 'E1 insert inside a shot splits it and moves the rest', doc: 'plain', edit: { kind: 'place', mode: 'insert', trackId: 'main', startMs: 2000, clip: shot(0, 1000) }, patch: { linkCaptions: true, ops: [{ kind: 'clip.split', clipId: 'A', atMs: 2000, newClipId: 'new2' }, { kind: 'clip.insert', id: 'new1', trackId: 'main', source: { nodeId: 'n_N', assetVersionId: 'v_N' }, index: 1, inMs: 0, outMs: 1000 }] }, expected: { ok: true, valueMs: 2000, tracks: { main: ['A @0 2000-4000', 'new1 @2000 0-1000', 'new2 @3000 4000-6000', 'B @5000 2000-7000', 'C @10000 2000-5000'], text: ['tA @1000 +500', 'tB @6000 +500', 'tC @11000 +500'] } } },
  { name: 'E2 insert at a cut splits nothing', doc: 'plain', edit: { kind: 'place', mode: 'insert', trackId: 'main', startMs: 4000, clip: shot(0, 1000) }, expected: { ok: true, valueMs: 4000, tracks: { main: ['A @0 2000-6000', 'new1 @4000 0-1000', 'B @5000 2000-7000', 'C @10000 2000-5000'], text: ['tA @1000 +500', 'tB @6000 +500', 'tC @11000 +500'] } } },
  { name: 'E3 insert under a crossfade replaces it with straight cuts', doc: 'crossfade', edit: { kind: 'place', mode: 'insert', trackId: 'main', startMs: 3500, clip: shot(0, 1000) }, expected: { ok: true, valueMs: 3500, tracks: { main: ['A @0 2000-5500', 'new1 @3500 0-1000', 'B @4500 2500-7000', 'C @9000 2000-5000'] } } },
  { name: 'E4 overwrite across two cuts moves nothing after it', doc: 'plain', edit: { kind: 'place', mode: 'overwrite', trackId: 'main', startMs: 3000, clip: shot(0, 7000) }, expected: { ok: true, valueMs: 3000, tracks: { main: ['A @0 2000-5000', 'new1 @3000 0-7000', 'C @10000 3000-5000'], text: ['tA @1000 +500', 'tC @10000 +500'] } } },
  { name: 'E5 overwrite inside one shot leaves both ends', doc: 'plain', edit: { kind: 'place', mode: 'overwrite', trackId: 'main', startMs: 5000, clip: shot(0, 1000) }, patch: { linkCaptions: true, ops: [{ kind: 'clip.split', clipId: 'B', atMs: 6000, newClipId: 'new2' }, { kind: 'clip.split', clipId: 'B', atMs: 5000, newClipId: 'x' }, { kind: 'clip.delete', clipId: 'x' }, { kind: 'clip.insert', id: 'new1', trackId: 'main', source: { nodeId: 'n_N', assetVersionId: 'v_N' }, index: 2, inMs: 0, outMs: 1000 }] }, expected: { ok: true, valueMs: 5000, tracks: { main: ['A @0 2000-6000', 'B @4000 2000-3000', 'new1 @5000 0-1000', 'new2 @6000 4000-7000', 'C @9000 2000-5000'], text: ['tA @1000 +500', 'tC @10000 +500'] } } },
  { name: 'E6 past the end of the main track the clip joins it', doc: 'plain', edit: { kind: 'place', mode: 'overwrite', trackId: 'main', startMs: 20000, clip: shot(0, 1000) }, expected: { ok: true, valueMs: 12000, boundHit: true, tracks: { main: ['A @0 2000-6000', 'B @4000 2000-7000', 'C @9000 2000-5000', 'new1 @12000 0-1000'] } } },
  { name: 'E7 overwrite on a track with gaps', doc: 'plain', edit: { kind: 'place', mode: 'overwrite', trackId: 'music', startMs: 5000, clip: shot(0, 2000) }, expected: { ok: true, valueMs: 5000, tracks: { music: ['M1 @0 0-5000', 'new1 @5000 0-2000', 'M2 @7000 1000-3000'] } } },
  { name: 'E8 insert on a track with gaps moves that track only', doc: 'plain', edit: { kind: 'place', mode: 'insert', trackId: 'music', startMs: 6000, clip: shot(0, 2000) }, expected: { ok: true, valueMs: 6000, tracks: { music: ['M1 @0 0-6000', 'new1 @6000 0-2000', 'M2 @8000 0-3000'] } } },
  { name: 'E9 the main track is created when there is none', doc: 'empty', edit: { kind: 'place', mode: 'insert', trackId: null, startMs: 700, clip: shot(0, 1000) }, expected: { ok: true, valueMs: 0, boundHit: true, tracks: { new1: ['new2 @0 0-1000'] } } },
  { name: 'E10 a target that is off refuses', doc: 'plain', edit: { kind: 'place', mode: 'insert', trackId: null, startMs: 0, clip: shot(0, 1000) }, expected: { ok: false, reason: 'missing' } },
  { name: 'E11 a still cannot go on an audio track', doc: 'plain', edit: { kind: 'place', mode: 'insert', trackId: 'music', startMs: 0, clip: { source: { nodeId: 'n_P', assetVersionId: 'v_P' }, media: 'image', inMs: 0, outMs: 1000 } }, expected: { ok: false, reason: 'kind' } },
  { name: 'X1 extract inside one shot', doc: 'plain', edit: { kind: 'extract', range: { startMs: 4500, endMs: 6000 } }, patch: { linkCaptions: true, ops: [{ kind: 'clip.split', clipId: 'B', atMs: 6000, newClipId: 'new1' }, { kind: 'clip.split', clipId: 'B', atMs: 4500, newClipId: 'x' }, { kind: 'clip.delete', clipId: 'x' }] }, expected: { ok: true, tracks: { main: ['A @0 2000-6000', 'B @4000 2000-2500', 'new1 @4500 4000-7000', 'C @7500 2000-5000'], text: ['tA @1000 +500', 'tC @8500 +500'] } } },
  { name: 'X2 extract across a cut', doc: 'plain', edit: { kind: 'extract', range: { startMs: 3000, endMs: 5000 } }, expected: { ok: true, tracks: { main: ['A @0 2000-5000', 'B @3000 3000-7000', 'C @7000 2000-5000'], text: ['tA @1000 +500', 'tB @3000 +500', 'tC @8000 +500'] } } },
  { name: 'X3 extract starting under a crossfade cuts straight from the outgoing shot', doc: 'crossfade', edit: { kind: 'extract', range: { startMs: 3500, endMs: 5000 } }, expected: { ok: true, tracks: { main: ['A @0 2000-5500', 'B @3500 4000-7000', 'C @6500 2000-5000'] } } },
  { name: 'X4 extract ending under a crossfade continues with the incoming shot', doc: 'crossfade', edit: { kind: 'extract', range: { startMs: 1000, endMs: 3200 } }, expected: { ok: true, tracks: { main: ['A @0 2000-3000', 'B @1000 2200-7000', 'C @5800 2000-5000'] } } },
  { name: 'X5 extract before a crossfade keeps it', doc: 'crossfade', edit: { kind: 'extract', range: { startMs: 500, endMs: 1500 } }, expected: { ok: true, tracks: { main: ['A @0 2000-2500', 'new1 @500 3500-6000', 'B @2000 2000-7000 ~1000', 'C @7000 2000-5000'] } } },
  { name: 'X6 extract past the end', doc: 'plain', edit: { kind: 'extract', range: { startMs: 11000, endMs: 99000 } }, expected: { ok: true, tracks: { main: ['A @0 2000-6000', 'B @4000 2000-7000', 'C @9000 2000-4000'] } } },
  { name: 'X7 nothing to extract', doc: 'plain', edit: { kind: 'extract', range: { startMs: 12000, endMs: 13000 } }, expected: { ok: false, reason: 'range' } },
  { name: 'X8 a caption that would land on another refuses', doc: 'plain', edit: { kind: 'extract', range: { startMs: 1400, endMs: 5000 } }, expected: { ok: false, reason: 'captions' } },
  { name: 'X9 the same without linked captions', doc: 'plain', edit: { kind: 'extract', range: { startMs: 1400, endMs: 5000 } }, linkCaptions: false, expected: { ok: true, tracks: { main: ['A @0 2000-3400', 'B @1400 3000-7000', 'C @5400 2000-5000'] } } },
  { name: 'X10 a still too short to show refuses', doc: 'still', edit: { kind: 'extract', range: { startMs: 1000, endMs: 6700 } }, expected: { ok: false, reason: 'duration' } },
  { name: 'L1 lift leaves the gap', doc: 'plain', edit: { kind: 'lift', trackIds: ['music'], range: { startMs: 5000, endMs: 7000 } }, patch: { linkCaptions: false, ops: [{ kind: 'clip.trim', clipId: 'M1', outMs: 5000 }, { kind: 'clip.trim', clipId: 'M2', inMs: 1000, startMs: 7000 }] }, expected: { ok: true, tracks: { music: ['M1 @0 0-5000', 'M2 @7000 1000-3000'] } } },
  { name: 'L2 lift inside one clip', doc: 'plain', edit: { kind: 'lift', trackIds: ['music'], range: { startMs: 1000, endMs: 2000 } }, expected: { ok: true, tracks: { music: ['M1 @0 0-1000', 'new1 @2000 2000-6000', 'M2 @6000 0-3000'] } } },
  { name: 'L3 the main track cannot have a hole', doc: 'plain', edit: { kind: 'lift', trackIds: ['main'], range: { startMs: 1000, endMs: 2000 } }, expected: { ok: false, reason: 'kind' } },
  { name: 'L4 nothing to lift', doc: 'plain', edit: { kind: 'lift', trackIds: ['music'], range: { startMs: 9000, endMs: 9500 } }, expected: { ok: false, reason: 'range' } },
  { name: 'R1 roll moves only the cut, captions stay', doc: 'plain', edit: { kind: 'roll', clipId: 'B', deltaMs: 500 }, patch: { linkCaptions: false, ops: [{ kind: 'clip.trim', clipId: 'A', outMs: 6500 }, { kind: 'clip.trim', clipId: 'B', inMs: 2500 }] }, expected: { ok: true, valueMs: 500, tracks: { main: ['A @0 2000-6500', 'B @4500 2500-7000', 'C @9000 2000-5000'] } } },
  { name: 'R2 roll stops at the first source frame', doc: 'plain', edit: { kind: 'roll', clipId: 'B', deltaMs: -3000 }, expected: { ok: true, valueMs: -2000, boundHit: true, tracks: { main: ['A @0 2000-4000', 'B @2000 0-7000', 'C @9000 2000-5000'] } } },
  { name: 'R3 roll keeps room for a crossfade', doc: 'crossfade', edit: { kind: 'roll', clipId: 'C', deltaMs: -4500 }, expected: { ok: true, valueMs: -2000, boundHit: true, tracks: { main: ['A @0 2000-6000', 'B @3000 2000-5000 ~1000', 'C @6000 0-5000'] } } },
  { name: 'R4 the first clip has no cut before it', doc: 'plain', edit: { kind: 'roll', clipId: 'A', deltaMs: 100 }, expected: { ok: false, reason: 'missing' } },
  { name: 'R5 roll into a still changes its length', doc: 'still', edit: { kind: 'roll', clipId: 'I', deltaMs: 1000 }, expected: { ok: true, valueMs: 1000, tracks: { main: ['A @0 2000-7000', 'I @5000 0-2000'] } } },
  { name: 'R6 roll into a double-speed shot takes twice the source', doc: 'fast', edit: { kind: 'roll', clipId: 'B', deltaMs: 500 }, expected: { ok: true, valueMs: 500, tracks: { main: ['A @0 2000-6500', 'B @4500 3000-8000 *2', 'C @7000 2000-5000'] } } },
  { name: 'S1 slip shows later source in the same place', doc: 'plain', edit: { kind: 'slip', clipId: 'B', deltaMs: 1500 }, patch: { linkCaptions: true, ops: [{ kind: 'clip.trim', clipId: 'B', inMs: 3500, outMs: 8500 }] }, expected: { ok: true, valueMs: 1500, tracks: { main: ['A @0 2000-6000', 'B @4000 3500-8500', 'C @9000 2000-5000'] } } },
  { name: 'S2 slip stops at the end of the source', doc: 'plain', edit: { kind: 'slip', clipId: 'B', deltaMs: 9000 }, expected: { ok: true, valueMs: 3000, boundHit: true, tracks: { main: ['A @0 2000-6000', 'B @4000 5000-10000', 'C @9000 2000-5000'] } } },
  { name: 'S3 a still has nothing to slip', doc: 'still', edit: { kind: 'slip', clipId: 'I', deltaMs: 100 }, expected: { ok: false, reason: 'kind' } },
  { name: 'D1 slide moves the shot and its caption', doc: 'plain', edit: { kind: 'slide', clipId: 'B', deltaMs: 800 }, expected: { ok: true, valueMs: 800, tracks: { main: ['A @0 2000-6800', 'B @4800 2000-7000', 'C @9800 2800-5000'], text: ['tA @1000 +500', 'tB @5800 +500', 'tC @10000 +500'] } } },
  { name: 'D2 slide stops when the next shot runs out of earlier source', doc: 'plain', edit: { kind: 'slide', clipId: 'B', deltaMs: -2500 }, expected: { ok: true, valueMs: -2000, boundHit: true, tracks: { main: ['A @0 2000-4000', 'B @2000 2000-7000', 'C @7000 0-5000'], text: ['tA @1000 +500', 'tB @3000 +500', 'tC @10000 +500'] } } },
  { name: 'D3 the last clip has no neighbour to slide against', doc: 'plain', edit: { kind: 'slide', clipId: 'C', deltaMs: 100 }, expected: { ok: false, reason: 'missing' } },
  { name: 'D4 slide keeps its crossfade', doc: 'crossfade', edit: { kind: 'slide', clipId: 'B', deltaMs: 700 }, expected: { ok: true, valueMs: 700, tracks: { main: ['A @0 2000-6700', 'B @3700 2000-7000 ~1000', 'C @8700 2700-5000'] } } },
]

const source = { kind: 'video' as const, durationMs: 10_000, inMs: null, outMs: null }
const none = { inMs: null, outMs: null }
export const threePointVectors: { name: string; input: ThreePointInput; expected: ThreePoint }[] = [
  { name: 'P1 source In and Out at the playhead', input: { source: { ...source, inMs: 1000, outMs: 3000 }, sequence: none, playheadMs: 4000.4 }, expected: { ok: true, startMs: 4000, inMs: 1000, outMs: 3000 } },
  { name: 'P2 source In and Out at the sequence In', input: { source: { ...source, inMs: 1000, outMs: 3000 }, sequence: { inMs: 500, outMs: null }, playheadMs: 4000 }, expected: { ok: true, startMs: 500, inMs: 1000, outMs: 3000 } },
  { name: 'P3 a lone sequence Out is the end of the clip', input: { source: { ...source, inMs: 1000, outMs: 3000 }, sequence: { inMs: null, outMs: 5000 }, playheadMs: 0 }, expected: { ok: true, startMs: 3000, inMs: 1000, outMs: 3000 } },
  { name: 'P4 the sequence range sets the length from the source In', input: { source: { ...source, inMs: 1000 }, sequence: { inMs: 2000, outMs: 3500 }, playheadMs: 0 }, expected: { ok: true, startMs: 2000, inMs: 1000, outMs: 2500 } },
  { name: 'P5 a lone source Out counts back', input: { source: { ...source, outMs: 9000 }, sequence: { inMs: 2000, outMs: 3500 }, playheadMs: 0 }, expected: { ok: true, startMs: 2000, inMs: 7500, outMs: 9000 } },
  { name: 'P6 four marks that disagree drop the source Out', input: { source: { ...source, inMs: 1000, outMs: 3000 }, sequence: { inMs: 2000, outMs: 3500 }, playheadMs: 0 }, expected: { ok: true, startMs: 2000, inMs: 1000, outMs: 2500, ignored: 'sourceOut' } },
  { name: 'P7 too little source for the range', input: { source: { ...source, inMs: 9000 }, sequence: { inMs: 2000, outMs: 3500 }, playheadMs: 0 }, expected: { ok: false, reason: 'duration' } },
  { name: 'P8 no room before a lone sequence Out', input: { source: { ...source, inMs: 1000, outMs: 3000 }, sequence: { inMs: null, outMs: 1000 }, playheadMs: 0 }, expected: { ok: false, reason: 'duration' } },
  { name: 'P9 a still fills the sequence range', input: { source: { ...source, kind: 'image', durationMs: undefined }, sequence: { inMs: 0, outMs: 1200 }, playheadMs: 0 }, expected: { ok: true, startMs: 0, inMs: 0, outMs: 1200 } },
  { name: 'P10 an unmarked source is used whole', input: { source, sequence: none, playheadMs: 0 }, expected: { ok: true, startMs: 0, inMs: 0, outMs: 10_000 } },
  { name: 'P11 metadata not loaded', input: { source: { ...source, durationMs: undefined }, sequence: none, playheadMs: 0 }, expected: { ok: false, reason: 'duration' } },
]
