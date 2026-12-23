import { useEffect, useRef, useState } from 'react'
import type { MediaSearchHit } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import type { TimelineEditorHost, TimelineShotsHost } from './types'
import { shotMessages } from './shot-messages'
import { timecode } from './model/geometry'
import type { EditSource } from './model/edit-session'
import { createFootageSearch, hitSource, type FootageResults } from './model/shots'

/** RFC 0058 2.2: what the media bin's search box finds inside footage and captions, next to the titles it filters */
export function FootageSearch({ host, shots, query, fps, sourceFps, onOpenSource, onSeekCaption }: {
  host: TimelineEditorHost; shots: TimelineShotsHost; query: string; fps: number
  sourceFps(assetVersionId: string): number
  onOpenSource(source: EditSource, atMs: number): void
  onSeekCaption(hit: Extract<MediaSearchHit, { kind: 'caption' }>): void
}) {
  const s = useMessages(shotMessages)
  const f = useFormat()
  const { locale } = useLocale()
  const [results, setResults] = useState<FootageResults | null>(null)
  const search = useRef<ReturnType<typeof createFootageSearch> | null>(null)
  const text = useRef(query)
  text.current = query
  useEffect(() => {
    const current = createFootageSearch(query => shots.search(query), setResults)
    search.current = current
    current.update(text.current)
    const unsubscribe = shots.subscribe(() => current.again())
    return () => { unsubscribe(); current.dispose(); search.current = null }
  }, [shots])
  useEffect(() => search.current?.update(query), [query])
  if (!results) return null
  const { status, hits } = results
  return <section className="vis-tl-footage" aria-label={s.footage} aria-busy={status === 'searching'}>
    <h3>{s.footage}</h3>
    {status === 'failed' ? <p className="is-error" role="alert">{describeError(results.error, locale)}</p>
      : <p role="status">{status === 'searching' ? s.searching : !hits.length ? s.noHits : results.truncated ? s.hitsTruncated(f.number(hits.length)) : s.hitCount(f.number(hits.length), hits.length === 1)}</p>}
    {hits.length ? <ul>{hits.map((hit, index) => {
      const caption = hit.kind === 'caption'
      const source = caption ? null : hitSource(host.nodes, hit)
      const missing = !caption && !source
      const title = hit.title ?? s.untitled
      return <li key={index}><button type="button" className="vis-tl-footage-hit" disabled={missing}
        title={missing ? s.sourceMissing : !caption ? s.openAt : hit.nodeId === host.node.nodeId ? s.seekCaption : s.showTimeline}
        onClick={() => { if (caption) onSeekCaption(hit); else if (source) onOpenSource(source, hit.startMs) }}>
        <span className="vis-tl-footage-meta"><span>{s[`kind_${hit.kind}`]}</span><span className="vis-tl-footage-time">{timecode(hit.startMs, caption ? fps : sourceFps(hit.assetVersionId), f.number)}</span></span>
        <span className="vis-tl-footage-text">{hit.snippet}</span>
        <span className="vis-tl-footage-title">{title}{missing ? ` · ${s.sourceMissing}` : ''}</span>
      </button></li>
    })}</ul> : null}
  </section>
}
