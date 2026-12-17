import { openAsBlob } from 'node:fs'
import { rm } from 'node:fs/promises'
import { abortError, ASR_MAX_UPLOAD_BYTES, extractSpeech, findLocalWhisper, localWhisperReady, makeTempDir, normalizeTranscript, runLocalWhisper, type LocalWhisper, type RawSegment } from '@vis/assets'
import { VisError } from '@vis/domain'
import { transcribeOpenAI } from '@vis/generation'
import { MEDIA_TASK_TIMEOUT_MS, type MethodParams, type MethodResult, type TranscribeEngine } from '@vis/protocol'

/**
 * #44 Part B: dual-track speech transcription. The cloud track reuses the author's configured OpenAI service (key in
 * the system credential store, its base URL and proxy route); the local track runs a whisper CLI the author installed.
 * Nothing is bundled and nothing is written to the project: the transcript goes back to the caller only.
 */

export type OpenAIAudio = { providerId: string; baseUrl: string; getKey(): Promise<string | undefined>; fetch?: typeof fetch }
export type TranscriberDeps = {
  /** The first OpenAI service with a stored key (ProviderManager.openaiAudio) */
  openai(): Promise<OpenAIAudio | undefined>
  /** Defaults to VIS_WHISPER_PATH, then whisper-cli, whisper-cpp or mlx_whisper on PATH */
  local?(): LocalWhisper | undefined
  ffmpegPath?: string | undefined
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
}
type Source = { path: string; durationMs?: number }

const unavailable = (reason: string, message: string) => VisError.of('unavailable', reason, {}, message)

export function createTranscriber(deps: TranscriberDeps) {
  const env = deps.env ?? process.env
  const local = () => deps.local ? deps.local() : findLocalWhisper(env)
  const openai = async () => { try { return await deps.openai() } catch { return undefined } }
  // One transcription at a time: a local model can take every core, and a second upload gains nothing.
  let queue: Promise<unknown> = Promise.resolve()

  async function choose(engine: 'auto' | TranscribeEngine): Promise<{ engine: 'openai'; service: OpenAIAudio } | { engine: 'local'; whisper: LocalWhisper }> {
    if (engine !== 'openai') {
      const whisper = local()
      if (whisper && localWhisperReady(whisper)) return { engine: 'local', whisper }
      if (engine === 'local') {
        throw whisper
          ? unavailable('media.asr_model_missing', 'Set VIS_WHISPER_MODEL to the ggml model file whisper.cpp should use')
          : unavailable('media.asr_local_missing', 'Install whisper.cpp (whisper-cli) or mlx_whisper, or set VIS_WHISPER_PATH')
      }
    }
    // Auto prefers the local CLI: it is free and the audio never leaves this computer.
    const service = await openai()
    if (service) return { engine: 'openai', service }
    if (engine === 'openai') throw unavailable('media.asr_openai_unavailable', 'Add an OpenAI service with an API key in Settings first')
    throw unavailable('media.asr_unavailable', 'No transcription engine: add an OpenAI service with an API key, or install whisper.cpp or mlx_whisper')
  }

  async function run(source: Source, p: MethodParams<'media.transcribe'>, outer?: AbortSignal): Promise<MethodResult<'media.transcribe'>> {
    let range = p.range
    if (range && source.durationMs !== undefined) {
      if (range.startMs >= source.durationMs || range.endMs > source.durationMs + 50) throw VisError.of('invalid_params', 'media.time_out_of_bounds', {}, 'The time range must be within the source duration')
      range = { startMs: range.startMs, endMs: Math.min(range.endMs, source.durationMs) }
    }
    const chosen = await choose(p.engine ?? 'auto')
    const signal = AbortSignal.any([AbortSignal.timeout(deps.timeoutMs ?? MEDIA_TASK_TIMEOUT_MS), ...(outer ? [outer] : [])])
    const dir = await makeTempDir('vis-transcribe-')
    try {
      const expected = range ? range.endMs - range.startMs : source.durationMs
      const speech = await extractSpeech(source.path, dir, { format: chosen.engine === 'local' ? 'wav' : 'm4a', range, durationMs: expected ?? 0, ffmpegPath: deps.ffmpegPath, signal })
      let raw: { language?: string; segments: RawSegment[] }
      if (chosen.engine === 'local') raw = await runLocalWhisper(chosen.whisper, speech.path, { language: p.language, signal, env })
      else {
        if (speech.bytes > ASR_MAX_UPLOAD_BYTES) throw VisError.of('invalid_params', 'media.asr_too_large', {}, 'The audio is too long to transcribe in one request; transcribe a shorter clip')
        let key: string | undefined
        try { key = await chosen.service.getKey() } catch { throw unavailable('media.asr_openai_unavailable', 'Cannot read the OpenAI API key') }
        if (!key?.trim()) throw unavailable('media.asr_openai_unavailable', 'Add an OpenAI service with an API key in Settings first')
        raw = await transcribeOpenAI({
          baseUrl: chosen.service.baseUrl, apiKey: key, audio: await openAsBlob(speech.path, { type: 'audio/mp4' }), filename: 'speech.m4a',
          language: p.language, signal, ...(chosen.service.fetch ? { fetch: chosen.service.fetch } : {}),
        })
      }
      signal.throwIfAborted()
      const durationMs = expected ?? Math.max(0, ...raw.segments.flatMap(segment => [segment.endMs, ...(segment.words ?? []).map(word => word.endMs)]).filter(Number.isFinite))
      return normalizeTranscript({ engine: chosen.engine, language: raw.language, segments: raw.segments }, range?.startMs ?? 0, durationMs)
    } catch (error) {
      if (signal.aborted) throw abortError(signal)
      if (error instanceof VisError) throw error
      // Unexpected failures carry no detail: an upstream message or a stack could hold request data
      throw unavailable('media.asr_failed', 'Transcription failed')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  return {
    async engines(): Promise<MethodResult<'media.transcribeEngines'>> {
      const whisper = local()
      return { openai: !!(await openai()), local: !!whisper && localWhisperReady(whisper) }
    },
    transcribe(source: Source, p: MethodParams<'media.transcribe'>, signal?: AbortSignal): Promise<MethodResult<'media.transcribe'>> {
      const next = queue.then(() => run(source, p, signal))
      queue = next.catch(() => {})
      return next
    },
  }
}

export type Transcriber = ReturnType<typeof createTranscriber>
