import { spawn } from 'node:child_process'
import { killMediaProcess } from './tool-spawner'
import { accessSync, constants, statSync } from 'node:fs'
import { readFile, rm, stat } from 'node:fs/promises'
import { basename, delimiter, isAbsolute, join } from 'node:path'
import { VisError } from '@vis/domain'
import { Transcript, TRANSCRIPT_LIMITS, type TranscribeEngine, type TranscriptSegment, type TranscriptWord } from '@vis/protocol'
import { abortError, mediaError, runMedia } from './media'
import { makeTempDir } from './temp-dir'

/**
 * #44 Part B: speech transcription helpers shared by the cloud and local engines. Nothing here bundles a model or a
 * binary: the local engine is a whisper CLI the author installed themselves, found through VIS_WHISPER_PATH or PATH.
 */

/** OpenAI's upload limit is 25 MB; staying under 24 MB leaves room for the multipart envelope. */
export const ASR_MAX_UPLOAD_BYTES = 24 * 1024 * 1024
const MAX_TRANSCRIPT_FILE_BYTES = 64 * 1024 * 1024

/** One recognized span before normalization; times are milliseconds from the start of the extracted audio. */
export type RawWord = { startMs: number; endMs: number; word: string }
export type RawSegment = { startMs: number; endMs: number; text: string; words?: RawWord[] }

const clean = (text: string) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim()
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

/**
 * A schema-valid transcript in source milliseconds: offset by where the extracted audio started, clamped to the audio,
 * sorted, empty text dropped, and words made ascending and non-overlapping so a cut between two words never removes
 * part of either. Report losses to protocol limits separately from the strict UI transcript.
 */
export function normalizeTranscript(input: { engine: TranscribeEngine; language?: string | undefined; segments: readonly RawSegment[] }, offsetMs: number, durationMs: number) {
  const end = offsetMs + Math.max(0, Math.round(durationMs))
  const clamp = (ms: number) => Math.min(end, Math.max(offsetMs, Math.round(offsetMs + ms)))
  const segments: TranscriptSegment[] = []
  let truncated = false
  let lastWordEnd = offsetMs
  const sorted = input.segments.filter(segment => finite(segment.startMs) && finite(segment.endMs)).sort((a, b) => a.startMs - b.startMs)
  for (const segment of sorted) {
    const text = clean(segment.text)
    const words: TranscriptWord[] = []
    for (const word of [...(segment.words ?? [])].filter(word => finite(word.startMs) && finite(word.endMs)).sort((a, b) => a.startMs - b.startMs)) {
      const value = clean(word.word)
      // A word with no duration, wholly outside the window, or inside the previous word has no media of its own:
      // it is dropped rather than given an invented span (#44 review P1-5)
      if (!value || !(word.endMs > word.startMs)) continue
      const startMs = Math.max(clamp(word.startMs), lastWordEnd)
      const endMs = clamp(word.endMs)
      if (endMs <= startMs) continue
      if (words.length >= TRANSCRIPT_LIMITS.wordsPerSegment) {
        truncated = true
        break
      }
      if (value.length > TRANSCRIPT_LIMITS.wordChars) truncated = true
      words.push({ startMs, endMs, word: value.slice(0, TRANSCRIPT_LIMITS.wordChars) })
      lastWordEnd = endMs
    }
    if (!text && !words.length) continue
    const startMs = Math.min(clamp(segment.startMs), words[0]?.startMs ?? Infinity)
    const endMs = Math.max(clamp(segment.endMs), words.at(-1)?.endMs ?? 0)
    // Text without words needs a span of its own inside the window
    if (endMs <= startMs) continue
    if (segments.length >= TRANSCRIPT_LIMITS.segments) {
      truncated = true
      break
    }
    const line = text || words.map(word => word.word).join(' ')
    if (line.length > TRANSCRIPT_LIMITS.segmentChars) truncated = true
    segments.push({ startMs, endMs, text: line.slice(0, TRANSCRIPT_LIMITS.segmentChars), ...(words.length ? { words } : {}) })
  }
  const language = typeof input.language === 'string' && /^[a-z]{2,3}$/.test(input.language.trim().toLowerCase()) ? input.language.trim().toLowerCase() : undefined
  const transcript = Transcript.parse({ engine: input.engine, ...(language ? { language } : {}), durationMs: end - offsetMs, segments })
  return { transcript, truncated }
}

const ISO_LANGUAGE: Record<string, string> = { english: 'en', chinese: 'zh', japanese: 'ja', korean: 'ko', french: 'fr', german: 'de', spanish: 'es', italian: 'it', portuguese: 'pt', russian: 'ru' }
/** Whisper reports either a code or an English language name */
export const languageCode = (value: unknown) => typeof value === 'string' ? ISO_LANGUAGE[value.trim().toLowerCase()] ?? value.trim().toLowerCase() : undefined

const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const seconds = (value: unknown) => finite(value) ? value * 1000 : NaN

/**
 * openai-whisper JSON as mlx_whisper writes it: seconds, with words nested in each segment. OpenAI's verbose_json uses
 * the same segment fields and lists words at the top level instead; those are assigned to segments by their midpoint.
 */
export function parseWhisperJson(value: unknown): { language?: string; segments: RawSegment[] } {
  if (!object(value) || !Array.isArray(value.segments)) throw mediaError('unavailable', 'media.asr_failed', 'The transcription result has no segments')
  const word = (item: unknown): RawWord[] => object(item) && typeof item.word === 'string' ? [{ startMs: seconds(item.start), endMs: seconds(item.end), word: item.word }] : []
  const segments: RawSegment[] = value.segments.flatMap(item => object(item) && typeof item.text === 'string'
    ? [{ startMs: seconds(item.start), endMs: seconds(item.end), text: item.text, ...(Array.isArray(item.words) ? { words: item.words.flatMap(word) } : {}) }]
    : [])
  if (Array.isArray(value.words) && segments.every(segment => !segment.words?.length)) {
    const loose = value.words.flatMap(word)
    for (const item of loose) {
      const middle = (item.startMs + item.endMs) / 2
      const owner = segments.find(segment => middle >= segment.startMs && middle < segment.endMs) ??
        segments.reduce<RawSegment | undefined>((best, segment) => !best || Math.abs(segment.startMs - middle) < Math.abs(best.startMs - middle) ? segment : best, undefined)
      if (owner) (owner.words ??= []).push(item)
    }
  }
  const language = languageCode(value.language)
  return { ...(language ? { language } : {}), segments }
}

// Scripts without spaces between words: each token that holds one of these characters is a word of its own.
const UNSPACED = /[぀-ヿ㐀-鿿豈-﫿가-힯]/

/**
 * whisper.cpp `--output-json-full`: offsets in milliseconds, with tokens instead of words. Special tokens
 * (`[_BEG_]`, `[_TT_150]`) are skipped; a token starting with a space starts a new word.
 */
export function parseWhisperCppJson(value: unknown): { language?: string; segments: RawSegment[] } {
  if (!object(value) || !Array.isArray(value.transcription)) throw mediaError('unavailable', 'media.asr_failed', 'The transcription result has no segments')
  const segments: RawSegment[] = []
  for (const item of value.transcription) {
    if (!object(item) || typeof item.text !== 'string' || !object(item.offsets)) continue
    const words: RawWord[] = []
    for (const token of Array.isArray(item.tokens) ? item.tokens : []) {
      if (!object(token) || typeof token.text !== 'string' || !object(token.offsets) || /^\s*\[_?[A-Z_0-9]*_?\]\s*$/.test(token.text)) continue
      const from = Number(token.offsets.from), to = Number(token.offsets.to)
      const previous = words.at(-1)
      if (previous && !/^\s/.test(token.text) && !UNSPACED.test(token.text) && !UNSPACED.test(previous.word)) {
        previous.word += token.text
        previous.endMs = to
      } else words.push({ startMs: from, endMs: to, word: token.text })
    }
    segments.push({ startMs: Number(item.offsets.from), endMs: Number(item.offsets.to), text: item.text, ...(words.length ? { words } : {}) })
  }
  const result = object(value.result) ? value.result : undefined
  const language = languageCode(result?.language)
  return { ...(language ? { language } : {}), segments }
}

export type LocalWhisper = { path: string; flavor: 'whisper.cpp' | 'mlx'; model?: string }
const WHISPER_NAMES = ['whisper-cli', 'whisper-cpp', 'mlx_whisper']

function executable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    if (process.platform !== 'win32') accessSync(path, constants.X_OK)
    return true
  } catch { return false }
}

const flavorOf = (path: string): LocalWhisper['flavor'] => /mlx/i.test(basename(path)) ? 'mlx' : 'whisper.cpp'

/**
 * The author's own whisper CLI: VIS_WHISPER_PATH (an absolute path) wins, then whisper-cli, whisper-cpp or mlx_whisper
 * on PATH. The flavor follows the file name (`mlx` means mlx_whisper, anything else whisper.cpp). whisper.cpp needs
 * a ggml model file in VIS_WHISPER_MODEL; mlx_whisper takes an optional model name there.
 */
export function findLocalWhisper(env: NodeJS.ProcessEnv = process.env): LocalWhisper | undefined {
  const model = env.VIS_WHISPER_MODEL?.trim() || undefined
  const explicit = env.VIS_WHISPER_PATH?.trim()
  let path: string | undefined
  if (explicit) path = isAbsolute(explicit) && executable(explicit) ? explicit : undefined
  else {
    const suffixes = process.platform === 'win32' ? ['.exe', ''] : ['']
    outer: for (const dir of (env.PATH ?? env.Path ?? '').split(delimiter).filter(dir => dir && isAbsolute(dir))) {
      for (const name of WHISPER_NAMES) for (const suffix of suffixes) {
        if (executable(join(dir, name + suffix))) { path = join(dir, name + suffix); break outer }
      }
    }
  }
  if (!path) return undefined
  return { path, flavor: flavorOf(path), ...(model ? { model } : {}) }
}

/** A whisper.cpp model must be an existing file; mlx_whisper resolves names itself. */
export function localWhisperReady(whisper: LocalWhisper): boolean {
  if (whisper.flavor === 'mlx') return true
  if (!whisper.model || !isAbsolute(whisper.model)) return false
  try { return statSync(whisper.model).isFile() } catch { return false }
}

// The CLI is the author's program but needs none of studiod's credentials; variables that look like one stay behind.
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|SESSION/i
export function whisperEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !SECRET_NAME.test(name) && !name.startsWith('VIS_STUDIOD')))
}

export type ExtractedSpeech = { path: string; bytes: number; durationMs: number }

/**
 * The first soundtrack of `range` (or the whole source) as compact mono 16 kHz audio: WAV for whisper.cpp, AAC at
 * 32 kbit/s in M4A (about 14 MB an hour) for upload. A source without sound fails with media.no_audio.
 */
export async function extractSpeech(source: string, dir: string, opts: { format: 'wav' | 'm4a'; range?: { startMs: number; endMs: number } | undefined; durationMs: number; ffmpegPath?: string | undefined; signal: AbortSignal }): Promise<ExtractedSpeech> {
  const file = join(dir, `speech.${opts.format}`)
  const range = opts.range ? ['-ss', (opts.range.startMs / 1000).toFixed(3), '-t', ((opts.range.endMs - opts.range.startMs) / 1000).toFixed(3)] : []
  const codec = opts.format === 'wav' ? ['-c:a', 'pcm_s16le'] : ['-c:a', 'aac', '-b:a', '32k']
  try {
    await runMedia(opts.ffmpegPath ?? 'ffmpeg', ['-v', 'error', '-nostdin', ...range, '-i', source, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000', ...codec, '-y', file], { signal: opts.signal })
  } catch (error) {
    if (opts.signal.aborted) throw abortError(opts.signal)
    if (error instanceof VisError && /matches no streams|does not contain any stream/i.test(error.message)) throw mediaError('invalid_params', 'media.no_audio', 'The source has no audio stream')
    throw error
  }
  const { size } = await stat(file)
  return { path: file, bytes: size, durationMs: opts.durationMs }
}

/**
 * Run the author's whisper CLI on extracted speech in its own temporary directory: no shell, stdin closed, no
 * credential variables, its own process group on POSIX so an abort or timeout also stops helpers it started (mlx_whisper
 * runs ffmpeg). The directory is removed once the process has exited.
 */
export async function runLocalWhisper(whisper: LocalWhisper, wav: string, opts: { language?: string | undefined; signal: AbortSignal; env?: NodeJS.ProcessEnv }): Promise<{ language?: string; segments: RawSegment[] }> {
  if (!localWhisperReady(whisper)) throw mediaError('unavailable', 'media.asr_model_missing', 'Set VIS_WHISPER_MODEL to the ggml model file whisper.cpp should use')
  const dir = await makeTempDir('vis-whisper-')
  try {
    const output = join(dir, 'transcript')
    const args = whisper.flavor === 'mlx'
      ? [wav, '--output-dir', dir, '--output-name', 'transcript', '--output-format', 'json', '--word-timestamps', 'True', '--verbose', 'False',
        ...(whisper.model ? ['--model', whisper.model] : []), ...(opts.language ? ['--language', opts.language] : [])]
      : ['-m', whisper.model!, '-f', wav, '-l', opts.language ?? 'auto', '-oj', '-ojf', '-of', output, '-np']
    await runWhisperProcess(whisper.path, args, dir, opts.signal, whisperEnv(opts.env ?? process.env))
    let text: string
    try {
      const file = `${output}.json`
      if ((await stat(file)).size > MAX_TRANSCRIPT_FILE_BYTES) throw new Error('too large')
      text = await readFile(file, 'utf8')
    } catch { throw mediaError('unavailable', 'media.asr_failed', 'The local whisper CLI wrote no transcript') }
    let json: unknown
    try { json = JSON.parse(text) } catch { throw mediaError('unavailable', 'media.asr_failed', 'The local whisper CLI wrote an unreadable transcript') }
    return whisper.flavor === 'mlx' ? parseWhisperJson(json) : parseWhisperCppJson(json)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function runWhisperProcess(executable: string, args: string[], cwd: string, signal: AbortSignal, env: NodeJS.ProcessEnv): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError(signal))
  return new Promise((resolve, reject) => {
    const group = process.platform !== 'win32'
    const child = spawn(executable, args, { cwd, env, shell: false, windowsHide: true, detached: group, stdio: ['ignore', 'ignore', 'pipe'] })
    const stop = () => {
      try { if (group && child.pid) process.kill(-child.pid, 'SIGKILL'); else killMediaProcess(child) } catch { killMediaProcess(child) }
    }
    signal.addEventListener('abort', stop, { once: true })
    // Drained so a chatty CLI never blocks on a full pipe; its text is not kept
    child.stderr?.resume()
    // An error can precede closure of the child's handles. Only close releases the temporary directory.
    let failure: NodeJS.ErrnoException | undefined
    child.once('error', error => { failure = error })
    child.once('close', code => {
      signal.removeEventListener('abort', stop)
      if (signal.aborted) reject(abortError(signal))
      else if (failure) reject(mediaError('unavailable', failure.code === 'ENOENT' ? 'media.asr_local_missing' : 'media.asr_failed', 'Cannot start the local whisper CLI'))
      // The CLI's own output stays out of the RPC error: it can echo paths and settings from the author's machine
      else if (code !== 0) reject(mediaError('unavailable', 'media.asr_failed', `The local whisper CLI exited with code ${code}`))
      else resolve()
    })
  })
}
