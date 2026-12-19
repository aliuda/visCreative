import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NodeView, TimelineClip, TimelineDoc, Transcript } from '@vis/protocol'
import { createTimelineDraft } from './draft'
import type { TimelineEditorHost } from './types'
import { addTranscriptCaptions, cachedTranscript, clearTranscriptCache, cutSelectedText, effectiveSelection, runTranscribe, transcriptView, type TranscribeContext, type TranscriptSelection } from './transcript-actions'
import { deleteClips, sameDocument, trimClip, useNewVersion } from './model/edit'
import { itemKey } from './model/transcript'

const clip = (id: string, overrides: Partial<TimelineClip> = {}): TimelineClip => ({
  id, source: { nodeId: `node_${id}`, assetVersionId: `asset_${id}` }, startMs: 0, inMs: 0, outMs: 6000, volume: 1, fadeInMs: 0, fadeOutMs: 0, ...overrides,
})
const doc = (): TimelineDoc => ({ version: 1, tracks: [
  { id: 'v', kind: 'video', muted: false, volume: 1, clips: [clip('a'), clip('b', { startMs: 6000 })] },
] })
const sourceNode = (id: string): NodeView => ({ nodeId: `node_${id}`, kind: 'video', x: 0, y: 0, w: 1, h: 1, z: 0, layoutRevision: 1, slots: [] })
const words = ['one', 'two', 'three', 'four', 'five', 'six'].map((word, i) => ({ startMs: i * 1000 + 200, endMs: i * 1000 + 800, word }))
const transcript: Transcript = { engine: 'local', durationMs: 6000, segments: [
  { startMs: 200, endMs: 2800, text: 'one two three', words: words.slice(0, 3) },
  { startMs: 3200, endMs: 5800, text: 'four five six', words: words.slice(3) },
] }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function setup() {
  const result = deferred<Transcript>()
  const host: TimelineEditorHost = {
    node: { nodeId: 'tl', kind: 'timeline', x: 0, y: 0, w: 1, h: 1, z: 0, layoutRevision: 1, slots: [{ slotId: 's', slotKey: 'main', revision: 1, contentType: 'timeline', content: { type: 'timeline', doc: doc() } }] } as NodeView,
    nodes: [sourceNode('a'), sourceNode('b')], assetUrl: id => id, filmstripUrl: id => id, assetInfo: vi.fn(async () => ({})),
    preview: vi.fn(), transcribe: vi.fn(() => result.promise),
    commit: vi.fn(async () => 'ok' as const), download: vi.fn(), showOnCanvas: vi.fn(), onClose: vi.fn(),
  }
  const controller = createTimelineDraft(host)
  let alive = true
  const ctx: TranscribeContext = { host, draft: () => controller.getSnapshot(), alive: () => alive, kindOf: () => 'video' }
  return { host, controller, ctx, result, cancel: () => { alive = false } }
}

afterEach(() => clearTranscriptCache())

describe('transcription against a live draft (CE2)', () => {
  it('bypasses saved text on repeat without changing the selected engine', async () => {
    const { controller, ctx, host, result } = setup()
    result.resolve({ ...transcript, engine: 'openai' })
    for (const engine of ['auto', 'auto', 'openai'] as const) await runTranscribe(ctx, 'a', engine)
    const range = { startMs: 0, endMs: 6000 }
    expect(vi.mocked(host.transcribe!).mock.calls.map(([, options]) => options)).toEqual([
      { engine: 'auto', range }, { engine: 'auto', range, refresh: true }, { engine: 'openai', range },
    ])
    controller.dispose()
  })

  it('transcribes what the clip plays and caches it for the clip and its later pieces', async () => {
    const { controller, ctx, host, result } = setup()
    const pending = runTranscribe(ctx, 'a', 'local')
    result.resolve(transcript)
    expect(await pending).toMatchObject({ type: 'transcribed', words: 6 })
    expect(host.transcribe).toHaveBeenCalledWith({ nodeId: 'node_a', assetVersionId: 'asset_a' }, { engine: 'local', range: { startMs: 0, endMs: 6000 } })
    expect(cachedTranscript(controller.getSnapshot().doc.tracks[0]!.clips[0]!)?.transcript).toEqual(transcript)
    expect(cachedTranscript(clip('a', { inMs: 1000, outMs: 3000 }))).toBeDefined()
    // Transcription never edits the document
    expect(controller.getSnapshot().canUndo).toBe(false)
    controller.dispose()
  })

  it('drops the result when the caller moved on', async () => {
    const { controller, ctx, result, cancel } = setup()
    const pending = runTranscribe(ctx, 'a', 'auto')
    cancel()
    result.resolve(transcript)
    expect(await pending).toEqual({ type: 'cancelled' })
    expect(cachedTranscript(clip('a'))).toBeUndefined()
    controller.dispose()
  })

  it.each([
    ['a trim', (d: TimelineDoc) => trimClip(d, 'a', 'out', 5000, { kind: 'video', durationMs: 6000 })],
    ['a new version', (d: TimelineDoc) => useNewVersion(d, 'a', 'asset_a2', { kind: 'video', durationMs: 6000 })],
    ['a delete', (d: TimelineDoc) => deleteClips(d, ['a'])],
  ])('refuses a stale result after %s and leaves the draft untouched', async (_name, change) => {
    const { controller, ctx, result } = setup()
    const pending = runTranscribe(ctx, 'a', 'auto')
    const changed = change(controller.getSnapshot().doc)
    if (!changed.ok) throw new Error('change failed')
    controller.getSnapshot().edit(changed.doc, { immediate: true })
    result.resolve(transcript)
    expect(await pending).toEqual({ type: 'notice', notice: 'stale' })
    expect(controller.getSnapshot().doc).toEqual(changed.doc)
    expect(cachedTranscript(clip('a'))).toBeUndefined()
    controller.dispose()
  })

  it('reports a backend failure, and refuses missing sources and images before calling the host', async () => {
    const { controller, ctx, host, result } = setup()
    const pending = runTranscribe(ctx, 'a', 'openai')
    const error = Object.assign(new Error('No transcription engine'), { data: { reason: 'media.asr_unavailable' } })
    result.reject(error)
    expect(await pending).toEqual({ type: 'failed', error })
    expect(await runTranscribe({ ...ctx, kindOf: () => 'image' }, 'a', 'auto')).toEqual({ type: 'notice', notice: 'kind' })
    expect(await runTranscribe({ ...ctx, host: { ...host, nodes: [] } }, 'a', 'auto')).toEqual({ type: 'notice', notice: 'sourceMissing' })
    expect(await runTranscribe(ctx, 'gone', 'auto')).toEqual({ type: 'notice', notice: 'missing' })
    expect(host.transcribe).toHaveBeenCalledTimes(1)
    controller.dispose()
  })
})

/** Transcribe clip `a` as it is now, resolving the host at once */
async function transcribeNow(ctx: TranscribeContext, result: Transcript = transcript) {
  const host = ctx.host as TimelineEditorHost
  vi.mocked(host.transcribe!).mockImplementationOnce(async () => result)
  const outcome = await runTranscribe(ctx, 'a', 'auto')
  if (outcome.type !== 'transcribed') throw new Error(`transcription failed: ${JSON.stringify(outcome)}`)
}
const select = (doc: TimelineDoc, keys: string[]): TranscriptSelection => ({ identity: transcriptView(doc, 'a')!.identity, keys: new Set(keys) })

describe('caption and cut edits are single undo steps (I2, I3)', () => {
  it('adds captions in one edit and undoes them in one step', async () => {
    const { controller, ctx } = setup()
    await transcribeNow(ctx)
    const before = controller.getSnapshot().doc
    expect(addTranscriptCaptions(controller.getSnapshot(), 'a', {})).toEqual({ type: 'added', count: 2, skipped: 0 })
    expect(controller.getSnapshot().doc.textTracks![0]!.clips).toHaveLength(2)
    controller.getSnapshot().undo()
    expect(sameDocument(controller.getSnapshot().doc, before)).toBe(true)
    controller.dispose()
  })

  it('cuts selected words with their captions and restores both in one undo', async () => {
    const { controller, ctx } = setup()
    await transcribeNow(ctx)
    expect(addTranscriptCaptions(controller.getSnapshot(), 'a', {})).toMatchObject({ type: 'added' })
    const captioned = controller.getSnapshot().doc
    const selection = select(captioned, [itemKey(200, 800), itemKey(3200, 3800), itemKey(4200, 4800)])
    expect(cutSelectedText(controller.getSnapshot(), 'a', selection)).toMatchObject({ type: 'cut', removedWords: 3, removedClip: false })
    const cut = controller.getSnapshot().doc
    expect(cut.tracks[0]!.clips.length).toBeGreaterThan(2)
    expect(cut.textTracks![0]!.clips.map(clip => clip.text)).toEqual(['two three', 'six'])
    controller.getSnapshot().undo()
    expect(sameDocument(controller.getSnapshot().doc, captioned)).toBe(true)
    controller.dispose()
  })

  it('refuses a cut on a locked track without touching the draft', async () => {
    const { controller, ctx } = setup()
    await transcribeNow(ctx)
    const before = controller.getSnapshot().doc
    expect(cutSelectedText(controller.getSnapshot(), 'a', select(before, [itemKey(200, 800)]), new Set(['v']))).toEqual({ type: 'notice', notice: 'locked' })
    expect(controller.getSnapshot().doc).toBe(before)
    controller.dispose()
  })
})

describe('a selection belongs to one clip, version and transcript (#44 review P1-2)', () => {
  // Version B has words at exactly the same times as A, so time-based keys alone cannot tell them apart
  const other: Transcript = { ...transcript, segments: transcript.segments.map(segment => ({ ...segment, text: segment.text.toUpperCase(), words: segment.words!.map(word => ({ ...word, word: word.word.toUpperCase() })) })) }

  it('never carries a selection across undo and redo of a new version', async () => {
    const { controller, ctx } = setup()
    await transcribeNow(ctx)
    const swapped = useNewVersion(controller.getSnapshot().doc, 'a', 'asset_a2', { kind: 'video', durationMs: 6000 })
    if (!swapped.ok) throw new Error('swap failed')
    controller.getSnapshot().edit(swapped.doc, { immediate: true })
    await transcribeNow(ctx, other)
    const onB = select(controller.getSnapshot().doc, [itemKey(2200, 2800)])
    expect(transcriptView(controller.getSnapshot().doc, 'a')!.items.map(item => item.text)).toContain('THREE')

    controller.getSnapshot().undo()
    const onA = controller.getSnapshot().doc
    expect(onA.tracks[0]!.clips[0]!.source.assetVersionId).toBe('asset_a')
    // A's "three" sits at the same timestamps, but it was never selected
    expect(effectiveSelection(transcriptView(onA, 'a'), onB).size).toBe(0)
    expect(cutSelectedText(controller.getSnapshot(), 'a', onB)).toEqual({ type: 'notice', notice: 'stale' })
    expect(controller.getSnapshot().doc).toBe(onA)

    controller.getSnapshot().redo()
    expect(effectiveSelection(transcriptView(controller.getSnapshot().doc, 'a'), onB)).toEqual(new Set([itemKey(2200, 2800)]))
    expect(cutSelectedText(controller.getSnapshot(), 'a', onB)).toMatchObject({ type: 'cut', removedWords: 1 })
    controller.dispose()
  })

  it('a new transcription of the same version replaces the selection identity', async () => {
    const { controller, ctx } = setup()
    await transcribeNow(ctx)
    const first = select(controller.getSnapshot().doc, [itemKey(200, 800)])
    await transcribeNow(ctx)
    expect(cutSelectedText(controller.getSnapshot(), 'a', first)).toEqual({ type: 'notice', notice: 'stale' })
    controller.dispose()
  })

  it('counts and cuts only words the trimmed clip still shows', async () => {
    const { controller, ctx } = setup()
    await transcribeNow(ctx)
    const last = select(controller.getSnapshot().doc, [itemKey(5200, 5800)])
    const trimmed = trimClip(controller.getSnapshot().doc, 'a', 'out', 3000, { kind: 'video', durationMs: 6000 })
    if (!trimmed.ok) throw new Error('trim failed')
    controller.getSnapshot().edit(trimmed.doc, { immediate: true })
    expect(effectiveSelection(transcriptView(controller.getSnapshot().doc, 'a'), last).size).toBe(0)
    expect(cutSelectedText(controller.getSnapshot(), 'a', last)).toEqual({ type: 'notice', notice: 'nothingSelected' })
    expect(controller.getSnapshot().doc).toEqual(trimmed.doc)
    controller.dispose()
  })
})

describe('actions act on the live draft and report only edits that landed (#44 review round 2)', () => {
  it('a held snapshot never overwrites a newer version applied through the controller', async () => {
    const { controller, ctx } = setup()
    await transcribeNow(ctx)
    const held = controller.getSnapshot()
    const selection = select(held.doc, [itemKey(200, 800)])
    const swapped = useNewVersion(held.doc, 'a', 'asset_a2', { kind: 'video', durationMs: 6000 })
    if (!swapped.ok) throw new Error('swap failed')
    controller.getSnapshot().edit(swapped.doc, { immediate: true })
    const live = controller.getSnapshot().doc
    expect(cutSelectedText(held, 'a', selection)).toEqual({ type: 'notice', notice: 'stale' })
    expect(addTranscriptCaptions(held, 'a', {})).toEqual({ type: 'notice', notice: 'noSpeech' })
    expect(controller.getSnapshot().doc).toBe(live)
    expect(live.tracks[0]!.clips[0]!.source.assetVersionId).toBe('asset_a2')
    controller.dispose()
  })

  it('never reports a cut or added captions when the draft drops the edit', async () => {
    const { controller, ctx } = setup()
    await transcribeNow(ctx)
    const real = controller.getSnapshot()
    // A draft that accepts the call but keeps its document, as draft.edit does for a document it will not apply
    const dropping = { ...real, edit: vi.fn(() => undefined), latest: () => dropping }
    expect(cutSelectedText(dropping, 'a', select(real.doc, [itemKey(200, 800)]))).toEqual({ type: 'notice', notice: 'captions' })
    expect(addTranscriptCaptions(dropping, 'a', {})).toEqual({ type: 'notice', notice: 'captions' })
    expect(dropping.edit).toHaveBeenCalledTimes(2)
    expect(controller.getSnapshot().doc).toBe(real.doc)
    controller.dispose()
  })
})
