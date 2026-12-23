import { linkMainCaptions, type TimelineDoc } from '@vis/protocol'

/**
 * Caption linkage (RFC 0024 d.4): text that starts inside a video clip moves with that clip and is
 * deleted with it. Applied by the draft to every editor edit while the toggle is on, never to undo,
 * redo or documents from the server. Refuses the whole edit when moved text would overlap other
 * text on its track or exceed the length limit. The rule itself is shared with timeline.patch in protocol.
 */
export function linkCaptions(before: TimelineDoc, after: TimelineDoc): { ok: true; doc: TimelineDoc } | { ok: false; reason: 'captions' } {
  const doc = linkMainCaptions(before, after)
  return doc ? { ok: true, doc } : { ok: false, reason: 'captions' }
}
