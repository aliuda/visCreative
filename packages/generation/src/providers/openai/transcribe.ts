import { parseWhisperJson, type RawSegment } from '@vis/assets'
import { VisError } from '@vis/domain'
import { ProviderBaseUrl } from '@vis/protocol'
import { boundedBody } from '../download'
import { isObject } from '../http'

/**
 * #44 Part B: OpenAI Audio Transcriptions with the author's existing OpenAI service: its key, its base URL and its
 * proxy route. whisper-1 is the model that returns word timestamps (verbose_json with both granularities).
 * Errors carry an HTTP status at most: never the key, the request or the upstream body.
 */
export const OPENAI_TRANSCRIBE_MODEL = 'whisper-1'
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024

export type OpenAITranscribeOptions = {
  baseUrl: string
  apiKey: string
  audio: Blob
  filename: string
  language?: string | undefined
  fetch?: typeof globalThis.fetch
  signal: AbortSignal
}

const failure = (reason: string, message: string, details: Record<string, string | number> = {}) => VisError.of('unavailable', reason, details, message)

export async function transcribeOpenAI(opts: OpenAITranscribeOptions): Promise<{ language?: string; segments: RawSegment[] }> {
  const baseUrl = opts.baseUrl.replace(/\/+$/, '')
  if (!ProviderBaseUrl.safeParse(baseUrl).success) throw failure('media.asr_openai_unavailable', 'The OpenAI service URL is invalid')
  const key = opts.apiKey.trim()
  if (!key || /[\r\n]/.test(key)) throw failure('media.asr_auth_failed', 'The OpenAI API key is missing or invalid')
  const form = new FormData()
  form.append('file', opts.audio, opts.filename)
  form.append('model', OPENAI_TRANSCRIBE_MODEL)
  form.append('response_format', 'verbose_json')
  form.append('timestamp_granularities[]', 'word')
  form.append('timestamp_granularities[]', 'segment')
  if (opts.language) form.append('language', opts.language)
  let response: Response
  try {
    response = await (opts.fetch ?? globalThis.fetch)(`${baseUrl}/audio/transcriptions`, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form, signal: opts.signal })
  } catch {
    // The caller turns an abort into its own reason; a network failure says nothing about the request
    opts.signal.throwIfAborted()
    throw failure('media.asr_failed', 'Cannot reach the OpenAI transcription service')
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    const status = response.status
    if (status === 401 || status === 403) throw failure('media.asr_auth_failed', 'The OpenAI service refused the API key', { status })
    if (status === 413) throw failure('media.asr_too_large', 'The audio is too large to transcribe in one request', { status })
    if (status === 429) throw failure('media.asr_rate_limited', 'The OpenAI service is rate limited or out of quota', { status })
    throw failure('media.asr_failed', `The OpenAI transcription service failed with HTTP ${status}`, { status })
  }
  let json: unknown
  try {
    const bytes = await boundedBody(response, MAX_RESPONSE_BYTES)
    json = JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8'))
  } catch {
    opts.signal.throwIfAborted()
    throw failure('media.asr_failed', 'The OpenAI transcription response is unreadable')
  }
  if (!isObject(json)) throw failure('media.asr_failed', 'The OpenAI transcription response is unreadable')
  return parseWhisperJson(json)
}
