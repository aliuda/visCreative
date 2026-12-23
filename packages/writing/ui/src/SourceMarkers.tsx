import { useEffect, useMemo, useRef, useState } from 'react'
import type { EditorView } from '@codemirror/view'
import { useFormat, useMessages } from '@vis/ui-kit'
import { useEditorMeasure } from './geometry'
import { writingMessages } from './messages'
import { anchorsIn, shotKey, type PassageShot, type ShotAnchor } from './sources'

type MarkerLine = { top: number; left: number; items: { key: string; status: ShotAnchor['status'] }[] }
const QUOTE_PREVIEW = 80

/** `anchors` is the last pass; positions come from the editor state, which has mapped them through every edit since. */
export function SourceMarkers({ editor, body, anchors, shots, open }: { editor: EditorView | null; body: string; anchors: readonly ShotAnchor[]; shots: readonly PassageShot[]; open(shot: PassageShot): void }) {
  const m = useMessages(writingMessages)
  const f = useFormat()
  const [lines, setLines] = useState<MarkerLine[]>([])
  const byKey = useMemo(() => new Map(shots.map(shot => [shotKey(shot), shot])), [shots])
  const revision = useMemo(() => ({}), [body, anchors])
  useEditorMeasure(editor, revision, view => {
    const main = view.dom.closest('.vis-writing-main')!.getBoundingClientRect()
    const column = view.contentDOM.getBoundingClientRect()
    const viewport = view.scrollDOM.getBoundingClientRect()
    const groups = new Map<number, MarkerLine>()
    for (const anchor of anchorsIn(view.state)) {
      const position = anchor.status === 'unique' ? anchor.from : anchor.near
      if (position === null || position > view.state.doc.length) continue
      const coords = view.coordsAtPos(position)
      if (!coords) continue
      const center = (coords.top + coords.bottom) / 2
      if (center < viewport.top + 11 || center > viewport.bottom - 11) continue
      const key = Math.round(coords.top * 2)
      const line = groups.get(key) ?? { top: center - main.top - 11, left: column.left - main.left - 30, items: [] }
      line.items.push({ key: anchor.key, status: anchor.status })
      groups.set(key, line)
    }
    return [...groups.values()]
  }, next => setLines(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next))
  return <div className="vis-writing-source-gutter" role="region" aria-label={m.linkedPassages}>
    {lines.map(line => {
      const linked = line.items.flatMap(item => { const shot = byKey.get(item.key); return shot ? [{ ...item, shot }] : [] })
      if (!linked.length) return null
      const drifted = linked.filter(item => item.status !== 'unique').length
      const label = `${[m.linkedShots(f.number(linked.length)), ...(drifted ? [m.driftCount(f.number(drifted))] : [])].join(' · ')}: ${linked.map(item => item.shot.label).join('; ')}`
      return <div key={linked.map(item => item.key).join('/')} className="vis-writing-marker-line" style={{ left: line.left, top: line.top }}>
        <button className={`vis-writing-shot-marker${drifted ? ' is-drifted' : ''}`} aria-label={label} onMouseDown={event => event.preventDefault()} onClick={() => open(linked[0]!.shot)}>
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">{drifted
            // A broken frame: the state reads without its color
            ? <path d="M11 4H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h1M10 16h5a2 2 0 0 0 2-2v-4M15 3v3.5M15 8.4v.2" strokeLinecap="round" />
            : <><rect x="3" y="4" width="14" height="12" rx="2" /><path d="M7 4v12M13 4v12M3 8h4m-4 4h4m6-4h4m-4 4h4" /></>}</svg>
          {linked.length > 1 && <span>{f.number(linked.length)}</span>}
        </button>
        <div className="vis-writing-marker-links" role="group" aria-label={m.linkedPassages}>
          {linked.map(item => <button key={item.key} onMouseDown={event => event.preventDefault()} onClick={() => open(item.shot)}>{item.shot.label}{item.status === 'unique' ? null : <small>{m[item.status]}</small>}</button>)}
        </div>
      </div>
    })}
  </div>
}

/** Every shot whose quote no longer matches exactly once, including those with no known place in the text. */
export function DriftList({ anchors, shots, open }: { anchors: readonly ShotAnchor[]; shots: readonly PassageShot[]; open(shot: PassageShot): void }) {
  const m = useMessages(writingMessages)
  const f = useFormat()
  const [shown, setShown] = useState(false)
  const toggle = useRef<HTMLButtonElement>(null)
  const drifted = useMemo(() => {
    const byKey = new Map(shots.map(shot => [shotKey(shot), shot]))
    return anchors.flatMap(anchor => { const shot = byKey.get(anchor.key); return anchor.status === 'unique' || !shot ? [] : [{ key: anchor.key, status: anchor.status, shot }] })
  }, [anchors, shots])
  const none = !drifted.length
  useEffect(() => { if (none) setShown(false) }, [none])
  if (none) return null
  return <div className="vis-writing-drift" onKeyDown={event => {
    // Closes the list only; the page's own Escape would close the whole editor
    if (event.key === 'Escape' && shown) { event.preventDefault(); event.stopPropagation(); setShown(false); toggle.current?.focus() }
  }}>
    <button ref={toggle} aria-expanded={shown} onClick={() => setShown(!shown)}>{m.driftCount(f.number(drifted.length))}</button>
    {shown ? <section role="region" aria-label={m.driftTitle}>
      <p>{m.driftHint}</p>
      <ul>{drifted.map(({ key, status, shot }) => <li key={key}>
        <button onClick={() => open(shot)}>{shot.label}</button>
        <small>{m[status]}{shot.sourceRevision === undefined ? '' : ` · ${m.quotedFrom(f.number(shot.sourceRevision))}`}</small>
        <q>{shot.quote.length > QUOTE_PREVIEW ? `${shot.quote.slice(0, QUOTE_PREVIEW)}…` : shot.quote}</q>
      </li>)}</ul>
    </section> : null}
  </div>
}
