import { useEffect, useRef, useState } from 'react'
import type { EditMarks } from '@vis/protocol'
import { PeaksWaveform, useFormat, useMessages } from '@vis/ui-kit'
import type { TimelineEditorHost } from './types'
import { editMessages } from './edit-messages'
import { PlayerIcon } from './player/PlayerIcon'
import { timecode } from './model/geometry'
import { NO_MARKS, type EditSource } from './model/edit-session'
import { useMediaResources } from './model/resources'
import { markIn, markOut } from './model/review-range'
import type { ShotStore } from './model/shots'
import { ShotList } from './ShotList'
import { ProxyControl } from './SourceRelink'
import { applyTransport, isTextEntry, rangeAction, transportAction, type TransportClock } from './model/shortcuts'

export type SourceMonitorProps = {
  host: TimelineEditorHost
  source: EditSource
  marks: EditMarks
  onMarks(marks: EditMarks): void
  /** Hidden while the Timeline tab shows; it stays mounted, so the position survives */
  active: boolean
  /** A new number moves the keyboard here, as when a source is opened */
  focusRequest: number
  /** A search hit opens the source at this time; a new object repeats the seek */
  seekRequest?: { ms: number } | null
  /** RFC 0058 2.2: shots and labels of a video; absent where the host has none */
  shots?: ShotStore | undefined
  onLeave(): void
}

/**
 * RFC 0058 2.1: plays one asset version and marks its In and Out for insert and overwrite. It owns the keys pressed inside
 * it: TimelineArea's window listener lets them pass (sourceMonitorOwns) and nothing reaches the editor's own transport.
 */
export function SourceMonitor({ host, source, marks, onMarks, active, focusRequest, seekRequest, shots, onLeave }: SourceMonitorProps) {
  const m = useMessages(editMessages)
  const f = useFormat()
  const root = useRef<HTMLDivElement>(null)
  const media = useRef<HTMLMediaElement | null>(null)
  const [position, setPosition] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [failed, setFailed] = useState(false)
  const cache = useMediaResources(host, [source.assetVersionId])
  const info = cache.info.get(source.assetVersionId)
  const still = source.kind === 'image'
  const durationMs = still ? undefined : info?.durationMs
  const fps = info?.fps || 30
  const title = host.nodes.find(node => node.nodeId === source.nodeId)?.title ?? m.sourceTab
  const url = host.assetUrl(source.assetVersionId)
  const time = (ms: number) => timecode(ms, fps, f.number)
  const peaks = cache.previews.get(`peaks:${source.assetVersionId}`)
  useEffect(() => { if (source.kind === 'audio') void cache.preview(source.assetVersionId, 'peaks') }, [cache, source])
  useEffect(() => { root.current?.focus({ preventScroll: true }) }, [focusRequest])
  useEffect(() => { if (!active) media.current?.pause() }, [active])
  useEffect(() => {
    if (!playing) return
    let frame = 0
    const read = () => { if (media.current) setPosition(media.current.currentTime * 1000); frame = requestAnimationFrame(read) }
    read()
    return () => cancelAnimationFrame(frame)
  }, [playing])

  const clock: TransportClock = {
    now: () => (media.current?.currentTime ?? 0) * 1000,
    playing: () => !!media.current && !media.current.paused && !media.current.ended,
    // A play interrupted by a pause or a missing file rejects; the error event already reports the latter
    play: () => { void media.current?.play().catch(() => {}) },
    pause: () => media.current?.pause(),
    seek: ms => {
      if (!media.current || durationMs === undefined) return
      const at = Math.max(0, Math.min(durationMs, ms))
      media.current.currentTime = at / 1000
      setPosition(at)
    },
    rate: () => media.current?.playbackRate ?? 1,
    setRate: rate => { if (media.current) media.current.playbackRate = rate },
  }
  // Waits for the length, which a source opened just now does not have yet
  useEffect(() => {
    if (!seekRequest || durationMs === undefined) return
    clock.pause()
    clock.seek(seekRequest.ms)
  }, [seekRequest, durationMs])
  const mark = (edge: 'in' | 'out') => {
    if (durationMs !== undefined) onMarks((edge === 'in' ? markIn : markOut)(marks, clock.now(), durationMs))
  }
  const step = (direction: -1 | 1) => applyTransport(clock, { kind: 'step', deltaMs: direction * 1000 / fps })
  const element = {
    ref: (node: HTMLMediaElement | null) => { media.current = node }, src: url, preload: 'auto',
    onPlay: () => setPlaying(true), onPause: () => setPlaying(false), onEnded: () => setPlaying(false), onError: () => setFailed(true),
    onSeeked: () => setPosition(clock.now()),
  }
  const marked = marks.inMs !== null || marks.outMs !== null
  const percent = (ms: number) => `${durationMs ? ms / durationMs * 100 : 0}%`
  return <div ref={root} id="vis-tl-source-monitor" className="vis-tl-source-monitor" role="tabpanel" tabIndex={-1} hidden={!active} aria-label={m.sourceMonitor(title)}
    onKeyDown={event => {
      if (event.key === 'Tab' || event.nativeEvent.isComposing) return
      // A label being typed keeps every key, Escape and the marking letters included
      if (isTextEntry(event.target)) { event.stopPropagation(); return }
      if (event.key === 'Escape') { event.preventDefault(); onLeave(); return }
      // Not even an unused key may reach the sequence transport or the canvas behind the editor
      event.stopPropagation()
      const marking = rangeAction(event)
      const transport = marking ? null : transportAction(event, fps)
      const end = !event.altKey && !event.ctrlKey && !event.metaKey && (event.key === 'Home' || event.key === 'End')
      if (!marking && !transport && !end) return
      event.preventDefault()
      if (marking === 'clear') onMarks(NO_MARKS)
      else if (marking) mark(marking)
      else if (transport) applyTransport(clock, transport)
      else clock.seek(event.key === 'Home' ? 0 : durationMs ?? 0)
    }}>
    <div className="vis-tl-source-body"><div className="vis-tl-source-stage">
      {still ? <img src={url} alt={title} onError={() => setFailed(true)} /> : source.kind === 'video' ? <video {...element} playsInline /> : <>
        <audio {...element} />
        {peaks?.kind === 'peaks' ? <div className="vis-tl-source-wave"><PeaksWaveform peaks={peaks.peaks} binsPerSecond={peaks.binsPerSecond} fromMs={0} toMs={peaks.durationMs} height={96} color="var(--vis-text-dim)" /></div> : <PlayerIcon kind="audio" />}
      </>}
      {failed ? <span className="vis-tl-source-status" role="alert">{m.sourceUnavailable}</span> : null}
    </div>
    {shots && source.kind === 'video' ? <ShotList store={shots} time={time} onSeek={ms => { clock.pause(); clock.seek(ms) }} /> : null}</div>
    <p className="vis-tl-source-hint">{still ? m.stillHint : m.sourceHint}</p>
    {host.relink && source.kind === 'video' ? <ProxyControl key={source.assetVersionId} relink={host.relink} assetVersionId={source.assetVersionId} active={active} /> : null}
    {still ? null : <>
      <div className="vis-tl-source-scrub">
        <input type="range" aria-label={m.sourcePosition} aria-valuetext={time(position)} min={0} max={Math.max(1, Math.floor(durationMs ?? 1))} step={1} value={Math.round(position)} disabled={durationMs === undefined}
          onChange={event => { clock.pause(); clock.seek(Number(event.target.value)) }} />
        <div className="vis-tl-source-marks" aria-hidden="true">
          {marked ? <span style={{ left: percent(marks.inMs ?? 0), right: `calc(100% - ${percent(marks.outMs ?? durationMs ?? 0)})` }} /> : null}
        </div>
      </div>
      <div className="vis-tl-transport">
        <button className="vis-icon-button" aria-label={playing ? m.pauseSource : m.playSource} disabled={durationMs === undefined} onClick={() => applyTransport(clock, { kind: 'toggle' })}><PlayerIcon kind={playing ? 'pause' : 'play'} /></button>
        <button className="vis-icon-button" aria-label={m.sourcePrevious} disabled={durationMs === undefined} onClick={() => step(-1)}><PlayerIcon kind="previous" /></button>
        <button className="vis-icon-button" aria-label={m.sourceNext} disabled={durationMs === undefined} onClick={() => step(1)}><PlayerIcon kind="next" /></button>
        <span className="vis-tl-timecode"><span>{time(position)}</span><span>/ {time(durationMs ?? 0)}</span></span>
        <button className="vis-icon-button" aria-label={m.sourceIn} title={m.sourceInTitle} disabled={durationMs === undefined} onClick={() => mark('in')}><PlayerIcon kind="markIn" /></button>
        <button className="vis-icon-button" aria-label={m.sourceOut} title={m.sourceOutTitle} disabled={durationMs === undefined} onClick={() => mark('out')}><PlayerIcon kind="markOut" /></button>
        {marked ? <span className="vis-tl-range-chip" role="status">
          {marks.inMs !== null ? <span>{m.rangeIn(time(marks.inMs))}</span> : null}
          {marks.outMs !== null ? <span>{m.rangeOut(time(marks.outMs))}</span> : null}
          {/* The button leaves with the marks, so the monitor takes the focus and its keys keep working */}
          <button aria-label={m.clearSource} title={m.clearSource} onClick={() => { onMarks(NO_MARKS); root.current?.focus({ preventScroll: true }) }}>&#215;</button>
        </span> : null}
      </div>
    </>}
  </div>
}
