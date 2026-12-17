import { execFileSync, spawnSync } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { createFfmpegMedia } from '@vis/assets'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createWav } from '../mock/wav'
import { createMiniMaxProvider } from './index'
import { musicParams } from './models'
import { fakeMiniMax, SECRET } from './testing/fake'

const cdn = 'https://file.cdn.minimax.io/output?signature=temporary'
const wav = createWav('test', 0.08, false)
const success = (audio: string, status = 2) => ({ base_resp: { status_code: 0, status_msg: 'success' }, data: { status, audio } })
const options = { idempotencyKey: 'song' }

describe('MiniMax text-to-music', () => {
  let h: Awaited<ReturnType<typeof fakeMiniMax>>
  beforeEach(async () => { h = await fakeMiniMax('normal', 'audio') })
  afterEach(async () => { await h.close() })

  async function invalid(audio: string, status = 2) {
    h.controls.createOverride = { status: 200, body: JSON.stringify(success(audio, status)) }
    const task = await h.adapter.submit(h.request, options)
    const state = await h.adapter.getTask(task.externalTaskId)
    expect(state).toMatchObject({ state: 'failed', error: { code: 'sync_output_invalid', data: { reason: 'generation.output_type_invalid' } } })
    expect(JSON.stringify(state)).not.toContain(SECRET)
    expect(await createMiniMaxProvider(h.options).submit(h.request, options)).toEqual(task)
    expect(h.creates()).toBe(1)
    expect((await readdir(h.dir, { recursive: true })).filter(file => /probe-|\.bin$|\.tmp$/.test(file))).toEqual([])
  }

  it('enables only configured audio IDs and defaults to the first', async () => {
    const legacy = createMiniMaxProvider({ ...h.options, audioModels: [] })
    expect(legacy.kinds).toEqual(['video', 'image'])
    expect(legacy.defaultModels).toEqual({ image: 'image-01', video: 'MiniMax-H3' })
    expect(legacy.operationsFor?.('audio', 'music-3.0')).toEqual([])
    await expect(legacy.submit(h.request, options)).rejects.toMatchObject({ kind: 'rejected' })
    expect(h.adapter.kinds).toEqual(['video', 'image', 'audio'])
    expect(h.adapter.defaultModels.audio).toBe('music-3.0')
    expect(h.adapter.operationsFor?.('audio', 'custom-music')).toEqual(['generate'])
    expect(h.adapter.operationsFor?.('audio', 'image-01')).toEqual([])
    expect(h.adapter.referenceImageLimitFor?.('audio', 'music-3.0')).toBe(0)
    expect(() => h.adapter.validateInputs?.('audio', 'music-3.0', [{ kind: 'image', mime: 'image/png' }], {}, 'generate')).toThrow()
    expect(h.creates()).toBe(0)
  })

  it('sends lyrics and text references, stages completed hex, and recovers the measured output after restart', async () => {
    const lyrics = '[Verse]\nThe wind rises'
    const task = await h.adapter.submit({ ...h.request, params: { lyrics, format: 'wav' }, inputs: [{ type: 'text', text: 'Folk' }] }, options)
    expect(h.requests).toEqual([{ method: 'POST', path: '/v1/music_generation', authenticated: true, body: {
      model: 'music-3.0', prompt: h.request.prompt + '\n\nFolk', lyrics, is_instrumental: false, stream: false, output_format: 'hex', audio_setting: { format: 'wav' },
    } }])
    const restored = createMiniMaxProvider(h.options)
    expect(task.externalTaskId).toMatch(/^audio:[0-9a-f]{64}$/)
    const output = { ref: task.externalTaskId, outputIndex: 0 }
    expect(await restored.getTask(task.externalTaskId)).toEqual({ state: 'succeeded', outputs: [output] })
    expect(await restored.download(output)).toEqual({ data: new Uint8Array(wav), mime: 'audio/wav', durationMs: 80 })
    await restored.cleanup?.({ ...options, status: 'succeeded' })
    await expect(restored.download(output)).rejects.toMatchObject({ kind: 'not_found' })
  })

  it('sends instrumental or generated-lyrics requests and allows custom model IDs', async () => {
    await h.adapter.submit({ ...h.request, model: 'custom-music', params: { instrumental: true } }, options)
    expect(h.requests[0]?.body).toEqual({ model: 'custom-music', prompt: h.request.prompt, audio_setting: { format: 'mp3' }, is_instrumental: true, stream: false, output_format: 'hex' })
    await h.adapter.submit(h.request, { idempotencyKey: 'automatic' })
    expect(h.requests[1]?.body).toMatchObject({ lyrics_optimizer: true, is_instrumental: false })
    expect(h.requests[1]?.body).not.toHaveProperty('lyrics')
  })

  it('refuses invalid combinations and unsupported hints before a paid request', async () => {
    for (const params of [{ lyrics: 'words', instrumental: true }, { lyrics: 'a'.repeat(3501) }, { format: 'pcm' }, { duration: 10 }, { n: 2 }]) {
      expect(musicParams.safeParse(params).success).toBe(false)
      await expect(h.adapter.submit({ ...h.request, params }, options)).rejects.toMatchObject({ kind: 'rejected' })
    }
    for (const prompt of ['', 'a'.repeat(2001)]) await expect(h.adapter.submit({ ...h.request, prompt }, options)).rejects.toMatchObject({ kind: 'rejected' })
    const missing = createMiniMaxProvider({ ...h.options, getKey: async () => undefined })
    await expect(missing.submit(h.request, options)).rejects.toMatchObject({ reason: 'generation.provider_auth_failed' })
    expect(h.creates()).toBe(0)
  })

  it.each([
    [401, 0, 'rejected', 'generation.provider_auth_failed'],
    [200, 1004, 'rejected', 'generation.provider_auth_failed'],
    [200, 2049, 'rejected', 'generation.provider_auth_failed'],
    [200, 1008, 'rejected', 'generation.provider_balance'],
    [200, 2013, 'rejected', 'generation.provider_request_rejected'],
    [200, 1002, 'transient', undefined],
    [429, 0, 'transient', undefined],
    [500, 0, 'timeout', undefined],
    [200, 9876, 'timeout', undefined],
  ] as const)('maps HTTP %i and status code %i without echoing provider details', async (httpStatus, code, kind, reason) => {
    Object.assign(h.controls, { httpStatus, code, errorMessage: SECRET })
    const error = await h.adapter.submit(h.request, options).catch(error => error)
    expect(error).toMatchObject({ kind, reason })
    expect(String(error)).not.toContain(SECRET)
    if (kind === 'timeout') await expect(h.adapter.submit(h.request, options)).rejects.toMatchObject({ kind })
    expect(h.creates()).toBe(1)
  })

  it.each(['', '00f', 'xx', '00', '494433', '524946460000000057415645', 'fffb9000', '3c68746d6c3e'])('rejects invalid audio %s', async audio => invalid(audio))
  it('rejects a truncated WAV, even with a permissive probe', async () => invalid(wav.subarray(0, -1).toString('hex')))
  it('rejects unfinished streams', async () => invalid(wav.toString('hex'), 1))
  it('retains an unknown intent if the success envelope is missing', async () => {
    h.controls.createOverride = { status: 200, body: JSON.stringify({ data: success(wav.toString('hex')).data }) }
    await expect(h.adapter.submit(h.request, options)).rejects.toMatchObject({ kind: 'timeout' })
    await expect(createMiniMaxProvider(h.options).submit(h.request, options)).rejects.toMatchObject({ kind: 'timeout' })
    expect(h.creates()).toBe(1)
  })
  it('records output moderation after acceptance without resubmitting', async () => {
    h.controls.code = 1027
    const task = await h.adapter.submit(h.request, options)
    expect(await h.adapter.getTask(task.externalTaskId)).toMatchObject({ state: 'failed', error: { data: { reason: 'generation.moderation_rejected' } } })
    expect(await createMiniMaxProvider(h.options).submit(h.request, options)).toEqual(task)
    expect(h.creates()).toBe(1)
  })
  it('rejects credential echoes in otherwise valid audio', async () => {
    const data = Buffer.from(wav)
    data.write(SECRET, 50)
    await invalid(data.toString('hex'))
  })
  it('rejects outputs with no measured duration', async () => {
    h.options.media.probe = async () => ({ kind: 'audio', mime: 'audio/wav', durationMs: 0 })
    await invalid(wav.toString('hex'))
  })
  it.each([4097, 40000])('bounds both decoded audio and JSON transport (%i bytes)', async length => invalid(Buffer.alloc(length).toString('hex')))

  it.each([
    'http://file.cdn.minimax.io/output', 'https://127.0.0.1/output', 'https://[::1]/', 'https://localhost/',
    'https://10.0.0.1/', // privacy-allow: synthetic RFC 1918 address for the download rejection test
    'https://file.cdn.minimax.io.example.org/', 'https://user@file.cdn.minimax.io/output', 'https://file.cdn.minimax.io:9000/',
  ])('refuses unsafe URLs before fetching %s', async url => {
    const fetcher = vi.fn(h.options.fetch)
    h.adapter = createMiniMaxProvider({ ...h.options, fetch: fetcher })
    await invalid(url)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it('refuses a URL echoing the API key', async () => {
    await invalid(cdn + encodeURIComponent(SECRET))
    expect(h.outputCalls()).toBe(0)
  })
  it('makes a failed CDN connection terminal without persisting the URL or retrying the POST', async () => {
    h.adapter = createMiniMaxProvider({ ...h.options, fetch: (input, init) => {
      if (String(input) === cdn) throw new Error(`${cdn} ${SECRET}`)
      return h.options.fetch(input, init)
    } })
    await invalid(cdn)
  })
  it('accepts a bounded WAV download and sends no key to the CDN', async () => {
    h.controls.createOverride = { status: 200, body: JSON.stringify(success(cdn)) }
    h.controls.outputBytes = Buffer.from(wav)
    h.controls.outputMime = 'audio/wav'
    const task = await h.adapter.submit(h.request, options)
    const output = await h.adapter.download({ ref: task.externalTaskId, outputIndex: 0 })
    expect(output).toMatchObject({ mime: 'audio/wav', durationMs: 80 })
    expect(Buffer.from(output.data)).toEqual(wav)
    expect(h.outputAuthenticated()).toBe(false)
  })
  it.each(['text/html', 'audio/mpeg', 'audio/wav', 'empty', 'oversized'])('rejects a bad download (%s)', async mode => {
    h.controls.outputMime = mode === 'empty' || mode === 'oversized' ? 'audio/wav' : mode
    h.controls.outputBytes = mode === 'empty' ? Buffer.alloc(0) : mode === 'oversized' ? Buffer.alloc(4097) : mode === 'audio/wav' ? Buffer.from('bad') : Buffer.from(wav)
    await invalid(cdn)
    expect(h.outputCalls()).toBe(1)
    expect(h.outputAuthenticated()).toBe(false)
  })

  it.skipIf(spawnSync('ffprobe', ['-version']).status !== 0 || spawnSync('ffmpeg', ['-version']).status !== 0)('downloads MP3 without credentials, probes it and rejects a cut final frame', async () => {
    const mp3 = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=0.2', '-f', 'mp3', 'pipe:1'])
    h.controls.outputMime = 'audio/mpeg'
    h.controls.outputBytes = mp3
    h.controls.createOverride = { status: 200, body: JSON.stringify(success(cdn)) }
    const fetcher = vi.fn(h.options.fetch)
    const adapter = createMiniMaxProvider({ ...h.options, media: createFfmpegMedia(), fetch: fetcher, maxOutputBytes: 16384 })
    const task = await adapter.submit({ ...h.request, params: {} }, options)
    const output = await adapter.download({ ref: task.externalTaskId, outputIndex: 0 })
    expect(output.mime).toBe('audio/mpeg')
    expect(output.durationMs).toBeGreaterThan(0)
    expect(Buffer.from(output.data)).toEqual(mp3)
    expect(fetcher).toHaveBeenLastCalledWith(cdn, { redirect: 'error', signal: expect.any(AbortSignal) })
    expect(h.outputAuthenticated()).toBe(false)
    h.controls.outputBytes = mp3.subarray(0, -1)
    const cut = await adapter.submit(h.request, { idempotencyKey: 'truncated' })
    expect(await adapter.getTask(cut.externalTaskId)).toMatchObject({ state: 'failed' })
  })

  it.each(['submission', 'download'])('aborts the %s and retains only an intent', async phase => {
    const controller = new AbortController()
    let notify!: (signal: AbortSignal) => void
    const started = new Promise<AbortSignal>(resolve => { notify = resolve })
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      if (phase === 'download' && String(input) !== cdn) return Response.json(success(cdn))
      const signal = init!.signal!
      notify(signal)
      return new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(new Error(SECRET)), { once: true }))
    })
    const adapter = createMiniMaxProvider({ ...h.options, fetch: fetcher })
    const pending = adapter.submit(h.request, { ...options, signal: controller.signal })
    const signal = await started
    controller.abort()
    expect(signal.aborted).toBe(true)
    await expect(pending).rejects.toMatchObject({ kind: 'timeout' })
    await expect(adapter.submit(h.request, options)).rejects.toMatchObject({ kind: 'timeout' })
    expect(fetcher).toHaveBeenCalledTimes(phase === 'download' ? 2 : 1)
    expect((await readdir(h.dir, { recursive: true })).filter(file => /probe-|\.bin$|\.tmp$/.test(file))).toEqual([])
  })
})
