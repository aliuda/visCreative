import { VisError } from '@vis/domain'
import type { MethodParams, MethodResult, Transcript } from '@vis/protocol'
import type { EvidenceContext, EvidenceResult } from './media-evidence'
import { transcriptRange } from './transcribe'
import { findCovering, pageTranscript, upsert } from './transcript-store'

const MAX_RECOGNITION_MS = 10 * 60_000
const FLIGHT_TIMEOUT_MS = 30 * 60_000

export type TranscriptRequest = {
  /** The authorized sound file */
  source: { path: string; durationMs?: number }
  assetVersionId: string
  range?: { startMs: number; endMs: number }
  language?: string
  cursor?: string
  owner: string
  waitMs: number
  signal?: AbortSignal
}

function save(ctx: EvidenceContext, assetVersionId: string, startMs: number, languageHint: string | undefined, { transcript, truncated }: { transcript: Transcript; truncated: boolean }) {
  const { engine, language, durationMs } = transcript
  upsert(ctx.db, {
    assetVersionId, startMs, endMs: startMs + durationMs, engine, languageHint: languageHint ?? '',
    ...(language ? { language } : {}), transcript, truncated,
  })
}

export async function analyzeTranscript(ctx: EvidenceContext, request: TranscriptRequest): Promise<EvidenceResult> {
  const { source, assetVersionId, language, cursor, owner, waitMs, signal } = request
  signal?.throwIfAborted()
  const range = transcriptRange(source, request.range)
  if (!range) throw VisError.of('invalid_params', 'media.duration_unknown', {}, 'The source duration is unknown. Pass a source range.')
  const hint = language ? { language } : {}
  const query = { assetVersionId, ...range, ...hint, ...(cursor !== undefined ? { cursor } : {}) }
  const read = (cached: boolean): EvidenceResult | undefined => {
    const page = pageTranscript(ctx.db, query)
    if (!page) return undefined
    const { row, segments, nextCursor } = page
    return {
      operation: 'speech.transcript', status: 'ready', assetVersionId,
      provenance: { engine: row.engine, ...(row.language ? { language: row.language } : {}), cached },
      coverage: { startMs: row.startMs, endMs: row.endMs }, truncated: row.truncated,
      segments, ...(nextCursor ? { nextCursor } : {}),
    }
  }

  // Continuations pin a row or throw. Only new recognition is subject to the ten-minute cap.
  const hit = read(true)
  if (hit) return hit
  const { startMs, endMs } = range
  if (endMs - startMs > MAX_RECOGNITION_MS) throw VisError.of('invalid_params', 'media.transcript_range_too_long', {}, 'Transcribe at most ten minutes at a time')
  const key = `asr:${assetVersionId}:${startMs}:${endMs}:local:${language ?? ''}`
  const flight = await ctx.flights.run(key, owner, flightSignal =>
    ctx.transcriber.transcribeLocal(source, { range, ...hint }, flightSignal, {
      lookup: () => read(true),
      store(result) {
        save(ctx, assetVersionId, startMs, language, result)
        return read(false)!
      },
    }), { waitMs, timeoutMs: FLIGHT_TIMEOUT_MS, ...(signal ? { signal } : {}) })
  if (flight.status === 'ready') return flight.value
  return { operation: 'speech.transcript', status: 'pending', assetVersionId, retryAfterMs: 5000 }
}

/** The UI gets the whole requested span in source time, including any segment crossing a trim. */
export function transcribeForUi(ctx: EvidenceContext, source: { path: string; durationMs?: number }, p: MethodParams<'media.transcribe'>, signal?: AbortSignal): Promise<MethodResult<'media.transcribe'>> {
  const { assetVersionId, language } = p
  if (!assetVersionId) return ctx.transcriber.transcribe(source, p, signal)
  return ctx.transcriber.transcribe(source, p, signal, {
    lookup(range) {
      // A project can be deleted while this UI connection is still waiting behind another project.
      if (!ctx.db.$client.open) throw VisError.of('unavailable', 'media.interrupted', {}, 'The project closed before transcription')
      if (p.refresh || !range) return undefined
      const row = findCovering(ctx.db, { assetVersionId, ...range, ...(language ? { language } : {}) })
      if (!row) return undefined
      const segments = row.transcript.segments.filter(s => s.endMs > range.startMs && s.startMs < range.endMs)
      return { ...row.transcript, segments, durationMs: range.endMs - range.startMs }
    },
    store(result) {
      // Unknown duration and no speech gives the UI a zero-length transcript, never a valid coverage range.
      if (ctx.db.$client.open && result.transcript.durationMs > 0) save(ctx, assetVersionId, p.range?.startMs ?? 0, language, result)
      return result.transcript
    },
  })
}
