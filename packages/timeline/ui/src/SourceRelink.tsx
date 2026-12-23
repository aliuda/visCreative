import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { isAudioTrack, isMainVideoTrack, isOverlayTrack, type MediaProxyView, type MediaSourceView, type RelinkCandidate, type RelinkIssue, type RelinkMatch, type TimelineDoc } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import type { TimelineDraft, TimelineEditorHost, TimelineRelinkHost } from './types'
import { timelineEditorMessages } from './messages'
import { relinkMessages } from './relink-messages'
import { timecode } from './model/geometry'
import { applyRelink, candidateKey, clipVersions, createSourceWatch, newRelinkSession, pastedPaths, pickedCandidate, proxyStoreOf, restores, scanSources, type RelinkOutcome, type RelinkPicks, type RelinkProgress } from './model/relink'
import { useMediaResources } from './model/resources'
import { focusEditor } from './model/shortcuts'
import './relink.css'

type Messages = ReturnType<typeof useMessages<(typeof relinkMessages)['en']>>
type Format = ReturnType<typeof useFormat>
/** Two decimals: refused lengths differ by more than 50 ms, so they never read the same */
const seconds = (ms: number, f: Format) => f.number(Math.round(ms / 10) / 100)

/**
 * RFC 0058 2.4: the offline sources notice and the relink dialog. The editor mounts it once, only for hosts with the
 * seam. It reports offline versions through useMediaResources(host).setOffline, which marks their clips, and applies a
 * relink with draft.replace(relinkTimeline(...).doc, draft.latest().doc), so it is one revision and one undo step.
 */
export function SourceRelink({ host, relink, draft, locked, readOnly }: { host: TimelineEditorHost; relink: TimelineRelinkHost; draft: TimelineDraft; locked: ReadonlySet<string>; readOnly: boolean }) {
  const m = useMessages(relinkMessages)
  const f = useFormat()
  const resources = useMediaResources(host)
  const [offline, setOffline] = useState<readonly MediaSourceView[]>([])
  const [open, setOpen] = useState(false)
  const notice = useRef<HTMLDivElement>(null)
  const watch = useRef<ReturnType<typeof createSourceWatch> | null>(null)
  const versions = useMemo(() => clipVersions(draft.doc), [draft.doc])
  const latest = useRef(versions)
  latest.current = versions
  useEffect(() => {
    const current = createSourceWatch(relink, sources => {
      resources.setOffline(new Set(sources.map(source => source.assetVersionId)))
      setOffline(sources)
    })
    watch.current = current
    current.update(latest.current)
    return () => { current.dispose(); watch.current = null }
  }, [relink, resources])
  useEffect(() => watch.current?.update(versions), [versions])
  // The answer for a new cut takes a moment; a source no clip uses any more is not offline for this cut
  const shown = offline.filter(source => versions.includes(source.assetVersionId))
  const close = () => {
    setOpen(false)
    // The Relink button is gone once nothing is offline, and focus must not fall out of the editor
    const button = notice.current?.querySelector('button')
    if (button) button.focus()
    else restoreFocus.current?.()
  }
  const restoreFocus = useRef<(() => void) | null>(null)
  return <>
    {shown.length ? <div ref={notice} className="vis-tl-relink-notice">
      <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M8 2 1.5 13.5h13ZM8 6.5v3.2M8 11.6v.1" /></svg>
      <span role="status">{m.offline(f.number(shown.length), shown.length === 1)}</span>
      <button type="button" aria-haspopup="dialog" disabled={readOnly} onClick={event => { restoreFocus.current = focusEditor(event.currentTarget); setOpen(true) }}>{m.open}</button>
    </div> : null}
    {open ? <RelinkDialog host={host} relink={relink} draft={draft} locked={locked} offline={shown} recheck={() => void watch.current?.check()} onClose={close} /> : null}
  </>
}

type Scan = { status: 'scanning' | 'ready' | 'failed'; matches: ReadonlyMap<string, RelinkMatch>; files: number; truncated: boolean; error?: unknown; paths: readonly string[] }

function RelinkDialog({ host, relink, draft, locked, offline, recheck, onClose }: {
  host: TimelineEditorHost; relink: TimelineRelinkHost; draft: TimelineDraft; locked: ReadonlySet<string>
  offline: readonly MediaSourceView[]; recheck(): void; onClose(): void
}) {
  const m = useMessages(relinkMessages)
  const f = useFormat()
  const { locale } = useLocale()
  const titleId = useId()
  const dialog = useRef<HTMLDivElement>(null)
  const pathInput = useRef<HTMLInputElement>(null)
  const session = useRef(newRelinkSession()).current
  const [paths, setPaths] = useState<readonly string[]>([])
  const [typed, setTyped] = useState('')
  const [picking, setPicking] = useState(false)
  const [pickNote, setPickNote] = useState<'unsupported' | { error: unknown } | null>(null)
  const [picks, setPicks] = useState<RelinkPicks>(new Map())
  const [result, setScan] = useState<Scan>({ status: 'scanning', matches: new Map(), files: 0, truncated: false, paths })
  // The effect that starts a search runs after the render with the new places, which must not show the old answer as theirs
  const scan: Scan = result.paths === paths ? result : { ...result, status: 'scanning' }
  const [applying, setApplying] = useState<{ progress?: RelinkProgress; stopping?: true } | null>(null)
  const [outcome, setOutcome] = useState<RelinkOutcome | null>(null)
  // While files come back the offline list shrinks; the rows on screen stay until the work is over
  const frozen = useRef(offline)
  if (!applying) frozen.current = offline
  const sources = frozen.current
  const latest = useRef({ host, draft, locked })
  latest.current = { host, draft, locked }
  const mounted = useRef(true)
  const stop = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => { pathInput.current?.focus() }, [])
  // A step that replaces the focused button would drop the focus behind the dialog, where its keys are not heard
  useEffect(() => { if (!dialog.current?.contains(document.activeElement)) dialog.current?.focus({ preventScroll: true }) })

  // Sources that came back need no new search; one that went offline meanwhile does
  const scanned = useRef<readonly string[]>([])
  const unseen = sources.map(source => source.assetVersionId).filter(id => !scanned.current.includes(id)).join('\n')
  useEffect(() => {
    const ids = sources.map(source => source.assetVersionId)
    if (!ids.length) return
    let live = true
    scanned.current = ids
    setScan(previous => ({ ...previous, status: 'scanning', paths }))
    scanSources(relink, ids, paths, () => !live).then(result => {
      if (live && result) setScan({ status: 'ready', matches: new Map(result.matches.map(match => [match.assetVersionId, match])), files: result.files, truncated: result.truncated, paths })
    }, error => { if (live) setScan(previous => ({ ...previous, status: 'failed', error, paths })) })
    return () => { live = false; scanned.current = [] }
  }, [relink, paths, unseen])

  const addPaths = (next: readonly string[]) => {
    if (!next.length) return
    setTyped('')
    setPickNote(null)
    setOutcome(null)
    setPaths(previous => [...new Set([...previous, ...next])])
  }
  const pick = async () => {
    setPicking(true)
    setPickNote(null)
    try {
      const chosen = await relink.pickFolder()
      if (typeof chosen === 'string') addPaths([chosen])
      else if (chosen) setPickNote('unsupported')
    } catch (error) { setPickNote({ error }) }
    finally { setPicking(false) }
  }
  const choose = (assetVersionId: string, key: string | null) => {
    setOutcome(null)
    setPicks(previous => new Map(previous).set(assetVersionId, key))
  }
  const choices = sources.flatMap(source => {
    const candidate = pickedCandidate(scan.matches.get(source.assetVersionId), picks)
    return candidate ? [{ source, candidate }] : []
  })
  const apply = async () => {
    stop.current = false
    setOutcome(null)
    setApplying({})
    const result = await applyRelink(choices, {
      relink, session, draft: () => latest.current.draft, locked: () => latest.current.locked, nodes: () => latest.current.host.nodes,
      cancelled: () => stop.current || !mounted.current,
      progress: progress => { if (mounted.current) setApplying(previous => ({ ...previous, progress })) },
    })
    if (!mounted.current) return
    setApplying(null)
    setOutcome(result)
    recheck()
  }
  const requestStop = () => { stop.current = true; setApplying(previous => previous && { ...previous, stopping: true }) }
  const progressText = ({ progress, stopping }: NonNullable<typeof applying>) => {
    if (stopping) return m.stopping
    if (!progress) return m.starting
    if (progress.step === 'place') return m.placing
    return m[progress.step === 'restore' ? 'restoring' : 'importing'](f.number(progress.index + 1), f.number(progress.total), progress.name ?? m.unnamed)
  }
  const uses = (id: string) => draft.doc.tracks.reduce((sum, track) => sum + track.clips.filter(clip => clip.source.assetVersionId === id).length, 0)
  const done = outcome?.status === 'done'
  const addsFiles = choices.some(({ candidate }) => !restores(candidate) && (candidate.from.type === 'file' || !candidate.from.nodeId))

  return <div className="vis-tl-review-backdrop vis-tl-relink-backdrop" onMouseDown={event => {
    // A press on the backdrop would focus the editor behind, where Escape no longer reaches this dialog
    if (event.target !== event.currentTarget) return
    event.preventDefault()
    dialog.current?.focus({ preventScroll: true })
  }}>
    <div ref={dialog} tabIndex={-1} className="vis-tl-review-dialog vis-tl-relink" role="dialog" aria-modal="true" aria-labelledby={titleId}
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
        event.preventDefault()
        event.stopPropagation()
        // Escape never leaves work running unseen: it asks to stop, and closes once nothing runs
        if (applying) requestStop()
        else onClose()
      }}>
      <h2 id={titleId}>{done ? m.doneTitle : m.title}</h2>
      {done ? <div className="vis-tl-relink-done" role="status">
        {outcome.restored.length ? <p>{m.doneRestored(f.number(outcome.restored.length), outcome.restored.length === 1)}</p> : null}
        {outcome.relinked.length ? <p>{m.doneRelinked(f.number(outcome.relinked.length), f.number(outcome.clips), outcome.relinked.length === 1, outcome.clips === 1)}</p> : null}
        {outcome.placed ? <p>{m.donePlaced(f.number(outcome.placed), outcome.placed === 1)}</p> : null}
        <p>{offline.length ? m.stillOffline(f.number(offline.length), offline.length === 1) : m.allOnline}</p>
      </div> : !sources.length ? <p role="status">{m.allOnline}</p> : <>
        <p>{m.intro}</p>
        <div className="vis-tl-relink-paths">
          <input ref={pathInput} aria-label={m.path} placeholder={m.pathPlaceholder} value={typed} spellCheck={false} disabled={!!applying}
            onChange={event => setTyped(event.target.value)}
            onPaste={event => {
              // An input would join several copied paths into one that exists nowhere
              const pasted = pastedPaths(event.clipboardData.getData('text'))
              if (pasted.length < 2) return
              event.preventDefault()
              addPaths(pasted)
            }}
            onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); addPaths(pastedPaths(typed)) } }} />
          <button type="button" disabled={!typed.trim() || !!applying} onClick={() => { addPaths(pastedPaths(typed)); pathInput.current?.focus() }}>{m.addPath}</button>
          <button type="button" disabled={picking || !!applying} onClick={() => void pick()}>{m.chooseFolder}</button>
        </div>
        {pickNote ? <p className="vis-tl-relink-note" role={pickNote === 'unsupported' ? 'status' : 'alert'}>{pickNote === 'unsupported' ? m.pickerUnsupported : describeError(pickNote.error, locale)}</p> : null}
        {paths.length ? <ul className="vis-tl-relink-places" aria-label={m.places}>
          {paths.map(path => <li key={path}><code title={path}>{path}</code>
            <button type="button" aria-label={m.removePlace(path)} title={m.removePlace(path)} disabled={!!applying} onClick={() => setPaths(previous => previous.filter(item => item !== path))}>&#215;</button></li>)}
        </ul> : null}
        {scan.status === 'failed' ? <p className="vis-tl-relink-error" role="alert">{m.scanFailed(describeError(scan.error, locale))}</p>
          : <p className="vis-tl-relink-note" role="status">{scan.status === 'scanning' ? paths.length ? m.scanning : m.scanningProject
            : <>{paths.length ? m.scanned(f.number(scan.files), scan.files === 1) : null}{scan.truncated ? ` ${m.truncated}` : null}</>}</p>}
        <ul className="vis-tl-relink-sources" aria-label={m.sources} aria-busy={scan.status === 'scanning'}>
          {sources.map(source => <SourceRow key={source.assetVersionId} source={source} match={scan.matches.get(source.assetVersionId)} uses={uses(source.assetVersionId)}
            picked={choices.find(choice => choice.source === source)?.candidate} disabled={!!applying} onChoose={key => choose(source.assetVersionId, key)} m={m} f={f} />)}
        </ul>
        {addsFiles ? <p className="vis-tl-relink-note">{m.nodesStay}</p> : null}
        {outcome ? <Problem outcome={outcome} doc={draft.doc} sources={sources} host={host} onExclude={id => choose(id, null)} m={m} f={f} /> : null}
        {applying ? <p className="vis-tl-relink-note" role="status">{progressText(applying)}</p> : null}
      </>}
      <div className="vis-tl-review-dialog-actions">
        {done || !sources.length ? <button type="button" className="is-primary" onClick={onClose}>{m.close}</button> : <>
          {applying ? <button type="button" disabled={applying.stopping} onClick={requestStop}>{m.stop}</button> : <button type="button" onClick={onClose}>{m.cancel}</button>}
          <button type="button" className="is-primary" disabled={!choices.length || !!applying || scan.status === 'scanning'} onClick={() => void apply()}>{choices.length ? m.apply(f.number(choices.length)) : m.applyNone}</button>
        </>}
      </div>
    </div>
  </div>
}

/** What agrees and what contradicts, in words; a fact either side does not know is in neither */
function evidence(source: MediaSourceView, candidate: RelinkCandidate, m: Messages, f: Format) {
  const names = { content: m.sameContent, name: m.sameName, duration: m.sameDuration, timecode: m.sameTimecode }
  const digits = (timecode: string | undefined) => timecode?.replace(/[;.,]/g, ';')
  return {
    matched: candidate.matched.map(item => names[item]),
    conflicts: candidate.conflicts.map(item => item === 'duration' ? m.otherDuration(seconds(candidate.durationMs ?? 0, f), seconds(source.durationMs ?? 0, f))
      // The same label counts other frames at another rate
      : item === 'timecode' ? digits(candidate.startTimecode) === digits(source.startTimecode) ? m.otherRate(f.number(candidate.fps ?? 0), f.number(source.fps ?? 0))
        : m.otherTimecode(candidate.startTimecode ?? '', source.startTimecode ?? '')
      : m.otherName),
  }
}

function SourceRow({ source, match, uses, picked, disabled, onChoose, m, f }: {
  source: MediaSourceView; match: RelinkMatch | undefined; uses: number; picked: RelinkCandidate | undefined; disabled: boolean
  onChoose(key: string | null): void; m: Messages; f: Format
}) {
  const group = useId()
  const name = source.name ?? m.untitled
  return <li>
    <div className="vis-tl-relink-source">
      <strong title={name}>{name}</strong>
      <span>{m[source.state === 'damaged' ? 'damaged' : 'missing']} · {m.usedBy(f.number(uses), uses === 1)}</span>
      {match ? <span className={`vis-tl-relink-state is-${match.state}`}>{m[match.state]}</span> : null}
    </div>
    {match?.state === 'ambiguous' ? <p className="vis-tl-relink-note">{m.ambiguousHint}</p> : match?.state === 'none' ? <p className="vis-tl-relink-note">{m.noneHint}</p> : null}
    {match?.candidates.length ? <fieldset disabled={disabled} aria-label={name}>
      {match.candidates.map(candidate => {
        const key = candidateKey(candidate)
        const { matched, conflicts } = evidence(source, candidate, m, f)
        return <label key={key}>
          <input type="radio" name={group} checked={!!picked && candidateKey(picked) === key} onChange={() => onChoose(key)} />
          <span className="vis-tl-relink-candidate">
            <span className="vis-tl-relink-file">{candidate.name ?? m.unnamed}</span>
            <span className="vis-tl-relink-path">{candidate.from.type === 'file' ? candidate.from.path : m.inProject}</span>
            {matched.length ? <span className="vis-tl-relink-matched"><b>{m.matches}</b> {matched.join(' · ')}</span> : null}
            {conflicts.length ? <span className="vis-tl-relink-conflicts"><b>{m.differs}</b> {conflicts.join(' · ')}</span> : null}
            {restores(candidate) ? <span className="vis-tl-relink-path">{m.restoreHint}</span> : null}
          </span>
        </label>
      })}
      <label><input type="radio" name={group} checked={!picked} onChange={() => onChoose(null)} /><span>{m.leaveOffline}</span></label>
    </fieldset> : null}
  </li>
}

/** Why the cut did not change, and what the author can do about it */
function Problem({ outcome, doc, sources, host, onExclude, m, f }: {
  outcome: Exclude<RelinkOutcome, { status: 'done' }> | RelinkOutcome; doc: TimelineDoc; sources: readonly MediaSourceView[]; host: TimelineEditorHost
  onExclude(assetVersionId: string): void; m: Messages; f: Format
}) {
  const em = useMessages(timelineEditorMessages)
  const { locale } = useLocale()
  const trackName = (id: string) => {
    const track = doc.tracks.find(track => track.id === id)
    if (!track) return id
    if (track.name) return track.name
    if (isMainVideoTrack(track)) return em.video
    if (isOverlayTrack(track)) return em.overlay(f.number(doc.tracks.filter(isOverlayTrack).indexOf(track) + 1))
    const index = doc.tracks.filter(isAudioTrack).indexOf(track)
    return [em.music, em.soundEffects, em.voice][index] ?? em.audio(f.number(index + 1))
  }
  const sourceName = (id: string) => sources.find(source => source.assetVersionId === id)?.name ?? m.untitled
  if (outcome.status === 'done') return null
  if (outcome.status === 'cancelled') return <p className="vis-tl-relink-note" role="status">{m.stopped}</p>
  if (outcome.status === 'refused') {
    const issueText = (issue: RelinkIssue) => {
      const track = doc.tracks.find(track => track.clips.some(clip => clip.id === issue.clipId))
      const clip = track?.clips.find(clip => clip.id === issue.clipId)
      const title = host.nodes.find(node => node.nodeId === clip?.source.nodeId)?.title ?? sourceName(issue.fromAssetVersionId)
      const reason = issue.reason === 'source_too_short' ? m.tooShort(seconds(issue.needMs ?? 0, f), seconds(issue.haveMs ?? 0, f)) : issue.reason === 'kind_mismatch' ? m.kindMismatch : m.durationMissing
      return { place: m.clipAt(title, track ? trackName(track.id) : '', timecode(clip?.startMs ?? 0, doc.output?.fps ?? 30, f.number)), reason }
    }
    return <div className="vis-tl-relink-error" role="alert">
      <p>{m.refused}</p>
      <ul>{outcome.issues.map(issue => { const { place, reason } = issueText(issue); return <li key={issue.clipId}>{place}: {reason}</li> })}</ul>
      <div className="vis-tl-relink-exclude">{[...new Set(outcome.issues.map(issue => issue.fromAssetVersionId))].map(id =>
        <button type="button" key={id} onClick={() => onExclude(id)}>{m.exclude(sourceName(id))}</button>)}</div>
    </div>
  }
  return <div className="vis-tl-relink-error" role="alert">
    <p>{outcome.status === 'locked' ? m.locked(outcome.trackIds.map(trackName).join(', '))
      : outcome.status === 'failed' ? outcome.name ? m.failedFile(outcome.name, describeError(outcome.error, locale)) : m.failed(describeError(outcome.error, locale))
      : m[outcome.status]}</p>
    {outcome.status === 'failed' ? <p>{m.unchanged}</p> : null}
  </div>
}

const NO_PROXIES: ReadonlyMap<string, MediaProxyView> = new Map()
const never = () => () => {}

/** RFC 0058 2.4: preview proxies of these originals; empty on hosts without the seam */
export function useProxies(relink: TimelineRelinkHost | undefined, assetVersionIds: readonly string[]) {
  const store = relink ? proxyStoreOf(relink) : undefined
  const ids = [...new Set(assetVersionIds)].sort().join('\n')
  useEffect(() => store && ids ? store.watch(ids.split('\n')) : undefined, [store, ids])
  const read = store?.snapshot ?? (() => NO_PROXIES)
  return useSyncExternalStore(store?.subscribe ?? never, read, read)
}

const stateOf = ({ state }: MediaProxyView) => state === 'ready' ? 'ready' : state === 'none' ? 'none' : 'busy'
export const proxyTitle = (proxy: MediaProxyView, m: Messages) => ({ none: m.proxyNoneTitle, busy: m.proxyBusyTitle, ready: m.proxyReadyTitle })[stateOf(proxy)]

/** Most footage plays well without a proxy, so only one that exists or is being made is worth a mark on a card */
export const hasProxy = (proxy: MediaProxyView | undefined): proxy is MediaProxyView => !!proxy && proxy.state !== 'none'

/** On a card that names its state itself (proxyTitle as its description), so a screen reader hears it once */
export function ProxyBadge({ proxy }: { proxy: MediaProxyView }) {
  const m = useMessages(relinkMessages)
  const state = stateOf(proxy) === 'ready' ? 'ready' : 'busy'
  return <span className={`vis-tl-proxy-badge is-${state}`} title={proxyTitle(proxy, m)} aria-hidden="true"><i />{state === 'ready' ? m.proxyReady : m.proxyBusy}</span>
}

/** The proxies of the source in the monitor: their size, clearing them, and that exports never use them */
export function ProxyControl({ relink, assetVersionId, active }: { relink: TimelineRelinkHost; assetVersionId: string; active: boolean }) {
  const m = useMessages(relinkMessages)
  const f = useFormat()
  const { locale } = useLocale()
  const proxy = useProxies(relink, active ? [assetVersionId] : []).get(assetVersionId)
  const [clearing, setClearing] = useState(false)
  const [result, setResult] = useState<{ freedBytes: number } | { error: unknown } | null>(null)
  if (!proxy) return null
  const state = stateOf(proxy)
  const clear = async () => {
    setClearing(true)
    setResult(null)
    try { setResult({ freedBytes: await proxyStoreOf(relink).clear([assetVersionId]) }) } catch (error) { setResult({ error }) }
    finally { setClearing(false) }
  }
  return <div className="vis-tl-proxy-control">
    {/* Files that could not be removed are never used again but still take up space, so their size stays and Clear tries again */}
    <span>{state === 'busy' ? proxy.bytes ? m.proxyBusySize(f.bytes(proxy.bytes)) : m.proxyBusyTitle : state === 'ready' || proxy.bytes ? m.proxySize(f.bytes(proxy.bytes)) : m.proxyNoneTitle}</span>
    {/* Kept focusable while it works: a disabled button would drop the focus out of the monitor and its keys */}
    {proxy.bytes || clearing ? <button type="button" aria-disabled={clearing} onClick={() => { if (!clearing) void clear() }}>{clearing ? m.clearing : m.clearProxies}</button> : null}
    <span>{m.exportOriginal}</span>
    {result ? <span role={'error' in result ? 'alert' : 'status'}>{'error' in result ? m.clearFailed(describeError(result.error, locale)) : result.freedBytes ? m.cleared(f.bytes(result.freedBytes)) : m.clearedNothing}</span> : null}
  </div>
}
