import { useId, useRef, type KeyboardEvent, type ReactNode } from 'react'
import { LIBRARY_LIMITS } from '@vis/protocol'
import { describeError, isComposingKey, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import type { AssetConflict, AssetEditSession, AssetEditView } from './asset-session'
import { AssetTagsField } from './AssetTagsField'
import { mediaMessages } from './messages'
import { addTag, draftOf, hasTag, labelsOf, lastFragment, suggestTags } from './metadata'
import type { LabelsHost } from './state'
import { useKeptFocus, type TagFacet } from './use-asset-session'

const EMPTY = draftOf({ displayName: null, category: null, tags: [] })

/**
 * Name, category and tags of one asset: the same fields, rules and Save in the canvas preview and in the Asset Library.
 * The session holds the draft and does the saving; this only shows it and passes on what the author does.
 */
export function AssetMetadataForm({ session, view, host, editable, blocked = false, locked = false, onUnlock, facets, loadFacets, children }: {
  session: AssetEditSession | null
  view: AssetEditView | null
  host: () => LabelsHost
  editable: boolean
  /** Another version is being looked up, so nothing may be saved yet */
  blocked?: boolean
  /** The asset changed under the keyboard: keep the focus but take no input until the author comes back on purpose */
  locked?: boolean
  onUnlock?(): void
  facets: readonly TagFacet[]
  loadFacets(): void
  /** Notes between the fields and Save */
  children?: ReactNode
}) {
  const m = useMessages(mediaMessages)
  const format = useFormat()
  const { locale } = useLocale()
  const id = useId()
  const form = useRef<HTMLFormElement>(null)
  const nameInput = useRef<HTMLInputElement>(null)
  const tagsInput = useRef<HTMLInputElement>(null)
  const lastField = useRef<HTMLElement | null>(null)
  const stableField = useRef<HTMLElement | null>(null)
  // Typed since the field was entered and not followed by a comma: the only text a suggestion may complete
  const unfinished = useRef(false)
  const composing = useRef(false)
  stableField.current = lastField.current?.isConnected ? lastField.current : nameInput.current
  useKeptFocus(form, stableField)

  const asset = view?.asset
  // Without edit rights only saved values show, never a draft or anything worked out from one
  const draft = !view ? EMPTY : editable ? view.draft : draftOf(labelsOf(view.asset))
  const conflict = editable ? view?.conflict ?? null : null
  const problem = editable ? view?.problem ?? null : null
  const overflow = editable && !problem ? view?.overflow ?? null : null
  const frozen = !editable || locked
  // Nothing over a limit can be sent, by Save or by Overwrite; the message under the field says what to change
  const sendable = !problem && !overflow && !blocked && !locked
  // Also while a save is out, once something was typed since: a disabled button would swallow Enter without a word
  const canSave = Boolean(view?.dirty) && !view?.submitted && !conflict && sendable
  const number = (value: number) => format.number(value)
  const text = problem && (problem.kind === 'nameLength' ? m.nameLength(problem.value) : problem.kind === 'categoryLength' ? m.categoryLength(problem.value)
    : problem.kind === 'tagLength' ? m.tagLength(problem.value, number(LIBRARY_LIMITS.label)) : m.tagCount(problem.value, number(LIBRARY_LIMITS.tags)))
  const note = (field: string) => problem?.field === field || (overflow && field === 'tags') ? `${id}-problem` : undefined
  const message = (field: string) => note(field)
    ? <small id={`${id}-problem`} role="status" className="library-field-problem">{text ?? m.tagOverflow(number(overflow!.length), number(LIBRARY_LIMITS.tags), overflow!.join(m.listSeparator))}</small> : null

  const edit = (patch: Parameters<AssetEditSession['edit']>[0]) => { if (!frozen) session?.edit(patch) }
  // A tag the asset or the project already has is whole as it stands, however it got into the field
  const fragment = lastFragment(draft.tags)
  const open = unfinished.current && !hasTag(asset?.tags ?? [], fragment) && !hasTag(facets.map(facet => facet.name), fragment)
  const suggestions = !frozen && asset ? suggestTags(facets, draft, open) : []
  const pick = (tag: string) => {
    // The chip disappears once used, so the keyboard goes back to the field first
    tagsInput.current?.focus()
    unfinished.current = false
    edit(addTag(draft, tag, open))
  }
  const save = () => {
    if (!session || !canSave || composing.current) return
    unfinished.current = false
    void session.save(host)
  }
  const keydown = (event: KeyboardEvent) => {
    // Enter that picks an input-method candidate must not submit the form
    if (event.key === 'Enter' && (isComposingKey(event.nativeEvent) || composing.current)) event.preventDefault()
  }
  return <form ref={form} tabIndex={-1} onSubmit={event => { event.preventDefault(); save() }} onKeyDown={keydown}
    onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}
    onFocus={event => { if (event.target instanceof HTMLInputElement) lastField.current = event.target }}
    onPointerDown={event => { if (locked && event.target instanceof HTMLInputElement) onUnlock?.() }}
    onBlur={event => {
      // Switching windows leaves the field active in the page, so it is not the author leaving it
      if (event.currentTarget.contains(event.relatedTarget) || event.currentTarget.contains(document.activeElement)) return
      composing.current = false
      unfinished.current = false
      if (!frozen) session?.settle()
      if (locked) onUnlock?.()
    }}>
    <label>{m.name}<input ref={nameInput} aria-label={m.name} value={draft.name} maxLength={200} onChange={event => edit({ name: event.target.value })} disabled={!asset} readOnly={frozen} aria-invalid={note('displayName') ? true : undefined} aria-describedby={note('displayName')} /></label>
    {message('displayName')}
    <label>{m.category}<input aria-label={m.category} value={draft.category} maxLength={20} placeholder={asset?.effectiveCategory ?? m.uncategorized} onChange={event => edit({ category: event.target.value })} disabled={!asset} readOnly={frozen} aria-invalid={note('category') ? true : undefined} aria-describedby={note('category')} /></label>
    {message('category')}
    <AssetTagsField value={draft.tags} editable={editable} busy={false} disabled={!asset} readOnly={locked} inputRef={tagsInput} describedBy={note('tags')} invalid={Boolean(note('tags'))}
      onFocus={() => { if (!frozen) loadFacets() }} onChange={value => { unfinished.current = !/[,，]\s*$/.test(value); edit({ tags: value }) }} />
    {message('tags')}
    {draft.tokens.length ? <div className="library-tag-chips" role="group" aria-label={m.wholeTags}>{draft.tokens.map(tag => frozen ? <span key={tag}>{tag}</span>
      : <button key={`${asset!.assetId}:${tag}`} type="button" aria-label={m.removeTag(tag)} title={m.removeTag(tag)} onClick={() => { tagsInput.current?.focus(); edit({ tokens: draft.tokens.filter(value => value !== tag) }) }}>{tag} <span aria-hidden="true">×</span></button>)}</div> : null}
    {suggestions.length ? <div className="library-tag-chips" role="group" aria-label={m.existingTags}>{suggestions.map(tag =>
      <button key={`${asset!.assetId}:${tag}`} type="button" aria-label={m.addTag(tag)} title={m.addTag(tag)} onMouseDown={event => event.preventDefault()} onClick={() => pick(tag)}><span aria-hidden="true">+</span> {tag}</button>)}</div> : null}
    {children}
    {locked && editable ? <small role="status" className="library-muted">{m.switched}</small> : null}
    {conflict && session ? <ConflictNotice key={session.assetId} conflict={conflict} sendable={sendable} disabled={blocked || locked} onOverwrite={() => void session.overwrite(host, conflict)} onDiscard={() => session.discard(conflict)} /> : null}
    {editable ? <button key={`save:${asset?.assetId ?? ''}`} className="library-primary" type="submit" disabled={!canSave}>{m.save}</button> : null}
    {editable && view?.error ? <p role="alert">{describeError(view.error, locale)}</p> : null}
  </form>
}

/** RFC 0053 §6 for labels: the draft stays, the values that won are shown, and only these two buttons decide. */
function ConflictNotice({ conflict, sendable, disabled, onOverwrite, onDiscard }: { conflict: AssetConflict; sendable: boolean; disabled: boolean; onOverwrite(): void; onDiscard(): void }) {
  const m = useMessages(mediaMessages)
  const { theirs, conflicts, unsure } = conflict
  // A press that began on other values must not count for these, so new values bring new buttons
  const shown = JSON.stringify([theirs, conflicts, conflict.conflictTags])
  // Holding a key down is not a decision
  const deliberate = (event: KeyboardEvent) => { if (event.repeat) event.preventDefault() }
  return <div className="library-label-conflict" role="alert">
    <p>{unsure ? m.unsureTitle : m.conflictTitle}</p>
    <ul>
      {conflicts.includes('displayName') ? <li>{theirs.displayName === null ? m.nowNoName : m.nowName(theirs.displayName)}</li> : null}
      {conflicts.includes('category') ? <li>{theirs.category === null ? m.nowNoCategory : m.nowCategory(theirs.category)}</li> : null}
      {conflicts.includes('tags') ? <li>{theirs.tags.length ? m.nowTags(theirs.tags.join(m.listSeparator)) : m.nowNoTags}</li> : null}
    </ul>
    <div>
      <button key={`mine:${shown}`} type="button" disabled={!sendable} onKeyDown={deliberate} onClick={onOverwrite}>{m.overwrite}</button>
      <button key={`theirs:${shown}`} type="button" disabled={disabled} onKeyDown={deliberate} onClick={onDiscard}>{m.loadTheirs}</button>
    </div>
  </div>
}
