import { HAND_OVER_ENDED_NOTICE, type HandOverChange, type HandOverMedia, type HandOverRefusal, type HandOverReport, type HandOverSummary, type HandOverWaiting } from '@vis/protocol'
import { ChevronDownIcon, RunningIcon, describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { AttachmentPreview } from './Attachments'
import type { HandOverHost } from './hand-over-host'
import { handOverMessages } from './hand-over-messages'
import { besideFilm, firstRows, pictureRows } from './hand-over-pictures'
import { SessionIcon } from './SessionIcon'

const KINDS = ['image', 'video', 'audio'] as const
const ROWS_SHOWN = 5

/** The payload of the ended notice names the report; every other transcript notice keeps its old rendering. */
export function handOverReportId(payload: unknown): string | undefined {
  const notice = payload as { code?: unknown; handOverId?: unknown } | null | undefined
  return notice?.code === HAND_OVER_ENDED_NOTICE && typeof notice.handOverId === 'string' ? notice.handOverId : undefined
}

const SEEN = 'vis.handOver.seen'
/** True once per hand-over, so the conversation opens at its report only the first time. */
export function firstSight(handOverId: string): boolean {
  try {
    const seen: unknown = JSON.parse(localStorage.getItem(SEEN) ?? '[]')
    const ids = Array.isArray(seen) ? seen : []
    if (ids.includes(handOverId)) return false
    localStorage.setItem(SEEN, JSON.stringify([...ids, handOverId].slice(-50)))
  } catch { /* Preference storage unavailable */ }
  return true
}

export type HandOverReportProps = {
  handOverId: string
  host: HandOverHost
  summary?: HandOverSummary | undefined
  assetUrl(assetVersionId: string): string
  posterUrl(assetVersionId: string): string
  /** Once, when the report is on screen for the first time after it was read */
  onShown?: ((card: HTMLElement) => void) | undefined
}
type Made = HandOverChange & { media: HandOverMedia }
/** What the viewer opens: something on the canvas, or a result that only reached the library */
type Opened = { title: string; media: HandOverMedia | null }

/** What came of it, in the place in the conversation where it ended: the result first, then what needs the author (RFC 0062). */
export function HandOverReportCard({ handOverId, host, summary, onShown, ...urls }: HandOverReportProps) {
  const m = useMessages(handOverMessages)
  const [report, setReport] = useState<HandOverReport | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const card = useRef<HTMLElement>(null)
  const latest = useRef({ host, onShown })
  latest.current = { host, onShown }
  // Generation sent before the end still arrives afterwards, when no session summary changes any more
  const pending = report ? KINDS.some(kind => report.generation[kind].pending > 0) : false
  // The host is renewed when the project's open suggestions change, so one the author has settled leaves the card
  const suggestions = report?.waiting.some(item => item.kind === 'suggestion') ? host : null
  const read = useRef<HandOverHost | null>(null)
  useEffect(() => {
    let live = true
    read.current = latest.current.host
    void latest.current.host.report(handOverId).then(result => { if (live) { setReport(result); setFailed(false) } }, () => { if (live) setFailed(true) })
    return () => { live = false }
  }, [handOverId, summary, attempt])
  useEffect(() => {
    const renewed = suggestions !== null && suggestions !== read.current
    if (!pending && !renewed) return
    const timer = setTimeout(() => setAttempt(value => value + 1), renewed ? 300 : 3000)
    return () => clearTimeout(timer)
  }, [pending, report, suggestions])
  const shown = report !== null
  useLayoutEffect(() => { if (shown) latest.current.onShown?.(card.current!) }, [shown])

  return <section ref={card} className="vis-hand-over-report" aria-label={m.reportTitle}>
    {report ? <Report report={report} host={host} {...urls} /> : failed
      ? <p role="alert">{m.reportFailed} <button type="button" onClick={() => setAttempt(value => value + 1)}>{m.retry}</button></p>
      : <p role="status">{m.loadingReport}</p>}
  </section>
}

function Report({ report, host, assetUrl, posterUrl }: { report: HandOverReport } & Pick<HandOverReportProps, 'host' | 'assetUrl' | 'posterUrl'>) {
  const m = useMessages(handOverMessages)
  const format = useFormat()
  const [open, setOpen] = useState<Opened | null>(null)
  // Oldest first, so a late result takes the place that waits at the end
  const made = report.changes.filter((change): change is Made => change.media !== null).reverse()
  const film = made.findLast(item => item.media.exported && item.media.kind === 'video')
  const pictures = (['video', 'image'] as const).flatMap(kind => [
    ...made.filter(item => item.media.kind === kind && item !== film).map(item => ({ kind, item })),
    ...Array.from({ length: report.generation[kind].pending }, () => ({ kind, item: null })),
  ])
  const sounds = made.filter(item => item.media.kind === 'audio')
  const waiting = (['unstarted', 'suggestion', 'library', 'unknown', 'failed'] as const).flatMap(kind => report.waiting.filter(item => item.kind === kind))
  // An empty media node it made is a result that failed, which waits below, or one on its way, which has its place above
  const others = report.changes.filter(change => !change.media && !(change.change === 'created' && KINDS.some(kind => kind === change.nodeKind)))
  const instead = film || pictures.length || sounds.length ? [] : others.slice(0, ROWS_SHOWN)
  const refusals = mergedRefusals(report.refusals)
  const notSent = KINDS.reduce((sum, kind) => sum + report.generation[kind].cancelled, 0)
  const unlisted = report.changeCount - report.changes.length
  const ended = { finished: m.endedFinished, no_slot: m.endedNoSlot, author: m.endedAuthor, errors: m.endedErrors, restarted: m.endedRestarted }[report.endReason ?? 'finished']
  const minutes = Math.floor(((report.endedAt ?? report.startedAt) - report.startedAt) / 60_000)
  const took = minutes >= 60 ? m.tookHours(format.number(Math.floor(minutes / 60)), format.number(minutes % 60)) : minutes ? m.tookMinutes(format.number(minutes)) : m.tookMoment
  const name = (item: HandOverChange) => <Name nodeId={item.nodeId} title={item.title || m.untitledNode} host={host} />
  const change = (item: HandOverChange, icon?: ReactNode) => <Row key={item.nodeId} icon={icon}><p>{item.change === 'deleted' ? <s>{item.title || m.untitledNode}</s> : name(item)} {m[item.change]}</p></Row>
  const rows = [
    ...sounds.map(item => <Row key={item.nodeId} icon={<NodeIcon kind="audio" />} action={<button type="button" aria-label={m.play(item.title || m.untitledNode)} onClick={() => setOpen(item)}>{m.playShort}</button>}><p>{name(item)} {item.media.durationMs ? clipLength(item.media.durationMs) : null}</p></Row>),
    ...report.generation.audio.pending ? [<Row key="pending" icon={<RunningIcon active />} action={null}><p>{m.stillPending(format.number(report.generation.audio.pending))}</p></Row>] : [],
    ...instead.map(item => change(item, <NodeIcon kind={item.nodeKind} />)),
    ...notSent ? [<Row key="notSent" icon={<StateIcon kind="stopped" />}><p>{m.notSent(format.number(notSent))}</p></Row>] : [],
    ...report.changeCount || pictures.length ? [] : [<Row key="none"><p>{m.canvasUnchanged}</p></Row>],
  ]

  return <>
    <header className={`vis-report-row vis-report-head is-${report.endReason}`}>
      <StateIcon kind={report.endReason === 'finished' ? 'done' : report.endReason === 'author' ? 'stopped' : 'warning'} />
      <div><strong>{ended}</strong>{waiting.length ? <span>{m.needsYou(format.number(report.waitingCount))}</span> : null}</div>
      <small>{took}</small>
    </header>
    <Pictures film={film} pictures={pictures} host={host} posterUrl={posterUrl} assetUrl={assetUrl} onOpen={setOpen} caption={item => <Row role="group" className="vis-report-name" icon={<NodeIcon kind={item.media.kind} />}>{name(item)}</Row>} />
    {rows.length ? <div className="vis-report-block"><Rows>{rows}</Rows></div> : null}
    {waiting.length ? <div className="vis-report-block"><Rows total={report.waitingCount}>{waiting.map((item, index) => <Waiting key={`${item.kind}:${item.proposal}:${item.nodeId ?? index}`} item={item} host={host} onOpen={() => setOpen(item)} />)}</Rows></div> : null}
    <details>
      <summary><ChevronDownIcon /><span>{refusals.length ? m.detailsRefused(format.number(refusals.length)) : m.details}</span>
        {KINDS.filter(kind => report.used[kind]).map(kind => {
          const used = format.number(report.used[kind]), limit = format.number(report.limits[kind]), label = m.used(m[kind], used, limit)
          return <small key={kind} role="img" title={label} aria-label={label}><NodeIcon kind={kind} />{used}/{limit}</small>
        })}
      </summary>
      {refusals.length ? <><h4>{m.refusalsTitle}</h4><Rows>{refusals.map((refusal, index) => <Refusal key={index} refusal={refusal} />)}</Rows></> : null}
      {report.leftAloneCount ? <><h4>{m.leftAlone(format.number(report.leftAloneCount))}</h4><Rows total={report.leftAloneCount}>{report.leftAlone.map(shot => <Row key={shot.nodeId}><p><Name nodeId={shot.nodeId} title={shot.title || m.shot(format.number(shot.shotNumber))} host={host} /> {shot.title ? m.shot(format.number(shot.shotNumber)) : null}</p></Row>)}</Rows></> : null}
      {others.length + unlisted > instead.length ? <><h4>{m.canvasTitle}</h4><Rows total={others.length - instead.length + unlisted}>{others.slice(instead.length).map(item => change(item))}</Rows></> : null}
      <p className="vis-report-note">{[report.retries ? m.retries(format.number(report.retries)) : '', m.elsewhere].filter(Boolean).join('\n')}</p>
    </details>
    {open?.media ? <AttachmentPreview asset={{ assetVersionId: open.media.assetVersionId, kind: open.media.kind, displayName: open.title || m.untitledNode, hasAlpha: open.media.hasAlpha }} src={assetUrl(open.media.assetVersionId)} onClose={() => setOpen(null)} /> : null}
  </>
}

type Picture = { kind: 'image' | 'video'; item: Made | null }
type PicturesProps = Pick<HandOverReportProps, 'host' | 'posterUrl' | 'assetUrl'> & { onOpen(item: Made): void }

function Pictures({ film, pictures, caption, ...p }: PicturesProps & { film: Made | undefined; pictures: Picture[]; caption(item: Made): ReactNode }) {
  const m = useMessages(handOverMessages)
  const format = useFormat()
  const { all, reveal, list } = useReveal()
  // Each place keeps its shape while the card is on screen, so a result that arrives late moves nothing
  const places = useRef(new Map<string, number>())
  const counts = { image: 0, video: 0 }
  const place = ({ kind, item }: Picture) => {
    const key = `${kind}:${counts[kind]++}`
    if (!places.current.has(key)) places.current.set(key, item ? ratioOf(item) : places.current.get(`${kind}:${counts[kind] - 2}`) ?? 16 / 9)
    return places.current.get(key)!
  }
  const ratios = pictures.map(place)
  const lead = film ?? (pictures.length === 1 ? pictures[0]!.item ?? undefined : undefined)
  const upright = film && ratioOf(film) < 1 && pictures.length > 0
  if (!film && !pictures.length) return null
  const beside = upright && !all ? besideFilm(ratioOf(film), ratios) : null
  const target = film ? 6.5 : pictures.length <= 4 ? 3.3 : 5
  const rows = beside?.rows ?? (all ? pictureRows(ratios, 5) : firstRows(ratios, target, film ? 1 : 3))
  const hidden = pictures.length - rows.reduce((sum, length) => sum + length, 0)
  let start = 0
  const sheet = lead && !film ? null : <div ref={list} className="vis-report-sheet">{rows.map(length => {
    const from = start
    start += length
    return <div key={from} className="vis-report-line">{pictures.slice(from, start).map((picture, column) => {
      const index = from + column, more = hidden && index === start - 1 && start === pictures.length - hidden ? hidden + 1 : 0
      return picture.item ? <Tile key={index} {...p} item={picture.item} ratio={ratios[index]!} {...(more ? { more: format.number(more), onMore: () => reveal(index) } : {})} />
        : <span key={index} className="vis-report-tile" style={{ flexGrow: ratios[index], aspectRatio: ratios[index] }} role="img" aria-label={m.arriving}><RunningIcon active /></span>
    })}</div>
  })}</div>
  return <>
    {beside ? <div className="vis-report-beside"><div style={{ flexGrow: beside.share / (1 - beside.share) }}><Tile {...p} item={film!} lead /></div>{sheet}</div> : lead ? <Tile {...p} item={lead} lead /> : null}
    {lead ? caption(lead) : null}
    {beside ? null : sheet}
  </>
}

function Tile({ item, ratio, lead, more, onMore, host, posterUrl, assetUrl, onOpen }: PicturesProps & { item: Made; ratio?: number; lead?: boolean; more?: string; onMore?: () => void }) {
  const m = useMessages(handOverMessages)
  const { media } = item
  const video = media.kind === 'video'
  const title = item.title || m.untitledNode
  // A picture without a small preview falls back to itself once; after that the file is gone
  const sources = video ? [posterUrl(media.assetVersionId)] : [host.thumbnailUrl(media.assetVersionId), assetUrl(media.assetVersionId)]
  const [failures, setFailures] = useState(0)
  const [loaded, setLoaded] = useState(false)
  const own = ratioOf(item), shape = ratio ?? Math.max(own, 4 / 3)
  const missing = !video && failures >= sources.length
  const label = more ? m.showAll : missing ? m.missing(title) : video ? m.play(title) : m.open(title)
  return <button type="button" className={`vis-report-tile${lead ? ' is-lead' : ''}${failures < sources.length && !loaded ? ' is-loading' : media.hasAlpha ? ' vis-alpha-media' : ''}${Math.abs(own / shape - 1) < 0.02 ? ' is-whole' : ''}`} style={{ flexGrow: shape, aspectRatio: shape }} aria-label={label} title={label} disabled={missing && !more} onClick={() => more ? onMore!() : onOpen(item)}>
    {lead && !loaded ? <NodeIcon kind={media.kind} /> : null}
    {/* Loaded is not yet painted: without the wait the film is black for a frame */}
    {failures < sources.length ? <img src={sources[failures]} alt="" loading="lazy" onLoad={event => { const shown = () => setLoaded(true); void event.currentTarget.decode().then(shown, shown) }} onError={() => setFailures(count => count + 1)} /> : lead ? null : <em>{title}</em>}
    {more ? <span className="is-more">+{more}</span> : video ? <span>{lead ? <SessionIcon kind="play" /> : null}{media.durationMs ? clipLength(media.durationMs) : null}</span> : null}
  </button>
}

function Waiting({ item, host, onOpen }: { item: HandOverWaiting; host: HandOverHost; onOpen(): void }) {
  const m = useMessages(handOverMessages)
  const format = useFormat()
  const count = format.number(item.count)
  const suggestion = item.kind === 'suggestion', arrived = item.kind === 'library'
  const title = item.title || (item.proposal === 'organize' ? m.organizeTitle : item.proposal === 'entity' ? m.entityTitle : item.proposal === 'memory' ? m.memoryTitle : m.untitledNode)
  const what = arrived ? m.waitingLibrary : item.kind === 'unstarted' ? m.waitingUnstarted : item.kind === 'failed' ? m.waitingFailed(count) : item.kind === 'unknown' ? m.waitingUnknown : item.proposal === 'timeline' ? m.waitingCut(count) : item.proposal === 'memory' ? m.waitingMemory(count) : m.waitingEdits(count)
  const nodeId = item.nodeId
  const act = suggestion ? host.review(item) : arrived ? item.media ? onOpen : undefined : nodeId && host.exists(nodeId) ? () => host.locate(nodeId) : undefined
  return <Row className={`is-${item.kind}`} icon={suggestion || arrived ? <NodeIcon kind={item.media?.kind ?? item.nodeKind ?? 'text'} /> : <StateIcon kind="warning" />}
    action={act ? <button type="button" aria-label={(suggestion ? m.review : arrived ? m.open : m.locate)(title)} onClick={act}>{suggestion ? m.reviewShort : arrived ? m.openShort : m.locateShort}</button> : null}>
    <p><b>{title}</b> <span>{what}</span></p>
  </Row>
}

/** Refusals of the same act on the same node are one line: an Agent often tries a second way. */
function mergedRefusals(refusals: readonly HandOverRefusal[]): HandOverRefusal[] {
  const merged = new Map<string, HandOverRefusal>()
  for (const refusal of refusals) {
    const key = refusal.target ? `${asked(refusal)}:${refusal.target.nodeId}` : `${refusal.reason}:${refusal.subject}`
    merged.set(key, { ...refusal, count: refusal.count + (merged.get(key)?.count ?? 0) })
  }
  return [...merged.values()]
}

/** Methods an Agent called and the rules that refused them, in the author's words. */
const ASKED: Record<string, 'askGenerate' | 'askBatch' | 'askDelete' | 'askDeleteWork' | 'askStartWork' | 'askMessageWork' | 'askChange' | 'askMedia'> = {
  'generation.submit': 'askGenerate', 'script.batch.start': 'askBatch', 'text.requestDelete': 'askDelete', 'work.requestDelete': 'askDeleteWork',
  'generation.regenerate': 'askGenerate', 'work.dispatch': 'askStartWork', 'work.activate': 'askStartWork', 'work.reply': 'askMessageWork', 'work.review': 'askMessageWork', 'canvas.apply': 'askChange', 'media.process': 'askMedia',
}
const WHY: Record<string, 'whyYours' | 'whyMedia' | 'whyAlways' | 'whySlot' | 'whyOther' | 'whyHeld' | 'whyAlready' | 'whyEnded' | 'whyToday'> = {
  'handover.author_required': 'whyYours', 'canvas.media_delete_protected': 'whyMedia', 'canvas.media_clear_protected': 'whyMedia', 'handover.always_only': 'whyAlways',
  'handover.no_slot': 'whySlot', 'handover.other_work': 'whyOther', 'handover.held': 'whyHeld', 'handover.already_requested': 'whyAlready', 'handover.ended': 'whyEnded', 'generation.daily_limit': 'whyToday',
}
const asked = (refusal: HandOverRefusal) => refusal.reason.startsWith('canvas.media_') ? 'askDelete' : ASKED[refusal.subject] ?? (refusal.reason === 'handover.always_only' ? 'askTool' : 'askOther')

function Refusal({ refusal }: { refusal: HandOverRefusal }) {
  const m = useMessages(handOverMessages)
  const { locale } = useLocale()
  const format = useFormat()
  const { reason, params = {}, target } = refusal
  const act = asked(refusal), why = WHY[reason]
  const what = act === 'askDelete' || act === 'askChange' ? m[act](target?.title) : m[act]
  const number = (key: string) => format.number(Number(params[key]))
  const kind = KINDS.find(kind => kind === params.kind)
  const text = reason === 'handover.limit' && kind ? m.wantedMore({ image: m.madeImage, video: m.madeVideo, audio: m.madeAudio }[kind](number('requested')), number('left'), kind)
    : why ? m.wantedBut(what, m[why]) : m.wantedReason(what, describeError({ message: m.refusalFallback, data: { reason, params } }, locale))
  return <Row>
    <p>{text}{refusal.count > 1 ? m.refusalTimes(format.number(refusal.count)) : ''}
      {act === 'askTool' ? <code title={refusal.subject}>{refusal.subject}</code> : null}</p>
  </Row>
}

function Row({ icon, action, className = '', role = 'listitem', children }: { icon?: ReactNode; action?: ReactNode; className?: string; role?: 'listitem' | 'group'; children: ReactNode }) {
  return <div role={role} className={`vis-report-row ${className}${action === undefined ? ' is-plain' : ''}`} tabIndex={-1}><span aria-hidden="true">{icon}</span>{children}{action}</div>
}

/** The first few rows, and the rest on request. The report lists only so many; `total` says how many there are. */
function Rows({ children, total = children.length }: { children: ReactNode[]; total?: number }) {
  const m = useMessages(handOverMessages)
  const format = useFormat()
  const { all, reveal, list } = useReveal()
  return <>
    <div ref={list} role="list" className="vis-report-rows">{all ? children : children.slice(0, ROWS_SHOWN)}</div>
    {!all && children.length > ROWS_SHOWN ? <button type="button" className="vis-report-more" onClick={() => reveal(ROWS_SHOWN)}>{m.showMore(format.number(total - ROWS_SHOWN))}</button>
      : total > children.length ? <p className="vis-report-more">{m.notListed(format.number(total - children.length))}</p> : null}
  </>
}

/** The button that shows the rest goes away, so the focus moves to the first thing it showed. */
function useReveal() {
  const [from, setFrom] = useState<number | null>(null)
  const list = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { if (from !== null) list.current?.querySelectorAll<HTMLElement>('.vis-report-tile, .vis-report-row')[from]?.focus() }, [from])
  return { all: from !== null, reveal: setFrom, list }
}

function Name({ nodeId, title, host }: { nodeId: string; title: string; host: HandOverHost }) {
  return host.exists(nodeId) ? <button type="button" className="vis-report-link" title={title} onClick={() => host.locate(nodeId)}>{title}</button> : <b title={title}>{title}</b>
}

const NODE_ICONS = ['image', 'video', 'audio', 'script', 'timeline', 'previz', 'scene'] as const
const NodeIcon = ({ kind }: { kind: string }) => <SessionIcon kind={NODE_ICONS.find(icon => icon === kind) ?? 'text'} />

function StateIcon({ kind }: { kind: 'done' | 'stopped' | 'warning' }) {
  return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {kind === 'done' ? <path d="m3 8 3 3 7-7" /> : kind === 'stopped' ? <rect x="4" y="4" width="8" height="8" rx="1" /> : <path d="M8 2 1 14h14L8 2ZM8 6v4m0 1v1" />}</svg>
}

/** Extreme shapes keep a usable tile; the picture inside is still shown whole. */
const ratioOf = ({ media }: Made) => media.width && media.height ? Math.min(3, Math.max(0.5, media.width / media.height)) : media.kind === 'video' ? 16 / 9 : 1

function clipLength(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000)), two = (value: number) => String(value).padStart(2, '0')
  return seconds >= 3600 ? `${Math.floor(seconds / 3600)}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}` : `${Math.floor(seconds / 60)}:${two(seconds % 60)}`
}
