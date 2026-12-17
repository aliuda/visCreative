import { describe, expect, it, vi } from 'vitest'
import { TimelineDoc, TIMELINE_LIMITS, type NodeView, type TextClip } from '@vis/protocol'
import { createTimelineDraft } from '../draft'
import type { TimelineEditorHost } from '../types'
import { changesLockedTrack } from './tracks'
import { cueText, decodeSubtitleBytes, fitCues, formatTimestamp, parseSubtitles, parseTimestamp, planSubtitleImport, sameScope, scopeCues, serializeSubtitles, subtitleFileName, subtitleFormatOf, type SubtitleCue } from './subtitles'

const empty = (): TimelineDoc => ({ version: 1, tracks: [{ id: 'video', kind: 'video', muted: false, volume: 1, clips: [] }] })
const clip = (id: string, startMs: number, durationMs = 1000, text = id): TextClip => ({ id, startMs, durationMs, text, style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 })
const cue = (startMs: number, endMs: number, text = `at ${startMs}`): SubtitleCue => ({ startMs, endMs, text })
function planned(...args: Parameters<typeof planSubtitleImport>) {
  const plan = planSubtitleImport(...args)
  if (!plan.ok) throw new Error(`Expected an import, got ${plan.reason}`)
  expect(TimelineDoc.safeParse(plan.doc).success).toBe(true)
  return plan
}

describe('subtitle timestamps', () => {
  it('reads SRT, VTT and VTT short forms and rejects malformed values', () => {
    expect(parseTimestamp('00:00:01,250')).toBe(1250)
    expect(parseTimestamp('01:02:03.004')).toBe(3_723_004)
    expect(parseTimestamp('02:03.500')).toBe(123_500)
    expect(parseTimestamp('00:00:01,5')).toBe(1500)
    expect(parseTimestamp('00:61:00,000')).toBeUndefined()
    expect(parseTimestamp('00:00:01')).toBeUndefined()
    expect(parseTimestamp('abc')).toBeUndefined()
  })
  it('formats both separators with padded fields', () => {
    expect(formatTimestamp(1250, 'srt')).toBe('00:00:01,250')
    expect(formatTimestamp(3_723_004, 'vtt')).toBe('01:02:03.004')
  })
})

describe('subtitle parsing', () => {
  it('parses SRT with a BOM, CRLF, indices, multi-line cues and whitespace-only separators', () => {
    const source = '\uFEFF1\r\n00:00:01,250 --> 00:00:03,500\r\nFirst line\r\nSecond line\r\n \r\n2\r\n00:00:04,000 --> 00:00:05,000\r\nNext\r\n\r\n'
    expect(parseSubtitles(source)).toEqual({ format: 'srt', skipped: 0, cues: [cue(1250, 3500, 'First line\nSecond line'), cue(4000, 5000, 'Next')] })
  })
  it('accepts SRT cues without numeric indices', () => {
    expect(parseSubtitles('00:00:01,000 --> 00:00:02,000\nNo index\n').cues).toEqual([cue(1000, 2000, 'No index')])
  })
  it('parses WebVTT headers, NOTE, STYLE and REGION blocks, identifiers, cue settings and short timestamps', () => {
    const source = [
      'WEBVTT - with a title', 'Kind: captions', '',
      'STYLE', '::cue { color: yellow }', '',
      'REGION', 'id:fred width:40%', '',
      'NOTE a comment', 'over two lines', '',
      'intro', '00:01.000 --> 00:02.500 align:start line:0 position:10%', '<v Roger>Hello</v>', '',
      'NOTE', 'between cues', '',
      '00:00:03.000 --> 00:00:04.000', 'World', '',
    ].join('\n')
    expect(parseSubtitles(source, 'srt')).toEqual({ format: 'vtt', skipped: 0, cues: [cue(1000, 2500, 'Hello'), cue(3000, 4000, 'World')] })
  })
  it('strips formatting tags and ASS overrides, decodes entities and keeps line breaks', () => {
    expect(cueText(['<i>Italic</i> and <b>bold</b>', '<u>under</u> <c.yellow.bg_blue>class</c> <font color="#ff0000">red</font>', '{\\an8}<00:00:01.000>&amp; &lt;i&gt; &nbsp;x &#65;&#x42;'], 'vtt'))
      .toBe('Italic and bold\nunder class red\n& <i>  x AB')
    expect(cueText(['a < b and c > d'], 'vtt')).toBe('a < b and c > d')
  })
  it.each(['srt', 'vtt'] as const)('strips only recognized %s markup and keeps other angle brackets as text', format => {
    expect(cueText(['<i>italic</i>', '<font color="#fff">hi</font>', '<c.yellow>word</c>', '<00:01.000>karaoke<00:00:02.500>!', '<v Roger>voice</v> <lang en>en</lang> <ruby>漢<rt>kan</rt></ruby>', '<B>bold</B> <s>struck</s>'], format))
      .toBe('italic\nhi\nword\nkaraoke!\nvoice en 漢kan\nbold struck')
    expect(cueText(['2<3 and 5>4', '<music>', 'x<y>z', '<interview> <bold> <is it?>'], format)).toBe('2<3 and 5>4\n<music>\nx<y>z\n<interview> <bold> <is it?>')
  })
  it('keeps SRT entities literal and decodes WebVTT entities', () => {
    expect(cueText(['&amp; &lt;i&gt;'], 'srt')).toBe('&amp; &lt;i&gt;')
    expect(cueText(['&amp; &lt;i&gt;'], 'vtt')).toBe('& <i>')
  })
  it('counts malformed, empty and zero-length cues as skipped', () => {
    const source = [
      '1', '00:00:01,000 --> 00:00:02,000', 'Good', '',
      '2', 'not a timing line', 'Bad', '',
      '3', '00:00:03,000 --> 00:00:03,000', 'Zero', '',
      '4', '00:00:05,000 --> 00:00:04,000', 'Backwards', '',
      '5', '00:00:06,000 --> 00:00:07,000', '<i></i>', '',
      '6', '00:00:08,000 --> 00:00:09,000', '',
    ].join('\n')
    const parsed = parseSubtitles(source)
    expect(parsed.cues).toEqual([cue(1000, 2000, 'Good')])
    expect(parsed.skipped).toBe(5)
  })
  it('replaces tabs and removes other control characters the protocol forbids', () => {
    expect(parseSubtitles('00:00:01,000 --> 00:00:02,000\nA\tB\u0007C\n').cues[0]!.text).toBe('A BC')
  })
  it('decodes UTF-8, UTF-16 with a BOM and GB18030 bytes', () => {
    expect(decodeSubtitleBytes(new TextEncoder().encode('第一镜'))).toBe('第一镜')
    const utf16 = new Uint8Array([0xff, 0xfe, 0x41, 0x00, 0x42, 0x00])
    expect(decodeSubtitleBytes(utf16).replace(/^\uFEFF/, '')).toBe('AB')
    // A two-character greeting in GB18030
    expect(decodeSubtitleBytes(new Uint8Array([0xc4, 0xe3, 0xba, 0xc3]))).toBe('你好')
  })
  it('names formats by extension or MIME type', () => {
    expect(subtitleFormatOf('a.SRT')).toBe('srt')
    expect(subtitleFormatOf('a', 'text/vtt')).toBe('vtt')
    expect(subtitleFormatOf('a.txt')).toBeUndefined()
  })
})

describe('fitting cues to text track rules', () => {
  it('sorts cues and trims an earlier cue to where an overlapping one starts', () => {
    const fit = fitCues([cue(3000, 5000, 'b'), cue(1000, 4000, 'a')])
    expect(fit.cues).toEqual([cue(1000, 3000, 'a'), cue(3000, 5000, 'b')])
    expect(fit).toMatchObject({ skipped: 0, adjusted: 1, dropped: 0 })
  })
  it('starts a later cue after the earlier one when trimming would leave less than the minimum', () => {
    expect(fitCues([cue(1000, 3000, 'a'), cue(1100, 4000, 'b')]).cues).toEqual([cue(1000, 3000, 'a'), cue(3000, 4000, 'b')])
  })
  it('skips a cue that cannot be placed and lengthens short cues to the minimum', () => {
    const fit = fitCues([cue(1000, 3000, 'a'), cue(1100, 3100, 'b'), cue(5000, 5050, 'short')])
    expect(fit.cues).toEqual([cue(1000, 3000, 'a'), cue(5000, 5000 + TIMELINE_LIMITS.textMinMs, 'short')])
    expect(fit).toMatchObject({ skipped: 1, adjusted: 1 })
  })
  it('clamps cues to the maximum timeline length and skips ones starting too close to it', () => {
    const max = TIMELINE_LIMITS.maxDurationMs
    const fit = fitCues([cue(max - 1000, max + 5000, 'end'), cue(max - 100, max + 1000, 'late')])
    expect(fit.cues).toEqual([cue(max - 1000, max, 'end')])
    expect(fit.skipped).toBe(1)
  })
  it('joins extra lines onto the last allowed line and cuts text to the character limit', () => {
    const fit = fitCues([cue(0, 1000, 'one\ntwo\nthree\nfour'), cue(2000, 3000, 'x'.repeat(250)), cue(4000, 5000, `${'y'.repeat(199)}😀`)])
    expect(fit.cues.map(cue => cue.text)).toEqual(['one\ntwo\nthree four', 'x'.repeat(200), 'y'.repeat(199)])
    expect(fit.adjusted).toBe(3)
  })
  it('never moves existing captions and skips cues that overlap them', () => {
    const fit = fitCues([cue(0, 1000, 'a'), cue(1500, 2500, 'b'), cue(3000, 4000, 'c')], [clip('kept', 2000, 500)])
    expect(fit.cues.map(cue => cue.text)).toEqual(['a', 'c'])
    expect(fit.skipped).toBe(1)
  })
  it('keeps at most the room left on the track and reports the rest as dropped', () => {
    const fit = fitCues(Array.from({ length: 10 }, (_, i) => cue(i * 1000, i * 1000 + 500)), [], 3)
    expect(fit.cues).toHaveLength(3)
    expect(fit.dropped).toBe(7)
  })
})

describe('import plans', () => {
  const parsed = (cues: SubtitleCue[], skipped = 0) => ({ cues, skipped })
  it('creates the first text track with subtitle-preset captions', () => {
    const plan = planned(empty(), parsed([cue(1000, 2000, 'Hi')], 2))
    expect(plan).toMatchObject({ createdTrack: true, imported: 1, skipped: 2, adjusted: 0, dropped: 0 })
    expect(plan.doc.textTracks![0]!.clips[0]).toMatchObject({ startMs: 1000, durationMs: 1000, text: 'Hi', style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 })
  })
  it('adds a second track beside existing captions and leaves the first untouched', () => {
    const doc: TimelineDoc = { ...empty(), textTracks: [{ id: 'text', hidden: false, clips: [clip('kept', 1000)] }] }
    const plan = planned(doc, parsed([cue(1000, 2000, 'New')]))
    expect(plan.doc.textTracks).toHaveLength(2)
    expect(plan.doc.textTracks![0]).toEqual(doc.textTracks![0])
    expect(plan.trackId).toBe(plan.doc.textTracks![1]!.id)
  })
  it('reuses an empty unlocked track before creating one', () => {
    const doc: TimelineDoc = { ...empty(), textTracks: [{ id: 'full', hidden: false, clips: [clip('kept', 0)] }, { id: 'blank', hidden: false, clips: [] }] }
    expect(planned(doc, parsed([cue(0, 1000)]))).toMatchObject({ trackId: 'blank', createdTrack: false })
  })
  it('never targets a locked track and refuses when both tracks are locked', () => {
    const doc: TimelineDoc = { ...empty(), textTracks: [{ id: 'a', hidden: false, clips: [] }, { id: 'b', hidden: false, clips: [clip('kept', 0)] }] }
    const plan = planned(doc, parsed([cue(2000, 3000)]), { locked: new Set(['a']) })
    expect(plan.trackId).toBe('b')
    expect(changesLockedTrack(doc, plan.doc, new Set(['a']))).toBe(false)
    expect(planSubtitleImport(doc, parsed([cue(0, 1000)]), { locked: new Set(['a', 'b']) })).toEqual({ ok: false, reason: 'locked', skipped: 0 })
  })
  it('merges into the preferred track at the limit and skips cues over its captions', () => {
    const doc: TimelineDoc = { ...empty(), textTracks: [{ id: 'a', hidden: false, clips: [clip('a1', 0)] }, { id: 'b', hidden: false, clips: [clip('b1', 5000)] }] }
    const plan = planned(doc, parsed([cue(5500, 6000), cue(7000, 8000)]), { preferTrackId: 'b' })
    expect(plan).toMatchObject({ trackId: 'b', imported: 1, skipped: 1 })
    expect(plan.doc.textTracks![1]!.clips.map(clip => clip.startMs)).toEqual([5000, 7000])
  })
  it('stops at the per-track caption limit', () => {
    const cues = Array.from({ length: TIMELINE_LIMITS.clipsPerTrack + 5 }, (_, i) => cue(i * 1000, i * 1000 + 500))
    expect(planned(empty(), parsed(cues))).toMatchObject({ imported: TIMELINE_LIMITS.clipsPerTrack, dropped: 5 })
    const crowded: TimelineDoc = { ...empty(), textTracks: [0, 1].map(t => ({ id: `t${t}`, hidden: false, clips: Array.from({ length: TIMELINE_LIMITS.clipsPerTrack }, (_, i) => clip(`c${t}-${i}`, i * 1000, 500)) })) }
    expect(planSubtitleImport(crowded, parsed([cue(999_000, 999_500)]))).toMatchObject({ ok: false, reason: 'full' })
  })
  it('reports files without usable cues', () => {
    expect(planSubtitleImport(empty(), parsed([], 3))).toEqual({ ok: false, reason: 'empty', skipped: 3 })
  })
  it('adds the whole import as one draft edit that a single undo reverts, and the lock guard refuses nothing', () => {
    const doc: TimelineDoc = { ...empty(), textTracks: [{ id: 'locked', hidden: false, clips: [clip('kept', 0)] }] }
    const node: NodeView = {
      nodeId: 'timeline', kind: 'timeline', x: 0, y: 0, w: 300, h: 200, z: 0, layoutRevision: 1,
      slots: [{ slotId: 'slot', slotKey: 'main', revision: 1, contentType: 'timeline', content: { type: 'timeline', doc } }],
    }
    const host: TimelineEditorHost = { node, nodes: [], assetUrl: id => id, filmstripUrl: id => id, assetInfo: vi.fn(async () => ({})),
      preview: vi.fn(), commit: vi.fn(async () => 'ok' as const), export: vi.fn(), download: vi.fn(), showOnCanvas: vi.fn(), onClose: vi.fn() }
    const controller = createTimelineDraft(host)
    const locked = new Set(['locked'])
    controller.setGuard((before, after) => changesLockedTrack(before, after, locked) ? 'locked' : undefined)
    const plan = planned(controller.getSnapshot().doc, parsed([cue(2000, 3000, 'a'), cue(4000, 5000, 'b'), cue(6000, 7000, 'c')]), { locked })
    expect(controller.getSnapshot().edit(plan.doc, { immediate: true })).toBeUndefined()
    expect(controller.getSnapshot().doc.textTracks![1]!.clips).toHaveLength(3)
    controller.getSnapshot().undo()
    expect(controller.getSnapshot().doc).toEqual(doc)
    expect(controller.getSnapshot().canUndo).toBe(false)
    controller.dispose()
  })
})

describe('subtitle export', () => {
  const doc: TimelineDoc = { ...empty(), textTracks: [
    { id: 'a', hidden: false, clips: [clip('a1', 1250, 2250, 'Text'), clip('a2', 5000, 1000, 'Two\nlines')] },
    { id: 'b', hidden: true, clips: [clip('b1', 2000, 1000, 'Hidden')] },
  ] }
  it('writes exact SRT and WebVTT', () => {
    const cues = scopeCues(doc, { kind: 'track', trackId: 'a' })
    expect(serializeSubtitles(cues.slice(0, 1), 'srt')).toBe('1\n00:00:01,250 --> 00:00:03,500\nText\n\n')
    expect(serializeSubtitles(cues.slice(0, 1), 'vtt')).toBe('WEBVTT\n\n00:00:01.250 --> 00:00:03.500\nText\n\n')
    expect(serializeSubtitles(cues, 'srt')).toBe('1\n00:00:01,250 --> 00:00:03,500\nText\n\n2\n00:00:05,000 --> 00:00:06,000\nTwo\nlines\n\n')
  })
  it('merges visible tracks for all, and exports a hidden track only when chosen', () => {
    expect(scopeCues(doc, { kind: 'all' }).map(cue => cue.text)).toEqual(['Text', 'Two\nlines'])
    expect(scopeCues(doc, { kind: 'track', trackId: 'b' }).map(cue => cue.text)).toEqual(['Hidden'])
    const both: TimelineDoc = { ...doc, textTracks: doc.textTracks!.map(track => ({ ...track, hidden: false })) }
    expect(scopeCues(both, { kind: 'all' }).map(cue => cue.startMs)).toEqual([1250, 2000, 5000])
  })
  it('keeps a track whose ID is "all" apart from the aggregate scope', () => {
    const named: TimelineDoc = { ...empty(), textTracks: [
      { id: 'all', hidden: false, clips: [clip('x1', 0, 1000, 'From all')] },
      { id: 'b', hidden: false, clips: [clip('y1', 2000, 1000, 'From b')] },
    ] }
    expect(scopeCues(named, { kind: 'track', trackId: 'all' }).map(cue => cue.text)).toEqual(['From all'])
    expect(scopeCues(named, { kind: 'all' }).map(cue => cue.text)).toEqual(['From all', 'From b'])
    expect(sameScope({ kind: 'all' }, { kind: 'track', trackId: 'all' })).toBe(false)
    expect(sameScope({ kind: 'track', trackId: 'all' }, { kind: 'track', trackId: 'all' })).toBe(true)
    expect(sameScope({ kind: 'track', trackId: 'a' }, { kind: 'track', trackId: 'b' })).toBe(false)
  })
  it('escapes WebVTT markup characters and leaves blank lines out', () => {
    expect(serializeSubtitles([cue(0, 1000, 'a & b <c> -->'), cue(1000, 2000, 'x\n\ny')], 'vtt'))
      .toBe('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\na &amp; b &lt;c&gt; --&gt;\n\n00:00:01.000 --> 00:00:02.000\nx\ny\n\n')
  })
  it.each(['srt', 'vtt'] as const)('round-trips %s', format => {
    // Only recognized markup is stripped, so an unknown tag-like word survives SRT as well as WebVTT
    const cues = [cue(0, 1000, 'Hello & <welcome>'), cue(1500, 2750, '第一镜：清晨\nsecond line'), cue(3_599_000, 3_600_500, 'past an hour')]
    const text = serializeSubtitles(cues, format)
    expect(parseSubtitles(text, format)).toEqual({ format, skipped: 0, cues })
    expect(serializeSubtitles(parseSubtitles(text, format).cues, format)).toBe(text)
  })
  it.each(['srt', 'vtt'] as const)('round-trips plain-text literals through %s byte for byte', format => {
    const cues = [cue(0, 1000, '2<3 and 5>4'), cue(2000, 3000, '<music>'), cue(4000, 5000, '&amp;'), cue(6000, 7000, 'a &lt; b & c\n<applause> 1 < 2')]
    const text = serializeSubtitles(cues, format)
    expect(parseSubtitles(text, format)).toEqual({ format, skipped: 0, cues })
    const plan = planned(empty(), parseSubtitles(text, format))
    expect(plan.doc.textTracks![0]!.clips.map(clip => clip.text)).toEqual(cues.map(entry => entry.text))
    expect(serializeSubtitles(scopeCues(plan.doc, { kind: 'track', trackId: plan.trackId }), format)).toBe(text)
  })
  it('round-trips a timeline through import and export', () => {
    const exported = serializeSubtitles(scopeCues(doc, { kind: 'track', trackId: 'a' }), 'vtt')
    const plan = planned(empty(), parseSubtitles(exported))
    expect(serializeSubtitles(scopeCues(plan.doc, { kind: 'track', trackId: plan.trackId }), 'vtt')).toBe(exported)
  })
  it('names files after the timeline and drops reserved characters', () => {
    expect(subtitleFileName('My cut', 'srt', 'timeline')).toBe('My cut.srt')
    expect(subtitleFileName('a/b:c?', 'vtt', 'timeline', 'Text 2')).toBe('a b c - Text 2.vtt')
    expect(subtitleFileName('  ', 'srt', 'timeline')).toBe('timeline.srt')
    expect(subtitleFileName('..hidden', 'srt', 'timeline')).toBe('hidden.srt')
  })
})
