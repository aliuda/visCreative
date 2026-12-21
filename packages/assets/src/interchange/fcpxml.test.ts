import { describe, expect, it } from 'vitest'
import { TimelineDoc, type TextTrack, type TimelineClip, type TimelineTrack } from '@vis/protocol'
import type { ProbedStreams } from '../timeline-render'
import { buildInterchange, type InterchangeIR, type InterchangeSource, type IrClip } from './ir'
import { fcpxmlReport, writeFcpxml } from './fcpxml'
import { checkFcpxmlShape, framesOf, parseTime, parseXml, walk, type XmlTree } from './fcpxml-shape'
import { xmlAttr, xmlText } from './xml'

// RFC 0058 1.4B: the FCPXML writer against the checks B1–B5 and B8 of the design (§6.2). B6 is the reference render
// shared with OTIO, B7 the moved-bundle relink data in studiod's interchange test.

/** audio: undefined in extra drops the sound stream */
const probe = (frameRate: string, durationMs: number, extra: { [K in keyof ProbedStreams]?: ProbedStreams[K] | undefined } = {}): ProbedStreams => {
  const [n, d = '1'] = frameRate.split('/')
  const streams: { [K in keyof ProbedStreams]?: ProbedStreams[K] | undefined } = {
    video: { codec: 'h264', width: 1920, height: 1080, pixelFormat: 'yuv420p', frameRate, timeBase: '1/24000', frames: Math.floor(durationMs * Number(n) / Number(d) / 1000) },
    audio: { codec: 'aac', sampleRate: 48000, channels: 2, channelLayout: 'stereo', timeBase: '1/48000' },
    probedDurationMs: durationMs, frameCountExact: true, ...extra,
  }
  if (!streams.audio) delete streams.audio
  return streams as ProbedStreams
}
const src = (id: string, p: ProbedStreams, overrides: Partial<InterchangeSource> = {}): InterchangeSource =>
  ({ assetVersionId: id, displayName: `${id.toUpperCase()}.mp4`, kind: 'video', mime: 'video/mp4', probe: p, ...overrides })
const clip = (id: string, overrides: Partial<TimelineClip> = {}): TimelineClip => ({
  id: `c_${id}`, source: { nodeId: `n_${id}`, assetVersionId: id }, startMs: 0, inMs: 0, outMs: 2000, volume: 1, fadeInMs: 0, fadeOutMs: 0, ...overrides,
})
const track = (clips: TimelineClip[], overrides: Partial<TimelineTrack> = {}): TimelineTrack => ({ id: 't_main', kind: 'video', muted: false, volume: 1, clips, ...overrides })
const sourcesOf = (...list: InterchangeSource[]) => new Map(list.map(s => [s.assetVersionId, s]))
const build = (doc: TimelineDoc, sources: Map<string, InterchangeSource>, name = 'Opening cut') => buildInterchange(TimelineDoc.parse(doc), sources, { name, copyMedia: true })
const refs = { url: (id: string) => `file:///exports/Opening%20cut%20r1/media/${id.toUpperCase()}.mp4`, fileName: (id: string) => `${id.toUpperCase()}.mp4` }
const tone = (id: string, durationMs = 3000) => src(id, { audio: { codec: 'aac', sampleRate: 48000, channels: 2, channelLayout: 'stereo', timeBase: '1/48000' }, probedDurationMs: durationMs },
  { kind: 'audio', mime: 'audio/mp4', displayName: `${id.toUpperCase()}.m4a` })

/** RFC 0058 1.4 §2.4: two clips, the second at 1.5x with a 500 ms crossfade, and a marker at the very end */
const workedDoc = (output?: TimelineDoc['output']): TimelineDoc => ({
  version: 1, ...(output ? { output } : {}),
  tracks: [track([clip('a'), clip('b', { inMs: 1000, outMs: 4000, speed: 1.5, startMs: 1500, transitionIn: { kind: 'crossfade', durationMs: 500 } })])],
  markers: [{ id: 'm_end', timeMs: 3500, kind: 'beat', label: 'End' }],
})
const workedSources = (rate = '24000/1001', audio = true) => sourcesOf(
  src('a', probe(rate, 5005, { timecodes: [{ from: 'video', raw: '01:00:00:00' }], ...(audio ? {} : { audio: undefined }) })),
  src('b', probe(rate, 5005, audio ? {} : { audio: undefined })),
)

const write = (ir: InterchangeIR) => {
  const xml = writeFcpxml(ir, refs)
  const root = parseXml(xml)
  expect(checkFcpxmlShape(root)).toEqual([])
  return { xml, root }
}
const find = (root: XmlTree, name: string) => {
  const found: XmlTree[] = []
  walk(root, node => { if (node.name === name) found.push(node) })
  return found
}
const child = (node: XmlTree, name: string) => node.children.find(c => c.name === name)
const spineOf = (root: XmlTree) => find(root, 'spine')[0]!.children
const mainClips = (ir: InterchangeIR) => ir.tracks.find(t => t.role === 'main')!.items.filter((item): item is IrClip => item.kind === 'clip')
const seconds = (value: string) => { const t = parseTime(value); return Number(t.n) / Number(t.d) }
/** Exact equality of an FCPXML time with n/d seconds */
const isTime = (value: string, n: bigint, d: bigint) => { const t = parseTime(value); return t.n * d === n * t.d }

describe('FCPXML writer (RFC 0058 1.4B)', () => {
  it('B1: writes the 23.976 worked example exactly as the design tabulates it', async () => {
    const ir = build(workedDoc(), workedSources())
    const { xml, root } = write(ir)
    expect(root.attrs.version).toBe('1.11')
    const [formatSeq, formatMedia] = find(root, 'format')
    expect(formatSeq!.attrs).toMatchObject({ id: 'r1', frameDuration: '1001/24000s', width: '1920', height: '1080' })
    expect(formatMedia!.attrs.frameDuration).toBe('1001/24000s')
    const [assetA, assetB] = find(root, 'asset')
    // The embedded 01:00:00:00 timecode: 86400 frames at nominal 24
    expect(assetA!.attrs).toMatchObject({ name: 'A.mp4', start: '86486400/24000s', hasVideo: '1', hasAudio: '1', format: formatMedia!.attrs.id })
    expect(child(assetA!, 'media-rep')!.attrs).toEqual({ kind: 'original-media', src: refs.url('a') })
    expect(assetB!.attrs.start).toBe('0s')

    const spine = spineOf(root)
    expect(spine.map(node => node.name)).toEqual(['asset-clip', 'transition', 'asset-clip'])
    const [a, transition, b] = spine
    expect(a!.attrs).toMatchObject({ offset: '0s', start: '86486400/24000s', duration: '42042/24000s', tcFormat: 'NDF' })
    expect(transition!.attrs).toMatchObject({ name: 'Cross Dissolve', offset: '36036/24000s', duration: '12012/24000s' })
    // Local time 0 is B's document start (frame 36), so the cut lies 6 frames in; the map runs 0 → 24 and 48 → 96
    expect(b!.attrs).toMatchObject({ offset: '42042/24000s', start: '6006/24000s', duration: '42042/24000s' })
    expect(child(b!, 'timeMap')!.children.map(p => p.attrs)).toEqual([
      { time: '0s', value: '24024/24000s', interp: 'linear' },
      { time: '48048/24000s', value: '96096/24000s', interp: 'linear' },
    ])
    expect(find(root, 'sequence')[0]!.attrs).toMatchObject({ duration: '84084/24000s', tcStart: '0s', tcFormat: 'NDF' })
    await expect(xml).toMatchFileSnapshot('./__snapshots__/fcpxml-worked-23976.fcpxml')
    // Pure and deterministic
    expect(writeFcpxml(build(workedDoc(), workedSources()), refs)).toBe(xml)
  })

  it('B1: writes the 30 fps worked example with its odd transition split', async () => {
    const ir = build(workedDoc({ width: 1920, height: 1080, fps: 30 }), workedSources('30/1'))
    const { xml, root } = write(ir)
    const [, transition, b] = spineOf(root)
    // The cut at 52 with a 7 + 8 frame split: 45 to 60
    expect(transition!.attrs).toMatchObject({ offset: '45/30s', duration: '15/30s' })
    expect(b!.attrs).toMatchObject({ offset: '52/30s', start: '7/30s' })
    await expect(xml).toMatchFileSnapshot('./__snapshots__/fcpxml-worked-30.fcpxml')
  })

  it('B2: escapes & < > " \' and drops characters XML cannot carry', () => {
    expect(xmlText('a & b < c > d')).toBe('a &amp; b &lt; c &gt; d')
    expect(xmlAttr(`"x" & 'y'`)).toBe('&quot;x&quot; &amp; &apos;y&apos;')
    expect(xmlText('bell\u0007 tab\t nul\u0000 🎬 lone\ud800')).toBe('bell tab\t nul 🎬 lone')
    const text: TextTrack = { id: 't_text', hidden: false, clips: [{ id: 'x1', startMs: 0, durationMs: 1000, text: `Tom & "Jerry" <it's>`, style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 }] }
    const doc: TimelineDoc = { ...workedDoc(), textTracks: [text] }
    const sources = sourcesOf(src('a', probe('24000/1001', 5005), { displayName: 'R&D\u0007 <cut> "1".mp4' }), src('b', probe('24000/1001', 5005)))
    const { root } = write(build(doc, sources, `Fish & "Chips" <'r'>`))
    expect(find(root, 'project')[0]!.attrs.name).toBe(`Fish & "Chips" <'r'>`)
    expect(find(root, 'asset')[0]!.attrs.name).toBe('R&D <cut> "1".mp4')
    const [title] = find(root, 'title')
    expect(child(child(title!, 'text')!, 'text-style')!.text).toBe(`Tom & "Jerry" <it's>`)
    expect(title!.attrs.name).toBe(`Tom & "Jerry" <it's>`)
  })

  for (const rate of ['24000/1001', '30000/1001', '60000/1001']) {
    it(`B3–B5: conforms, stays on the grid and re-derives the IR at ${rate}`, () => {
      const [num, den] = rate.split('/').map(Number) as [number, number]
      const ir = build(workedDoc(), workedSources(rate))
      expect(ir.rate).toMatchObject({ num, den })
      const { root } = write(ir)
      const seq = { num, den }
      expect(find(root, 'format')[0]!.attrs.frameDuration).toBe(`${den}/${num}s`)
      // B4: every spine offset and duration is a whole number of sequence frames, and asset-clip starts sit on their asset's grid
      const spine = spineOf(root)
      for (const node of spine) {
        expect(framesOf(node.attrs.offset!, seq), `${node.name} offset ${node.attrs.offset}`).toBeDefined()
        expect(framesOf(node.attrs.duration!, seq), `${node.name} duration ${node.attrs.duration}`).toBeDefined()
      }
      for (const node of find(root, 'asset-clip')) expect(framesOf(node.attrs.start!, seq), `start ${node.attrs.start}`).toBeDefined()
      // B5: the clips are contiguous from 0 and give back the IR's record ranges; each transition brackets its cut
      const records: { start: number; end: number }[] = []
      for (const node of spine.filter(n => n.name !== 'transition')) {
        const start = framesOf(node.attrs.offset!, seq)!
        expect(start).toBe(records.at(-1)?.end ?? 0)
        records.push({ start, end: start + framesOf(node.attrs.duration!, seq)! })
      }
      expect(records).toEqual(mainClips(ir).map(c => c.record))
      expect(framesOf(find(root, 'sequence')[0]!.attrs.duration!, seq)).toBe(ir.durationFrames)
      const cut = ir.tracks[0]!.items.find(item => item.kind === 'transition')!
      if (cut.kind !== 'transition') throw new Error('no transition')
      const transition = spine.find(n => n.name === 'transition')!
      const from = framesOf(transition.attrs.offset!, seq)!
      expect([from, from + framesOf(transition.attrs.duration!, seq)!]).toEqual([cut.cut - cut.inOffset, cut.cut + cut.outOffset])
      // B5 under the map: the clip consumes duration × speed of media past its start
      const b = spine.at(-1)!
      const [p0, p1] = child(b, 'timeMap')!.children
      expect(seconds(p1!.attrs.value!) - seconds(p0!.attrs.value!)).toBeCloseTo(seconds(p1!.attrs.time!) * 1.5, 9)
    })
  }

  it('B3: gives a transition with sound both filters and declares each effect once, with the curve reported', () => {
    const ir = build(workedDoc(), workedSources())
    const { root } = write(ir)
    const transition = find(root, 'transition')[0]!
    expect(transition.children.map(c => [c.name, c.attrs.name])).toEqual([['filter-video', 'Cross Dissolve'], ['filter-audio', 'Audio Crossfade']])
    const effects = find(root, 'effect')
    expect(effects.map(e => e.attrs.uid)).toEqual(['FxPlug:4731E73A-8DAC-4113-9A30-AE85B1761265', 'FFAudioTransition'])
    const report = fcpxmlReport(ir)
    expect(report.filter(item => item.code === 'audio_crossfade_curve')).toEqual([{ severity: 'approximated', code: 'audio_crossfade_curve', detail: { cut: 42 } }])
    // Embedded sound plays inside its own asset-clip, so nothing is detached
    expect(report.map(item => item.code)).not.toContain('link_absent')
    // A default marker color is not a loss
    expect(report.map(item => item.code)).not.toContain('marker_color')

    const silent = build(workedDoc(), workedSources('24000/1001', false))
    const quiet = write(silent).root
    expect(find(quiet, 'transition')[0]!.children.map(c => c.name)).toEqual(['filter-video'])
    expect(find(quiet, 'effect').map(e => e.attrs.name)).toEqual(['Cross Dissolve'])
    expect(fcpxmlReport(silent).map(item => item.code)).not.toContain('audio_crossfade_curve')
  })

  it('reports a marker color the document set, since FCP markers have none', () => {
    const doc: TimelineDoc = { ...workedDoc(), markers: [{ id: 'm1', timeMs: 500, kind: 'cue', label: '' }, { id: 'm2', timeMs: 1000, kind: 'beat', label: '', color: '#FF0000' }] }
    const ir = build(doc, workedSources())
    expect(fcpxmlReport(ir).filter(item => item.code === 'marker_color')).toEqual([{ severity: 'approximated', code: 'marker_color', detail: { markerIndex: 1, color: '#FF0000' } }])
    // Unlabelled markers fall back to their kind
    expect(find(write(ir).root, 'marker').map(m => m.attrs.value)).toEqual(['Marker', 'Beat'])
  })

  it('B8: anchors sound and a title under the speed-1.5 parent at the map value of their record frame', () => {
    const text: TextTrack = { id: 't_text', hidden: false, clips: [{ id: 'x1', startMs: 2600, durationMs: 500, text: 'Wave', style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 }] }
    const doc: TimelineDoc = {
      ...workedDoc(),
      tracks: [...workedDoc().tracks, track([clip('s', { startMs: 2000, outMs: 1000 })], { id: 't_music', kind: 'audio' })],
      textTracks: [text],
    }
    const ir = build(doc, sourcesOf(...workedSources().values(), tone('s')))
    const { root } = write(ir)
    const b = spineOf(root).at(-1)!
    expect(b.children.map(c => c.name)).toEqual(['timeMap', 'title', 'asset-clip', 'marker'])
    const [, title, sound, marker] = b.children
    // Computed independently: B's document start a = 36, media in = 33 − 6 × 1.5 = 24 frames, ℓ = r − a
    const value = (r: number) => { const twice = 2n * 24n + 3n * BigInt(r - 36); return [twice * 1001n, 2n * 24000n] as const }
    const titleStart = ir.tracks.find(t => t.role === 'text')!.items.find(i => i.kind === 'title')!.record.start
    const soundStart = ir.tracks.find(t => t.role === 'audio')!.items.find(i => i.kind === 'clip')!.record.start
    expect([titleStart, soundStart]).toEqual([63, 48])
    expect(isTime(title!.attrs.offset!, ...value(titleStart)), title!.attrs.offset).toBe(true)
    expect(isTime(sound!.attrs.offset!, ...value(soundStart)), sound!.attrs.offset).toBe(true)
    // Odd ℓ lands between media frames: the exact half frame is kept, not rounded
    expect(title!.attrs.offset).toBe('43043/16000s')
    expect(sound!.attrs.offset).toBe('42042/24000s')
    expect(title!.attrs.lane).toBe('1')
    expect(sound!.attrs).toMatchObject({ lane: '-1', start: '0s', duration: '24024/24000s', name: 'S.m4a' })
    expect(marker!.attrs.value).toBe('End')
  })

  it('puts the endpoint marker on the final item at its last frame', () => {
    const ir = build(workedDoc(), workedSources())
    expect(ir.markers.map(m => m.frame)).toEqual([83])
    const { root } = write(ir)
    const markers = find(root, 'marker')
    expect(markers).toHaveLength(1)
    expect(spineOf(root).at(-1)!.children.at(-1)).toBe(markers[0])
    // ℓ = 83 − 36 = 47 under the map: 24 + 47 × 1.5 = 94.5 media frames
    expect(markers[0]!.attrs).toEqual({ start: '63063/16000s', duration: '1001/24000s', value: 'End' })
    expect(isTime(markers[0]!.attrs.start!, 189n * 1001n, 2n * 24000n)).toBe(true)
  })

  it('B3: writes the text-only, still-only and audio-only shapes', () => {
    const text: TextTrack = { id: 't_text', hidden: false, clips: [{ id: 'x1', startMs: 500, durationMs: 1000, text: 'Hello', style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 }] }
    const textOnly = write(build({ version: 1, tracks: [], textTracks: [text] }, new Map())).root
    expect(find(textOnly, 'asset')).toEqual([])
    const [gap] = spineOf(textOnly)
    expect(gap!.name).toBe('gap')
    expect(child(gap!, 'title')!.attrs).toMatchObject({ lane: '1', offset: '15/30s', duration: '1s' })

    const still = src('p', { video: { codec: 'png', width: 1001, height: 600, pixelFormat: 'rgb24', frameRate: '25/1', timeBase: '1/25' } }, { kind: 'image', mime: 'image/png', displayName: 'Poster.png' })
    const stills = write(build({ version: 1, tracks: [track([clip('p', { outMs: 1500 })])] }, sourcesOf(still))).root
    expect(find(stills, 'asset')[0]!.attrs).toMatchObject({ duration: '0s', hasVideo: '1', hasAudio: '0' })
    expect(find(stills, 'format')[1]!.attrs).toMatchObject({ name: 'FFVideoFormatRateUndefined' })
    expect(spineOf(stills).map(n => [n.name, n.attrs.offset, n.attrs.duration])).toEqual([['video', '0s', '45/30s']])

    const audio = build({ version: 1, tracks: [track([clip('s', { startMs: 250, outMs: 1000 })], { id: 't_a', kind: 'audio' })] }, sourcesOf(tone('s')))
    const audioOnly = write(audio).root
    // FCP projects need a format even without picture; the asset has none
    expect(find(audioOnly, 'format')).toHaveLength(1)
    expect(find(audioOnly, 'sequence')[0]!.attrs.format).toBe('r1')
    expect(find(audioOnly, 'asset')[0]!.attrs).toMatchObject({ hasVideo: '0', hasAudio: '1', duration: '3s' })
    expect(find(audioOnly, 'asset')[0]!.attrs.format).toBeUndefined()
    const spine = spineOf(audioOnly)
    // 38 frames at the 30 fps fallback, the sound anchored at frame 8 for 30 frames
    expect(audio.durationFrames).toBe(38)
    expect(spine.map(n => [n.name, n.attrs.duration])).toEqual([['gap', '38/30s']])
    expect(child(spine[0]!, 'asset-clip')!.attrs).toMatchObject({ lane: '-1', offset: '8/30s', duration: '1s' })
  })
})
