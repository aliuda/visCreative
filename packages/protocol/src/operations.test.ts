import { describe, expect, it } from 'vitest'
import { METHODS } from './methods'
import { NodeView } from './canvas'
import { EVENT_TYPES } from './events'
import { exportRangeFits, LOCAL_OPERATION_OUTPUT, LOCAL_OPERATION_PARAMS, LocalOperation, MediaTaskView, modelOperations, operationKind, promptRef, promptRefs, QC_LIMITS, SCRUB_MAX_CLIPS, scrubProxySeconds, scrubSourceMs, TimelineExportQcReport } from './operations'

const base = { requestId: 'r', nodeId: 'n', slotId: 's', expectedRevision: 1 }
const process = (operation: string, params: unknown) => METHODS['media.process'].params.safeParse({ ...base, operation, params }).success

describe('0021 operation catalog', () => {
  it('every local operation has a params schema and an output mode', () => {
    for (const op of LocalOperation.options) {
      expect(LOCAL_OPERATION_PARAMS[op]).toBeDefined()
      if (op === 'video.exportMov') expect(LOCAL_OPERATION_OUTPUT[op]).toBe('download')
      else expect(['replace', 'new_nodes']).toContain(LOCAL_OPERATION_OUTPUT[op])
    }
    expect(operationKind('image.crop')).toBe('image')
    expect(operationKind('video.removeSubtitles')).toBe('video')
    expect(operationKind('audio.fade')).toBe('audio')
    expect(operationKind('audio.gain')).toBe('audio')
    expect(operationKind('audio.normalize')).toBe('audio')
    expect(LOCAL_OPERATION_OUTPUT['audio.fade']).toBe('replace')
    expect(LOCAL_OPERATION_OUTPUT['audio.gain']).toBe('replace')
    expect(LOCAL_OPERATION_OUTPUT['audio.normalize']).toBe('replace')
    expect(operationKind('generate')).toBeUndefined()
    expect(operationKind('timeline.export')).toBe('timeline')
    expect(LOCAL_OPERATION_OUTPUT['timeline.export']).toBe('new_nodes')
    expect(LOCAL_OPERATION_PARAMS['timeline.export'].safeParse({}).success).toBe(true)
    expect(LOCAL_OPERATION_PARAMS['timeline.export'].safeParse({ x: 1 }).success).toBe(false)
    expect(modelOperations({})).toEqual(['generate'])
    expect(modelOperations({ operations: ['generate', 'image.upscale'] })).toEqual(['generate', 'image.upscale'])
  })

  it('media.process validates params per operation', () => {
    expect(process('image.crop', { x: 0, y: 0, w: 10, h: 10 })).toBe(true)
    expect(process('image.crop', { x: 0, y: 0, w: 0, h: 10 })).toBe(false)
    expect(process('image.crop', { x: 0.5, y: 0, w: 10, h: 10 })).toBe(false)
    expect(process('image.gridSplit', { rows: 3, cols: 2 })).toBe(true)
    expect(process('image.gridSplit', { rows: 4, cols: 2 })).toBe(false)
    expect(process('video.trim', { startMs: 0, endMs: 1000 })).toBe(true)
    expect(process('video.trim', { startMs: 1000, endMs: 1000 })).toBe(false)
    expect(process('audio.trim', { startMs: 0, endMs: 1000, extra: 1 })).toBe(false)
    expect(process('video.extractAudio', {})).toBe(true)
    expect(process('audio.split', { pointsMs: [500, 1500] })).toBe(true)
    expect(process('audio.split', { pointsMs: [1500, 500] })).toBe(false)
    expect(process('audio.split', { pointsMs: [] })).toBe(false)
    expect(process('audio.split', { pointsMs: Array.from({ length: 21 }, (_, i) => (i + 1) * 100) })).toBe(false)
    expect(process('audio.speed', { rate: 1.5 })).toBe(true)
    expect(process('audio.speed', { rate: 1 })).toBe(false)
    expect(process('audio.speed', { rate: 3 })).toBe(false)
    expect(process('audio.fade', { fadeInMs: 500 })).toBe(true)
    expect(process('audio.fade', { fadeOutMs: 1000 })).toBe(true)
    expect(process('audio.fade', { fadeInMs: 500, fadeOutMs: 1000 })).toBe(true)
    expect(process('audio.fade', { fadeInMs: 0, fadeOutMs: 0 })).toBe(false)
    expect(process('audio.fade', {})).toBe(false)
    expect(process('audio.fade', { fadeInMs: -1 })).toBe(false)
    expect(process('audio.fade', { fadeInMs: 100.5 })).toBe(false)
    expect(process('audio.fade', { fadeInMs: 30_001 })).toBe(false)
    expect(process('audio.fade', { fadeInMs: 500, extra: 1 })).toBe(false)
    expect(process('audio.gain', { gainDb: 6 })).toBe(true)
    expect(process('audio.gain', { gainDb: -3.5 })).toBe(true)
    expect(process('audio.gain', { gainDb: -36 })).toBe(true)
    expect(process('audio.gain', { gainDb: 24 })).toBe(true)
    expect(process('audio.gain', { gainDb: 0 })).toBe(false)
    expect(process('audio.gain', { gainDb: -36.5 })).toBe(false)
    expect(process('audio.gain', { gainDb: 24.5 })).toBe(false)
    expect(process('audio.gain', {})).toBe(false)
    expect(process('audio.gain', { gainDb: 6, extra: 1 })).toBe(false)
    expect(process('audio.normalize', {})).toBe(true)
    expect(process('audio.normalize', { targetLufs: -14 })).toBe(true)
    expect(process('audio.normalize', { targetLufs: -16 })).toBe(true)
    expect(process('audio.normalize', { targetLufs: -30 })).toBe(true)
    expect(process('audio.normalize', { targetLufs: -5 })).toBe(true)
    expect(process('audio.normalize', { targetLufs: -31 })).toBe(false)
    expect(process('audio.normalize', { targetLufs: -4 })).toBe(false)
    expect(process('audio.normalize', { targetLufs: -14, extra: 1 })).toBe(false)
    // params cannot borrow another operation
    expect(process('image.crop', { rows: 2, cols: 2 })).toBe(false)
    expect(process('image.blur', {})).toBe(false)
    expect(METHODS['media.process'].params.safeParse({ ...base, operation: 'video.frame', params: { atMs: 0 }, waitMs: 30_001 }).success).toBe(false)
    expect(METHODS['media.process'].params.safeParse({ requestId: 'r', nodeId: 'n', slotId: 's', operation: 'video.frame', params: { atMs: 0 } }).success).toBe(false)
  })

  it('requires one inspection source and only the options for its mode', () => {
    expect(METHODS['timeline.inspect'].description).toMatch(/frame-accurate.*stream copy.*50 ms.*accumulate/i)
    const { params, callers } = METHODS['timeline.inspect']
    expect(callers).toEqual(['agent'])
    const slot = { nodeId: 'n', slotId: 's', revision: 1 }
    const frames = { mode: 'frames', atMs: [3, 0, 3] }
    expect(params.parse({ ...slot, ...frames }).atMs).toEqual(frames.atMs)
    expect(params.parse({ mode: 'sheet', snapshotId: 'x', count: 24, waitMs: 0 })).toMatchObject({ count: 24 })
    expect(params.parse({ mode: 'audio', doc: { version: 1, tracks: [] } }).mode).toBe('audio')
    for (const input of [
      frames, { ...frames, ...slot, snapshotId: 'x' }, { ...frames, nodeId: 'n' },
      { ...frames, snapshotId: 'x', revision: 1 }, { ...frames, doc: {} },
      { ...slot, ...frames, mode: 'sheet' }, { ...slot, mode: 'frames' },
      { ...slot, ...frames, atMs: Array(17).fill(0) }, { ...slot, ...frames, atMs: [-1] },
      { ...slot, mode: 'sheet', silence: {} }, { ...slot, mode: 'audio', count: 2 },
      { ...slot, mode: 'audio', waitMs: 25001 }, { ...slot, mode: 'sheet', range: { startMs: 1, endMs: 1 } },
    ]) expect(params.safeParse(input).success).toBe(false)
  })

  it('keeps silence untagged and scopes source evidence parameters by operation', () => {
    const { params, result, callers } = METHODS['media.analyze']
    expect(callers).toEqual(['ui', 'agent'])
    const slot = { nodeId: 'n', slotId: 's' }
    const silence = { ...slot, operation: 'audio.silence' }
    expect(params.parse(silence)).toEqual(silence)
    const old = { pointsMs: [10], durationMs: 20 }
    expect(result.parse(old)).toEqual(old)
    const transcript = { ...slot, operation: 'speech.transcript' }
    const beats = { ...slot, operation: 'audio.beats' }
    expect(params.parse({ ...transcript, params: { language: 'en' } }).operation).toBe(transcript.operation)
    expect(params.parse({ ...beats, params: { cursor: 'x' } }).operation).toBe(beats.operation)
    for (const request of [silence, beats, transcript]) {
      expect(params.safeParse({ ...request, params: { engine: 'openai' } }).success).toBe(false)
      expect(params.safeParse({ ...request, params: { cursor: 'x'.repeat(65) } }).success).toBe(false)
    }
    expect(params.safeParse({ ...beats, params: { language: 'en' } }).success).toBe(false)
    for (const name of ['media.preview', 'media.transcribe', 'media.transcribeEngines'] as const) {
      expect(METHODS[name].callers).toEqual(['ui'])
    }
  })

  it('pins pending evidence and limits pages without inventing word timings', () => {
    const inspect = METHODS['timeline.inspect'].result
    const pending = { mode: 'frames', status: 'pending', retryAfterMs: 2000 }
    const source = { nodeId: 'n', slotId: 's', revision: 2 }
    expect(inspect.parse({ ...pending, source })).toEqual({ ...pending, source })
    expect(inspect.safeParse({ ...pending, source: { nodeId: 'n', slotId: 's' } }).success).toBe(false)
    const analyze = METHODS['media.analyze'].result
    const page = { status: 'ready', assetVersionId: 'v' }
    const beats = { ...page, operation: 'audio.beats', durationMs: 5000, beatsMs: [10], nextCursor: 'v.1' }
    expect(analyze.parse(beats)).toEqual(beats)
    expect(analyze.safeParse({ ...beats, beatsMs: Array(2001).fill(0) }).success).toBe(false)
    const coverage = { startMs: 100, endMs: 200 }
    const segment = { ...coverage, text: 'hello' }
    const speech = {
      ...page, operation: 'speech.transcript', coverage, truncated: false,
      provenance: { engine: 'local', cached: true }, segments: [segment],
    }
    expect(analyze.parse(speech)).toEqual(speech)
    expect(analyze.safeParse({ ...speech, segments: Array(301).fill(segment) }).success).toBe(false)
  })

  it('media.analyze and media.get', () => {
    expect(METHODS['media.analyze'].params.safeParse({ operation: 'audio.silence', nodeId: 'n', slotId: 's' }).success).toBe(true)
    expect(METHODS['media.analyze'].params.safeParse({ operation: 'audio.silence', nodeId: 'n', slotId: 's', params: { minSilenceMs: 50 } }).success).toBe(false)
    expect(METHODS['media.get'].params.safeParse({ taskId: 't', waitMs: 1000 }).success).toBe(true)
    const task = { taskId: 't', status: 'succeeded', operation: 'audio.split', nodeId: 'n', slotId: 's', createdAt: 1, assetVersionIds: ['a', 'b'], nodeIds: ['n1', 'n2'] }
    expect(METHODS['media.get'].result.safeParse(task).success).toBe(true)
    expect(EVENT_TYPES).toContain('mediaTask.stateChanged')
    expect(METHODS['media.process'].callers).toEqual(['ui', 'agent'])
  })

  it('media.transcribe is UI-only, takes a source range and returns word-timed segments (#44 Part B)', () => {
    const params = METHODS['media.transcribe'].params
    expect(params.safeParse({ nodeId: 'n', slotId: 's' }).success).toBe(true)
    expect(params.safeParse({ nodeId: 'n', slotId: 's', assetVersionId: 'v', engine: 'local', range: { startMs: 0, endMs: 1000 }, language: 'zh' }).success).toBe(true)
    expect(params.safeParse({ nodeId: 'n', slotId: 's', engine: 'auto', refresh: true }).success).toBe(true)
    expect(params.safeParse({ nodeId: 'n', slotId: 's', engine: 'whisper' }).success).toBe(false)
    expect(params.safeParse({ nodeId: 'n', slotId: 's', range: { startMs: 1000, endMs: 1000 } }).success).toBe(false)
    expect(params.safeParse({ nodeId: 'n', slotId: 's', language: 'Chinese' }).success).toBe(false)
    expect(params.safeParse({ nodeId: 'n', slotId: 's', apiKey: 'x' }).success).toBe(false)
    const result = METHODS['media.transcribe'].result
    expect(result.safeParse({ engine: 'openai', language: 'en', durationMs: 1000, segments: [{ startMs: 0, endMs: 900, text: 'hi', words: [{ startMs: 0, endMs: 400, word: 'hi' }] }] }).success).toBe(true)
    expect(result.safeParse({ engine: 'local', durationMs: 1000, segments: [{ startMs: 0, endMs: 900, text: 'hi', words: [{ startMs: 0, endMs: 400, word: '' }] }] }).success).toBe(false)
    // #44 review P1-5: no empty spans, and words never overlap
    expect(result.safeParse({ engine: 'local', durationMs: 1000, segments: [{ startMs: 0, endMs: 900, text: 'hi', words: [{ startMs: 400, endMs: 400, word: 'hi' }] }] }).success).toBe(false)
    expect(result.safeParse({ engine: 'local', durationMs: 1000, segments: [{ startMs: 500, endMs: 500, text: 'hi' }] }).success).toBe(false)
    expect(result.safeParse({ engine: 'local', durationMs: 1000, segments: [{ startMs: 0, endMs: 900, text: 'a b', words: [{ startMs: 0, endMs: 500, word: 'a' }, { startMs: 400, endMs: 800, word: 'b' }] }] }).success).toBe(false)
    expect(METHODS['media.transcribe'].callers).toEqual(['ui'])
    expect(METHODS['media.transcribeEngines'].callers).toEqual(['ui'])
    expect(METHODS['media.transcribeEngines'].result.safeParse({ openai: true, local: false }).success).toBe(true)
    expect(METHODS['media.transcribeEngines'].result.safeParse({ openai: true, local: false, path: '/usr/bin/whisper-cli' }).success).toBe(false)
  })

  it('media.preview is UI-only and returns peaks, a filmstrip, a poster or a thumbnail', () => {
    expect(METHODS['media.preview'].callers).toEqual(['ui'])
    expect(METHODS['media.preview'].params.safeParse({ assetVersionId: 'a', kind: 'peaks' }).success).toBe(true)
    expect(METHODS['media.preview'].params.safeParse({ assetVersionId: 'a', kind: 'poster' }).success).toBe(true)
    expect(METHODS['media.preview'].result.safeParse({ kind: 'poster', width: 960, height: 540, path: '/cache/poster.jpg' }).success).toBe(true)
    expect(METHODS['media.preview'].result.safeParse({ kind: 'poster', width: 961, height: 540 }).success).toBe(false)
    expect(METHODS['media.preview'].result.safeParse({ kind: 'poster', width: 960, height: 0 }).success).toBe(false)
    expect(METHODS['media.preview'].params.safeParse({ assetVersionId: 'a', kind: 'unknown' }).success).toBe(false)
    expect(METHODS['media.preview'].result.safeParse({ kind: 'peaks', durationMs: 1000, binsPerSecond: 50, peaks: [0, 0.5, 1] }).success).toBe(true)
    expect(METHODS['media.preview'].result.safeParse({ kind: 'peaks', durationMs: 1000, binsPerSecond: 50, peaks: [1.5] }).success).toBe(false)
    expect(METHODS['media.preview'].result.safeParse({ kind: 'filmstrip', durationMs: 1000, frameWidth: 96, frameHeight: 54, intervalMs: 1000, frames: 1 }).success).toBe(true)
  })

  it('media.scrub and media.scrubFile are UI-only, bounded and never take a path', () => {
    expect(METHODS['media.scrub'].callers).toEqual(['ui'])
    expect(METHODS['media.scrubFile'].callers).toEqual(['ui'])
    const clip = { assetVersionId: 'v', fromMs: 0, toMs: 4000, height: 1080 }
    expect(METHODS['media.scrub'].params.safeParse({ clips: [clip] }).success).toBe(true)
    expect(METHODS['media.scrub'].params.safeParse({ clips: [] }).success).toBe(false)
    expect(METHODS['media.scrub'].params.safeParse({ clips: [{ ...clip, toMs: 0 }] }).success).toBe(false)
    expect(METHODS['media.scrub'].params.safeParse({ clips: Array(SCRUB_MAX_CLIPS + 1).fill(clip) }).success).toBe(false)
    const proxy = { file: '0-8000-540-h264_nvenc-r1-ab12cd34.mp4', rangeStartMs: 0, rangeEndMs: 8000, firstMs: 0, offsetMs: -3.3, height: 540 }
    expect(METHODS['media.scrub'].result.safeParse({ clips: [{ state: 'slow', proxy }, { state: 'fast' }] }).success).toBe(true)
    expect(METHODS['media.scrub'].result.safeParse({ clips: [{ state: 'slow', proxy: { ...proxy, path: '/x' } }] }).success).toBe(false)
    expect(METHODS['media.scrubFile'].params.safeParse({ assetVersionId: 'v', file: proxy.file }).success).toBe(true)
    for (const file of ['../space.db', 'a/b.mp4', 'x.json', '..mp4/']) expect(METHODS['media.scrubFile'].params.safeParse({ assetVersionId: 'v', file }).success).toBe(false)
  })

  it('scrub proxy time mapping is signed, clamps to the first frame and inverts', () => {
    const proxy = { rangeStartMs: 3000, offsetMs: -5, firstMs: 3010 }
    expect(scrubProxySeconds(proxy, 4000)).toBeCloseTo(0.995, 9)
    // Never into the head handle before the first retained frame
    expect(scrubProxySeconds(proxy, 3000)).toBeCloseTo(0.005, 9)
    expect(scrubSourceMs(proxy, scrubProxySeconds(proxy, 4321.5))).toBeCloseTo(4321.5, 9)
  })

  it('generation operations: generate needs a prompt, others need an input', () => {
    const submit = METHODS['generation.submit'].params
    expect(submit.safeParse({ requestId: 'r', kind: 'image' }).success).toBe(false)
    expect(submit.parse({ requestId: 'r', kind: 'image', prompt: 'p' })).toMatchObject({ prompt: 'p' })
    expect(submit.safeParse({ requestId: 'r', kind: 'image', operation: 'image.upscale' }).success).toBe(false)
    expect(submit.parse({ requestId: 'r', kind: 'image', operation: 'image.upscale', inputs: [{ slotId: 's' }] })).toMatchObject({ prompt: '' })
    expect(submit.safeParse({ requestId: 'r', kind: 'image', operation: 'image.blur', prompt: 'p' }).success).toBe(false)
    const catalog = METHODS['providers.list'].result
    const provider = { id: 'mock', type: 'mock', label: 'Mock', needsKey: false, available: true, hasKey: true, models: [{ id: 'm', label: 'M', kind: 'image', paramsSchema: {}, operations: ['generate', 'image.upscale'] }] }
    expect(catalog.safeParse({ videoReferences: 'hosting_required', providerTypes: [], providers: [provider], defaults: {} }).success).toBe(true)
  })

  it('node titles and prompt references', () => {
    const node = { nodeId: 'n', kind: 'image', x: 0, y: 0, w: 320, h: 200, z: 1, layoutRevision: 1, slots: [] }
    expect(NodeView.parse({ ...node, title: '哈士奇' })).toMatchObject({ title: '哈士奇' })
    const apply = (op: unknown) => METHODS['canvas.apply'].params.safeParse({ requestId: 'r', ops: [op] }).success
    expect(apply({ op: 'node.setMeta', nodeId: 'n', title: '三狗男性声线' })).toBe(true)
    expect(apply({ op: 'node.setMeta', nodeId: 'n', title: null })).toBe(true)
    expect(apply({ op: 'node.setMeta', nodeId: 'n', title: '  ' })).toBe(false)
    expect(apply({ op: 'node.create', tempId: 't', kind: 'image', title: '一'.repeat(61) })).toBe(false)
    const prompt = `狗蛋=${promptRef('node_7')}，二狗=${promptRef('node_8')}，又见${promptRef('node_7')}`
    expect(promptRefs(prompt)).toEqual(['node_7', 'node_8'])
    expect(promptRefs('{{ref:}} {{ref:a b}}')).toEqual([])
  })
})

describe('issue #35 timeline.export range', () => {
  const schema = LOCAL_OPERATION_PARAMS['timeline.export']
  it('I1: keeps {} valid and adds only an optional strict range', () => {
    expect(schema.safeParse({}).success).toBe(true)
    expect(process('timeline.export', {})).toBe(true)
    expect(schema.safeParse({ range: { startMs: 0, endMs: 1 } }).success).toBe(true)
    expect(process('timeline.export', { range: { startMs: 1500, endMs: 4000 } })).toBe(true)
    expect(schema.safeParse({ range: { startMs: 0, endMs: 1000, extra: 1 } }).success).toBe(false)
    expect(schema.safeParse({ range: { startMs: 0, endMs: 1000 }, audioOnly: 1 }).success).toBe(false)
  })
  it('F1: rejects inverted, empty, negative, fractional and missing bounds', () => {
    for (const range of [
      { startMs: 2000, endMs: 1000 }, { startMs: 1000, endMs: 1000 }, { startMs: -1, endMs: 1000 }, { startMs: 0, endMs: 0 },
      { startMs: 0.5, endMs: 1000 }, { startMs: 0, endMs: 999.5 }, { startMs: 0 }, { endMs: 10 }, null, 'all',
    ]) {
      expect(schema.safeParse({ range }).success).toBe(false)
      expect(process('timeline.export', { range })).toBe(false)
    }
  })
  it('F1: a range fits only when it starts before the end and ends no later than the duration', () => {
    expect(exportRangeFits({ startMs: 0, endMs: 3000 }, 3000)).toBe(true)
    expect(exportRangeFits({ startMs: 2999, endMs: 3000 }, 3000)).toBe(true)
    expect(exportRangeFits({ startMs: 1000, endMs: 3001 }, 3000)).toBe(false)
    expect(exportRangeFits({ startMs: 3000, endMs: 4000 }, 3000)).toBe(false)
    expect(exportRangeFits({ startMs: 0, endMs: 1 }, 0)).toBe(false)
  })
})

describe('RFC 0058 2.3 measured export report', () => {
  const { items: _items, ...settings } = QC_LIMITS
  const span = { startMs: 0, endMs: 1000 }
  const report = {
    version: 1, timelineRevision: 4, durationMs: 7000, settings,
    audio: { integratedLufs: -21.1, loudnessRangeLu: 0, maxShortTermLufs: -21.036, truePeakDbtp: -13.9 },
    video: { black: { items: [span], total: 1 }, frozen: { items: [{ ...span, overlapsStill: false, overlapsBlack: true }], total: 1 } },
    captions: { items: [
      { trackId: 't', clipId: 'c', ...span, axis: 'width', lineIndex: 0, sizePx: 1756, limitPx: 1728, beyondFrame: false },
      { trackId: 't', clipId: 'c', ...span, axis: 'height', lineIndex: null, sizePx: 1100, limitPx: 1026, beyondFrame: true },
    ], total: 2 },
    gaps: { items: [{ startMs: 1000, endMs: 1040, trackId: 'a', trackKind: 'audio', previousClipId: 'x', nextClipId: 'y' }], total: 1 },
    unavailable: [],
  }
  const task = { taskId: 'task', status: 'succeeded', operation: 'timeline.export', nodeId: 'n', slotId: 's', createdAt: 1 }
  const accepts = (value: unknown) => TimelineExportQcReport.safeParse(value).success

  it('round-trips a full report and one where nothing could be measured', () => {
    expect(TimelineExportQcReport.parse(report)).toEqual(report)
    const empty = { items: [], total: 0 }
    expect(accepts({ ...report, audio: null, video: null, captions: null, gaps: empty, unavailable: ['audio', 'black', 'frozen', 'captionMetrics'] })).toBe(true)
    // One detector can be missing while the other ran
    expect(accepts({ ...report, video: { black: empty, frozen: null }, unavailable: ['frozen'] })).toBe(true)
    // Silence is measured: its values are null and nothing is unavailable
    expect(accepts({ ...report, audio: { integratedLufs: null, loudnessRangeLu: null, maxShortTermLufs: null, truePeakDbtp: null } })).toBe(true)
  })

  it('states measurements only: verdicts and unknown keys are refused at every level', () => {
    expect(accepts({ ...report, passed: true })).toBe(false)
    expect(accepts({ ...report, audio: { ...report.audio, verdict: 'too loud' } })).toBe(false)
    expect(accepts({ ...report, settings: { ...settings, platform: 'any' } })).toBe(false)
    expect(accepts({ ...report, gaps: { items: [{ ...report.gaps.items[0], severity: 'warning' }], total: 1 } })).toBe(false)
    expect(accepts({ ...report, version: 2 })).toBe(false)
    expect(accepts({ ...report, audio: { ...report.audio, truePeakDbtp: -Infinity } })).toBe(false)
  })

  it('caps listed items while total keeps the full count', () => {
    const items = (count: number) => Array.from({ length: count }, () => span)
    const black = (count: number, total: number) => ({ ...report, video: { ...report.video, black: { items: items(count), total } } })
    expect(accepts(black(QC_LIMITS.items, 400))).toBe(true)
    expect(accepts(black(QC_LIMITS.items + 1, 400))).toBe(false)
    expect(QC_LIMITS).toEqual({ items: 50, blackMinMs: 100, freezeMinMs: 500, gapMaxMs: 1000, safeWidthPct: 90 })
  })

  it('sits on timeline.export tasks beside their range and options, and stays optional', () => {
    const view = { ...task, range: { startMs: 200, endMs: 800 }, exportOptions: { audioOnly: true }, qcReport: report }
    expect(MediaTaskView.parse(view)).toEqual(view)
    expect(MediaTaskView.parse(task)).toEqual(task)
    const misplaced = MediaTaskView.safeParse({ ...task, operation: 'video.trim', qcReport: report })
    expect(misplaced.error?.issues.map(issue => issue.path)).toEqual([['qcReport']])
    expect(METHODS['media.get'].result.safeParse(view).success).toBe(true)
  })
})
