import { describe, expect, it } from 'vitest'
import { TimelineDoc, clipDurationMs, clipEndMs, type TextClip, type TimelineClip, type Transcript } from '@vis/protocol'
import { linkCaptions } from './linkage'
import { clipTranscriptItems, cutTranscriptWords, itemKey, planTranscriptCaptions, selectedInView, splitText, textCuts, transcriptCovers, transcriptCues, TEXT_CUT_PAD_MS } from './transcript'

const clip = (id: string, overrides: Partial<TimelineClip> = {}): TimelineClip => ({
  id, source: { nodeId: `node_${id}`, assetVersionId: `asset_${id}` }, startMs: 0, inMs: 0, outMs: 6000, volume: 1, fadeInMs: 0, fadeOutMs: 0, ...overrides,
})
const caption = (id: string, startMs: number, durationMs: number, text: string): TextClip => ({ id, startMs, durationMs, text, style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 })

// Six words, one per second of source: "one" 0.2–0.8 s … "six" 5.2–5.8 s, in two segments
const words = ['one', 'two', 'three', 'four', 'five', 'six'].map((word, i) => ({ startMs: i * 1000 + 200, endMs: i * 1000 + 800, word }))
const transcript: Transcript = { engine: 'local', language: 'en', durationMs: 6000, segments: [
  { startMs: 200, endMs: 2800, text: 'one two three', words: words.slice(0, 3) },
  { startMs: 3200, endMs: 5800, text: 'four five six', words: words.slice(3) },
] }
const key = (i: number) => itemKey(words[i]!.startMs, words[i]!.endMs)
const doc = (overrides: Partial<TimelineClip> = {}, textClips: TextClip[] = []): TimelineDoc => ({ version: 1, tracks: [
  { id: 'v', kind: 'video', muted: false, volume: 1, clips: [clip('a', overrides), clip('b', { startMs: clipEndMs(clip('a', overrides)) })] },
], ...(textClips.length ? { textTracks: [{ id: 't', hidden: false, clips: textClips }] } : {}) })

/** What the draft does after an editor edit: caption linkage over the result */
const linked = (before: TimelineDoc, after: TimelineDoc) => {
  const result = linkCaptions(before, after)
  if (!result.ok) throw new Error('linkage refused')
  return TimelineDoc.parse(result.doc)
}
const main = (d: TimelineDoc) => d.tracks[0]!.clips

describe('transcript items through a clip', () => {
  it('maps source words to timeline positions through inMs, speed and placement', () => {
    const items = clipTranscriptItems(transcript, clip('a', { startMs: 1000, inMs: 2000, outMs: 6000, speed: 2 }))
    expect(items.map(item => item.text)).toEqual(['three', 'four', 'five', 'six'])
    // "three" starts at source 2.2 s: 200 ms into the clip at 2x is 100 ms on the timeline
    expect(items[0]).toMatchObject({ startMs: 2200, endMs: 2800, timelineMs: 1100 })
  })

  it('offers a whole segment when the engine gave no word timing', () => {
    const plain: Transcript = { engine: 'openai', durationMs: 6000, segments: [{ startMs: 0, endMs: 3000, text: 'hello there' }] }
    expect(clipTranscriptItems(plain, clip('a'))).toEqual([{ key: '0-3000', segment: 0, text: 'hello there', startMs: 0, endMs: 3000, timelineMs: 0, selectable: true }])
  })

  it('requires overlap even when adjacent clips fit the 50 ms tolerance', () => {
    expect(transcriptCovers({ startMs: 0, endMs: 500 }, { inMs: 500, outMs: 550 })).toBe(false)
    expect(transcriptCovers({ startMs: 500, endMs: 1000 }, { inMs: 450, outMs: 500 })).toBe(false)
    expect(transcriptCovers({ startMs: 0, endMs: 500 }, { inMs: 499, outMs: 550 })).toBe(true)
  })

  it('serves a narrower clip from a cached range but not a wider one', () => {
    expect(transcriptCovers({ startMs: 0, endMs: 6000 }, { inMs: 1000, outMs: 4000 })).toBe(true)
    expect(transcriptCovers({ startMs: 1000, endMs: 4000 }, { inMs: 0, outMs: 6000 })).toBe(false)
  })
})

describe('transcript captions (I2)', () => {
  it('turns each segment into a caption timed by its words, in one schema-valid document', () => {
    const plan = planTranscriptCaptions(doc(), 'a', transcript)
    if (!plan.ok) throw new Error(plan.reason)
    expect(plan.imported).toBe(2)
    expect(plan.createdTrack).toBe(true)
    expect(plan.doc.textTracks![0]!.clips.map(clip => [clip.startMs, clip.durationMs, clip.text])).toEqual([[200, 2600, 'one two three'], [3200, 2600, 'four five six']])
    expect(TimelineDoc.safeParse(plan.doc).success).toBe(true)
  })

  it('follows clip speed, trims and timeline placement and clamps cues to the clip', () => {
    const cues = transcriptCues(transcript, clip('a', { startMs: 10_000, inMs: 500, outMs: 4500, speed: 2 }))
    // "one" (0.2–0.8 s) has its middle inside the clip and starts at the clip's own start
    expect(cues[0]).toEqual({ startMs: 10_000, endMs: 11_150, text: 'one two three' })
    expect(cues[1]!.startMs).toBe(10_000 + (3200 - 500) / 2)
    expect(cues.every(cue => cue.endMs <= 10_000 + 2000)).toBe(true)
  })

  it('breaks long segments between words to the requested length', () => {
    const cues = transcriptCues(transcript, clip('a'), { maxChars: 9 })
    expect(cues.map(cue => cue.text)).toEqual(['one two', 'three', 'four five', 'six'])
    expect(cues[0]).toMatchObject({ startMs: 200, endMs: 1800 })
  })

  it('joins words of unspaced scripts without spaces', () => {
    const zh: Transcript = { engine: 'local', durationMs: 2000, segments: [{ startMs: 0, endMs: 1500, text: '你好世界', words: [{ startMs: 0, endMs: 500, word: '你好' }, { startMs: 500, endMs: 1500, word: '世界' }] }] }
    expect(transcriptCues(zh, clip('a'))[0]!.text).toBe('你好世界')
  })

  it('never touches locked text tracks and keeps existing captions where they are', () => {
    const existing = doc({}, [caption('c1', 0, 1000, 'kept')])
    const locked = planTranscriptCaptions(existing, 'a', transcript, { locked: new Set(['t']) })
    // A new unlocked track is created beside the locked one
    if (!locked.ok) throw new Error('expected a new track')
    expect(locked.doc.textTracks![0]!.clips).toEqual(existing.textTracks![0]!.clips)
    const full = structuredClone(existing)
    full.textTracks!.push({ id: 't2', hidden: false, clips: [] })
    expect(planTranscriptCaptions(full, 'a', transcript, { locked: new Set(['t', 't2']) })).toMatchObject({ ok: false, reason: 'locked' })
    expect(planTranscriptCaptions(doc(), 'gone', transcript)).toMatchObject({ ok: false, reason: 'missing' })
    expect(planTranscriptCaptions(doc(), 'a', { ...transcript, segments: [] })).toMatchObject({ ok: false, reason: 'noSpeech' })
  })
})

describe('text cut ranges', () => {
  const items = clipTranscriptItems(transcript, clip('a'))
  it('cuts from just after the previous kept word to just before the next one', () => {
    expect(textCuts(items, new Set([key(2)]), clip('a'))).toEqual([{ from: 1800 + TEXT_CUT_PAD_MS, to: 3200 - TEXT_CUT_PAD_MS }])
  })
  it('starts at the first word itself, so picture before the speech stays', () => {
    expect(textCuts(items, new Set([key(0)]), clip('a'))).toEqual([{ from: 200, to: 1200 - TEXT_CUT_PAD_MS }])
  })
  it('merges a selected run and keeps separate runs apart', () => {
    expect(textCuts(items, new Set([key(1), key(2), key(4)]), clip('a'))).toEqual([
      { from: 800 + TEXT_CUT_PAD_MS, to: 3200 - TEXT_CUT_PAD_MS }, { from: 3800 + TEXT_CUT_PAD_MS, to: 5200 - TEXT_CUT_PAD_MS },
    ])
  })
})

describe('text-based cuts (I3, CE3)', () => {
  const valid = (d: TimelineDoc) => {
    expect(TimelineDoc.safeParse(d).success).toBe(true)
    for (const piece of main(d)) expect(clipDurationMs(piece)).toBeGreaterThan(0)
  }

  it('cuts the first word and ripples the next clip left', () => {
    const before = doc()
    const result = cutTranscriptWords(before, 'a', transcript, new Set([key(0)]))
    if (!result.ok) throw new Error(result.reason)
    valid(result.doc)
    const [lead, rest, b] = main(result.doc)
    expect([lead!.inMs, lead!.outMs, rest!.inMs, rest!.outMs]).toEqual([0, 200, 1140, 6000])
    expect(b!.startMs).toBe(clipEndMs(rest!))
    expect(result.removedMs).toBe(940)
  })

  it('cuts a middle phrase and several separate phrases in one edit', () => {
    const one = cutTranscriptWords(doc(), 'a', transcript, new Set([key(2), key(3)]))
    if (!one.ok) throw new Error(one.reason)
    valid(one.doc)
    expect(main(one.doc).slice(0, 2).map(piece => [piece.inMs, piece.outMs])).toEqual([[0, 1860], [4140, 6000]])
    const many = cutTranscriptWords(doc(), 'a', transcript, new Set([key(1), key(4)]))
    if (!many.ok) throw new Error(many.reason)
    valid(many.doc)
    expect(main(many.doc).filter(piece => piece.source.assetVersionId === 'asset_a')).toHaveLength(3)
    expect(many.removedWords).toBe(2)
  })

  it('removes the whole clip when every moment of it is spoken and cut', () => {
    const tight: Transcript = { engine: 'local', durationMs: 2000, segments: [{ startMs: 0, endMs: 2000, text: 'a b', words: [{ startMs: 0, endMs: 1000, word: 'a' }, { startMs: 1000, endMs: 2000, word: 'b' }] }] }
    const before: TimelineDoc = { version: 1, tracks: [{ id: 'v', kind: 'video', muted: false, volume: 1, clips: [clip('a', { outMs: 2000 }), clip('b', { startMs: 2000 })] }] }
    const result = cutTranscriptWords(before, 'a', tight, new Set(['0-1000', '1000-2000']))
    if (!result.ok) throw new Error(result.reason)
    valid(result.doc)
    expect(result.removedClip).toBe(true)
    expect(main(result.doc).map(piece => [piece.id, piece.startMs])).toEqual([['b', 0]])
  })

  it('keeps the remaining words and captions aligned, deleting captions whose words were cut', () => {
    // A caption per segment, linked to clip a
    const before = doc({}, [caption('c1', 200, 2600, 'one two three'), caption('c2', 3200, 2600, 'four five six')])
    const result = cutTranscriptWords(before, 'a', transcript, new Set([key(0), key(1), key(2)]), { captionLinkage: true })
    if (!result.ok) throw new Error(result.reason)
    const after = linked(before, result.doc)
    valid(after)
    expect(after.textTracks![0]!.clips.map(text => text.id)).toEqual(['c2'])
    // "four" still starts where its caption starts
    const items = clipTranscriptItems(transcript, main(after)[1]!)
    expect(after.textTracks![0]!.clips[0]!.startMs).toBe(items[0]!.timelineMs)
  })

  it('shortens a partly cut caption without overlapping the next one', () => {
    const before = doc({}, [caption('c1', 200, 2600, 'one two three'), caption('c2', 3200, 2600, 'four five six')])
    const result = cutTranscriptWords(before, 'a', transcript, new Set([key(2), key(3)]), { captionLinkage: true })
    if (!result.ok) throw new Error(result.reason)
    const after = linked(before, result.doc)
    valid(after)
    const [c1, c2] = after.textTracks![0]!.clips
    expect(c1!.startMs + c1!.durationMs).toBeLessThanOrEqual(c2!.startMs)
  })

  it('refuses on a locked track, with nothing selected, and for a missing clip', () => {
    expect(cutTranscriptWords(doc(), 'a', transcript, new Set([key(0)]), { locked: new Set(['v']) })).toEqual({ ok: false, reason: 'locked' })
    expect(cutTranscriptWords(doc(), 'a', transcript, new Set())).toEqual({ ok: false, reason: 'nothingSelected' })
    expect(cutTranscriptWords(doc(), 'a', transcript, new Set(['9-10']))).toEqual({ ok: false, reason: 'nothingSelected' })
    expect(cutTranscriptWords(doc(), 'gone', transcript, new Set([key(0)]))).toEqual({ ok: false, reason: 'missing' })
  })
})

// #44 review round 1: each block reproduces a finding before its fix
const wordsOf = (spans: [number, number, string][]): Transcript => ({ engine: 'local', durationMs: 60_000, segments: [{ startMs: spans[0]![0], endMs: spans.at(-1)![1], text: spans.map(span => span[2]).join(' '), words: spans.map(([startMs, endMs, word]) => ({ startMs, endMs, word })) }] })
const single = (clipOverrides: Partial<TimelineClip>, after = true): TimelineDoc => ({ version: 1, tracks: [
  { id: 'v', kind: 'video', muted: false, volume: 1, clips: [clip('a', clipOverrides), ...(after ? [clip('b', { startMs: clipEndMs(clip('a', clipOverrides)) })] : [])] },
] })
const keysOf = (t: Transcript, pick: (word: string, index: number) => boolean) => new Set(t.segments.flatMap(segment => segment.words ?? []).filter((word, i) => pick(word.word, i)).map(word => itemKey(word.startMs, word.endMs)))
const cutOk = (d: TimelineDoc, t: Transcript, keys: Set<string>, options: Parameters<typeof cutTranscriptWords>[4] = {}) => {
  const result = cutTranscriptWords(d, 'a', t, keys, options)
  if (!result.ok) throw new Error(`cut refused: ${result.reason}`)
  expect(TimelineDoc.safeParse(result.doc).success).toBe(true)
  return result
}
/** Every unselected word still plays somewhere in the clip's pieces */
const keepsWords = (d: TimelineDoc, t: Transcript, keys: Set<string>) => {
  const pieces = d.tracks.flatMap(track => track.clips).filter(piece => piece.source.assetVersionId === 'asset_a')
  for (const word of t.segments.flatMap(segment => segment.words ?? [])) {
    if (keys.has(itemKey(word.startMs, word.endMs))) continue
    expect(pieces.some(piece => piece.inMs <= word.startMs && piece.outMs >= word.endMs), `kept ${word.word}`).toBe(true)
  }
}

describe('P1-1: a cut never deletes speech the author kept', () => {
  // The review case: ten words over six seconds at 4x; everything but "I" (2200–2450) is selected
  const ten = wordsOf([[0, 400, 'So'], [450, 900, 'we'], [950, 1400, 'went'], [1450, 1800, 'out'], [1850, 2140, 'and'], [2200, 2450, 'I'], [2510, 3000, 'said'], [3100, 4000, 'it'], [4100, 5000, 'was'], [5100, 6000, 'fine']])
  it('keeps a 93 ms middle word at 4x when every other word is cut', () => {
    const keys = keysOf(ten, word => word !== 'I')
    const result = cutOk(single({ speed: 4 }), ten, keys)
    expect(result.removedClip).toBe(false)
    const [piece, next] = result.doc.tracks[0]!.clips
    expect([piece!.inMs, piece!.outMs]).toEqual([2140, 2510])
    expect(clipEndMs(piece!)).toBe(93)
    expect(next!.startMs).toBe(93)
    keepsWords(result.doc, ten, keys)
  })

  it('removes the whole clip only when every word is selected', () => {
    expect(cutOk(single({ speed: 4 }), ten, keysOf(ten, () => true)).removedClip).toBe(true)
  })

  it.each([
    ['first', (i: number) => i > 0],
    ['last', (i: number) => i < 3],
    ['only remaining (middle)', (i: number) => i !== 1],
  ])('keeps a short %s word with a nonzero In and cuts on both sides at 4x', (_name, pick) => {
    // A four-second source from In 1000: 250 ms words are 62 ms on the timeline, under the 100 ms silence sliver rule
    const four = wordsOf([[1000, 1250, 'one'], [1300, 2900, 'two'], [2950, 3200, 'three'], [4700, 4950, 'four']])
    const keys = keysOf(four, (_word, i) => pick(i))
    const result = cutOk(single({ inMs: 1000, outMs: 5000, speed: 4 }), four, keys)
    expect(result.removedClip).toBe(false)
    keepsWords(result.doc, four, keys)
  })

  it('refuses when a kept word cannot be a clip at this speed', () => {
    const tiny = wordsOf([[0, 1000, 'a'], [1000, 1001, 'b'], [1001, 2000, 'c']])
    const result = cutTranscriptWords(single({ outMs: 2000, speed: 4 }), 'a', tiny, keysOf(tiny, word => word !== 'b'), { padMs: 0 })
    expect(result).toEqual({ ok: false, reason: 'unplayable' })
  })
})

describe('P1-3 and P1-4: generated captions lose the words that were cut', () => {
  // Two segments, as an engine returns them: "Beyond the ridge," and "friends"
  const four: Transcript = { engine: 'local', durationMs: 60_000, segments: [
    { startMs: 0, endMs: 3000, text: 'Beyond the ridge,', words: [{ startMs: 0, endMs: 1000, word: 'Beyond' }, { startMs: 1000, endMs: 2000, word: 'the' }, { startMs: 2000, endMs: 3000, word: 'ridge,' }] },
    { startMs: 3000, endMs: 4000, text: 'friends', words: [{ startMs: 3000, endMs: 4000, word: 'friends' }] },
  ] }
  const withCaptions = (d: TimelineDoc, t: Transcript, maxChars?: number) => {
    const plan = planTranscriptCaptions(d, 'a', t, maxChars ? { maxChars } : {})
    if (!plan.ok) throw new Error(plan.reason)
    return plan.doc
  }
  const texts = (d: TimelineDoc) => (d.textTracks ?? []).flatMap(track => track.clips.map(c => [c.text, c.startMs, c.durationMs]))

  it.each([
    ['last', 'ridge,', [['Beyond the', 0, 2000], ['friends', 2000, 1000]]],
    ['first', 'Beyond', [['the ridge,', 0, 2000], ['friends', 2000, 1000]]],
    ['middle', 'the', [['Beyond ridge,', 0, 2000], ['friends', 2000, 1000]]],
  ] as const)('rebuilds the text and timing of a partly cut cue (%s word) on the main track', (_name, cutWord, expected) => {
    // Two generated cues: "Beyond the ridge," and "friends"
    const before = withCaptions(single({ outMs: 4000 }), four)
    expect(texts(before).map(row => row[0])).toEqual(['Beyond the ridge,', 'friends'])
    const result = cutOk(before, four, keysOf(four, word => word === cutWord), { captionLinkage: true, padMs: 0 })
    expect(texts(linked(before, result.doc))).toEqual(expected)
  })

  it('leaves hand-written and unrelated captions as written, only moving them with their clip', () => {
    const before = withCaptions(single({ outMs: 4000 }), four)
    before.textTracks![0]!.clips[0]!.text = 'Over the hill,'
    const later = { ...caption('late', 4500, 1000, 'title on b') }
    before.textTracks![0]!.clips.push(later)
    const result = cutOk(before, four, keysOf(four, word => word === 'Beyond'), { captionLinkage: true, padMs: 0 })
    const after = linked(before, result.doc)
    expect(texts(after)).toEqual([['Over the hill,', 0, 2000], ['friends', 2000, 1000], ['title on b', 3500, 1000]])
  })

  const audio = (clips: TimelineClip[], text: TextClip[] = []): TimelineDoc => ({ version: 1, tracks: [
    { id: 'v', kind: 'video', muted: false, volume: 1, clips: [clip('pic', { outMs: 10_000 })] },
    { id: 'm', kind: 'audio', muted: false, volume: 1, clips },
  ], ...(text.length ? { textTracks: [{ id: 't', hidden: false, clips: text }] } : {}) })

  it('moves generated captions with an audio-only cut and keeps later audio and other captions where they are', () => {
    const base = audio([clip('a', { outMs: 4000 }), clip('later', { startMs: 6000, outMs: 1000 })])
    const before = withCaptions(base, four)
    before.textTracks![0]!.clips.push(caption('other', 8000, 1000, 'unrelated'))
    const result = cutOk(before, four, keysOf(four, word => word === 'the'), { captionLinkage: true, padMs: 0 })
    const after = linked(before, result.doc)
    const track = after.tracks[1]!.clips
    expect(track.map(c => [c.inMs, c.outMs, c.startMs])).toEqual([[0, 1000, 0], [2000, 4000, 1000], [0, 1000, 6000]])
    expect(texts(after)).toEqual([['Beyond ridge,', 0, 2000], ['friends', 2000, 1000], ['unrelated', 8000, 1000]])
  })

  it('deletes the generated captions with a whole audio clip and refuses on a locked text track', () => {
    const before = withCaptions(audio([clip('a', { outMs: 4000 })]), four)
    const all = cutOk(before, four, keysOf(four, () => true), { captionLinkage: true })
    expect(all.removedClip).toBe(true)
    expect(texts(all.doc)).toEqual([])
    expect(cutTranscriptWords(before, 'a', four, keysOf(four, word => word === 'the'), { captionLinkage: true, locked: new Set([before.textTracks![0]!.id]) })).toEqual({ ok: false, reason: 'locked' })
  })
})

describe('P1-5: invalid spans and ambiguous segments never remove other media', () => {
  it('never offers or cuts an empty span', () => {
    const broken: Transcript = { engine: 'local', durationMs: 4000, segments: [{ startMs: 1000, endMs: 3000, text: 'x y', words: [{ startMs: 1500, endMs: 1500, word: 'x' }, { startMs: 3200, endMs: 3600, word: 'y' }] }] }
    expect(clipTranscriptItems(broken, clip('a')).map(item => item.text)).toEqual(['y'])
  })

  it('keeps a segment-only span that overlaps timed words read-only and never cuts into kept words', () => {
    const mixed: Transcript = { engine: 'openai', durationMs: 4000, segments: [
      { startMs: 0, endMs: 2000, text: 'keep', words: [{ startMs: 0, endMs: 2000, word: 'keep' }] },
      { startMs: 1000, endMs: 3000, text: 'cut' },
      { startMs: 3200, endMs: 3800, text: 'tail', words: [{ startMs: 3200, endMs: 3800, word: 'tail' }] },
    ] }
    const items = clipTranscriptItems(mixed, clip('a', { outMs: 4000 }))
    expect(items.map(item => [item.text, item.selectable])).toEqual([['keep', true], ['cut', false], ['tail', true]])
    // Selecting the ambiguous span selects nothing
    expect(selectedInView(items, new Set(['1000-3000']))).toEqual(new Set())
    // Cutting "tail" never reaches into "keep" or the read-only span
    const cuts = textCuts(items, new Set(['3200-3800']), { inMs: 0, outMs: 4000 })
    for (const item of items.filter(item => item.text !== 'tail')) for (const cut of cuts) expect(cut.to <= item.startMs || cut.from >= item.endMs).toBe(true)
  })

  it('no planned cut overlaps an unselected item, for every subset of crowded words', () => {
    const crowded = wordsOf([[0, 300, 'a'], [310, 500, 'b'], [500, 900, 'c'], [905, 1000, 'd'], [1100, 1200, 'e']])
    const items = clipTranscriptItems(crowded, clip('a', { outMs: 1300 }))
    for (let mask = 1; mask < 32; mask++) {
      const keys = new Set(items.filter((_item, i) => mask & (1 << i)).map(item => item.key))
      for (const cut of textCuts(items, keys, { inMs: 0, outMs: 1300 })) {
        for (const item of items.filter(item => !keys.has(item.key))) expect(cut.to <= item.startMs || cut.from >= item.endMs).toBe(true)
      }
    }
  })
})

describe('P1-6 and P2-1: captions keep every character and stay inside the clip', () => {
  it('splits a 75-character segment without word timing into short lines without losing text', () => {
    const text = 'We packed the tents before dawn and walked along the river to watch the sun'
    expect(text.length).toBe(75)
    const plain: Transcript = { engine: 'openai', durationMs: 6000, segments: [{ startMs: 0, endMs: 6000, text }] }
    const cues = transcriptCues(plain, clip('a'), { maxChars: 42 })
    expect(cues.every(cue => cue.text.length <= 42)).toBe(true)
    expect(cues.map(cue => cue.text).join(' ')).toBe(text)
    expect(cues[0]!.startMs).toBe(0)
    expect(cues.at(-1)!.endMs).toBe(6000)
  })

  it('splits long unspaced text between characters and keeps all of it', () => {
    const text = '我们在黎明前收好帐篷沿着河边一直走到山顶看日出然后慢慢下山回到营地吃早饭再出发去下一个地方'
    const plain: Transcript = { engine: 'local', durationMs: 6000, segments: [{ startMs: 0, endMs: 6000, text }] }
    const cues = transcriptCues(plain, clip('a'), { maxChars: 10 })
    expect(cues.map(cue => cue.text).join('')).toBe(text)
    // Length counts UTF-16 units, as the text track limit does, and a surrogate pair is never split
    expect(splitText({ text: '😀'.repeat(5), startMs: 0, endMs: 500 }, 4).map(piece => piece.text)).toEqual(['😀😀', '😀😀', '😀'])
  })

  it('adds every cue of a long segment, with a plan that would report any it could not place', () => {
    const text = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ')
    const plain: Transcript = { engine: 'openai', durationMs: 6000, segments: [{ startMs: 0, endMs: 6000, text }] }
    const plan = planTranscriptCaptions(doc(), 'a', plain, { maxChars: 42 })
    if (!plan.ok) throw new Error(plan.reason)
    expect(plan.skipped + plan.dropped).toBe(0)
    expect(plan.doc.textTracks![0]!.clips.map(clip => clip.text).join(' ')).toBe(text)
  })

  it('fits a short final cue inside the clip instead of lengthening the timeline', () => {
    const late = wordsOf([[3600, 4000, 'end']])
    const d: TimelineDoc = { version: 1, tracks: [{ id: 'v', kind: 'video', muted: false, volume: 1, clips: [clip('a', { outMs: 4000, speed: 4 })] }] }
    const plan = planTranscriptCaptions(d, 'a', late)
    if (!plan.ok) throw new Error(plan.reason)
    const [cue] = plan.doc.textTracks![0]!.clips
    expect(cue!.startMs + cue!.durationMs).toBeLessThanOrEqual(1000)
    expect(cue!.durationMs).toBe(200)
  })
})

// #44 review round 2: each block reproduces a finding before its fix
describe('round 2: only exact generated cues are rebuilt, across every piece of the clip', () => {
  const captioned = (d: TimelineDoc, clipId: string, t: Transcript, maxChars?: number) => {
    const plan = planTranscriptCaptions(d, clipId, t, maxChars ? { maxChars } : {})
    if (!plan.ok) throw new Error(plan.reason)
    return plan.doc
  }
  const texts = (d: TimelineDoc) => (d.textTracks ?? []).flatMap(track => track.clips.map(c => [c.text, c.startMs, c.durationMs]))
  const audio = (clips: TimelineClip[]): TimelineDoc => ({ version: 1, tracks: [
    { id: 'v', kind: 'video', muted: false, volume: 1, clips: [clip('pic', { outMs: 10_000 })] },
    { id: 'm', kind: 'audio', muted: false, volume: 1, clips },
  ] })
  const video = (clips: TimelineClip[]): TimelineDoc => ({ version: 1, tracks: [{ id: 'v', kind: 'video', muted: false, volume: 1, clips }] })
  const tracks = [['video', video], ['audio', audio]] as const
  const cut = (d: TimelineDoc, clipId: string, t: Transcript, keys: Set<string>, padMs?: number) => {
    const result = cutTranscriptWords(d, clipId, t, keys, { captionLinkage: true, ...(padMs === undefined ? {} : { padMs }) })
    if (!result.ok) throw new Error(`cut refused: ${result.reason}`)
    return linked(d, result.doc)
  }

  const twoNo: Transcript = { engine: 'local', durationMs: 4000, segments: [
    { startMs: 0, endMs: 200, text: 'no', words: [{ startMs: 0, endMs: 200, word: 'no' }] },
    { startMs: 200, endMs: 500, text: 'no', words: [{ startMs: 200, endMs: 500, word: 'no' }] },
  ] }
  it.each(tracks)('cutting the first of two equal words keeps the second one\'s caption (%s)', (_kind, make) => {
    const before = captioned(make([clip('a', { outMs: 4000 })]), 'a', twoNo)
    expect(texts(before)).toEqual([['no', 0, 200], ['no', 200, 300]])
    expect(texts(cut(before, 'a', twoNo, new Set(['0-200']), 0))).toEqual([['no', 0, 300]])
  })

  const four: Transcript = { engine: 'local', durationMs: 4000, segments: [
    { startMs: 0, endMs: 3000, text: 'Beyond the ridge,', words: [{ startMs: 0, endMs: 1000, word: 'Beyond' }, { startMs: 1000, endMs: 2000, word: 'the' }, { startMs: 2000, endMs: 3000, word: 'ridge,' }] },
    { startMs: 3000, endMs: 4000, text: 'friends', words: [{ startMs: 3000, endMs: 4000, word: 'friends' }] },
  ] }
  it('never deletes an unrelated title that happens to share a cut word', () => {
    const before = captioned(audio([clip('a', { outMs: 4000 })]), 'a', four)
    before.textTracks!.push({ id: 'titles', hidden: false, clips: [caption('title', 150, 2500, 'Beyond')] })
    const after = cut(before, 'a', four, keysOf(four, word => word === 'Beyond'), 0)
    expect(texts(after)).toEqual([['the ridge,', 0, 2000], ['friends', 2000, 1000], ['Beyond', 150, 2500]])
  })

  it('leaves a caption the author shortened as written, moving it only with its clip', () => {
    const before = captioned(single({ outMs: 4000 }, false), 'a', four)
    before.textTracks![0]!.clips[0]!.text = 'Beyond the'
    const after = cut(before, 'a', four, keysOf(four, word => word === 'the'), 0)
    expect(texts(after)).toEqual([['Beyond the', 0, 2000], ['friends', 2000, 1000]])
  })

  // The e2e fixture: "Hello um there" and "nice shot" on one four-second clip
  const five: Transcript = { engine: 'local', durationMs: 4000, segments: [
    { startMs: 200, endMs: 1900, text: 'Hello um there', words: [{ startMs: 200, endMs: 800, word: 'Hello' }, { startMs: 1000, endMs: 1400, word: 'um' }, { startMs: 1600, endMs: 1900, word: 'there' }] },
    { startMs: 2200, endMs: 3800, text: 'nice shot', words: [{ startMs: 2200, endMs: 2800, word: 'nice' }, { startMs: 3200, endMs: 3800, word: 'shot' }] },
  ] }
  it.each(tracks)('a second cut on a later piece rebuilds a caption that spans both pieces (%s)', (_kind, make) => {
    const before = captioned(make([clip('a', { outMs: 4000 })]), 'a', five)
    const once = cut(before, 'a', five, keysOf(five, word => word === 'um'))
    expect(texts(once).map(row => row[0])).toEqual(['Hello there', 'nice shot'])
    const pieces = once.tracks.flatMap(track => track.clips).filter(piece => piece.source.assetVersionId === 'asset_a')
    const second = pieces.find(piece => piece.inMs <= 1600 && piece.outMs >= 1900)!
    expect(second.id).not.toBe('a')
    const twice = cut(once, second.id, five, keysOf(five, word => word === 'there'))
    expect(TimelineDoc.safeParse(twice).success).toBe(true)
    // "nice" (source 2200) now plays 60 ms into the second piece, which starts at 860
    expect(texts(twice)).toEqual([['Hello', 200, 600], ['nice shot', 920, 1600]])
  })

  it('deletes every split line of an audio caption whose speech is cut, and later audio stays put', () => {
    const text = 'We packed the tents before dawn and walked along the river to watch the sun'
    const plain: Transcript = { engine: 'openai', durationMs: 4000, segments: [{ startMs: 0, endMs: 4000, text }] }
    const before = captioned(audio([clip('a', { outMs: 4000 }), clip('later', { startMs: 6000, outMs: 1000 })]), 'a', plain, 42)
    expect(texts(before)).toHaveLength(2)
    const result = cutTranscriptWords(before, 'a', plain, new Set(['0-4000']), { captionLinkage: true })
    if (!result.ok) throw new Error(result.reason)
    expect(result.removedClip).toBe(true)
    const after = linked(before, result.doc)
    expect(texts(after)).toEqual([])
    expect(after.tracks[1]!.clips.map(c => [c.id, c.startMs])).toEqual([['later', 6000]])
  })

  it('keeps a read-only span that shares its times with a selected word at 4x', () => {
    const shared: Transcript = { engine: 'openai', durationMs: 4000, segments: [
      { startMs: 0, endMs: 4000, text: 'a b', words: [{ startMs: 0, endMs: 250, word: 'a' }, { startMs: 250, endMs: 4000, word: 'b' }] },
      { startMs: 0, endMs: 250, text: 'spoken' },
    ] }
    const items = clipTranscriptItems(shared, clip('a', { outMs: 4000, speed: 4 }))
    expect(items.filter(item => item.key === '0-250').map(item => item.selectable).sort()).toEqual([false, true])
    const result = cutOk(single({ outMs: 4000, speed: 4 }), shared, new Set(['0-250', '250-4000']))
    expect(result.removedClip).toBe(false)
    const [piece] = result.doc.tracks[0]!.clips
    expect(piece!.inMs).toBe(0)
    expect(piece!.outMs).toBeGreaterThanOrEqual(250)
  })
})
