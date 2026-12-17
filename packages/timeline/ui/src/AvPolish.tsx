import { useEffect, useRef, useState } from 'react'
import { DEFAULT_DUCKING_DB, isAudioTrack, type TimelineDoc, type TimelineTrack } from '@vis/protocol'
import { useFormat, useMessages } from '@vis/ui-kit'
import type { TimelineDraft, TimelineEditorHost } from './types'
import { avPolishMessages } from './av-polish-messages'
import { timelineEditorMessages } from './messages'
import { DUCKING_DEPTHS, LOUDNESS_PRESETS, SILENCE_DEFAULTS, canDetachAudio, setLoudnessTarget, setTrackDucking, type PolishResult } from './model/av-polish'
import { locateClip } from './model/edit'
import { detachPrecheck, runDetachAudio, runRemoveSilences, type ActionContext, type ActionNotice, type ActionOutcome, type SilenceSettings, type SourceKind } from './av-polish-actions'
import { NO_TRACKS } from './model/tracks'

export type { SilenceSettings } from './av-polish-actions'
/** Narrow an asset or node kind to the media kinds clips can have */
export const mediaKind = (kind: string | undefined): SourceKind => kind === 'video' || kind === 'audio' || kind === 'image' ? kind : undefined

/**
 * Detach audio and silence removal for one editor part. Both wait for the host, then edit the live document, so a
 * result is one draft edit and one undo step. Unmounting or cancel() (a different clip) drops a pending result and,
 * given clearNotice, withdraws the notice these tools last showed, so it never carries over to the next clip.
 */
export function useAvPolish({ host, draft, notify, clearNotice, kindOf, locked }: { host: TimelineEditorHost; draft: TimelineDraft; notify(text: string): void; clearNotice?(text: string): void; kindOf(assetVersionId: string, nodeId: string): SourceKind; locked?: ReadonlySet<string> | undefined }) {
  const m = useMessages(avPolishMessages)
  const e = useMessages(timelineEditorMessages)
  const f = useFormat()
  const shown = useRef('')
  const latest = useRef({ draft, host, notify, clearNotice, kindOf, locked })
  latest.current = { draft, host, notify, clearNotice, kindOf, locked }
  const say = (text: string) => { shown.current = text; latest.current.notify(text) }
  const generation = useRef(0)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; generation.current++ }
  }, [])
  const [busy, setBusy] = useState<{ clipId: string; action: 'detach' | 'silences' } | null>(null)
  const trackLabel = (doc: TimelineDoc, track: TimelineTrack) => {
    const index = doc.tracks.filter(isAudioTrack).indexOf(track)
    return track.name ?? [e.music, e.soundEffects, e.voice][index] ?? e.audio(f.number(index + 1))
  }
  const context = (): ActionContext => {
    const token = generation.current
    return {
      host: latest.current.host,
      draft: () => latest.current.draft,
      alive: () => mounted.current && generation.current === token,
      kindOf: (id, nodeId) => latest.current.kindOf(id, nodeId),
      locked: () => latest.current.locked ?? NO_TRACKS,
    }
  }
  // Caption linkage and track lock refusals come from the draft and read like every other editor edit
  const noticeText = (notice: ActionNotice) => notice === 'captions' ? e.captions : notice === 'locked' ? e.locked : m[notice]
  const report = (outcome: ActionOutcome) => {
    if (outcome.type === 'cancelled') return
    if (outcome.type === 'notice') say(noticeText(outcome.notice))
    else if (outcome.type === 'detached') {
      const track = outcome.doc.tracks.find(candidate => candidate.id === outcome.trackId)!
      say(m.detachDone(trackLabel(outcome.doc, track)))
    } else {
      const summary = m.silencesRemoved(f.number(outcome.removedCount), f.number(Math.round(outcome.removedMs / 100) / 10), outcome.removedCount === 1)
      say(outcome.limited ? `${summary} ${m.silencesLimited}` : summary)
    }
  }
  async function run(clipId: string, action: 'detach' | 'silences', work: (ctx: ActionContext) => Promise<ActionOutcome>) {
    if (busy) return
    const ctx = context()
    setBusy({ clipId, action })
    try { report(await work(ctx)) } finally { if (ctx.alive()) setBusy(null) }
  }

  async function detach(clipId: string) {
    const refused = detachPrecheck(context(), clipId)
    if (refused) { say(noticeText(refused)); return }
    say(m.detachChecking)
    await run(clipId, 'detach', ctx => runDetachAudio(ctx, clipId))
  }

  async function removeSilences(clipId: string, settings: SilenceSettings) {
    say(m.analyzing)
    await run(clipId, 'silences', ctx => runRemoveSilences(ctx, clipId, settings))
  }

  /** Drop pending results and withdraw this part's notice, for example when the Inspector moves to another clip */
  const cancel = () => {
    generation.current++
    setBusy(null)
    if (shown.current) latest.current.clearNotice?.(shown.current)
    shown.current = ''
  }

  return { busy, detach, removeSilences, cancel }
}

const clampInt = (value: string, min: number, max: number, fallback: number) => {
  const n = Math.round(Number(value))
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
}

/** Inspector tools for one media clip: Detach audio and Remove silences with its compact settings. */
export function ClipAudioTools({ host, draft, clipId, sourceKind, notify, clearNotice, locked }: { host: TimelineEditorHost; draft: TimelineDraft; clipId: string; sourceKind: SourceKind; notify(text: string): void; clearNotice(text: string): void; locked?: ReadonlySet<string> | undefined }) {
  const m = useMessages(avPolishMessages)
  const [settings, setSettings] = useState<SilenceSettings>({ thresholdDb: SILENCE_DEFAULTS.thresholdDb, minSilenceMs: SILENCE_DEFAULTS.minSilenceMs, padMs: SILENCE_DEFAULTS.padMs })
  const tools = useAvPolish({ host, draft, notify, clearNotice, kindOf: () => sourceKind, locked })
  const { cancel } = tools
  // A pending analysis and its "Finding silences…" or result notice belong to the clip they started on
  useEffect(() => cancel, [clipId])
  const entry = locateClip(draft.doc, clipId)
  if (!entry || sourceKind === 'image' || sourceKind === undefined) return null
  const disabled = !!draft.conflict || !!tools.busy
  const detachable = canDetachAudio(draft.doc, clipId, sourceKind)
  const analyzing = tools.busy?.clipId === clipId && tools.busy.action === 'silences'
  return <div className="vis-tl-av-tools">
    {detachable && <button type="button" disabled={disabled} aria-busy={tools.busy?.action === 'detach'} onClick={() => void tools.detach(clipId)}>{m.detachAudio}</button>}
    <button type="button" disabled={disabled} aria-busy={analyzing} onClick={() => void tools.removeSilences(clipId, settings)}>{analyzing ? m.analyzing : m.removeSilences}</button>
    <details className="vis-tl-av-settings">
      <summary>{m.removeSilencesSettings}</summary>
      <label className="vis-tl-field"><span>{m.silenceThreshold} ({m.dbUnit})</span><input type="number" aria-label={m.silenceThreshold} min={-90} max={-10} step={1} value={settings.thresholdDb} disabled={disabled}
        onChange={event => setSettings({ ...settings, thresholdDb: clampInt(event.target.value, -90, -10, SILENCE_DEFAULTS.thresholdDb) })} /></label>
      <label className="vis-tl-field"><span>{m.minSilence} ({m.msUnit})</span><input type="number" aria-label={m.minSilence} min={100} max={5000} step={50} value={settings.minSilenceMs} disabled={disabled}
        onChange={event => setSettings({ ...settings, minSilenceMs: clampInt(event.target.value, 100, 5000, SILENCE_DEFAULTS.minSilenceMs) })} /></label>
      <label className="vis-tl-field"><span>{m.silencePadding} ({m.msUnit})</span><input type="number" aria-label={m.silencePadding} min={0} max={1000} step={10} value={settings.padMs} disabled={disabled}
        onChange={event => setSettings({ ...settings, padMs: clampInt(event.target.value, 0, 1000, SILENCE_DEFAULTS.padMs) })} /></label>
    </details>
  </div>
}

/** Auto-duck toggle and depth for an audio track; other tracks render nothing. */
export function TrackDuckingControl({ draft, track, notify }: { draft: TimelineDraft; track: TimelineTrack; notify(text: string): void }) {
  const m = useMessages(avPolishMessages)
  const f = useFormat()
  if (!isAudioTrack(track)) return null
  const enabled = !!track.ducking?.enabled
  const depth = track.ducking?.amountDb ?? DEFAULT_DUCKING_DB
  const depths = [...new Set([...DUCKING_DEPTHS, depth])].sort((a, b) => a - b)
  const apply = (result: PolishResult) => {
    if (!result.ok) { notify(m[result.reason]); return }
    // Like other Inspector edits, an accepted change clears the previous notice
    notify('')
    draft.edit(result.doc, { immediate: true })
  }
  return <span className="vis-tl-ducking">
    <label title={m.autoDuckHint}><input type="checkbox" aria-label={m.autoDuck} checked={enabled} disabled={!!draft.conflict}
      onChange={event => apply(setTrackDucking(draft.doc, track.id, event.target.checked ? { enabled: true, amountDb: depth } : null))} />{m.autoDuck}</label>
    {enabled && <select aria-label={m.duckDepth} value={depth} disabled={!!draft.conflict} onChange={event => apply(setTrackDucking(draft.doc, track.id, { enabled: true, amountDb: Number(event.target.value) }))}>
      {depths.map(db => <option key={db} value={db}>{m.duckDepthValue(f.number(db))}</option>)}
    </select>}
  </span>
}

/** Output loudness beside resolution and frame rate: Off keeps the mix level exactly as before. */
export function LoudnessControl({ draft, onDone }: { draft: TimelineDraft; onDone?(): void }) {
  const m = useMessages(avPolishMessages)
  const f = useFormat()
  const target = draft.doc.loudnessTargetLufs
  const labels: Record<number, string> = { [-14]: m.loudnessStreaming, [-16]: m.loudnessMobile }
  const custom = target !== undefined && !LOUDNESS_PRESETS.includes(target as typeof LOUDNESS_PRESETS[number])
  return <label className="vis-tl-field"><span>{m.loudness}</span><select aria-label={m.loudness} value={target === undefined ? 'off' : String(target)} onChange={event => {
    const result = setLoudnessTarget(draft.doc, event.target.value === 'off' ? null : Number(event.target.value))
    if (result.ok) draft.edit(result.doc, { immediate: true })
    onDone?.()
  }}>
    <option value="off">{m.loudnessOff}</option>
    {LOUDNESS_PRESETS.map(lufs => <option key={lufs} value={lufs}>{labels[lufs]}</option>)}
    {custom && <option value={target}>{m.loudnessCustom(f.number(target))}</option>}
  </select></label>
}

/** The preview mixes in the browser without ducking or loudness; say so whenever either is on. */
export function ExportOnlyNote({ doc }: { doc: TimelineDoc }) {
  const m = useMessages(avPolishMessages)
  const active = doc.loudnessTargetLufs !== undefined || doc.tracks.some(track => isAudioTrack(track) && track.ducking?.enabled)
  return active ? <small className="vis-tl-dim">{m.exportOnly}</small> : null
}

/** Small header mark so a ducked music track reads as such on the timeline itself. */
export function DuckingBadge({ track }: { track: TimelineTrack }) {
  const m = useMessages(avPolishMessages)
  const f = useFormat()
  if (!isAudioTrack(track) || !track.ducking?.enabled) return null
  return <span className="vis-tl-duck-badge" title={`${m.autoDuck} ${m.duckDepthValue(f.number(track.ducking.amountDb ?? DEFAULT_DUCKING_DB))}`}>{m.duckingBadge}</span>
}

