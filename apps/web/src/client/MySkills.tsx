import { projectHoldsSkillName, SkillContent, type LibrarySkill, type MethodParams, type MethodResult, type ReferenceSkill, type ReferenceSkillId, type SkillDraft, type SkillView } from '@vis/protocol'
import { CloseIcon, describeError, IconButton, Switch, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { GlobalSkillState, SkillCopyBadges } from '@vis/workbench-ui'
import { mySkillsMessages } from './messages'
import { BackIcon, RefreshIcon } from './settings-icons'
import { isFocusable } from './settings-focus'
import './my-skills.css'

type Rpc = { call<T = any>(method: string, params?: any): Promise<T>; onSkillsChanged?(listener: () => void): () => void }
/** global is read together with the revision, so what the page promises and what it acknowledges on save are about the same version. */
type Editor = { draftId?: string; skillId?: string; revision: number; global: boolean; name: string; description: string; body: string }
type Library = MethodResult<'skill.libraryList'>
/** What just happened on the list. skillId is the saved skill it is about, as the daemon returned it. */
type Notice = { kind: 'copied' | 'alreadyOwn'; name: string; skillId: string } | { kind: 'used' | 'discarded' | 'draftDecided' | 'copyGone' | 'copiedUnread' }
type Focus = { kind: 'heading' } | { kind: 'saved'; skillId: string } | { kind: 'example'; referenceId: ReferenceSkillId; skillId: string; top: number | undefined }
const rid = () => `web-${crypto.randomUUID()}`
const reasonOf = (error: unknown) => (error as { data?: { reason?: unknown } } | null)?.data?.reason

export function MySkills({ rpc, active, spaceId, onDirtyChange, onUsed, draftId }: { rpc: Rpc; active: boolean; spaceId?: string; onDirtyChange(dirty: boolean): void; onUsed?(): void; draftId?: string | undefined }) {
  const m = useMessages(mySkillsMessages)
  const { locale } = useLocale()
  const format = useFormat()
  const prefix = useId()
  const [list, setList] = useState<Library>({ skills: [], drafts: [] })
  const [project, setProject] = useState<MethodResult<'skill.list'> | null>(null)
  const copies = project?.skills.filter(skill => skill.copy) ?? []
  const upload = useRef<HTMLInputElement>(null)
  const section = useRef<HTMLElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const [pendingGlobal, setPendingGlobal] = useState<{ skillId: string; enabled: boolean } | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [editor, setEditor] = useState<Editor | null>(null)
  const [base, setBase] = useState<Editor | null>(null)
  const [busy, setBusy] = useState(false)
  // Reading and acting fail separately: a list that could not refresh must not look like a save that did not happen
  const [readError, setReadError] = useState<unknown>(null)
  const [projectError, setProjectError] = useState<unknown>(null)
  const [error, setError] = useState<unknown>(null)
  const [saved, setSaved] = useState(false)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [focus, setFocus] = useState<Focus | null>(null)
  const [examplesOpen, setExamplesOpen] = useState(false)
  const [previewing, setPreviewing] = useState<ReferenceSkillId | null>(null)
  // Kept until the daemon answers, so retrying after a lost response returns the first copy instead of a conflict
  const installs = useRef(new Map<ReferenceSkillId, { requestId: string; visit: number }>())
  // Set before anything is awaited: a second activation in the same frame must not send a second request
  const installing = useRef(new Set<ReferenceSkillId>())
  const generation = useRef(0)
  const dirty = JSON.stringify(editor) !== JSON.stringify(base)
  const valid = editor && SkillContent.safeParse(editor).success
  useEffect(() => { onDirtyChange(dirty) }, [dirty, onDirtyChange])
  // Whether the author still looks at the list; an answer that comes later must not move their focus
  const onList = useRef(false)
  onList.current = active && !editor

  // Reads can answer out of order. The page shows the latest one started that has arrived, and callers get that same list: it was
  // read after the change they made. Visits end when the page is left; an answer for an earlier visit is dropped.
  const reads = useRef<{ started: number; shown: number; visit: number; library?: Library }>({ started: 0, shown: 0, visit: 0 })
  async function refresh(): Promise<Library | undefined> {
    const { visit } = reads.current
    const attempt = ++reads.current.started
    const [library, own] = await Promise.allSettled([rpc.call<Library>('skill.libraryList', {}), spaceId ? rpc.call<MethodResult<'skill.list'>>('skill.list', { spaceId }) : Promise.resolve(null)])
    if (visit !== reads.current.visit) return undefined
    if (attempt < reads.current.shown) return reads.current.library
    if (library.status === 'rejected') throw library.reason
    const result = library.value
    reads.current.shown = attempt
    reads.current.library = result
    // Nothing may point at a skill that is gone, or keep saying that a list did not refresh
    setNotice(notice => notice && ('skillId' in notice ? !result.skills.some(skill => skill.skillId === notice.skillId) : notice.kind === 'copiedUnread') ? null : notice)
    // The library is the author's own; a project that cannot be read must not hide it
    if (own.status === 'fulfilled') setProject(own.value)
    setProjectError(own.status === 'rejected' ? own.reason : null)
    // A copy that already shows up is settled; replaying its request after the author deletes it would return the deleted one
    for (const reference of result.references ?? []) {
      const asked = installs.current.get(reference.referenceId)
      if (!asked || !reference.shadowedBy || installing.current.has(reference.referenceId)) continue
      installs.current.delete(reference.referenceId)
      if (asked.visit !== visit) continue
      // Its answer was lost. A name in the list does not prove who made it, so this says only that it is there
      setError(null)
      setNotice({ kind: 'alreadyOwn', name: result.skills.find(skill => skill.skillId === reference.shadowedBy)?.name ?? reference.name, skillId: reference.shadowedBy })
    }
    setList(result); setLoaded(true); setReadError(null)
    return result
  }
  const reread = () => { void refresh().catch(setReadError) }
  useEffect(() => {
    if (!active) return
    reread()
    const unsubscribe = rpc.onSkillsChanged?.(reread)
    return () => { reads.current.visit++; setNotice(null); unsubscribe?.() }
  }, [active, rpc, spaceId])

  // A draft asked for from outside opens once, from the first list read after that. Back, edits and later reads never reopen it.
  const wantedDraft = useRef<string | undefined>(undefined)
  useEffect(() => { wantedDraft.current = draftId }, [draftId])
  useEffect(() => {
    const wanted = wantedDraft.current
    if (!wanted || !active || !loaded) return
    wantedDraft.current = undefined
    const draft = list.drafts.find(item => item.draftId === wanted)
    if (draft) openDraft(draft)
    else setNotice({ kind: 'draftDecided' })
  }, [draftId, active, loaded, list])

  // After React shows the page or row it is about, and only while the author is still on it
  useLayoutEffect(() => {
    if (!focus || !active) return
    if (focus.kind === 'heading') { heading.current?.focus({ preventScroll: true }); return }
    if (!onList.current) return
    // The button that took over from Copy, and only while it opens the skill this is about
    const row = section.current?.querySelector<HTMLElement>(focus.kind === 'saved' ? `[data-skill="${CSS.escape(focus.skillId)}"]` : `[data-example="${CSS.escape(focus.referenceId)}"]`)
    const target = row?.querySelector<HTMLElement>(focus.kind === 'saved' ? '[data-row-focus]' : `[data-row-focus="${CSS.escape(focus.skillId)}"]`)
    if (!row || !target) return
    if (focus.kind === 'saved') {
      row.scrollIntoView({ block: 'center' })
      target.focus({ preventScroll: true })
      row.classList.remove('is-shown')
      void row.offsetWidth
      row.classList.add('is-shown')
      return
    }
    // The new saved row pushed the examples down: keep the one the author is looking at where it was
    const pane = row.closest<HTMLElement>('.provider-settings-content')
    if (pane && focus.top !== undefined) pane.scrollTop += row.getBoundingClientRect().top - focus.top
    const current = document.activeElement
    if (isFocusable(target) && (!current || current === document.body || row.contains(current))) target.focus({ preventScroll: true })
  }, [focus])

  function edit(value: Editor) { setEditor(value); setSaved(false) }
  function canLeave() { return !dirty || window.confirm(m.leaveEdits) }
  function select(value: Editor | null, next: Focus | null = { kind: 'heading' }) {
    generation.current++
    setEditor(value); setBase(value); setError(null); setSaved(false); setNotice(null); setFocus(next)
  }
  const back = () => { if (canLeave()) select(null, editor?.skillId ? { kind: 'saved', skillId: editor.skillId } : { kind: 'heading' }) }
  function openDraft(draft: SkillDraft) {
    if (canLeave()) select({ draftId: draft.draftId, revision: draft.revision, global: false, name: draft.name, description: draft.description, body: draft.body })
  }
  /** Also reopens the newest version over a stale editor; whatever is typed stays until that version has been read. */
  async function openSkill({ skillId }: Pick<LibrarySkill, 'skillId'>) {
    if (busy || !canLeave()) return
    const attempt = ++generation.current
    setBusy(true)
    setError(null)
    try {
      const value = await rpc.call<MethodResult<'skill.libraryGet'>>('skill.libraryGet', { skillId })
      if (attempt === generation.current) select({ skillId: value.skillId, revision: value.revision, global: value.global === true, name: value.name, description: value.description, body: value.body })
    } catch (error) { if (attempt === generation.current) setError(error) } finally { setBusy(false) }
  }
  async function save() {
    if (!editor || !valid || busy) return
    setBusy(true)
    setError(null)
    try {
      const { revision, global, ...content } = editor
      const result = await rpc.call<MethodResult<'skill.librarySave'>>('skill.librarySave', { ...content, requestId: rid(), expectedRevision: revision, ...(global ? { globalAware: true as const } : {}) } satisfies MethodParams<'skill.librarySave'>)
      select({ skillId: result.skillId, revision: result.revision, global: result.global === true, name: editor.name.trim(), description: editor.description.trim(), body: editor.body }, null)
      setSaved(true)
      onUsed?.()
      reread()
    } catch (error) { setError(error) } finally { setBusy(false) }
  }
  async function discard() {
    if (!editor || busy) return
    if (editor.draftId && !window.confirm(m.discardConfirm)) return
    setBusy(true)
    setError(null)
    try {
      if (editor.draftId) await rpc.call('skill.discardDraft', { draftId: editor.draftId, expectedRevision: editor.revision })
      select(null, editor.skillId ? { kind: 'saved', skillId: editor.skillId } : { kind: 'heading' })
      setNotice({ kind: 'discarded' })
      reread()
    } catch (error) { setError(error) } finally { setBusy(false) }
  }
  async function copyReference(reference: ReferenceSkill) {
    const { referenceId } = reference
    const { visit } = reads.current
    if (busy || installing.current.has(referenceId)) return
    installing.current.add(referenceId)
    const requestId = installs.current.get(referenceId)?.requestId ?? rid()
    installs.current.set(referenceId, { requestId, visit })
    setBusy(true)
    setError(null)
    setNotice(null)
    const top = section.current?.querySelector(`[data-example="${CSS.escape(referenceId)}"]`)?.getBoundingClientRect().top
    const name = m.referenceTitle(referenceId, reference.name)
    try {
      let copy: LibrarySkill
      try {
        copy = await rpc.call<MethodResult<'skill.installReference'>>('skill.installReference', { requestId, referenceId } satisfies MethodParams<'skill.installReference'>)
      } catch (error) {
        const failure = error as { code?: unknown } | null
        if (failure?.code !== 'unavailable') installs.current.delete(referenceId)
        if (visit !== reads.current.visit) return
        if (reasonOf(error) !== 'skill.library_name_conflict') { setError(error); return }
        // Another window made a skill of this name first. The shared error text is about project copies, so say it here.
        const own = (await refresh())?.references?.find(item => item.referenceId === referenceId)?.shadowedBy
        if (visit !== reads.current.visit || !onList.current) return
        setNotice(own ? { kind: 'alreadyOwn', name, skillId: own } : { kind: 'copyGone' })
        if (own) setFocus({ kind: 'example', referenceId, skillId: own, top })
        return
      }
      installs.current.delete(referenceId)
      // Asked for on a visit that has ended: the list shows it, and what happened back then is not news on this visit
      if (visit !== reads.current.visit) { reread(); return }
      // From here the copy exists, whatever happens to the list
      let current: Library | undefined
      try { current = await refresh() } catch (error) {
        if (visit !== reads.current.visit) return
        setReadError(error); setNotice({ kind: 'copiedUnread' }); return
      }
      if (!current || !onList.current) return
      if (!current.skills.some(skill => skill.skillId === copy.skillId)) { setNotice({ kind: 'copyGone' }); return }
      setNotice({ kind: 'copied', name, skillId: copy.skillId })
      setFocus({ kind: 'example', referenceId, skillId: copy.skillId, top })
    } catch (error) { setReadError(error) } finally {
      installing.current.delete(referenceId)
      setBusy(false)
    }
  }
  async function run(action: () => Promise<void>, done?: Notice) {
    if (busy) return
    setBusy(true); setError(null); setNotice(null)
    try {
      await action()
      onUsed?.()
      if (done) setNotice(done)
      await refresh().catch(setReadError)
    } catch (error) { setError(error) } finally { setBusy(false) }
  }
  async function mutateCopy(skill: SkillView, method: 'copyUpdate' | 'copyReset' | 'copyPublish') {
    if (!spaceId || !skill.copy) return
    if (method !== 'copyPublish' && skill.copy.edited && !window.confirm(m.replaceConfirm)) return
    const entry = list.skills.find(entry => entry.skillId === skill.copy!.skillId)
    if (method === 'copyPublish' && entry?.global && !window.confirm(m.publishGlobalConfirm)) return
    await run(async () => { await rpc.call(`skill.${method}`, { requestId: rid(), spaceId, path: skill.path, expectedHash: skill.copy!.currentHash, ...(entry ? { expectedRevision: entry.revision } : {}), ...(method === 'copyPublish' ? { origin: { skillId: skill.copy!.skillId, version: skill.copy!.version }, ...(entry?.global ? { globalAware: true } : {}) } : {}) }) })
  }
  async function importFiles(files: File[]) {
    await run(async () => {
      const values = await Promise.all(files.map(async file => ({ filename: file.name, content: await file.text() })))
      await rpc.call('skill.importDrafts', { requestId: rid(), files: values })
    })
  }
  function saveFile(filename: string, content: string) {
    const url = URL.createObjectURL(new Blob([content], { type: 'text/markdown;charset=utf-8' }))
    const anchor = document.createElement('a'); anchor.href = url; anchor.download = filename; anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  async function download(skill: LibrarySkill) {
    await run(async () => {
      const result = await rpc.call<MethodResult<'skill.export'>>('skill.export', { skillId: skill.skillId })
      saveFile(result.filename, result.content)
    })
  }
  const row = (skill: LibrarySkill) => {
    const inProject = project?.globals?.find(item => item.skillId === skill.skillId)
    const blocked = Boolean(project && projectHoldsSkillName(project, skill.name))
    const checked = pendingGlobal?.skillId === skill.skillId ? pendingGlobal.enabled : skill.global === true
    return <li key={skill.skillId} data-skill={skill.skillId}>
      <button type="button" data-row-focus className="my-skills-open" disabled={busy} aria-label={m.editName(skill.name)} onClick={() => { void openSkill(skill) }}><strong>{skill.name}</strong><span>{skill.description}</span></button>
      {/* A daemon from before Global skills reports no such state, and offering the switch there would promise what it cannot do */}
      {skill.global === undefined ? null : <label className="my-skills-global" title={m.globalHint}>{m.global}<Switch disabled={busy} aria-busy={pendingGlobal?.skillId === skill.skillId || undefined} checked={checked} aria-label={m.globalName(skill.name)} onChange={event => { const enabled = event.currentTarget.checked; setPendingGlobal({ skillId: skill.skillId, enabled }); void run(async () => { await rpc.call('skill.setGlobal', { skillId: skill.skillId, expectedRevision: skill.revision, enabled }) }).finally(() => setPendingGlobal(null)) }} /></label>}
      <div className="my-skills-foot">
        <span className="my-skills-state">{inProject ? <GlobalSkillState skill={inProject} /> : skill.addToNewProjects && !skill.global ? <>{m.seeding} <button type="button" disabled={busy} aria-label={m.stopSeedingName(skill.name)} onClick={() => { void run(async () => { await rpc.call('skill.setAutoAdd', { skillId: skill.skillId, expectedRevision: skill.revision, enabled: false }) }) }}>{m.stopSeeding}</button></> : null}</span>
        <span className="my-skills-quiet">
          {spaceId ? <button type="button" disabled={busy || dirty || blocked} title={blocked ? m.useBlocked : undefined} aria-label={skill.global ? m.copyHereName(skill.name) : m.useName(skill.name)} onClick={() => { void run(async () => { await rpc.call('skill.use', { requestId: rid(), spaceId, skillId: skill.skillId, version: skill.version }) }, { kind: 'used' }) }}>{skill.global ? m.copyHere : m.use}</button> : null}
          <button type="button" disabled={busy} aria-label={m.exportName(skill.name)} onClick={() => { void download(skill) }}>{m.export}</button>
          <button type="button" disabled={busy} aria-label={m.deleteName(skill.name)} onClick={() => { if (window.confirm(skill.global ? m.deleteGlobalConfirm : m.deleteConfirm)) void run(async () => { await rpc.call('skill.libraryDelete', { skillId: skill.skillId, expectedRevision: skill.revision, ...(skill.global ? { globalAware: true } : {}) }) }) }}>{m.delete}</button>
        </span>
      </div>
    </li>
  }
  const example = (reference: ReferenceSkill) => {
    const { referenceId, shadowedBy } = reference
    const title = m.referenceTitle(referenceId, reference.name)
    const open = previewing === referenceId
    const previewId = `${prefix}-example-${referenceId}`
    return <li key={referenceId} data-example={referenceId}>
      <div className="my-skills-open"><strong>{title}<code>{reference.name}</code>{shadowedBy ? <small>{m.shadowed}</small> : null}</strong><span>{reference.description}</span></div>
      <button type="button" aria-expanded={open} aria-controls={open ? previewId : undefined} aria-label={m.previewName(title)} onClick={() => setPreviewing(open ? null : referenceId)}>{open ? m.hidePreview : m.preview}</button>
      {shadowedBy
        ? <button key="own" type="button" data-row-focus={shadowedBy} disabled={busy} aria-label={m.openOwnName(title)} onClick={() => { void openSkill({ skillId: shadowedBy }) }}>{m.openOwn}</button>
        : <button key="copy" type="button" disabled={busy} aria-label={m.copyReferenceName(title)} onClick={() => { void copyReference(reference) }}>{m.copyReference}</button>}
      {open ? <pre id={previewId} className="my-skills-preview" role="region" tabIndex={0} aria-label={m.previewBody(title)}>{reference.body}</pre> : null}
    </li>
  }
  const group = (title: string, label: string, rows: ReactNode) => <><h3 className="settings-group-title">{title}</h3><ul className="settings-group my-skills-rows" aria-label={label}>{rows}</ul></>
  const noticeText = notice && ('name' in notice ? m[notice.kind](notice.name) : m[notice.kind])

  if (editor) {
    const stale = reasonOf(error) === 'skill.library_revision_conflict' || reasonOf(error) === 'skill.library_not_found'
    return <section ref={section} hidden={!active} className="my-skills" aria-label={m.title}>
      <button type="button" className="settings-back" disabled={busy} onClick={back}><BackIcon />{m.back}</button>
      <header className="settings-pane-head"><h2 ref={heading} tabIndex={-1}>{editor.draftId ? m.draftTitle : m.editTitle}</h2>
        <div className="my-skills-actions"><button type="button" disabled={busy} onClick={() => { void discard() }}>{editor.draftId ? m.discard : m.discardEdits}</button><button type="button" className="is-primary" aria-busy={busy || undefined} disabled={busy || !valid || (!editor.draftId && !dirty)} onClick={() => { void save() }}>{m.save}</button></div>
      </header>
      <p className="provider-settings-hint">{editor.draftId ? m.draftHint : editor.global ? m.editGlobalHint : m.editHint}</p>
      <p role="status" className="my-skills-status">{saved ? m.saved : ''}</p>
      {error ? <div className="my-skills-problem"><p role="alert" className="provider-settings-error">{describeError(error, locale)}{stale ? ` ${m.textKept}` : ''}</p>
        {stale ? <div className="my-skills-actions">
          {editor.skillId ? <button type="button" disabled={busy} onClick={() => { void openSkill({ skillId: editor.skillId! }) }}>{m.reopenLatest}</button> : null}
          <button type="button" onClick={() => saveFile('SKILL.md', `---\nname: ${JSON.stringify(editor.name)}\ndescription: ${JSON.stringify(editor.description)}\n---\n${editor.body}`)}>{m.exportText}</button>
        </div> : null}
      </div> : null}
      <fieldset className="my-skills-editor settings-group" disabled={busy}>
        <div className="provider-settings-field"><label htmlFor={`${prefix}-name`}>{m.name}</label>
          <input id={`${prefix}-name`} value={editor.name} maxLength={64} onChange={event => edit({ ...editor, name: event.currentTarget.value })} /></div>
        <div className="my-skills-field"><label htmlFor={`${prefix}-description`}>{m.description}</label>
          <textarea id={`${prefix}-description`} rows={2} value={editor.description} maxLength={4000} onChange={event => edit({ ...editor, description: event.currentTarget.value })} /></div>
        <div className="my-skills-field"><label htmlFor={`${prefix}-body`}>{m.body}</label>
          <textarea id={`${prefix}-body`} className="my-skills-body" rows={14} value={editor.body} maxLength={1024 * 1024} spellCheck={false} onChange={event => edit({ ...editor, body: event.currentTarget.value })} /></div>
      </fieldset>
      {!valid ? <p className="provider-settings-hint">{m.invalid}</p> : null}
    </section>
  }
  return <section ref={section} hidden={!active} className="my-skills" aria-label={m.title}>
    <header className="settings-pane-head"><h2 ref={heading} tabIndex={-1}>{m.title}</h2><IconButton label={m.refresh} disabled={busy} onClick={reread}><RefreshIcon /></IconButton></header>
    <p className="provider-settings-hint">{m.hint}</p>
    {error ? <p role="alert" className="provider-settings-error">{describeError(error, locale)}</p> : null}
    {readError ? <p role="alert" className="provider-settings-error">{m.readFailed(describeError(readError, locale))} <button type="button" disabled={busy} onClick={reread}>{m.retry}</button></p> : null}
    {!loaded && !readError ? <p role="status">{m.loading}</p> : null}
    {loaded ? <>
      {list.drafts.length ? group(m.drafts(format.number(list.drafts.length)), m.draftList, list.drafts.map(draft => <li key={draft.draftId}><button type="button" className="my-skills-open" disabled={busy} aria-label={m.editDraft(draft.name)} onClick={() => openDraft(draft)}><strong>{draft.name}<small>{m.draftBadge}</small></strong><span>{draft.description}</span></button></li>)) : null}
      {list.skills.length ? group(m.savedList(format.number(list.skills.length)), m.title, list.skills.map(row)) : <div className="settings-group my-skills-empty"><p>{m.empty}</p>
        <div className="my-skills-actions">{list.references?.length ? <button type="button" onClick={() => { setExamplesOpen(true); requestAnimationFrame(() => section.current?.querySelector<HTMLElement>('summary')?.focus()) }}>{m.showExamples}</button> : null}<button type="button" disabled={busy} onClick={() => upload.current?.click()}>{m.import}</button></div></div>}
      {!spaceId ? <p className="provider-settings-hint">{m.chooseProject}</p> : null}
      {list.references?.length ? <details className="my-skills-examples" open={examplesOpen} onToggle={event => setExamplesOpen(event.currentTarget.open)}>
        <summary>{m.references(format.number(list.references.length))}</summary>
        <p className="provider-settings-hint">{m.referenceHint}</p>
        <ul className="settings-group my-skills-rows" aria-label={m.referenceList}>{list.references.map(example)}</ul>
      </details> : null}
      {list.skills.length ? <button type="button" disabled={busy} onClick={() => upload.current?.click()}>{m.import}</button> : null}
      <p className="provider-settings-hint">{m.importHint}</p>
      <input ref={upload} type="file" accept=".md" multiple hidden aria-label={m.importFiles} onChange={event => { const files = [...(event.currentTarget.files ?? [])]; event.currentTarget.value = ''; if (files.length) void importFiles(files) }} />
      {projectError ? <p role="alert" className="provider-settings-error">{m.projectReadFailed(describeError(projectError, locale))} <button type="button" disabled={busy} onClick={reread}>{m.retry}</button></p> : null}
      {copies.length ? group(m.projectCopies, m.projectCopies, copies.map(skill => <li key={skill.path}><div className="my-skills-open"><strong>{skill.name}</strong><span>{skill.description}</span><SkillCopyBadges copy={skill.copy} /></div><div className="my-skills-actions">
        <button type="button" disabled={busy || !skill.copy?.newer || skill.copy?.missing} aria-label={m.updateName(skill.name)} onClick={() => { void mutateCopy(skill, 'copyUpdate') }}>{m.update}</button>
        <button type="button" disabled={busy || !skill.copy?.edited} aria-label={m.resetName(skill.name)} onClick={() => { void mutateCopy(skill, 'copyReset') }}>{m.reset}</button>
        <button type="button" disabled={busy || !skill.copy?.edited || skill.copy?.missing} aria-label={m.publishName(skill.name)} onClick={() => { void mutateCopy(skill, 'copyPublish') }}>{m.publish}</button>
      </div></li>)) : null}
    </> : null}
    {/* Always there, so a screen reader hears the text when it arrives. It stays until dismissed, replaced or left behind. */}
    <div className={`my-skills-notice${notice ? ' is-shown' : ''}`}>
      <p role="status">{noticeText ?? ''}</p>
      {notice && 'skillId' in notice ? <button type="button" aria-label={m.viewName(notice.name)} onClick={() => setFocus({ kind: 'saved', skillId: notice.skillId })}>{m.view}</button> : null}
      {notice ? <IconButton label={m.dismissNotice} onClick={() => { setNotice(null); heading.current?.focus({ preventScroll: true }) }}><CloseIcon /></IconButton> : null}
    </div>
  </section>
}
