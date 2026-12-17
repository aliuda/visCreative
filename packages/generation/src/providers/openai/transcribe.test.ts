import { describe, expect, it, vi } from 'vitest'
import { VisError } from '@vis/domain'
import { transcribeOpenAI } from './transcribe'

// Never calls OpenAI: every request goes to a mocked fetch.
const KEY = 'fake-transcribe-secret-0001'
const verbose = { language: 'english', duration: 2, text: 'Hello world', segments: [{ id: 0, start: 0, end: 2, text: ' Hello world' }], words: [{ word: 'Hello', start: 0.1, end: 0.6 }, { word: 'world', start: 0.7, end: 1.4 }] }
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const run = (fetch: typeof globalThis.fetch, extra: Partial<Parameters<typeof transcribeOpenAI>[0]> = {}) => transcribeOpenAI({
  baseUrl: 'https://gateway.example.com/v1/', apiKey: ` ${KEY} `, audio: new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/mp4' }), filename: 'speech.m4a',
  fetch, signal: new AbortController().signal, ...extra,
})
const reason = (error: unknown) => error instanceof VisError ? error.details?.reason : undefined
const leaks = (error: unknown) => JSON.stringify({ message: (error as Error).message, details: (error as VisError).details, stack: (error as Error).stack }).includes(KEY)

describe('OpenAI audio transcription', () => {
  it('posts whisper-1 verbose_json with word and segment timestamps to the configured base URL', async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => json(verbose))
    const result = await run(fetch as typeof globalThis.fetch, { language: 'en' })
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe('https://gateway.example.com/v1/audio/transcriptions')
    expect(init!.method).toBe('POST')
    expect(init!.headers).toEqual({ Authorization: `Bearer ${KEY}` })
    const form = init!.body as FormData
    expect(form.get('model')).toBe('whisper-1')
    expect(form.get('response_format')).toBe('verbose_json')
    expect(form.getAll('timestamp_granularities[]')).toEqual(['word', 'segment'])
    expect(form.get('language')).toBe('en')
    expect((form.get('file') as File).name).toBe('speech.m4a')
    expect(result).toEqual({ language: 'en', segments: [{ startMs: 0, endMs: 2000, text: ' Hello world', words: [{ startMs: 100, endMs: 600, word: 'Hello' }, { startMs: 700, endMs: 1400, word: 'world' }] }] })
  })

  it.each([
    [401, 'media.asr_auth_failed'], [403, 'media.asr_auth_failed'], [413, 'media.asr_too_large'], [429, 'media.asr_rate_limited'], [500, 'media.asr_failed'],
  ])('maps HTTP %i to %s without echoing the key or the upstream body', async (status, expected) => {
    const fetch = vi.fn(async () => json({ error: { message: `Incorrect API key provided: ${KEY}` } }, status))
    const error = await run(fetch as typeof globalThis.fetch).catch(failure => failure)
    expect(reason(error)).toBe(expected)
    expect(leaks(error)).toBe(false)
  })

  it('reports network failures and unreadable bodies without detail', async () => {
    const offline = vi.fn(async () => { throw new Error(`connect failed with Authorization: Bearer ${KEY}`) })
    const error = await run(offline as typeof globalThis.fetch).catch(failure => failure)
    expect(reason(error)).toBe('media.asr_failed')
    expect(leaks(error)).toBe(false)
    const garbled = vi.fn(async () => new Response('<html>', { status: 200 }))
    await expect(run(garbled as typeof globalThis.fetch)).rejects.toSatisfy(failure => reason(failure) === 'media.asr_failed')
  })

  it('stops mid-flight when aborted and refuses a key or URL it cannot use', async () => {
    const controller = new AbortController()
    const hanging = vi.fn((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason))
    }))
    const pending = run(hanging as typeof globalThis.fetch, { signal: controller.signal })
    controller.abort(new Error('stopped'))
    await expect(pending).rejects.toThrow('stopped')
    const never = vi.fn()
    await expect(run(never as typeof globalThis.fetch, { apiKey: 'a\nb' })).rejects.toSatisfy(failure => reason(failure) === 'media.asr_auth_failed')
    await expect(run(never as typeof globalThis.fetch, { baseUrl: 'ftp://example.com' })).rejects.toSatisfy(failure => reason(failure) === 'media.asr_openai_unavailable')
    expect(never).not.toHaveBeenCalled()
  })
})
