import { useMessages } from '@vis/ui-kit'
import { timelineEditorMessages } from './messages'
import type { TrackModes } from './model/tracks'

/**
 * Solo and lock toggles of one track header. Both are session state, so they stay available during a save conflict.
 * Labels stay constant and aria-pressed carries the state, as for any toggle button.
 */
export function TrackModeButtons({ trackId, tracks, solo = false }: { trackId: string; tracks: TrackModes; solo?: boolean }) {
  const m = useMessages(timelineEditorMessages)
  const soloed = tracks.solo.has(trackId)
  const locked = tracks.locked.has(trackId)
  return <>
    {solo && <button className="vis-tl-track-mute vis-tl-track-solo" aria-label={m.soloTrack} title={m.soloTrack} aria-pressed={soloed} onClick={() => tracks.toggleSolo(trackId)}>
      <span aria-hidden="true">S</span>
    </button>}
    <button className="vis-tl-track-mute vis-tl-track-lock" aria-label={m.lockTrack} title={m.lockTrack} aria-pressed={locked} onClick={() => tracks.toggleLock(trackId)}>
      <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="3.5" y="7" width="9" height="7" rx="1.5" /><path d={locked ? 'M5.5 7V5a2.5 2.5 0 0 1 5 0v2' : 'M5.5 7V5a2.5 2.5 0 0 1 4.8-1'} /></svg>
    </button>
  </>
}
