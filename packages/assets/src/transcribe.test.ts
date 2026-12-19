import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { VisError } from '@vis/domain'
import { TRANSCRIPT_LIMITS as limits } from '@vis/protocol'
import { extractSpeech, findLocalWhisper, localWhisperReady, normalizeTranscript, parseWhisperCppJson, parseWhisperJson, runLocalWhisper, whisperEnv, type RawSegment } from './transcribe'

vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof import('node:child_process')>()
  return { ...original, spawn: vi.fn(original.spawn) }
})

const ffmpegAvailable = (() => {
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true } catch { return false }
})()
// Fake CLIs are scripts with a shebang; Windows cannot start those without a shell
const posix = process.platform !== 'win32'
const reason = (error: unknown) => error instanceof VisError ? error.details?.reason : undefined

describe('transcript normalization', () => {
  it('offsets, clamps, orders and de-overlaps words into a schema-valid transcript', () => {
    const { transcript: result, truncated } = normalizeTranscript({ engine: 'local', language: 'EN', segments: [
      { startMs: 1500, endMs: 2500, text: ' later\u0007 ', words: [{ startMs: 1600, endMs: 2400, word: ' later' }] },
      { startMs: -100, endMs: 1200, text: 'Hello  world', words: [{ startMs: 500, endMs: 900, word: 'world' }, { startMs: -50, endMs: 600, word: 'Hello' }] },
      { startMs: 1300, endMs: 1400, text: '   ' },
    ] }, 10_000, 2000)
    expect(truncated).toBe(false)
    expect(result).toEqual({ engine: 'local', language: 'en', durationMs: 2000, segments: [
      { startMs: 10_000, endMs: 11_200, text: 'Hello world', words: [{ startMs: 10_000, endMs: 10_600, word: 'Hello' }, { startMs: 10_600, endMs: 10_900, word: 'world' }] },
      { startMs: 11_500, endMs: 12_000, text: 'later', words: [{ startMs: 11_600, endMs: 12_000, word: 'later' }] },
    ] })
  })

  it('drops words without duration or outside the window instead of inventing a span (#44 review P1-5)', () => {
    const { transcript: result, truncated } = normalizeTranscript({ engine: 'local', segments: [{ startMs: -300, endMs: 3000, text: 'before zero real', words: [
      { startMs: -200, endMs: -50, word: 'before' }, { startMs: 500, endMs: 500, word: 'zero' }, { startMs: 700, endMs: 400, word: 'backwards' },
      { startMs: 2200, endMs: 2600, word: 'real' }, { startMs: 2500, endMs: 2550, word: 'inside' }, { startMs: 4100, endMs: 4500, word: 'after' },
    ] }, { startMs: 4200, endMs: 4200, text: 'empty segment' }] }, 1000, 4000)
    expect(truncated).toBe(false)
    expect(result.segments).toEqual([{ startMs: 1000, endMs: 4000, text: 'before zero real', words: [{ startMs: 3200, endMs: 3600, word: 'real' }] }])
  })

  it('drops non-finite timing and unknown language values', () => {
    const { transcript: result } = normalizeTranscript({ engine: 'openai', language: 'Klingon', segments: [{ startMs: NaN, endMs: 1, text: 'x' }, { startMs: 0, endMs: 100, text: 'ok', words: [{ startMs: Infinity, endMs: 1, word: 'bad' }] }] }, 0, 1000)
    expect(result).toEqual({ engine: 'openai', durationMs: 1000, segments: [{ startMs: 0, endMs: 100, text: 'ok' }] })
  })

  it('reports only actual loss at each transcript limit, including text assembled from words', () => {
    const line = { startMs: 0, endMs: 2000, text: 'x' }
    const words = (count: number, size = 1) => Array.from({ length: count }, (_, i) => ({ startMs: i, endMs: i + 1, word: 'w'.repeat(size) }))
    const normalize = (segments: RawSegment[]) => normalizeTranscript({ engine: 'local', segments }, 0, 2000)
    for (const extra of [0, 1]) {
      const text = { ...line, text: 'x'.repeat(limits.segmentChars + extra) }
      const many = { ...line, words: words(limits.wordsPerSegment + extra) }
      const long = { ...line, words: words(1, limits.wordChars + extra) }
      for (const segments of [Array(limits.segments + extra).fill(line), [many], [long], [text]]) {
        expect(normalize(segments).truncated).toBe(extra === 1)
      }
    }
    const fallback = { ...line, text: '', words: words(21, limits.wordChars) }
    const result = normalize([fallback])
    expect(result.truncated).toBe(true)
    expect(result.transcript.segments[0]!.text).toHaveLength(limits.segmentChars)
  })
})

it('keeps the whisper handle through a process error and releases it once on close', async () => {
  const child = new EventEmitter()
  vi.mocked(spawn).mockReturnValueOnce(child as ChildProcess)
  const signal = new AbortController().signal
  const release = vi.spyOn(signal, 'removeEventListener')
  const run = runLocalWhisper({ flavor: 'mlx', path: 'fake' }, 'speech.wav', { signal })
  await vi.waitFor(() => expect(child.listenerCount('close')).toBe(1))
  child.emit('error', Object.assign(new Error('missing'), { code: 'ENOENT' }))
  const beforeClose = release.mock.calls.length
  child.emit('close', -1)
  child.emit('close', -1)
  await expect(run).rejects.toSatisfy(error => reason(error) === 'media.asr_local_missing')
  expect(beforeClose).toBe(0)
  expect(release).toHaveBeenCalledTimes(1)
})

describe('whisper result parsers', () => {
  it('reads openai-whisper JSON (mlx_whisper) with nested words', () => {
    expect(parseWhisperJson({ language: 'english', segments: [{ start: 0.5, end: 1.5, text: ' Hi there', words: [{ word: ' Hi', start: 0.5, end: 0.8 }, { word: ' there', start: 0.9, end: 1.5 }] }] })).toEqual({
      language: 'en', segments: [{ startMs: 500, endMs: 1500, text: ' Hi there', words: [{ startMs: 500, endMs: 800, word: ' Hi' }, { startMs: 900, endMs: 1500, word: ' there' }] }],
    })
  })

  it('assigns top-level verbose_json words to segments by their midpoint', () => {
    const parsed = parseWhisperJson({ language: 'en', segments: [{ start: 0, end: 1, text: 'a b' }, { start: 1, end: 2, text: 'c' }], words: [{ word: 'a', start: 0, end: 0.4 }, { word: 'b', start: 0.5, end: 0.9 }, { word: 'c', start: 1.1, end: 1.9 }] })
    expect(parsed.segments.map(segment => segment.words?.map(word => word.word))).toEqual([['a', 'b'], ['c']])
  })

  it('joins whisper.cpp tokens into words, skipping special tokens, and splits unspaced scripts per token', () => {
    const parsed = parseWhisperCppJson({ result: { language: 'en' }, transcription: [
      { offsets: { from: 0, to: 2000 }, text: ' Hello world', tokens: [
        { text: '[_BEG_]', offsets: { from: 0, to: 0 } }, { text: ' Hel', offsets: { from: 0, to: 300 } }, { text: 'lo', offsets: { from: 300, to: 600 } },
        { text: ' world', offsets: { from: 700, to: 1500 } }, { text: '[_TT_75]', offsets: { from: 1500, to: 1500 } },
      ] },
      { offsets: { from: 2000, to: 3000 }, text: '你好', tokens: [{ text: '你', offsets: { from: 2000, to: 2400 } }, { text: '好', offsets: { from: 2400, to: 3000 } }] },
    ] })
    expect(parsed).toEqual({ language: 'en', segments: [
      { startMs: 0, endMs: 2000, text: ' Hello world', words: [{ startMs: 0, endMs: 600, word: ' Hello' }, { startMs: 700, endMs: 1500, word: ' world' }] },
      { startMs: 2000, endMs: 3000, text: '你好', words: [{ startMs: 2000, endMs: 2400, word: '你' }, { startMs: 2400, endMs: 3000, word: '好' }] },
    ] })
  })

  it('refuses results without segments', () => {
    expect(() => parseWhisperJson({})).toThrow(VisError)
    expect(() => parseWhisperCppJson([])).toThrow(VisError)
  })
})

describe.skipIf(!posix)('local whisper CLI', () => {
  let dir: string
  let temp: string
  const script = (name: string, body: string) => {
    const path = join(dir, name)
    writeFileSync(path, `#!${process.execPath}\n${body}`)
    chmodSync(path, 0o755)
    return path
  }
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'vis-whisper-test-')) })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  afterEach(() => vi.unstubAllEnvs())
  // Temporary directories of a run land in a private TMPDIR, so a leak is visible
  const privateTmp = () => {
    temp = mkdtempSync(join(dir, 'tmp-'))
    vi.stubEnv('TMPDIR', temp)
    return temp
  }

  const mlx = () => script('mlx_whisper', `
const args = process.argv.slice(2), at = name => args[args.indexOf(name) + 1]
const leaked = Object.keys(process.env).filter(name => /KEY|TOKEN/.test(name))
require('fs').writeFileSync(require('path').join(at('--output-dir'), at('--output-name') + '.json'), JSON.stringify({ language: 'en', segments: [
  { start: 0.1, end: 0.9, text: ' leaked ' + leaked.length + ' ' + args.includes('--word-timestamps'), words: [{ word: ' leaked', start: 0.1, end: 0.5 }] },
] }))
`)

  it('finds VIS_WHISPER_PATH first, then whisper-cli, whisper-cpp or mlx_whisper on PATH', () => {
    const bin = join(dir, 'bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'whisper-cpp'), '')
    chmodSync(join(bin, 'whisper-cpp'), 0o755)
    writeFileSync(join(bin, 'mlx_whisper'), '')
    chmodSync(join(bin, 'mlx_whisper'), 0o644)
    expect(findLocalWhisper({ PATH: `relative:${bin}` })).toEqual({ path: join(bin, 'whisper-cpp'), flavor: 'whisper.cpp' })
    expect(findLocalWhisper({ PATH: bin, VIS_WHISPER_PATH: mlx(), VIS_WHISPER_MODEL: 'mlx-community/whisper-small' })).toEqual({ path: join(dir, 'mlx_whisper'), flavor: 'mlx', model: 'mlx-community/whisper-small' })
    // An explicit path that is not an executable file is not silently replaced by PATH
    expect(findLocalWhisper({ PATH: bin, VIS_WHISPER_PATH: 'whisper-cli' })).toBeUndefined()
    expect(findLocalWhisper({ PATH: join(dir, 'none') })).toBeUndefined()
    expect(localWhisperReady({ path: 'x', flavor: 'whisper.cpp' })).toBe(false)
    expect(localWhisperReady({ path: 'x', flavor: 'whisper.cpp', model: join(dir, 'bin', 'whisper-cpp') })).toBe(true)
  })

  it('runs mlx_whisper with word timestamps and without credential variables, then removes its directory', async () => {
    const tmp = privateTmp()
    const raw = await runLocalWhisper({ path: mlx(), flavor: 'mlx' }, join(dir, 'speech.wav'), { signal: new AbortController().signal, env: { PATH: process.env.PATH, OPENAI_API_KEY: 'fake-key', HF_TOKEN: 'x', HOME: dir } })
    expect(raw.segments[0]!.text).toBe(' leaked 0 true')
    expect(readdirSync(tmp)).toEqual([])
  })

  it('runs whisper.cpp with its model and reads the full JSON', async () => {
    const model = join(dir, 'ggml-tiny.bin')
    writeFileSync(model, 'model')
    const cli = script('whisper-cli', `
const args = process.argv.slice(2), at = name => args[args.indexOf(name) + 1]
if (at('-m') !== ${JSON.stringify(model)} || !args.includes('-ojf') || at('-l') !== 'zh') process.exit(2)
require('fs').writeFileSync(at('-of') + '.json', JSON.stringify({ result: { language: 'zh' }, transcription: [{ offsets: { from: 0, to: 800 }, text: '你好', tokens: [{ text: '你好', offsets: { from: 0, to: 800 } }] }] }))
`)
    const raw = await runLocalWhisper({ path: cli, flavor: 'whisper.cpp', model }, join(dir, 'speech.wav'), { language: 'zh', signal: new AbortController().signal })
    expect(raw).toEqual({ language: 'zh', segments: [{ startMs: 0, endMs: 800, text: '你好', words: [{ startMs: 0, endMs: 800, word: '你好' }] }] })
  })

  it('fails cleanly on a missing model, a failing CLI or a missing transcript', async () => {
    const tmp = privateTmp()
    const signal = new AbortController().signal
    await expect(runLocalWhisper({ path: mlx(), flavor: 'whisper.cpp' }, 'x.wav', { signal })).rejects.toSatisfy(error => reason(error) === 'media.asr_model_missing')
    const failing = script('failing-mlx', 'console.error("model download failed"); process.exit(3)')
    await expect(runLocalWhisper({ path: failing, flavor: 'mlx' }, 'x.wav', { signal })).rejects.toSatisfy(error => reason(error) === 'media.asr_failed' && !(error as Error).message.includes('model download failed') && (error as Error).message.includes('code 3'))
    const silent = script('silent-mlx', '')
    await expect(runLocalWhisper({ path: silent, flavor: 'mlx' }, 'x.wav', { signal })).rejects.toSatisfy(error => reason(error) === 'media.asr_failed')
    expect(readdirSync(tmp)).toEqual([])
  })

  it('stops the CLI and every helper it started on abort, leaving no files behind', async () => {
    const tmp = privateTmp()
    const pidFile = join(dir, 'helper.pid')
    const hanging = script('hanging-mlx', `
const helper = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(helper.pid))
setInterval(() => {}, 1000)
`)
    const controller = new AbortController()
    const pending = runLocalWhisper({ path: hanging, flavor: 'mlx' }, 'x.wav', { signal: controller.signal })
    await vi.waitFor(() => readFileSync(pidFile, 'utf8'), { timeout: 5000 })
    controller.abort()
    await expect(pending).rejects.toSatisfy(error => reason(error) === 'media.interrupted')
    const helper = Number(readFileSync(pidFile, 'utf8'))
    await vi.waitFor(() => expect(() => process.kill(helper, 0)).toThrow(), { timeout: 5000 })
    expect(readdirSync(tmp)).toEqual([])
  })

  it('keeps credential-looking variables away from the CLI', () => {
    expect(whisperEnv({ PATH: '/bin', OPENAI_API_KEY: 'a', GITHUB_TOKEN: 'b', VIS_STUDIOD_SOCKET: 'c', HOME: '/h', HF_HOME: '/hf' })).toEqual({ PATH: '/bin', HOME: '/h', HF_HOME: '/hf' })
  })
})

describe.skipIf(!ffmpegAvailable)('speech extraction', () => {
  let dir: string
  let video: string
  let silent: string
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vis-speech-test-'))
    video = join(dir, 'talk.mp4')
    silent = join(dir, 'silent.mp4')
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc=size=64x48:rate=20:duration=3', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3:sample_rate=48000', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2', '-y', video])
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-i', video, '-an', '-c:v', 'copy', '-y', silent])
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('extracts a range of the soundtrack as mono 16 kHz WAV or compact M4A', async () => {
    const signal = new AbortController().signal
    const wav = await extractSpeech(video, dir, { format: 'wav', range: { startMs: 1000, endMs: 2000 }, durationMs: 1000, signal })
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=channels,sample_rate:format=duration', '-of', 'json', wav.path], { encoding: 'utf8' }))
    expect(probe.streams[0]).toMatchObject({ channels: 1, sample_rate: '16000' })
    expect(Math.abs(Number(probe.format.duration) - 1)).toBeLessThan(0.05)
    const m4a = await extractSpeech(video, dir, { format: 'm4a', durationMs: 3000, signal })
    // 32 kbit/s: three seconds stay far under the 24 MB upload guard
    expect(m4a.bytes).toBeLessThan(40_000)
  })

  it('refuses a source without sound and stops on abort', async () => {
    await expect(extractSpeech(silent, dir, { format: 'wav', durationMs: 3000, signal: new AbortController().signal })).rejects.toSatisfy(error => reason(error) === 'media.no_audio')
    await expect(extractSpeech(video, dir, { format: 'wav', durationMs: 3000, signal: AbortSignal.abort() })).rejects.toSatisfy(error => reason(error) === 'media.interrupted')
  })
})
