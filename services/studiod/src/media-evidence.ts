import { VisError } from '@vis/domain'
import type { MethodParams, MethodResult } from '@vis/protocol'
import type { SpaceDb } from '@vis/storage'
import { analyzeBeats } from './analyze-beats'
import { createShotAnalyzer, type ShotTools } from './analyze-shots'
import { analyzeTranscript, transcribeForUi } from './analyze-transcript'
import type { MediaPreviewService } from './media-previews'
import type { MediaTaskService } from './media-tasks'
import type { OwnedFlights } from './owned-flights'
import type { Transcriber } from './transcribe'

// RFC 0058 1.2/2.2: beats, timed speech and shots for media.analyze, and the UI's media.transcribe. The source is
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
export type EvidenceParams = Extract<AnalyzeParams, { operation: 'audio.beats' | 'speech.transcript' | 'video.shots' }>
export type EvidenceResult = Extract<MethodResult<'media.analyze'>, { operation: string }>

export function createMediaEvidence(ctx: EvidenceContext & { soundSource: MediaTaskService['soundSource']; shots?: ShotTools & { videoSource: MediaTaskService['videoSource'] } }) {
  const analyzeShots = ctx.shots ? createShotAnalyzer({ db: ctx.db, flights: ctx.flights, tools: ctx.shots }) : undefined
  const runners = { beats: analyzeBeats, transcript: analyzeTranscript }
  return {
    /** agent: the caller is an Agent. Only Agents may receive local image paths. */
    analyze(p: EvidenceParams, caller: { owner: string; signal?: AbortSignal; agent?: boolean }): Promise<EvidenceResult> {
      if (p.operation === 'video.shots') {
        if (!ctx.shots || !analyzeShots) throw VisError.of('unavailable', 'media.inspect_failed', {}, 'Shot analysis is unavailable in this runtime')
        const { assetVersionId, path, mime, durationMs } = ctx.shots.videoSource(p)
        return analyzeShots({
          source: { path, mime, ...(durationMs !== undefined ? { durationMs } : {}) }, assetVersionId, owner: caller.owner, waitMs: p.waitMs ?? DEFAULT_WAIT_MS,
          ...(p.params?.range ? { range: p.params.range } : {}), ...(p.params?.cursor !== undefined ? { cursor: p.params.cursor } : {}),
          keyframes: caller.agent === true && p.params?.keyframes === true, ...(caller.signal ? { signal: caller.signal } : {}),
        })
      }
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
