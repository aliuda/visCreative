import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { TRANSCRIPT_LIMITS } from '@vis/protocol'
import { openSpaceDb, spaceSchema as s } from '@vis/storage'
import { analyzeTranscript, type TranscriptRequest } from './analyze-transcript'
import { createMediaEvidence, type EvidenceContext } from './media-evidence'
import { createOwnedFlights } from './owned-flights'
import { createTranscriber } from './transcribe'
import { findCovering, upsert } from './transcript-store'

const ffmpegAvailable = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true } catch { return false } })()
const assetVersionId = 'v'
const ui = { nodeId: 'n', slotId: 's' }
const source = { path: 'speech.wav', durationMs: 2000 }
const request: TranscriptRequest = { assetVersionId, source, owner: 'a', waitMs: 20_000 }
const invalid = (reason: string) => ({ code: 'invalid_params', details: { reason } })
const unavailable = (reason: string) => ({ code: 'unavailable', details: { reason } })
const openai = vi.fn(async () => { throw new Error('Unexpected provider lookup') })
const local = vi.fn(() => undefined)
let ctx: EvidenceContext

beforeEach(() => {
  vi.clearAllMocks()
  const db = openSpaceDb(':memory:')
  db.insert(s.blobs).values({ hash: 'hash', byteSize: 1, createdAt: 1 }).run()
  db.insert(s.assets).values({ id: 'audio', kind: 'audio', origin: 'import', createdAt: 1 }).run()
  db.insert(s.assetVersions).values({ id: assetVersionId, assetId: 'audio', version: 1, blobHash: 'hash', mime: 'audio/wav', createdAt: 1 }).run()
  ctx = {
    db, flights: createOwnedFlights(), transcriber: createTranscriber({ openai, local }),
    previews: { prepare: vi.fn(), get: vi.fn(), clear: vi.fn(), close: vi.fn() },
  }
})
afterEach(async () => {
  vi.useRealTimers()
  await ctx.flights.close()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  try {
    expect(openai).not.toHaveBeenCalled()
    expect(ctx.db.select().from(s.events).all()).toEqual([])
  } finally { ctx.db.$client.close() }
})

it('requires a range for an unknown duration and bounds new recognition after clamping', async () => {
  const unknown = { ...request, source: { path: 'audio' } }
  await expect(analyzeTranscript(ctx, unknown)).rejects.toMatchObject(invalid('media.duration_unknown'))
  await expect(analyzeTranscript(ctx, { ...unknown, range: { startMs: 100, endMs: 600_101 } })).rejects.toMatchObject(invalid('media.transcript_range_too_long'))
  const whole = { ...request, source: { path: 'audio', durationMs: 600_001 } }
  await expect(analyzeTranscript(ctx, whole)).rejects.toMatchObject(invalid('media.transcript_range_too_long'))
  for (const range of [{ startMs: 0, endMs: 2051 }, { startMs: 2000, endMs: 2020 }]) {
    await expect(analyzeTranscript(ctx, { ...request, range })).rejects.toMatchObject(invalid('media.time_out_of_bounds'))
  }
  expect(local).not.toHaveBeenCalled()
  await expect(analyzeTranscript(ctx, { ...unknown, range: { startMs: 100, endMs: 600_100 } })).rejects.toMatchObject(unavailable('media.asr_local_missing'))
  await expect(analyzeTranscript(ctx, { ...whole, range: { startMs: 1, endMs: 600_051 } })).rejects.toMatchObject(unavailable('media.asr_local_missing'))
  expect(local).toHaveBeenCalledTimes(2)
})

it('reports a missing local model without resolving a configured paid engine', async () => {
  ctx.transcriber = createTranscriber({ openai, local: () => ({ flavor: 'whisper.cpp', path: 'whisper-cli' }) })
  await expect(analyzeTranscript(ctx, request)).rejects.toMatchObject(unavailable('media.asr_model_missing'))
})

it('keeps different ranges and language hints in separate flights even with a paid service configured', async () => {
  const resolver = vi.fn(async () => ({ providerId: 'example', baseUrl: 'https://example.com/v1', getKey: async () => 'fake', fetch: vi.fn() }))
  ctx.transcriber = createTranscriber({ openai: resolver, local })
  const variants = [{ language: 'fr' }, { language: 'es' }, { language: 'fr', range: { startMs: 100, endMs: 1000 } }]
  await Promise.all(variants.map(p => expect(analyzeTranscript(ctx, { ...request, ...p })).rejects.toMatchObject(unavailable('media.asr_local_missing'))))
  expect(local).toHaveBeenCalledTimes(3)
  expect(resolver).not.toHaveBeenCalled()
})

it('pages whole overlapping segments in stored order beyond ten minutes and refuses replaced cursors', async () => {
  const coverage = { startMs: 0, endMs: 900_000 }
  const segments = Array.from({ length: 301 }, (_, i) => ({ startMs: 50, endMs: 300, text: String(i) }))
  const write = () => upsert(ctx.db, {
    assetVersionId, ...coverage, engine: 'openai', language: 'en', languageHint: '', truncated: true,
    transcript: { engine: 'openai', language: 'en', durationMs: coverage.endMs, segments: [{ startMs: 0, endMs: 100, text: 'before' }, ...segments] },
  })
  const id = write()
  const p = { ...request, source: { path: 'audio' }, range: { startMs: 100, endMs: 800_000 }, language: 'en' }
  const common = { operation: 'speech.transcript', assetVersionId, status: 'ready', coverage, provenance: { engine: 'openai', language: 'en', cached: true }, truncated: true }
  const cursor = id + '.301'
  expect(await analyzeTranscript(ctx, p)).toEqual({ ...common, segments: segments.slice(0, 300), nextCursor: cursor })
  expect(await analyzeTranscript(ctx, { ...p, cursor })).toEqual({ ...common, segments: segments.slice(300) })
  write()
  for (const value of [cursor, '']) {
    await expect(analyzeTranscript(ctx, { ...p, cursor: value })).rejects.toMatchObject(invalid('media.cursor_stale'))
  }
  expect(local).not.toHaveBeenCalled()
})

it('drains a queued flight on double close while a UI request still owns the transcriber', async () => {
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  const resolver = vi.fn(async () => {
    await blocked
    return undefined
  })
  ctx.transcriber = createTranscriber({ openai: resolver, local })
  const active = ctx.transcriber.transcribe(source, { ...ui, engine: 'openai' })
  try {
    await vi.waitFor(() => expect(resolver).toHaveBeenCalledOnce())
    expect(await analyzeTranscript(ctx, { ...request, waitMs: 0 })).toEqual({ operation: 'speech.transcript', status: 'pending', assetVersionId, retryAfterMs: 5000 })
    const closing = ctx.flights.close()
    expect(ctx.flights.close()).toBe(closing)
    await closing
  } finally {
    release()
    await expect(active).rejects.toMatchObject(unavailable('media.asr_openai_unavailable'))
  }
  expect(local).not.toHaveBeenCalled()
  expect(resolver).toHaveBeenCalledOnce()
})

describe.skipIf(!ffmpegAvailable)('transcript recognition with real audio extraction', () => {
  let dir: string
  let cli: string
  let scratch: string
  let pidFile: string
  let audio: typeof source
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vis-asr-evidence-'))
    audio = { path: join(dir, 'speech.wav'), durationMs: 2000 }
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-y', audio.path])
    // Preload a fake mlx CLI in Node so the real process and handle lifecycle is exercised on Windows too.
    cli = join(dir, 'cli.cjs')
    writeFileSync(cli, `
const fs = require('node:fs')
const args = process.argv.slice(1)
if (fs.readFileSync(args[0]).toString('ascii', 0, 4) !== 'RIFF') process.exit(2)
fs.writeFileSync(process.env.PID_FILE, String(process.pid))
if (process.env.MODE === 'hang') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000)
const text = args.includes('--language') ? args[args.indexOf('--language') + 1] : 'auto'
const data = { language: 'en', segments: process.env.MODE === 'empty' ? [] : [{ start: 0, end: 1, text: text + 'x'.repeat(4001) }] }
fs.writeFileSync('transcript.json', process.env.MODE === 'bad' ? '{' : JSON.stringify(data))
process.exit(0)
`)
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  beforeEach(() => {
    scratch = mkdtempSync(join(dir, 'scratch-'))
    for (const name of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(name, scratch)
    pidFile = join(dir, 'cli.pid')
    rmSync(pidFile, { force: true })
  })
  const useCli = (mode = 'ok') => {
    const installed = vi.fn(() => ({ flavor: 'mlx' as const, path: process.execPath }))
    ctx.transcriber = createTranscriber({
      openai, local: installed, env: { NODE_OPTIONS: '--require="' + cli.replaceAll('\\', '/') + '"', MODE: mode, PID_FILE: pidFile },
    })
    return installed
  }
  const editor = () => createMediaEvidence({ ...ctx, soundSource: () => ({ ...audio, assetVersionId, kind: 'audio' }) })
  const running = () => vi.waitFor(() => {
    const pid = Number(readFileSync(pidFile, 'utf8'))
    expect(pid).toBeGreaterThan(0)
    return pid
  }, { timeout: 5000 })

  it.each(['local', 'openai'] as const)('refreshes Auto with the same available engine (%s) and stores a new result', async engine => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({
      language: 'en', segments: [{ start: 0, end: 1, text: 'Hello' }],
    })))
    if (engine === 'local') useCli()
    else ctx.transcriber = createTranscriber({
      local, openai: async () => ({ providerId: 'example', baseUrl: 'https://example.com/v1', getKey: async () => 'fake', fetch }),
    })
    const service = editor()
    const range = { startMs: 0, endMs: 2000 }
    const params = { ...ui, engine: 'auto' as const, range }
    const storedId = () => findCovering(ctx.db, { assetVersionId, ...range })!.id
    expect((await service.transcribeForUi(params)).engine).toBe(engine)
    const first = storedId()
    await service.transcribeForUi(params)
    expect(storedId()).toBe(first)
    expect((await service.transcribeForUi({ ...params, refresh: true })).engine).toBe(engine)
    expect(storedId()).not.toBe(first)
    expect(fetch).toHaveBeenCalledTimes(engine === 'openai' ? 2 : 0)
  })

  it('shares clamped misses, persists truncation and serves queued UI auto without rerunning local recognition', async () => {
    const installed = useCli()
    const queued = vi.spyOn(ctx.transcriber, 'transcribeLocal')
    const range = { startMs: 500, endMs: 2000 }
    const p = { ...request, source: audio, range, language: 'de' }
    const [first, second, trimmed] = await Promise.all([
      analyzeTranscript(ctx, { ...p, range: { ...range, endMs: 2050 } }),
      analyzeTranscript(ctx, { ...p, owner: 'b' }),
      editor().transcribeForUi({ ...ui, engine: 'auto', range: { startMs: 700, endMs: 1600 } }),
    ])
    const segments = [{ startMs: 500, endMs: 1500, text: 'de'.padEnd(TRANSCRIPT_LIMITS.segmentChars, 'x') }]
    expect(first).toEqual({
      operation: 'speech.transcript', status: 'ready', assetVersionId, segments, coverage: range,
      truncated: true, provenance: { engine: 'local', language: 'en', cached: false },
    })
    expect(second).toEqual(first)
    expect(queued).toHaveBeenCalledOnce()
    expect(trimmed).toEqual({ engine: 'local', language: 'en', durationMs: 900, segments })
    const stored = findCovering(ctx.db, { assetVersionId, ...range, language: 'de' })!
    expect(stored).toMatchObject({ languageHint: 'de', language: 'en', truncated: true })
    await expect(analyzeTranscript(ctx, p)).resolves.toMatchObject({ provenance: { cached: true }, segments })
    expect(installed).toHaveBeenCalledOnce()
    await editor().transcribeForUi({ ...ui, engine: 'local', range, language: 'de' })
    expect(installed).toHaveBeenCalledTimes(2)
    expect(findCovering(ctx.db, { assetVersionId, ...range })!.id).not.toBe(stored.id)
    expect(readdirSync(scratch)).toEqual([])
  })

  it('publishes an unpinned UI run before a queued agent and a default UI read, preserving paid provenance', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({
      language: 'en', segments: [{ start: 0, end: 1, text: 'Hello', words: [{ start: 0, end: 0.8, word: 'Hello' }] }, { start: 1, end: 2, text: 'Next' }],
    })))
    const resolver = vi.fn(async () => ({ providerId: 'example', baseUrl: 'https://example.com/v1', getKey: async () => 'fake', fetch }))
    ctx.transcriber = createTranscriber({ openai: resolver, local })
    const service = editor()
    const range = { startMs: 200, endMs: 1000 }
    const [full, page, clip] = await Promise.all([
      service.transcribeForUi({ ...ui, engine: 'openai' }),
      analyzeTranscript(ctx, { ...request, source: audio, range }),
      service.transcribeForUi({ ...ui, range }),
    ])
    const segments = [{ startMs: 0, endMs: 1000, text: 'Hello', words: [{ startMs: 0, endMs: 800, word: 'Hello' }] }]
    expect(full.segments).toHaveLength(2)
    expect(page).toEqual({
      operation: 'speech.transcript', status: 'ready', assetVersionId, segments, coverage: { startMs: 0, endMs: 2000 },
      truncated: false, provenance: { engine: 'openai', language: 'en', cached: true },
    })
    expect(clip).toEqual({ engine: 'openai', language: 'en', durationMs: 800, segments })
    expect(local).not.toHaveBeenCalled()
    expect(resolver).toHaveBeenCalledOnce()
    expect(fetch).toHaveBeenCalledOnce()
    await service.transcribeForUi({ ...ui, engine: 'openai' })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('refuses malformed local output without fallback or a cache entry', async () => {
    useCli('bad')
    await expect(analyzeTranscript(ctx, { ...request, source: audio })).rejects.toMatchObject(unavailable('media.asr_failed'))
    expect(ctx.db.select().from(s.mediaTranscripts).all()).toEqual([])
    expect(readdirSync(scratch)).toEqual([])
  })

  it('does not cache zero-length UI output as coverage for a short agent request', async () => {
    useCli('empty')
    const source = { path: audio.path }
    const service = createMediaEvidence({ ...ctx, soundSource: () => ({ ...source, assetVersionId, kind: 'audio' }) })
    await expect(service.transcribeForUi(ui)).resolves.toMatchObject({ durationMs: 0, segments: [] })
    const range = { startMs: 0, endMs: 40 }
    await expect(analyzeTranscript(ctx, { ...request, source, range })).resolves.toMatchObject({ coverage: range, provenance: { cached: false } })
  })

  it('returns completed UI work but stops queued auto lookup if the project closed independently', async () => {
    const db = openSpaceDb(':memory:')
    const fetch = vi.fn(async () => {
      db.$client.close()
      return new Response(JSON.stringify({ segments: [] }))
    })
    const resolver = vi.fn(async () => ({ providerId: 'example', baseUrl: 'https://example.com/v1', getKey: async () => 'fake', fetch }))
    const transcriber = createTranscriber({ openai: resolver, local })
    const service = createMediaEvidence({ ...ctx, db, transcriber, soundSource: () => ({ ...audio, assetVersionId, kind: 'audio' }) })
    try {
      const [completed, queued] = await Promise.allSettled([
        service.transcribeForUi({ ...ui, engine: 'openai' }), service.transcribeForUi(ui),
      ])
      expect(completed).toMatchObject({ status: 'fulfilled', value: { durationMs: 2000, segments: [] } })
      expect(queued).toMatchObject({ status: 'rejected', reason: unavailable('media.interrupted') })
      expect(resolver).toHaveBeenCalledOnce()
      expect(local).not.toHaveBeenCalled()
    } finally { if (db.$client.open) db.$client.close() }
  })

  it('detaches a dropped waiter, then cancels the CLI only when its last session leaves', async () => {
    const installed = useCli('hang')
    const p = { ...request, source: audio }
    await expect(analyzeTranscript(ctx, { ...p, waitMs: 0 })).resolves.toMatchObject({ status: 'pending' })
    const dropped = new AbortController()
    const detached = analyzeTranscript(ctx, { ...p, signal: dropped.signal })
    const staying = analyzeTranscript(ctx, { ...p, owner: 'b' })
    const pid = await running()
    dropped.abort(new Error('disconnected'))
    await expect(detached).rejects.toThrow('disconnected')
    ctx.flights.cancelSession('a')
    expect(() => process.kill(pid, 0)).not.toThrow()
    ctx.flights.cancelSession('b')
    await expect(staying).rejects.toMatchObject(unavailable('media.cancelled'))
    await Promise.all([ctx.flights.close(), ctx.flights.close()])
    expect(() => process.kill(pid, 0)).toThrow()
    expect(installed).toHaveBeenCalledOnce()
    expect(ctx.db.select().from(s.mediaTranscripts).all()).toEqual([])
    expect(readdirSync(scratch)).toEqual([])
  }, 15_000)

  it('aborts a pending CLI at the thirty-minute flight deadline and drains its files', async () => {
    useCli('hang')
    const queued = vi.spyOn(ctx.transcriber, 'transcribeLocal')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const start = Date.now()
    const p = { ...request, source: audio, waitMs: 0 }
    const first = expect(analyzeTranscript(ctx, p)).resolves.toMatchObject({ status: 'pending', retryAfterMs: 5000 })
    await Promise.all([first, vi.advanceTimersByTimeAsync(0)])
    const pid = await running()
    const signal = queued.mock.calls[0]![2]
    await vi.advanceTimersByTimeAsync(start + 30 * 60_000 - 1 - Date.now())
    expect(signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(signal.aborted).toBe(true)
    await expect(analyzeTranscript(ctx, p)).rejects.toMatchObject(unavailable('media.timeout'))
    await ctx.flights.close()
    expect(() => process.kill(pid, 0)).toThrow()
    expect(readdirSync(scratch)).toEqual([])
  }, 15_000)
})
