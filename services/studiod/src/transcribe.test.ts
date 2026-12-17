import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createFfmpegMedia } from '@vis/assets'
import { VisError } from '@vis/domain'
import { builtinProviderTypes, createMockProvider } from '@vis/generation'
import { ProviderConfigSchema } from '@vis/protocol'
import { createProviderManager } from './providers'
import { createMemorySecretStore } from './secret-store'
import { createTranscriber, type OpenAIAudio } from './transcribe'

// Never calls OpenAI or a real whisper: the cloud track gets a mocked fetch, the local track a fake CLI script.
const KEY = 'fake-transcriber-secret-0002'
const ffmpegAvailable = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true } catch { return false } })()
const reason = (error: unknown) => error instanceof VisError ? error.details?.reason : undefined
const verbose = { language: 'en', segments: [{ start: 0, end: 1, text: ' Hi there' }], words: [{ word: 'Hi', start: 0.1, end: 0.4 }, { word: 'there', start: 0.5, end: 0.9 }] }

describe('engine choice (CE1)', () => {
  const transcriber = (openai?: OpenAIAudio, local?: { flavor: 'mlx' | 'whisper.cpp'; model?: string }) => createTranscriber({
    openai: async () => openai,
    local: () => local ? { path: '/opt/whisper/bin/whisper', ...local } : undefined,
  })
  const source = { path: '/nowhere.mp4', durationMs: 4000 }
  const service: OpenAIAudio = { providerId: 'openai', baseUrl: 'https://api.openai.com/v1', getKey: async () => KEY }

  it('reports available engines without keys or paths', async () => {
    expect(await transcriber().engines()).toEqual({ openai: false, local: false })
    expect(await transcriber(service, { flavor: 'mlx' }).engines()).toEqual({ openai: true, local: true })
    // whisper.cpp without a model cannot run
    expect(await transcriber(undefined, { flavor: 'whisper.cpp' }).engines()).toEqual({ openai: false, local: false })
    const broken = createTranscriber({ openai: async () => { throw new Error(`store locked ${KEY}`) }, local: () => undefined })
    expect(await broken.engines()).toEqual({ openai: false, local: false })
  })

  it.each([
    ['auto', undefined, undefined, 'media.asr_unavailable'],
    ['openai', undefined, { flavor: 'mlx' as const }, 'media.asr_openai_unavailable'],
    ['local', service, undefined, 'media.asr_local_missing'],
    ['local', service, { flavor: 'whisper.cpp' as const }, 'media.asr_model_missing'],
    ['auto', undefined, { flavor: 'whisper.cpp' as const }, 'media.asr_unavailable'],
  ] as const)('engine %s refuses with a setup hint before any work', async (engine, openai, local, expected) => {
    const error = await transcriber(openai, local).transcribe(source, { nodeId: 'n', slotId: 's', engine }).catch(failure => failure)
    expect(reason(error)).toBe(expected)
    expect(error.code).toBe('unavailable')
  })

  it('refuses a range outside the source', async () => {
    await expect(transcriber(service).transcribe(source, { nodeId: 'n', slotId: 's', range: { startMs: 4000, endMs: 5000 } })).rejects.toSatisfy(error => reason(error) === 'media.time_out_of_bounds')
  })
})

describe('the configured OpenAI service', () => {
  let dataDir: string
  beforeAll(() => { dataDir = mkdtempSync(join(tmpdir(), 'vis-asr-providers-')) })
  afterAll(() => rmSync(dataDir, { recursive: true, force: true }))

  it('is the first OpenAI service with a stored key, with its base URL and proxy route', async () => {
    const secrets = createMemorySecretStore()
    const fetchFor = vi.fn(() => globalThis.fetch)
    const manager = createProviderManager({
      dataDir, providerTypes: builtinProviderTypes, builtins: [createMockProvider()], defaults: { image: { provider: 'mock' } }, secrets, media: createFfmpegMedia(),
      outbound: { fetchFor }, onChange: vi.fn(),
    })
    expect(await manager.openaiAudio()).toBeUndefined()
    const openai = (id: string, baseUrl: string) => ({ id, type: 'openai', label: id, baseUrl, imageModels: [{ id: 'gpt-image-2', label: 'GPT Image 2' }], videoModels: [], audioModels: [] })
    await manager.update(ProviderConfigSchema.parse({ providers: [openai('first', 'https://gateway.example.com/v1'), openai('second', 'https://api.openai.com/v1')], defaults: {} }))
    expect(await manager.openaiAudio()).toBeUndefined()
    await secrets.set('second', KEY)
    const audio = await manager.openaiAudio()
    expect(audio).toMatchObject({ providerId: 'second', baseUrl: 'https://api.openai.com/v1' })
    expect(await audio!.getKey()).toBe(KEY)
    expect(fetchFor).toHaveBeenCalledWith({ kind: 'provider', providerId: 'second' })
  })
})

describe.skipIf(!ffmpegAvailable)('transcription runs', () => {
  let dir: string
  let talk: string
  let temp: string
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vis-asr-run-'))
    talk = join(dir, 'talk.mp4')
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc=size=64x48:rate=20:duration=4', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-y', talk])
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  // Each run's temporary files land in a private TMPDIR, so a leak is visible
  const privateTmp = () => {
    temp = mkdtempSync(join(dir, 'tmp-'))
    vi.stubEnv('TMPDIR', temp)
    return temp
  }
  afterEach(() => vi.unstubAllEnvs())

  it('uploads compact audio to OpenAI and returns words in source time of the range', async () => {
    const tmp = privateTmp()
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const file = (init!.body as FormData).get('file') as File
      expect(file.size).toBeGreaterThan(0)
      expect(file.size).toBeLessThan(20_000)
      return new Response(JSON.stringify(verbose), { status: 200 })
    })
    const transcriber = createTranscriber({ openai: async () => ({ providerId: 'openai', baseUrl: 'https://api.openai.com/v1', getKey: async () => KEY, fetch: fetch as typeof globalThis.fetch }), local: () => undefined })
    const result = await transcriber.transcribe({ path: talk, durationMs: 4000 }, { nodeId: 'n', slotId: 's', engine: 'auto', range: { startMs: 1000, endMs: 3000 } })
    expect(result).toEqual({ engine: 'openai', language: 'en', durationMs: 2000, segments: [{ startMs: 1000, endMs: 2000, text: 'Hi there', words: [{ startMs: 1100, endMs: 1400, word: 'Hi' }, { startMs: 1500, endMs: 1900, word: 'there' }] }] })
    expect(readdirSync(tmp)).toEqual([])
  })

  it.each([401, 429, 500])('cleans up after HTTP %i and never echoes the key', async status => {
    const tmp = privateTmp()
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: `bad key ${KEY}` } }), { status }))
    const transcriber = createTranscriber({ openai: async () => ({ providerId: 'openai', baseUrl: 'https://api.openai.com/v1', getKey: async () => KEY, fetch: fetch as typeof globalThis.fetch }), local: () => undefined })
    const error = await transcriber.transcribe({ path: talk, durationMs: 4000 }, { nodeId: 'n', slotId: 's', engine: 'openai' }).catch(failure => failure)
    expect(reason(error)).toMatch(/^media\.asr_/)
    expect(JSON.stringify({ message: error.message, details: error.details })).not.toContain(KEY)
    expect(readdirSync(tmp)).toEqual([])
  })

  it('stops an upload when the connection closes, removing its audio', async () => {
    const tmp = privateTmp()
    const closed = new AbortController()
    let started!: () => void
    const uploading = new Promise<void>(resolve => { started = resolve })
    const fetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      started()
      init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason))
    }))
    const transcriber = createTranscriber({ openai: async () => ({ providerId: 'openai', baseUrl: 'https://api.openai.com/v1', getKey: async () => KEY, fetch: fetch as typeof globalThis.fetch }), local: () => undefined })
    const pending = transcriber.transcribe({ path: talk, durationMs: 4000 }, { nodeId: 'n', slotId: 's' }, closed.signal)
    await uploading
    closed.abort()
    await expect(pending).rejects.toSatisfy(error => reason(error) === 'media.interrupted')
    expect(readdirSync(tmp)).toEqual([])
    // The queue moves on after a failure
    fetch.mockImplementationOnce(async () => new Response(JSON.stringify(verbose), { status: 200 }))
    await expect(transcriber.transcribe({ path: talk, durationMs: 4000 }, { nodeId: 'n', slotId: 's' })).resolves.toMatchObject({ engine: 'openai' })
  })

  it.skipIf(process.platform === 'win32')('prefers the local CLI in auto and times out cleanly', async () => {
    const tmp = privateTmp()
    const cli = join(dir, 'mlx_whisper')
    writeFileSync(cli, `#!${process.execPath}
const args = process.argv.slice(2), at = name => args[args.indexOf(name) + 1]
if (process.env.SLOW) setInterval(() => {}, 1000)
else require('fs').writeFileSync(require('path').join(at('--output-dir'), 'transcript.json'), JSON.stringify({ language: 'en', segments: [{ start: 0, end: 1, text: ' local', words: [{ word: ' local', start: 0.2, end: 0.6 }] }] }))
`)
    chmodSync(cli, 0o755)
    const openai = vi.fn(async () => ({ providerId: 'openai', baseUrl: 'https://api.openai.com/v1', getKey: async () => KEY }))
    const local = createTranscriber({ openai, env: { PATH: process.env.PATH, VIS_WHISPER_PATH: cli } })
    expect(await local.transcribe({ path: talk, durationMs: 4000 }, { nodeId: 'n', slotId: 's' })).toEqual({ engine: 'local', language: 'en', durationMs: 4000, segments: [{ startMs: 0, endMs: 1000, text: 'local', words: [{ startMs: 200, endMs: 600, word: 'local' }] }] })
    expect(openai).not.toHaveBeenCalled()
    const slow = createTranscriber({ openai, timeoutMs: 1500, env: { PATH: process.env.PATH, VIS_WHISPER_PATH: cli, SLOW: '1' } })
    await expect(slow.transcribe({ path: talk, durationMs: 4000 }, { nodeId: 'n', slotId: 's', engine: 'local' })).rejects.toSatisfy(error => reason(error) === 'media.timeout')
    expect(readdirSync(tmp)).toEqual([])
  })
})
