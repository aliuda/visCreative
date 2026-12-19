import { VisError } from '@vis/domain'
import type { EvidenceContext, EvidenceResult } from './media-evidence'

const PAGE_SIZE = 2000

export type BeatsRequest = {
  assetVersionId: string
  range?: { startMs: number; endMs: number }
  cursor?: string
  owner: string
  waitMs: number
  signal?: AbortSignal
}

export async function analyzeBeats(ctx: EvidenceContext, request: BeatsRequest): Promise<EvidenceResult> {
  const { assetVersionId, range, cursor, owner, waitMs, signal } = request
  let index = 0
  if (cursor !== undefined) {
    index = Number(cursor.slice(assetVersionId.length + 1))
    if (!Number.isSafeInteger(index) || index < 0 || cursor !== `${assetVersionId}.${index}`) {
      throw VisError.of('invalid_params', 'media.cursor_stale', {}, 'Restart beat analysis without a cursor')
    }
  }

  // The preview scheduler owns the decode, which a UI caller may still need after this flight is cancelled.
  const flight = await ctx.flights.run(`beats:${assetVersionId}`, owner,
    () => ctx.previews.get({ assetVersionId, kind: 'beats' }),
    { waitMs, timeoutMs: 15 * 60_000, ...(signal ? { signal } : {}) })
  const common = { operation: 'audio.beats', assetVersionId } as const
  if (flight.status === 'pending') return { ...common, status: 'pending', retryAfterMs: 5000 }

  const preview = flight.value
  if (preview.kind !== 'beats') throw VisError.of('unavailable', 'media.inspect_failed', {}, 'Expected a beat preview')
  const beats = range ? preview.beatsMs.filter(ms => ms >= range.startMs && ms < range.endMs) : preview.beatsMs
  const end = index + PAGE_SIZE
  return {
    ...common, status: 'ready', durationMs: preview.durationMs, beatsMs: beats.slice(index, end),
    ...(preview.bpm !== undefined ? { bpm: preview.bpm } : {}),
    ...(preview.confidence !== undefined ? { confidence: preview.confidence } : {}),
    ...(end < beats.length ? { nextCursor: `${assetVersionId}.${end}` } : {}),
  }
}
