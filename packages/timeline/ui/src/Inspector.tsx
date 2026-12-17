import { useEffect, useRef, useState } from 'react'
import { clipDurationMs, sourceTimeAt, isMainVideoTrack, isOverlayTrack, type TimelineClip, type TimelineOutput, type TimelineTrackKind } from '@vis/protocol'
import { useFormat, useMessages } from '@vis/ui-kit'
import type { PicturePreview } from './Preview'
import type { EditorPartProps } from './types'
import { TextInspector } from './text/TextInspector'
import { timelineEditorMessages } from './messages'
import { deleteClips, locateClip, setSpeed, trimClip, updateClip, updateTrack, useNewVersion, type EditResult } from './model/edit'
import { latestExport, nodeAsset, trackSourceKind } from './model/media'
import { parseTimecode, timecode } from './model/geometry'
import { useMediaResources } from './model/resources'
import { effectiveFps, outputFrame, outputFrameRates, outputWithFps, presetFps } from './model/output'
import { TransformInspector } from './TransformInspector'
import { ClipBeatTools } from './Beats'
import { ClipAudioTools, ExportOnlyNote, LoudnessControl, TrackDuckingControl, mediaKind } from './AvPolish'
import { ClipTranscript } from './Transcript'
import { usePlayheadState } from './player'
import { clipSpan, playheadMismatch } from './model/playhead'
import { fieldCommit, inspectorKey, type FieldDraft } from './model/field'
import { focusEditor } from './model/shortcuts'
import './timeline-area.css'

function CommitField({ label, value, disabled, commit, owner, type = 'text', min, max, step, unit }: {
  label: string; value: string; disabled?: boolean; commit(value: string): void; owner?: string; type?: string; min?: number; max?: number; step?: number; unit?: string
}) {
  const [draft, setDraft] = useState<FieldDraft>({ owner, text: value })
  useEffect(() => { setDraft({ owner, text: value }) }, [owner, value])
  // Until the effect catches up, a draft typed for another clip shows this clip's value instead
  const text = draft.owner === owner ? draft.text : value
  return <label className="vis-tl-field"><span>{label}{unit ? ` (${unit})` : ''}</span><input aria-label={label} value={text} type={type} min={min} max={max} step={step ?? (type === 'number' ? 'any' : undefined)} disabled={disabled}
    onChange={event => setDraft({ owner, text: event.target.value })} onBlur={() => { const next = fieldCommit(draft, { owner, value, disabled }); if (next !== null) commit(next) }}
    onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); if (event.key === 'Escape') { setDraft({ owner, text: value }); event.stopPropagation() } }} /></label>
}

export function VolumeControl({ label, value, disabled, commit }: { label: string; value: number; disabled?: boolean; commit(value: number): void }) {
  const m = useMessages(timelineEditorMessages)
  const f = useFormat()
  const [local, setLocal] = useState(value)
  useEffect(() => { setLocal(value) }, [value])
  const apply = () => { if (local !== value) commit(local) }
  return <label className="vis-tl-volume"><span>{label}</span><input type="range" aria-label={label} min={0} max={2} step={0.01} value={local} disabled={disabled}
    onChange={event => { const n = Number(event.target.value); setLocal(Math.abs(n - 1) < 0.035 ? 1 : n) }}
    onPointerUp={apply} onKeyUp={apply} onBlur={apply} /><span className="vis-tl-volume-number"><input className="vis-tl-volume-value" type="number" aria-label={m.volumeValue(label)} min={0} max={200} step={1} disabled={disabled} value={Math.round(local * 100)} title={m.percent(f.number(Math.round(local * 100)))}
      onChange={event => { const n = Number(event.target.value) / 100; if (Number.isFinite(n)) setLocal(Math.min(2, Math.max(0, n))) }} onBlur={apply} onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur() }} /></span></label>
}

export function OutputSettings({ host, draft, onDone }: EditorPartProps & { onDone?(): void }) {
  const m = useMessages(timelineEditorMessages)
  const f = useFormat()
  const output = draft.doc.output
  const first = draft.doc.tracks.find(isMainVideoTrack)?.clips[0]
  const resources = useMediaResources(host, first ? [first.source.assetVersionId] : [])
  const firstInfo = first ? resources.resolvedInfo(first.source.assetVersionId) : undefined
  const fps = presetFps(output, firstInfo)
  const frameRates = outputFrameRates(output, firstInfo)
  const selectedFps = effectiveFps(output, firstInfo)
  const matching = !frameRates.includes(selectedFps)
  const presets: { key: string; label: string; output?: TimelineOutput }[] = [
    { key: 'match', label: m.matchFirst },
    { key: '1080', label: m.preset1080, output: { width: 1920, height: 1080, fps } },
    { key: '720', label: m.preset720, output: { width: 1280, height: 720, fps } },
    { key: '4k', label: m.preset4k, output: { width: 3840, height: 2160, fps } },
    { key: 'vertical', label: m.presetVertical, output: { width: 1080, height: 1920, fps } },
    { key: 'square', label: m.presetSquare, output: { width: 1080, height: 1080, fps } },
  ]
  const current = output ? presets.find(p => p.output?.width === output.width && p.output?.height === output.height)?.key ?? '1080' : 'match'
  return <fieldset className="vis-tl-output" disabled={!!draft.conflict}><legend>{m.output}</legend>
    <select aria-label={m.output} value={current} onChange={event => {
      const preset = presets.find(p => p.key === event.target.value)!
      const { output: _output, ...rest } = draft.doc
      draft.edit(preset.output ? { ...rest, output: preset.output } : rest, { immediate: true })
      onDone?.()
    }}>{presets.map(p => <option key={p.key} value={p.key}>{p.label}</option>)}</select>
    <label className="vis-tl-field"><span>{m.fps}</span><select aria-label={m.fps} value={matching ? 'match' : selectedFps} disabled={!outputWithFps(output, firstInfo, fps)} onChange={event => {
      const next = outputWithFps(output, firstInfo, Number(event.target.value))
      if (next) draft.edit({ ...draft.doc, output: next }, { immediate: true })
    }}>{matching && <option value="match" disabled>{m.matchFirst}</option>}{frameRates.map(rate => <option key={rate} value={rate}>{f.number(rate)}</option>)}</select></label>
    <LoudnessControl draft={draft} {...(onDone ? { onDone } : {})} />
  </fieldset>
}

/**
 * "Watch A while editing B": when the selection is away from the playhead, say so and offer both ways back together:
 * select what is under the playhead, or bring the playhead to the selection. Nothing changes until the author picks one.
 */
function PlayheadBanner({ draft, clock, selection, select, holdFollow }: EditorPartProps) {
  const m = useMessages(timelineEditorMessages)
  const state = usePlayheadState(clock, draft.doc, selection)
  if (state.mismatch === 'none') return null
  const target = selection.map(id => clipSpan(draft.doc, id)).find(span => !!span)
  return <div className="vis-tl-playhead-banner" role="status">
    <span>{m.awayFromPlayhead}</span>
    <div>
      {/* Targets are read again on click: the playhead may have moved on since this rendered */}
      {state.clipId && <button type="button" onClick={event => {
        const refocus = focusEditor(event.currentTarget)
        const clipId = playheadMismatch(draft.doc, selection, clock.now()).clipId
        if (clipId) select([clipId])
        refocus()
      }}>{m.selectUnderPlayhead}</button>}
      {target && <button type="button" onClick={event => {
        const refocus = focusEditor(event.currentTarget)
        const span = selection.map(id => clipSpan(draft.doc, id)).find(found => !!found)
        if (span) { holdFollow?.(); clock.pause(); clock.seek(span.startMs) }
        refocus()
      }}>{m.jumpToSelected}</button>}
    </div>
  </div>
}

function PictureSlider({ label, value, min = -1, max = 1, clip, preview, commit, change }: {
  label: string; value: number; min?: number; max?: number; clip: TimelineClip
  preview: PicturePreview | undefined; commit(next: TimelineClip): void; change(value: number): TimelineClip
}) {
  const m = useMessages(timelineEditorMessages)
  const f = useFormat()
  const [local, setLocal] = useState(value)
  const pending = useRef<number | undefined>(undefined)
  useEffect(() => {
    setLocal(value)
    return () => {
      if (pending.current !== undefined) preview?.()
      pending.current = undefined
    }
  }, [clip, value, preview])
  const finish = (accept: boolean) => {
    const next = pending.current
    if (next === undefined) return
    pending.current = undefined
    preview?.()
    if (accept && next !== value) commit(change(next))
    else setLocal(value)
  }
  const display = m.percent(f.number(Math.round(local * 1000) / 10))
  return <label className="vis-tl-adjustment"><span>{label}</span><output>{display}</output>
    <input aria-label={label} aria-valuetext={display} type="range" min={min} max={max} step={0.01} value={local}
      onChange={event => {
        const next = event.currentTarget.valueAsNumber
        pending.current = next
        setLocal(next)
        preview?.({ before: clip, after: change(next) })
      }} onPointerUp={() => finish(true)} onPointerCancel={() => finish(false)} onKeyUp={() => finish(true)} onBlur={() => finish(true)} />
  </label>
}

function PictureControls({ clip, disabled, preview, commit, ...parts }: EditorPartProps & {
  sourceAspect: number | undefined; output: { width: number; height: number }
  clip: TimelineClip; disabled: boolean; preview: PicturePreview | undefined; commit(next: TimelineClip): void
}) {
  const m = useMessages(timelineEditorMessages)
  const shared = { clip, preview, commit }
  return <>
    <details className="vis-tl-color">
      <summary>{m.color}</summary>
      <fieldset disabled={disabled}>
        {(['exposure', 'contrast', 'saturation', 'warmth'] as const).map(key =>
          <PictureSlider key={key} {...shared} label={m[key]} value={clip.color?.[key] ?? 0} change={value => {
            const color = { ...clip.color, [key]: value }
            if (!value) delete color[key]
            return { ...clip, color: Object.keys(color).length ? color : undefined }
          }} />)}
        <button type="button" disabled={!clip.color} onClick={() => commit({ ...clip, color: undefined })}>{m.resetColor}</button>
      </fieldset>
    </details>
    <TransformInspector {...parts} clip={clip}>
      {!clip.overlay && <>
        {(['scale', 'x', 'y'] as const).map(key => {
          const scale = key === 'scale'
          const neutral = scale ? 1 : 0
          return <PictureSlider key={key} {...shared} label={scale ? m.scale : key === 'x' ? m.offsetX : m.offsetY}
            min={scale ? 0.1 : -1} max={scale ? 2 : 1} value={clip.transform?.[key] ?? neutral} change={value => {
              const transform = { ...clip.transform, [key]: value }
              if (value === neutral) delete transform[key]
              return { ...clip, transform: Object.keys(transform).length ? transform : undefined }
            }} />
        })}
        <PictureSlider {...shared} label={m.opacity} min={0} value={clip.opacity ?? 1}
          change={value => ({ ...clip, opacity: value === 1 ? undefined : value })} />
      </>}
    </TransformInspector>
  </>
}

export function Inspector(props: EditorPartProps & { previewPicture?: PicturePreview }) {
  const { host, draft, selection, select } = props
  const m = useMessages(timelineEditorMessages)
  const f = useFormat()
  const [error, setError] = useState('')
  const entry = selection[0] ? locateClip(draft.doc, selection[0]) : null
  const overlay = entry && isOverlayTrack(entry.track) ? entry.clip.overlay : undefined
  const source = entry ? host.nodes.find(node => node.nodeId === entry.clip.source.nodeId) : undefined
  const asset = source ? nodeAsset(source) : null
  const exported = latestExport(host.nodes, host.node.nodeId)
  const exportAsset = exported ? nodeAsset(exported) : null
  const first = draft.doc.tracks.find(isMainVideoTrack)?.clips[0]
  const ids = [first?.source.assetVersionId, entry?.clip.source.assetVersionId, asset?.assetVersionId, exportAsset?.assetVersionId].filter((id): id is string => !!id)
  const resources = useMediaResources(host, ids)
  const sourceKind = entry ? resources.resolvedInfo(entry.clip.source.assetVersionId)?.kind ?? source?.kind : undefined
  const apply = (result: EditResult) => {
    if (result.ok) { const refused = draft.edit(result.doc, { immediate: true }); setError(refused ? m[refused] : result.boundHit ? m.bound : '') }
    else setError(m[result.reason])
  }
  const disabled = !!draft.conflict
  // A locked track keeps its clips inspectable; their fields turn read-only and say why.
  const locked = !!entry && !!props.tracks?.locked.has(entry.track.id)
  const fps = effectiveFps(draft.doc.output, first ? resources.resolvedInfo(first.source.assetVersionId) : undefined)
  const tc = (ms: number) => timecode(ms, fps, f.number)
  const timeInput = (value: string, callback: (ms: number) => void) => {
    const ms = parseTimecode(value, fps)
    if (ms === null) setError(m.invalid)
    else callback(ms)
  }
  const newer = entry && asset && asset.assetVersionId !== entry.clip.source.assetVersionId
  const firstInfo = first ? resources.resolvedInfo(first.source.assetVersionId) : undefined
  const sourceInfo = entry ? resources.resolvedInfo(entry.clip.source.assetVersionId) : undefined
  const output = outputFrame(draft.doc.output, firstInfo)
  const rawAspect = sourceInfo?.width && sourceInfo.height ? sourceInfo.width / sourceInfo.height : 1
  const trackName = (kind: TimelineTrackKind, index: number, name?: string) => name ?? (kind === 'video' ? m.video : kind === 'overlay' ? m.overlay(f.number(index + 1)) : [m.music, m.soundEffects, m.voice][index] ?? m.audio(f.number(index + 1)))
  const textClip = !entry && selection.length === 1 && draft.doc.textTracks?.some(track => track.clips.some(clip => clip.id === selection[0]))
  const banner = selection.length ? <PlayheadBanner {...props} /> : null
  if (textClip) return <TextInspector {...props} clipId={selection[0]!} banner={banner} />
  return <aside className={`vis-tl-inspector${entry ? ' has-selection' : ''}`} aria-label={entry ? m.clip : m.output}>
    {banner}
    {error && <p role="status" className="vis-tl-notice">{error}</p>}
    {entry ? <>
      <h3>{m.clip}</h3>
      <div className="vis-tl-source"><span>{m.source}</span><button type="button" disabled={!source} onClick={() => host.showOnCanvas(entry.clip.source.nodeId)}>
        {source?.title ?? (source ? source.kind === 'audio' ? m.audioKind : source.kind === 'image' ? m.image : m.video : m.sourceDeleted)} <span aria-hidden="true">&#8599;</span>
      </button></div>
      {resources.resolvedInfo(entry.clip.source.assetVersionId)?.version !== undefined && <small className="vis-tl-pinned">{m.pinnedVersion(`v${f.number(resources.resolvedInfo(entry.clip.source.assetVersionId)!.version!)}`)}</small>}
      {!source && <p className="vis-tl-notice">{m.sourceDeleted}</p>}
      {locked && <p className="vis-tl-locked-note" role="note">{m.lockedTrackHint}</p>}
      {newer && <div className="vis-tl-notice">{m.newVersion}<button disabled={disabled || locked || !resources.info.has(asset.assetVersionId)} onClick={() => apply(useNewVersion(draft.doc, entry.clip.id, asset.assetVersionId, { kind: source!.kind as 'video' | 'image' | 'audio', durationMs: resources.resolvedInfo(asset.assetVersionId)?.durationMs }))}>{m.useNewVersion}</button></div>}
      {(entry.track.kind === 'video' || overlay) && <PictureControls {...props} key={inspectorKey(entry.clip.id, 'transform')} clip={entry.clip}
        sourceAspect={sourceInfo?.width && sourceInfo.height ? rawAspect : undefined} output={output}
        disabled={disabled || locked} preview={props.previewPicture} commit={next => apply(updateClip(draft.doc, next.id,
          { color: next.color ?? null, transform: next.transform ?? null, opacity: next.opacity ?? null }))} />}
      {/* Keyed by clip: every field and slider drops its draft when the selection moves to another clip */}
      <fieldset key={inspectorKey(entry.clip.id, 'fields')} disabled={disabled || locked}>
        <CommitField owner={entry.clip.id} label={m.in} value={tc(entry.clip.inMs)} disabled={sourceKind === 'image'} commit={value => timeInput(value, ms => apply(trimClip(draft.doc, entry.clip.id, 'in', ms, { kind: sourceKind === 'image' ? 'image' : trackSourceKind(entry.track.kind), durationMs: resources.resolvedInfo(entry.clip.source.assetVersionId)?.durationMs })))} />
        <CommitField owner={entry.clip.id} label={m.out} value={tc(entry.clip.outMs)} commit={value => timeInput(value, ms => apply(trimClip(draft.doc, entry.clip.id, 'out', ms, { kind: sourceKind === 'image' ? 'image' : trackSourceKind(entry.track.kind), durationMs: resources.resolvedInfo(entry.clip.source.assetVersionId)?.durationMs })))} />
        <CommitField owner={entry.clip.id} label={m.length} value={tc(clipDurationMs(entry.clip))} commit={value => timeInput(value, ms => apply(trimClip(draft.doc, entry.clip.id, 'out', Math.round(sourceTimeAt(entry.clip, entry.clip.startMs + ms)), { kind: sourceKind === 'image' ? 'image' : trackSourceKind(entry.track.kind), durationMs: resources.resolvedInfo(entry.clip.source.assetVersionId)?.durationMs })))} />
        {(sourceKind === 'video' || sourceKind === 'audio') && <div className="vis-tl-speed">
          <CommitField owner={entry.clip.id} label={m.speed} type="number" min={0.25} max={4} step={0.01} value={String(entry.clip.speed ?? 1)} commit={value => apply(setSpeed(draft.doc, entry.clip.id, Number(value), { kind: sourceKind }))} />
          <div className="vis-tl-speed-presets">{[0.5, 0.75, 1, 1.25, 1.5, 2].map(speed => <button key={speed} aria-pressed={(entry.clip.speed ?? 1) === speed} onClick={() => apply(setSpeed(draft.doc, entry.clip.id, speed, { kind: sourceKind }))}>{m.speedValue(f.number(speed))}</button>)}</div>
        </div>}
        {(!overlay || sourceKind === 'video') && <VolumeControl label={isMainVideoTrack(entry.track) ? m.clipAudio : m.clipVolume} value={entry.clip.volume} commit={volume => apply(updateClip(draft.doc, entry.clip.id, { volume }))} />}
        {overlay && <small className="vis-tl-dim">{m.pictureSoundFades}</small>}
        <CommitField owner={entry.clip.id} label={`${m.fadeIn} (${m.seconds})`} type="number" min={0} max={10} value={String(entry.clip.fadeInMs / 1000)} commit={value => apply(updateClip(draft.doc, entry.clip.id, { fadeInMs: Number(value) * 1000 }))} />
        <CommitField owner={entry.clip.id} label={`${m.fadeOut} (${m.seconds})`} type="number" min={0} max={10} value={String(entry.clip.fadeOutMs / 1000)} commit={value => apply(updateClip(draft.doc, entry.clip.id, { fadeOutMs: Number(value) * 1000 }))} />
        <ClipAudioTools host={host} draft={draft} clipId={entry.clip.id} sourceKind={mediaKind(sourceKind)} notify={setError} clearNotice={text => setError(current => current === text ? '' : current)} locked={props.tracks?.locked} />
        <ClipTranscript host={host} draft={draft} clipId={entry.clip.id} sourceKind={mediaKind(sourceKind)} clock={props.clock} holdFollow={props.holdFollow} notify={setError} clearNotice={text => setError(current => current === text ? '' : current)} locked={props.tracks?.locked} formatTime={tc} />
        <button className="vis-tl-danger" onClick={() => { apply(deleteClips(draft.doc, selection)); select([]) }}>{m.deleteClip}</button>
      </fieldset>
      {/* Issue #28: outside the fieldset on purpose. Detecting is read-only and Apply edits markers only, so both stay
          available on a locked track without touching its clips. */}
      <ClipBeatTools key={inspectorKey(entry.clip.id, 'beats')} host={host} draft={draft} clipId={entry.clip.id} sourceKind={mediaKind(sourceKind)} notify={setError} clearNotice={text => setError(current => current === text ? '' : current)} />
    </> : <>
      <OutputSettings {...props} />
      <h3>{m.tracks}</h3>
      {draft.doc.tracks.map((track, index) => <div className="vis-tl-track-summary" key={track.id}>
        <span>{trackName(track.kind, draft.doc.tracks.slice(0, index).filter(t => t.kind === track.kind).length, track.name)}</span>
        {isOverlayTrack(track) ? <button aria-label={track.hidden ? m.showTrack : m.hideTrack} aria-pressed={!!track.hidden} disabled={disabled} onClick={() => apply(updateTrack(draft.doc, track.id, { hidden: !track.hidden }))}>{track.hidden ? m.showTrack : m.hideTrack}</button> : null}
        <button aria-label={track.muted ? m.unmute : m.mute} aria-pressed={track.muted} disabled={disabled} onClick={() => apply(updateTrack(draft.doc, track.id, { muted: !track.muted }))}>{track.muted ? m.unmute : m.mute}</button>
        <VolumeControl label={m.trackVolume} value={track.volume} disabled={disabled} commit={volume => apply(updateTrack(draft.doc, track.id, { volume }))} />
        <TrackDuckingControl draft={draft} track={track} notify={setError} />
      </div>)}
      <ExportOnlyNote doc={draft.doc} />
      <h3>{m.latestExport}</h3>
      {exported && exportAsset ? <button className="vis-tl-export-card" onClick={() => host.showOnCanvas(exported.nodeId)}>
        {exported.kind === 'video' && <video src={host.assetUrl(exportAsset.assetVersionId)} preload="metadata" muted />}
        <span>{exported.title ?? m.latestExport}</span>
        <small>{m.exportedRevision(f.number(exported.exportOf!.timelineRevision))}</small>
        {exported.exportOf!.timelineRevision !== draft.baseRevision || draft.saveState !== 'saved' ? <span className="vis-tl-notice">{m.outOfDate}</span> : null}
      </button> : <p className="vis-tl-dim">{m.noExport}</p>}
    </>}
  </aside>
}
