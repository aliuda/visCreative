import { describe, expect, it } from 'vitest'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { TimelineDoc, type TimelineClip, type TimelineTrack, type TextTrack } from '@vis/protocol'
import { planTimelineRender, type ProbedStreams } from '../timeline-render'
import { frameAt, overlayFirstFrame, programFrames } from '../frame-grid'
import { buildInterchange, type InterchangeIR, type InterchangeSource, type IrClip, type IrTrack } from './ir'
import { formatTimecode, parseTimecode } from './timecode'
import { fileUrl, relativeMediaUrl } from './uri'
import { mediaExtension, safeBaseName, uniqueNames } from './names'
import { writeOtio } from './otio'
import { buildReport, reportIssues, reportSummary, writeReportMarkdown } from './report'

const NTSC24 = { num: 24000, den: 1001 }
const probe = (frameRate: string, durationMs: number, extra: Partial<ProbedStreams> = {}): ProbedStreams => {
  const [n, d = '1'] = frameRate.split('/')
  return {
    video: { codec: 'h264', width: 1920, height: 1080, pixelFormat: 'yuv420p', frameRate, timeBase: '1/24000', frames: Math.floor(durationMs * Number(n) / Number(d) / 1000) },
    audio: { codec: 'aac', sampleRate: 48000, channels: 2, channelLayout: 'stereo', timeBase: '1/48000' },
    probedDurationMs: durationMs, frameCountExact: true, ...extra,
  }
}
const src = (id: string, p: ProbedStreams, overrides: Partial<InterchangeSource> = {}): InterchangeSource =>
  ({ assetVersionId: id, displayName: `${id.toUpperCase()}.mp4`, kind: 'video', mime: 'video/mp4', probe: p, ...overrides })
const clip = (id: string, overrides: Partial<TimelineClip> = {}): TimelineClip => ({
  id: `c_${id}`, source: { nodeId: `n_${id}`, assetVersionId: id }, startMs: 0, inMs: 0, outMs: 2000, volume: 1, fadeInMs: 0, fadeOutMs: 0, ...overrides,
})
const track = (clips: TimelineClip[], overrides: Partial<TimelineTrack> = {}): TimelineTrack => ({ id: 't_main', kind: 'video', muted: false, volume: 1, clips, ...overrides })
const sourcesOf = (...list: InterchangeSource[]) => new Map(list.map(s => [s.assetVersionId, s]))
const renderSources = (sources: Map<string, InterchangeSource>) => new Map([...sources].map(([id, s]) => [id, { kind: s.kind, path: `/media/${id}.mp4`, ...(s.probe.probedDurationMs !== undefined ? { durationMs: s.probe.probedDurationMs } : {}), ...s.probe }]))
const encoder = { name: 'libx264', args: [], hardware: false }
const build = (doc: TimelineDoc, sources: Map<string, InterchangeSource>, copyMedia = true) => buildInterchange(TimelineDoc.parse(doc), sources, { name: 'Opening cut', copyMedia })
const clipsOf = (t: IrTrack | undefined) => (t?.items ?? []).filter((item): item is IrClip => item.kind === 'clip')
const codes = (ir: InterchangeIR) => ir.items.map(item => item.code)

/** RFC 0058 1.4 §2.4: two 23.976 clips, the second at 1.5x with a 500 ms crossfade */
const workedDoc = (output?: TimelineDoc['output']): TimelineDoc => ({
  version: 1, ...(output ? { output } : {}),
  tracks: [track([clip('a'), clip('b', { inMs: 1000, outMs: 4000, speed: 1.5, startMs: 1500, transitionIn: { kind: 'crossfade', durationMs: 500 } })])],
  markers: [{ id: 'm_end', timeMs: 3500, kind: 'beat', label: 'End' }],
})
const workedSources = (rate = '24000/1001') => sourcesOf(
  src('a', probe(rate, 5005, { timecodes: [{ from: 'video', raw: '01:00:00:00' }] })),
  src('b', probe(rate, 5005)),
)

describe('Interchange IR (RFC 0058 1.4)', () => {
  it('maps the 23.976 worked example to the tabulated frames and drift', () => {
    const ir = build(workedDoc(), workedSources())
    expect(ir.rate).toMatchObject({ ...NTSC24, origin: 'auto', dropFrame: false })
    expect(ir.durationFrames).toBe(84)
    const main = ir.tracks.find(t => t.role === 'main')!
    expect(main.items.map(item => item.kind)).toEqual(['clip', 'transition', 'clip'])
    const [a, b] = clipsOf(main)
    expect(a).toMatchObject({ record: { start: 0, end: 42 }, sourceStart: 86400, handles: { before: 0, after: 6 } })
    expect(main.items[1]).toMatchObject({ cut: 42, inOffset: 6, outOffset: 6 })
    expect(b).toMatchObject({ record: { start: 42, end: 84 }, sourceStart: 33, speed: 1.5, handles: { before: 6, after: 0 } })
    const drift = Object.fromEntries(ir.clips.filter(c => c.lane === 'main').map(c => [c.clipId, c]))
    expect(drift.c_a).toMatchObject({ startMs: 0, endMs: 2, sourceFrames: 0 })
    expect(drift.c_b).toMatchObject({ startMs: 1.5, endMs: 3.5, sourceFrames: 0 })
    // The linked sound mirrors the picture, crossfade included
    const sound = ir.tracks.find(t => t.role === 'embedded-audio')!
    expect(sound.items.map(item => item.kind)).toEqual(['clip', 'transition', 'clip'])
    expect(clipsOf(sound).map(c => c.record)).toEqual([{ start: 0, end: 42 }, { start: 42, end: 84 }])
    // An endpoint marker (timeMs === durationMs) stays inside the half-open sequence
    expect(ir.markers).toEqual([{ frame: 83, label: 'End', kind: 'beat', color: 'GREEN' }])
    expect(ir.items.find(item => item.code === 'marker_endpoint')?.detail).toEqual({ markerIndex: 0, fromFrame: 84, toFrame: 83 })
    expect(ir.cuts).toEqual([{ index: 1, frame: 42, timecode: '00:00:01:18', kind: 'transition' }])
    expect(codes(ir)).not.toContain('drift_exceeds_half_frame')
  })

  it('splits an odd transition and reports source rounding at an explicit 30 fps', () => {
    const ir = build(workedDoc({ width: 1920, height: 1080, fps: 30 }), workedSources('30/1'))
    expect(ir.durationFrames).toBe(105)
    const main = ir.tracks.find(t => t.role === 'main')!
    expect(main.items[1]).toMatchObject({ cut: 52, inOffset: 7, outOffset: 8 })
    const [, b] = clipsOf(main)
    expect(b).toMatchObject({ record: { start: 52, end: 105 }, sourceStart: 41 })
    expect(ir.clips.find(c => c.clipId === 'c_b' && c.lane === 'main')).toMatchObject({ startMs: 0, endMs: 0, sourceFrames: 0.5 })
  })

  const RATES = ['1/1', '16/1', '24/1', '25/1', '30/1', '60/1', '24000/1001', '30000/1001', '60000/1001']
  it.each(RATES)('places every transition and overlay where the render plan does at %s', rate => {
    let seed = 7
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    for (let round = 0; round < 25; round++) {
      const clips: TimelineClip[] = []
      let end = 0
      let previous = 0
      for (let i = 0; i < 2 + Math.floor(random() * 4); i++) {
        const speed = [1, 1, 1.5, 0.75, 2][Math.floor(random() * 5)]!
        const outMs = 600 + Math.floor(random() * 2400)
        const length = Math.round(outMs / speed)
        const overlap = i > 0 && random() < 0.6 ? Math.min(200 + Math.floor(random() * 600), previous, length) : 0
        const transitionIn = overlap >= 200 ? { kind: 'crossfade' as const, durationMs: overlap } : undefined
        const startMs = end - (transitionIn ? overlap : 0)
        clips.push(clip(`s${i % 3}`, { id: `c${i}`, startMs, inMs: 0, outMs, speed: speed === 1 ? undefined : speed, ...(transitionIn ? { transitionIn } : {}) }))
        end = startMs + length
        previous = length
      }
      const overlay = clip('s0', { id: 'ov', startMs: Math.floor(random() * 1500), outMs: 700, overlay: { x: 0.5, y: 0.5, width: 0.3, opacity: 1 } })
      const doc: TimelineDoc = { version: 1, tracks: [track(clips), track([overlay], { id: 't_ov', kind: 'overlay' })] }
      if (!TimelineDoc.safeParse(doc).success) continue
      const sources = sourcesOf(...['s0', 's1', 's2'].map(id => src(id, probe(rate, 20_000))))
      const plan = planTimelineRender(doc, renderSources(sources), { encoder })
      const filter = plan.files[0]!.content
      const fps = plan.fps!
      const xfades = [...filter.matchAll(/xfade=transition=\w+:duration=([\d.]+):offset=([\d.]+)/g)].map(m => ({ duration: Math.round(Number(m[1]) * fps), offset: Math.round(Number(m[2]) * fps) }))
      const ir = build(doc, sources)
      const main = ir.tracks.find(t => t.role === 'main')!
      const transitions = main.items.filter(item => item.kind === 'transition')
      // A clip collapsed between two cuts (very low rates) is reported instead of written
      if (!codes(ir).includes('frame_clamp')) expect(transitions.map(t => ({ duration: t.inOffset + t.outOffset, offset: t.cut - t.inOffset }))).toEqual(xfades)
      const firstFrame = Number(/setpts=round\(\(N\+(\d+)\)/.exec(filter)?.[1])
      expect(clipsOf(ir.tracks.find(t => t.role === 'overlay')).at(0)?.record.start).toBe(firstFrame)
      expect(ir.durationFrames).toBe(programFrames(plan.durationMs, fps))
      // Contiguous tracks; the main durations add up to the last render frame; cuts stay inside their transitions
      for (const t of ir.tracks) {
        let cursor = 0
        for (const item of t.items) if (item.kind !== 'transition') { expect(item.record.start).toBe(cursor); cursor = item.record.end }
        expect(cursor).toBe(ir.durationFrames)
      }
      if (!codes(ir).includes('frame_clamp')) expect(codes(ir)).not.toContain('drift_exceeds_half_frame')
    }
  })

  it('reports a source that ends inside the 50 ms slack as a cloned transition handle', () => {
    // The outgoing source is 1960 ms long; its clip runs to 2000 ms, which validation accepts
    const sources = sourcesOf(src('a', probe('24000/1001', 1960)), src('b', probe('24000/1001', 5005)))
    const doc: TimelineDoc = { version: 1, tracks: [track([clip('a'), clip('b', { startMs: 1500, inMs: 0, outMs: 2000, transitionIn: { kind: 'crossfade', durationMs: 500 } })])] }
    const ir = build(doc, sources)
    const main = ir.tracks.find(t => t.role === 'main')!
    expect(main.items[1]).toMatchObject({ inOffset: 6, outOffset: 6 })
    expect(ir.items.find(item => item.code === 'handle_tail_clone')).toMatchObject({ clipId: 'c_a', detail: { frames: 2 } })
    expect(codes(ir)).not.toContain('source_short')
  })

  it('handles text-only, still-only and audio-only timelines', () => {
    const text: TextTrack = { id: 't_text', hidden: false, clips: [{ id: 'x1', startMs: 0, durationMs: 1000, text: 'Hello | world', style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 }] }
    const textOnly = build({ version: 1, tracks: [], textTracks: [text] }, new Map())
    expect(textOnly.rate).toMatchObject({ num: 30, den: 1, origin: 'fallback' })
    expect(textOnly.tracks.map(t => [t.role, t.items.map(i => i.kind)])).toEqual([['main', ['gap']], ['text', ['title']]])
    expect(textOnly.subtitles[0]!.srt).toBe('1\n00:00:00,000 --> 00:00:01,000\nHello | world\n\n')

    const still = src('p', { video: { codec: 'png', width: 1001, height: 600, pixelFormat: 'rgb24', frameRate: '25/1', timeBase: '1/25' } }, { kind: 'image', mime: 'image/png', displayName: 'Poster.png' })
    const stills = build({ version: 1, tracks: [track([clip('p', { outMs: 1500 })])] }, sourcesOf(still))
    expect(stills.rate).toMatchObject({ num: 30, den: 1, origin: 'image' })
    expect([stills.width, stills.height]).toEqual([1000, 600])
    expect(clipsOf(stills.tracks[0])).toMatchObject([{ record: { start: 0, end: 45 }, sourceStart: 0 }])
    expect(stills.tracks.map(t => t.role)).toEqual(['main'])

    const tone = src('s', { audio: { codec: 'aac', sampleRate: 48000, channels: 2, channelLayout: 'stereo', timeBase: '1/48000' }, probedDurationMs: 3000 }, { kind: 'audio', mime: 'audio/mp4', displayName: 'Tone.m4a' })
    const audio = build({ version: 1, tracks: [track([clip('s', { startMs: 250, outMs: 1000 })], { id: 't_a', kind: 'audio' })] }, sourcesOf(tone))
    expect(audio.tracks.map(t => t.kind)).toEqual(['audio'])
    expect(audio.durationFrames).toBe(38)
    expect(clipsOf(audio.tracks[0])).toMatchObject([{ record: { start: 8, end: 38 } }])
    expect(audio.media[0]).toMatchObject({ kind: 'audio', ext: 'm4a' })
  })

  it('reports timecode precedence, conflicts and estimated frame counts', () => {
    const tags = (list: [('video' | 'tmcd' | 'format'), string][]) => ({ timecodes: list.map(([from, raw]) => ({ from, raw })) })
    const cases = [
      [tags([['video', '01:00:00:00'], ['tmcd', '02:00:00:00']]), 'tmcd', 'video'],
      [tags([['video', '01:00:00:00'], ['format', '03:00:00:00']]), 'format', 'video'],
      [tags([['tmcd', '01:00:00:00'], ['format', '03:00:00:00']]), 'format', 'tmcd'],
    ] as const
    for (const [extra, source, chosenFrom] of cases) {
      const ir = build({ version: 1, tracks: [track([clip('a')])] }, sourcesOf(src('a', probe('24000/1001', 5005, extra))))
      expect(ir.items.filter(item => item.code === 'timecode_conflict').map(item => item.detail)).toEqual([
        { assetVersionId: 'a', source, chosen: '01:00:00:00', chosenFrom, discarded: extra.timecodes[1]!.raw },
      ])
      expect(clipsOf(ir.tracks[0])[0]!.sourceStart).toBe(86400)
    }
    const vfr = build({ version: 1, tracks: [track([clip('a')])] }, sourcesOf(src('a', probe('24000/1001', 5005, { frameCountExact: false }))))
    expect(vfr.media[0]).toMatchObject({ frameCountSource: 'estimated', frames: 120 })
    expect(vfr.items.filter(item => item.code === 'frame_count_estimated')).toHaveLength(1)
    const guessed = build({ version: 1, tracks: [track([clip('a')])] }, sourcesOf(src('a', probe('25/1', 3000), { mime: 'application/octet-stream' })))
    expect(guessed.items.find(item => item.code === 'extension_guessed')?.detail).toEqual({ assetVersionId: 'a', mime: 'application/octet-stream' })
  })

  it('reports every field that does not carry over', () => {
    const doc: TimelineDoc = {
      version: 1, loudnessTargetLufs: -16,
      tracks: [
        track([clip('a', { color: { exposure: 0.2 }, crop: { x: 0.1, y: 0, width: 0.8, height: 1 }, transform: { scale: 1.2 }, opacity: 0.5, volume: 0.5, fadeInMs: 300 }),
          clip('b', { startMs: 1500, transitionIn: { kind: 'dip', durationMs: 500 } })], { volume: 0.8 }),
        track([clip('a', { id: 'ov', overlay: { x: 0.5, y: 0.5, width: { keys: [{ t: 0, value: 0.2, ease: 'linear' }, { t: 1000, value: 0.4, ease: 'linear' }] }, opacity: 1 } })], { id: 't_ov', kind: 'overlay', hidden: true }),
        track([clip('m', { speed: 2, outMs: 2000 })], { id: 't_music', kind: 'audio', ducking: { enabled: true } }),
      ],
    }
    const tone = src('m', { audio: probe('25/1', 9000).audio!, probedDurationMs: 9000 }, { kind: 'audio', mime: 'audio/mpeg' })
    const ir = build(doc, sourcesOf(src('a', probe('25/1', 5000)), src('b', probe('25/1', 5000)), tone), false)
    for (const code of ['color', 'crop', 'transform', 'opacity', 'clip_volume', 'audio_fade', 'track_volume', 'transition_kind', 'overlay_placement_keys',
      'muted_or_hidden', 'ducking', 'loudness_target', 'audio_retime_pitch', 'link_absent', 'library_reference', 'timecode_missing']) {
      expect(codes(ir), code).toContain(code)
    }
    expect(ir.tracks.find(t => t.role === 'overlay')!.enabled).toBe(false)
    const md = writeReportMarkdown(buildReport(ir, { format: 'otio', nodeId: 'n', revision: 3, copyMedia: false, referenceRender: false }), ir, 'zh')
    expect(md).toContain('调色')
    expect(md).not.toMatch(/[A-Za-z]:\\|\/media\//)
    // Chinese summary lines use the full-width colon and the dialog's severity names
    expect(md).toContain('- 帧率：25 fps')
    expect(md).toContain('- 未能转换：')
    expect(reportSummary(ir)).toMatchObject({ clips: 4, transitions: 1 })

    // The result's short list: grouped by code, most severe first, labelled as in the report, capped
    const issues = reportIssues(ir.items, 'en')
    expect(issues.length).toBeLessThanOrEqual(8)
    expect(issues[0]).toEqual({ severity: 'lost', code: 'color', label: 'Color correction', count: 1 })
    const order = ['lost', 'approximated', 'warning']
    expect(issues.map(issue => order.indexOf(issue.severity))).toEqual([...issues.map(issue => order.indexOf(issue.severity))].sort((a, b) => a - b))
    expect(issues.map(issue => issue.severity)).not.toContain('info')
    expect(reportIssues(ir.items, 'zh', 3).map(issue => issue.label)).toEqual(['调色', '裁剪', '位置与缩放'])
    expect(reportIssues([], 'en')).toEqual([])
  })

  it('writes the frame rate as the dialog does, and one frame in the singular', () => {
    const ir = build({ version: 1, output: { width: 1920, height: 1080, fps: 30 }, tracks: [track([clip('a', { outMs: 30 })])] }, sourcesOf(src('a', probe('30/1', 5000))), false)
    const md = writeReportMarkdown(buildReport(ir, { format: 'otio', nodeId: 'n', revision: 1, copyMedia: true, referenceRender: false }), ir, 'en')
    expect(md).toContain('- Frame rate: 30 fps\n')
    expect(md).toContain('- Duration: 1 frame\n')
    expect(md).toContain('- Not carried over: 0\n- Approximated: 1\n- Warnings: 1\n')
    const ntsc = build(workedDoc(), workedSources(), false)
    const ntscMd = writeReportMarkdown(buildReport(ntsc, { format: 'otio', nodeId: 'n', revision: 1, copyMedia: true, referenceRender: false }), ntsc, 'en')
    expect(ntscMd).toContain('- Frame rate: 23.976 fps (24000/1001)\n')
    expect(ntscMd).toContain('- Duration: 84 frames\n')
  })
})

describe('Interchange helpers', () => {
  it.each([
    ['01:00:00:00', NTSC24, { frames: 86400, dropFrame: false }],
    ['00:01:00;02', { num: 30000, den: 1001 }, { frames: 1800, dropFrame: true }],
    ['00:10:00;00', { num: 30000, den: 1001 }, { frames: 17982, dropFrame: true }],
    ['00:01:00;00', { num: 30000, den: 1001 }, { frames: 0, dropFrame: false, issue: 'timecode_malformed' }],
    ['-00:00:01:00', NTSC24, { frames: 0, dropFrame: false, issue: 'timecode_negative' }],
    ['1:00:00:00', NTSC24, { frames: 0, dropFrame: false, issue: 'timecode_malformed' }],
    ['00:00:00:24', NTSC24, { frames: 0, dropFrame: false, issue: 'timecode_malformed' }],
    ['00:00:01;00', { num: 25, den: 1 }, { frames: 25, dropFrame: false, issue: 'timecode_drop_frame_mismatch' }],
  ] as const)('parses timecode %s', (raw, rate, expected) => {
    expect(parseTimecode(raw, rate)).toEqual(expected)
  })
  it('formats drop-frame labels as the inverse of parsing', () => {
    const rate = { num: 30000, den: 1001 }
    for (const frames of [0, 1799, 1800, 17981, 17982, 107892]) expect(parseTimecode(formatTimecode(frames, rate, true), rate).frames).toBe(frames)
  })

  it.each([
    ['D:\\Footage\\A B\\#1 50%\\镜头.mp4', 'file:///D:/Footage/A%20B/%231%2050%25/%E9%95%9C%E5%A4%B4.mp4'],
    ['\\\\host\\share\\a[1]^.mov', 'file://host/share/a%5B1%5D%5E.mov'],
    ['/srv/media/clip `|.mp4', 'file:///srv/media/clip%20%60%7C.mp4'],
    ['/srv/media/Cafe\u0301.mp4', 'file:///srv/media/Caf%C3%A9.mp4'],
  ])('writes %s as an RFC 3986 file URL', (path, url) => {
    expect(fileUrl(path)).toBe(url)
  })
  it('resolves relative media references against a moved document', () => {
    const url = relativeMediaUrl('镜头 #1 50%.mp4')
    expect(url).toBe('media/%E9%95%9C%E5%A4%B4%20%231%2050%25.mp4')
    const otio = process.platform === 'win32' ? 'D:\\new place\\Cut r1\\Cut.otio' : '/new place/Cut r1/Cut.otio'
    expect(fileURLToPath(new URL(url, pathToFileURL(otio)))).toMatch(/[\\/]Cut r1[\\/]media[\\/]镜头 #1 50%\.mp4$/)
  })
  it('makes safe, unique and bounded names', () => {
    expect(safeBaseName('../a<b>:c.mp4')).toBe('_a_b__c')
    expect(safeBaseName('CON.mov')).toBe('CON_')
    expect(safeBaseName(`${'镜'.repeat(79)}😀`)).toHaveLength(79)
    expect(uniqueNames([{ base: 'Shot', ext: 'mp4' }, { base: 'shot', ext: 'mp4' }, { base: '', ext: 'png' }], n => `clip-${n}`)).toEqual(['Shot.mp4', 'shot (2).mp4', 'clip-3.png'])
    expect(mediaExtension('video', 'video/quicktime; codecs=x')).toEqual({ ext: 'mov', guessed: false })
    expect(mediaExtension('video', 'application/octet-stream', 'qt  ')).toEqual({ ext: 'mov', guessed: false })
    expect(mediaExtension('audio', 'application/octet-stream')).toEqual({ ext: 'm4a', guessed: true })
  })
})

describe('OTIO writer', () => {
  const ir = build(workedDoc(), workedSources())
  const otio = writeOtio(ir, { url: id => relativeMediaUrl(`${id.toUpperCase()}.mp4`), fileName: id => `${id.toUpperCase()}.mp4` }, { timelineNodeId: 'n_tl', revision: 12 })
  const doc = JSON.parse(otio)
  const RATE = 24000 / 1001

  it('writes the locked schema set with integer frames', () => {
    const schemas = new Set<string>()
    const walk = (value: unknown) => {
      if (Array.isArray(value)) value.forEach(walk)
      else if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>
        if (typeof record.OTIO_SCHEMA === 'string') schemas.add(record.OTIO_SCHEMA)
        if (record.OTIO_SCHEMA === 'RationalTime.1') expect(Number.isInteger(record.value)).toBe(true)
        if (record.OTIO_SCHEMA === 'Clip.1') expect(Object.keys(record).sort()).toEqual(['OTIO_SCHEMA', 'effects', 'enabled', 'markers', 'media_reference', 'metadata', 'name', 'source_range'])
        Object.values(record).forEach(walk)
      }
    }
    walk(doc)
    expect([...schemas].sort()).toEqual(['Clip.1', 'ExternalReference.1', 'LinearTimeWarp.1', 'Marker.1', 'RationalTime.1', 'Stack.1', 'TimeRange.1', 'Timeline.1', 'Track.1', 'Transition.1'])
    expect(doc.global_start_time).toEqual({ OTIO_SCHEMA: 'RationalTime.1', rate: RATE, value: 0 })
    expect(otio.endsWith('}\n')).toBe(true)
    expect(otio).not.toMatch(/[A-Za-z]:\\|"\/media/)
  })

  it('re-derives every record range from the track algebra', () => {
    for (const [index, track] of (doc.tracks.children as { children: { OTIO_SCHEMA: string; source_range?: { duration: { value: number } } }[] }[]).entries()) {
      let cursor = 0
      const records: { start: number; end: number }[] = []
      for (const child of track.children) {
        if (child.OTIO_SCHEMA === 'Transition.1') continue
        const length = child.source_range!.duration.value
        if (child.OTIO_SCHEMA === 'Clip.1') records.push({ start: cursor, end: cursor + length })
        cursor += length
      }
      expect(records).toEqual(clipsOf(ir.tracks[index]).map(c => c.record))
    }
    const [a, transition, b] = doc.tracks.children[0].children
    expect(a.source_range.start_time).toEqual({ OTIO_SCHEMA: 'RationalTime.1', rate: RATE, value: 86400 })
    expect(a.media_reference.available_range.start_time.value).toBe(86400)
    expect(transition).toMatchObject({ transition_type: 'SMPTE_Dissolve', in_offset: { value: 6 }, out_offset: { value: 6 } })
    expect(b.effects).toEqual([{ OTIO_SCHEMA: 'LinearTimeWarp.1', name: '', effect_name: 'LinearTimeWarp', time_scalar: 1.5, metadata: {} }])
    expect(doc.tracks.markers[0].marked_range.start_time.value).toBe(83)
  })

  it('is deterministic', () => {
    expect(writeOtio(build(workedDoc(), workedSources()), { url: id => relativeMediaUrl(`${id.toUpperCase()}.mp4`), fileName: id => `${id.toUpperCase()}.mp4` }, { timelineNodeId: 'n_tl', revision: 12 })).toBe(otio)
    expect(frameAt(1500, RATE)).toBe(36)
    expect(overlayFirstFrame(1500, RATE)).toBe(36)
  })
})
