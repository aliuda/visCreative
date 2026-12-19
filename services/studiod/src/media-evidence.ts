import type { MethodParams, MethodResult } from '@vis/protocol'
import type { SpaceDb } from '@vis/storage'
import { analyzeBeats } from './analyze-beats'
import { analyzeTranscript, transcribeForUi } from './analyze-transcript'
import type { MediaPreviewService } from './media-previews'
import type { MediaTaskService } from './media-tasks'
import type { OwnedFlights } from './owned-flights'
import type { Transcriber } from './transcribe'

// RFC 0058 1.2: beats and timed speech for media.analyze, and the UI's media.transcribe. The sound source is
// authorized here once (the slot, or a version it pins); the runners only see what it resolved to.

const DEFAULT_WAIT_MS = 20_000

/** What the beats and transcript runners share: this project's database, flights and previews, and the transcriber */
export type EvidenceContext = {
  db: SpaceDb
  flights: OwnedFlights
  previews: MediaPreviewService
  transcriber: Transcriber
}

type AnalyzeParams = MethodParams<'media.analyze'>
export type EvidenceParams = Extract<AnalyzeParams, { operation: 'audio.beats' | 'speech.transcript' }>
export type EvidenceResult = Extract<MethodResult<'media.analyze'>, { operation: string }>

export function createMediaEvidence(ctx: EvidenceContext & { soundSource: MediaTaskService['soundSource'] }) {
  const runners = { beats: analyzeBeats, transcript: analyzeTranscript }
  return {
    analyze(p: EvidenceParams, caller: { owner: string; signal?: AbortSignal }): Promise<EvidenceResult> {
      const sound = ctx.soundSource(p)
      const shared = { assetVersionId: sound.assetVersionId, owner: caller.owner, waitMs: p.waitMs ?? DEFAULT_WAIT_MS, ...(caller.signal ? { signal: caller.signal } : {}) }
      const range = p.params?.range ? { range: p.params.range } : {}
      const cursor = p.params?.cursor !== undefined ? { cursor: p.params.cursor } : {}
      if (p.operation === 'audio.beats') return runners.beats(ctx, { ...shared, ...range, ...cursor })
      return runners.transcript(ctx, {
        ...shared, ...range, ...cursor,
        source: { path: sound.path, ...(sound.durationMs !== undefined ? { durationMs: sound.durationMs } : {}) },
        ...(p.params?.language ? { language: p.params.language } : {}),
      })
    },
    transcribeForUi(p: MethodParams<'media.transcribe'>, signal?: AbortSignal) {
      const sound = ctx.soundSource(p)
      return transcribeForUi(ctx, { path: sound.path, ...(sound.durationMs !== undefined ? { durationMs: sound.durationMs } : {}) }, { ...p, assetVersionId: sound.assetVersionId }, signal)
    },
  }
}

export type MediaEvidence = ReturnType<typeof createMediaEvidence>
