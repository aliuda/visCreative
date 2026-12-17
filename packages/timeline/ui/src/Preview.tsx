import { useEffect, useImperativeHandle, useRef, type Ref, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { colorCorrection, isMainVideoTrack, type TimelineDoc, type TimelineClip, overlayTracks, timelineDurationMs, visibleTextTracks } from '@vis/protocol'
import { useFormat, useMessages } from '@vis/ui-kit'
import type { EditorPartProps } from './types'
import { timelineShellMessages } from './shell-messages'
import { createMediaPlayer } from './player/media'
import { subscribePlaybackFrames } from './player'
import { parseTimecode, timecode } from './model/geometry'
import { PlayerIcon } from './player/PlayerIcon'
import { useMediaResources } from './model/resources'
import { effectiveFps, outputFrame } from './model/output'
import { CaptionOverlay } from './text/CaptionOverlay'
import { OverlayLayer } from './overlay/OverlayLayer'
import { colorFilterId, type MediaSize } from './player/transform'
import { CropEditor } from './CropEditor'
import { useTransformEditor } from './transform-context'
import { locateClip } from './model/edit'
import type { OverlayPreviewState } from './overlay/media'
import { MONITOR_RATES, isMonitorRate, rateLabel } from './model/monitor-rate'
import type { ReviewRange } from './model/review-range'
import { focusEditor } from './model/shortcuts'

/** Issue #35 review controls owned by the editor shell; all ephemeral, none of it is in the document */
export type ReviewControls = {
  range: ReviewRange
  loop: boolean
  toggleLoop(): void
  markIn(): void
  markOut(): void
  clear(): void
  setRate(rate: number): void
}

// Local filters keep video on the browser's normal playback path and preserve straight alpha.
function ColorFilters({ doc }: { doc: TimelineDoc }) {
  const filters = new Map<string, NonNullable<ReturnType<typeof colorCorrection>>>()
  for (const track of doc.tracks) for (const { color } of track.clips) {
    if (!color) continue
    const correction = colorCorrection(color)
    if (correction) filters.set(colorFilterId(color), correction)
  }
  if (!filters.size) return null
  return <svg width="0" height="0" aria-hidden="true" style={{ position: 'absolute' }}><defs>
    {[...filters].map(([id, { gains, offset, matrix }]) => <filter key={id} id={id} colorInterpolationFilters="sRGB">
      <feComponentTransfer>
        <feFuncR type="linear" slope={gains[0]} intercept={offset} />
        <feFuncG type="linear" slope={gains[1]} intercept={offset} />
        <feFuncB type="linear" slope={gains[2]} intercept={offset} />
      </feComponentTransfer>
      <feColorMatrix type="matrix" values={[...matrix.slice(0, 3), 0, 0, ...matrix.slice(3, 6), 0, 0, ...matrix.slice(6), 0, 0, 0, 0, 0, 1, 0].join(' ')} />
    </filter>)}
  </defs></svg>
}

export type PicturePreview = (sample?: { before: TimelineClip; after: TimelineClip }) => void

export function Preview({ review, ref, ...props }: EditorPartProps & { review?: ReviewControls; ref?: Ref<PicturePreview> }) {
  // Slider samples repaint only the monitor. Replacing the clip or locking its track invalidates a sample.
  const [sample, setSample] = useState<Parameters<PicturePreview>[0]>()
  useImperativeHandle(ref, () => setSample, [])
  const { host, clock } = props
  const draft = props.draft
  const doc = draft.doc
  const preview = sample && !draft.conflict ? { ...doc, tracks: doc.tracks.map(track =>
    track.clips.includes(sample.before) && !props.tracks?.locked.has(track.id)
      ? { ...track, clips: track.clips.map(clip => clip === sample.before ? sample.after : clip) } : track) } : doc
  const parts = { ...props, draft: { ...draft, doc: preview } }
  const transformEditor = useTransformEditor()
  const cropClip = transformEditor.cropId ? locateClip(draft.doc, transformEditor.cropId)?.clip : undefined
  const m = useMessages(timelineShellMessages)
  const format = useFormat()
  const root = useRef<HTMLDivElement>(null)
  const white = useRef<HTMLDivElement>(null)
  const videoA = useRef<HTMLVideoElement>(null)
  const videoB = useRef<HTMLVideoElement>(null)
  const image = useRef<HTMLImageElement>(null)
  const imageB = useRef<HTMLImageElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const latest = useRef<EditorPartProps & { output: MediaSize }>(null!)
  const player = useRef<ReturnType<typeof createMediaPlayer> | null>(null)
  const [state, setState] = useState<{ clipId?: string; audioIds: string[]; loading: boolean; unavailable: boolean }>({ audioIds: [], loading: false, unavailable: false })
  const [overlayState, setOverlayState] = useState<OverlayPreviewState>({ loading: false, unavailable: false, limited: false })
  const [fullscreen, setFullscreen] = useState(false)
  const [controls, setControls] = useState(true)
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const playing = useSyncExternalStore(clock.subscribe, clock.playing, () => false)
  const rate = useSyncExternalStore(clock.subscribe, () => clock.rate?.() ?? 1, () => 1)
  const duration = timelineDurationMs(draft.doc)
  const first = draft.doc.tracks.find(isMainVideoTrack)?.clips[0]
  const resources = useMediaResources(host, draft.doc.tracks.filter(isMainVideoTrack).flatMap(track => track.clips.map(clip => clip.source.assetVersionId)))
  const firstInfo = first ? resources.resolvedInfo(first.source.assetVersionId) : undefined
  const fps = effectiveFps(draft.doc.output, firstInfo)
  const output = outputFrame(draft.doc.output, firstInfo)
  const aspect = output.width / output.height
  latest.current = { ...parts, output }
  useEffect(() => {
    const current = createMediaPlayer([videoA.current!, videoB.current!], [image.current!, imageB.current!], () => latest.current, setState, id => resources.resolvedInfo(id), (assetVersionId, size) => {
      resources.decodedSize(assetVersionId, size)
    }, white.current!)
    player.current = current
    return () => { player.current = null; current.dispose() }
  }, [clock, resources])
  const resourceVersion = resources.version()
  useEffect(() => player.current?.update(), [preview, host.nodes, resourceVersion, output.width, output.height])
  useEffect(() => subscribePlaybackFrames(clock, () => {
    if (input.current && document.activeElement !== input.current) input.current.value = timecode(clock.now(), fps, format.number)
  }), [clock, fps, format, duration])
  useEffect(() => {
    const changed = () => { setFullscreen(document.fullscreenElement === root.current); setControls(true) }
    document.addEventListener('fullscreenchange', changed)
    return () => { document.removeEventListener('fullscreenchange', changed); clearTimeout(hideTimer.current) }
  }, [])
  const reveal = () => {
    setControls(true)
    clearTimeout(hideTimer.current)
    if (fullscreen && playing) hideTimer.current = setTimeout(() => setControls(false), 2000)
  }
  useEffect(reveal, [fullscreen, playing])
  const seekInput = () => {
    const ms = parseTimecode(input.current!.value, fps)
    if (ms !== null) { input.current!.setCustomValidity(''); clock.seek(ms) }
    else input.current!.value = timecode(clock.now(), fps, format.number)
  }
  const audioNames = draft.doc.tracks.flatMap(track => track.clips).filter(clip => state.audioIds.includes(clip.id)).map(clip => host.nodes.find(node => node.nodeId === clip.source.nodeId)?.title ?? m.audio)
  return <div ref={root} role="group" aria-label={m.preview} className={`vis-tl-preview${fullscreen ? ' is-fullscreen' : ''}${controls ? '' : ' hide-controls'}`} onPointerMove={reveal} onFocusCapture={reveal}>
    <div className="vis-tl-stage">
      <div role="group" aria-label={m.outputFrame} className="vis-tl-output-frame" style={{ aspectRatio: aspect, '--vis-tl-aspect': aspect } as CSSProperties}>
        <ColorFilters doc={preview} />
        <div className="vis-tl-white" ref={white} />
        <div className="vis-tl-shot"><div className="vis-tl-picture"><video ref={videoA} playsInline preload="auto" /></div></div>
        <div className="vis-tl-shot"><div className="vis-tl-picture"><video ref={videoB} playsInline preload="auto" /></div></div>
        <div className="vis-tl-shot"><div className="vis-tl-picture"><img ref={image} alt="" /></div></div>
        <div className="vis-tl-shot"><div className="vis-tl-picture"><img ref={imageB} alt="" /></div></div>
        <OverlayLayer {...parts} output={output} onStateChange={setOverlayState} />
        <CaptionOverlay {...parts} />
        {!state.clipId && !visibleTextTracks(draft.doc).length && !overlayTracks(draft.doc).length ? <div className="vis-tl-preview-empty"><PlayerIcon kind="audio" /><span>{duration ? audioNames.join(' · ') || m.silence : m.empty}</span></div> : null}
        {state.loading || overlayState.loading ? <span className="vis-tl-loading" role="status">{m.loading}</span> : null}
        {state.unavailable || overlayState.unavailable ? <span className="vis-tl-loading" role="alert">{m.unavailable}</span> : null}
      </div>
      {cropClip && <CropEditor key={cropClip.id} {...parts} clip={cropClip} output={output} />}
    </div>
    <div className="vis-tl-transport" onPointerMove={reveal}>
      <button className="vis-icon-button" aria-label={playing ? m.pause : m.play} title={playing ? m.pauseTitle : m.playTitle} disabled={!duration} onClick={() => playing ? clock.pause() : clock.play()}><PlayerIcon kind={playing ? 'pause' : 'play'} /></button>
      <button className="vis-icon-button" aria-label={m.previousFrame} title={m.previousFrameTitle} onClick={() => { clock.pause(); clock.seek(clock.now() - 1000 / fps) }}><PlayerIcon kind="previous" /></button>
      <button className="vis-icon-button" aria-label={m.nextFrame} title={m.nextFrameTitle} onClick={() => { clock.pause(); clock.seek(clock.now() + 1000 / fps) }}><PlayerIcon kind="next" /></button>
      <div className="vis-tl-timecode"><input ref={input} aria-label={m.timecode} defaultValue={timecode(0, fps, format.number)} onBlur={seekInput} onKeyDown={event => {
        if (event.key === 'Enter') { seekInput(); event.currentTarget.blur() }
      }} /><span>/ {timecode(duration, fps, format.number)}</span></div>
      {review ? <>
        <select className="vis-tl-rate" aria-label={m.monitorRate} title={m.monitorRateTitle} value={String(rate)} onChange={event => {
          const next = Number(event.currentTarget.value)
          const refocus = focusEditor(event.currentTarget)
          if (isMonitorRate(next)) review.setRate(next)
          // J/K/L and Space belong to the editor again once a speed is picked
          refocus()
        }}>{MONITOR_RATES.map(value => <option key={value} value={String(value)}>{rateLabel(value, format.number)}</option>)}</select>
        <span className="vis-tl-review">
          <button className="vis-icon-button" aria-label={m.markIn} title={m.markInTitle} disabled={!duration} onClick={review.markIn}><PlayerIcon kind="markIn" /></button>
          <button className="vis-icon-button" aria-label={m.markOut} title={m.markOutTitle} disabled={!duration} onClick={review.markOut}><PlayerIcon kind="markOut" /></button>
          {review.range.inMs !== null || review.range.outMs !== null ? <span className="vis-tl-range-chip" role="status">
            {review.range.inMs !== null ? <span>{m.rangeIn(timecode(review.range.inMs, fps, format.number))}</span> : null}
            {review.range.outMs !== null ? <span>{m.rangeOut(timecode(review.range.outMs, fps, format.number))}</span> : null}
            <button aria-label={m.clearRange} title={m.clearRange} onClick={event => { const refocus = focusEditor(event.currentTarget); review.clear(); refocus() }}>&#215;</button>
          </span> : null}
          <button className="vis-icon-button" aria-label={m.loop} aria-pressed={review.loop} title={m.loopTitle} onClick={review.toggleLoop}><PlayerIcon kind="loop" /></button>
        </span>
      </> : null}
      <button className="vis-icon-button vis-tl-fullscreen" aria-label={fullscreen ? m.exitFullscreen : m.fullscreen} onClick={() => {
        if (fullscreen) void document.exitFullscreen()
        else void root.current?.requestFullscreen()
      }}><PlayerIcon kind="fullscreen" /></button>
    </div>
  </div>
}
