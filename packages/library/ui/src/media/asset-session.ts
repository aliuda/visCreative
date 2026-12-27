import type { AssetLabelField, LibraryAsset } from '@vis/protocol'
import { acknowledge, applyEdit, changedFields, draftLabels, draftOf, draftProblem, labelsOf, planLabels, reconcile, sameLabels, sameTags, stillOpen, takeDraft, takeLabels, withFields, type AssetDraft, type AssetLabels, type AssetPlan, type AssetProblem, type AssetReview } from './metadata'
import { findLibraryAsset, isErrorCode, labelsPermit, LabelsWithdrawn, sendAssetUpdate, type LabelsHost, type LabelsPermit } from './state'

/** Preview and Library Detail keep separate drafts of one asset, so typing in one never replaces what is typed in the other. */
export type AssetSurface = 'preview' | 'detail'
export type AssetConflict = Pick<AssetPlan, 'conflicts' | 'conflictTags'> & {
  /** The values on screen. A choice covers exactly these; anything newer asks again. */
  theirs: AssetLabels
  /** An earlier save may or may not have arrived, so these values need a look before they are replaced */
  unsure: boolean
}
export type AssetEditView = {
  asset: LibraryAsset
  draft: AssetDraft
  dirty: boolean
  busy: boolean
  /** Nothing typed since the last submission, which is still being worked on: another Save would add nothing */
  submitted: boolean
  conflict: AssetConflict | null
  problem: AssetProblem | null
  /** Merged tags over the limit */
  overflow: readonly string[] | null
  error: unknown
  /** The labels changed while they were being confirmed */
  recheck: boolean
}

/** The edit a save was asked to make, kept until its outcome is known */
type Sent = {
  before: AssetLabels
  mine: AssetLabels
  /** Submitted fields typed in since, also when they read like `before` again: the author is undoing what was sent */
  touched: readonly AssetLabelField[]
  /** The revision it was sent against, once the reply is lost and nobody knows whether it was saved */
  unknown: number | undefined
}
/** A Save that waits its turn: like one that is out, it is what later typing edits */
type Waiting = Omit<Sent, 'unknown'>
type Disputed = Pick<AssetPlan, 'conflicts' | 'conflictTags'>
type State = {
  asset: LibraryAsset
  base: AssetLabels
  draft: AssetDraft
  busy: boolean
  error: unknown
  recheck: boolean
  sent: Sent | undefined
  waiting: Waiting | undefined
  /** What the author has been asked to decide. It outlives a record that happens to return to the draft's start. */
  disputed: Disputed
  /** Where a Save that waited met somebody else's value. Nothing of it was saved, so the start of the draft stays as it was. */
  asked: Disputed | undefined
}
type Operation = {
  epoch: number
  permit: LabelsPermit
  revoked: boolean
  /** The revision of a request that was sent and has had no definite answer */
  unanswered: number | undefined
  /** The author's edit count at the last submission this operation covers; undefined when it saves no draft */
  submitted: number | undefined
  /** The newest Save pressed while this one was out, sent once it is done */
  next: Submission | undefined
}
/** A Save as the author pressed it */
type Submission = {
  host: HostRef
  permit: LabelsPermit
  /** What it is an edit of, provided the save before it arrives. Newer records never move this. */
  from: AssetLabels
  typed: AssetDraft
  edits: number
  resolve(saved: boolean): void
}
type HostRef = () => LabelsHost

const UNDISPUTED: Disputed = { conflicts: [], conflictTags: [] }
const FIELDS = { name: 'displayName', category: 'category', tags: 'tags', tokens: 'tags' } as const
const without = (from: Disputed, taken: Disputed): Disputed =>
  ({ conflicts: from.conflicts.filter(field => !taken.conflicts.includes(field)), conflictTags: from.conflictTags.filter(key => !taken.conflictTags.includes(key)) })
const union = <T>(a: readonly T[], b: readonly T[]) => [...new Set([...a, ...b])]
const sameDraft = (a: AssetDraft, b: AssetDraft) => a.name === b.name && a.category === b.category && a.tags === b.tags && a.tokens === b.tokens

/** Submitted fields the author has changed away from what was sent */
const heldBy = (submitted: Waiting | undefined, draft: AssetDraft) => {
  if (!submitted) return []
  const moved = changedFields(draftLabels(draft), submitted.mine)
  return submitted.touched.filter(field => moved.includes(field))
}
const heldFields = ({ sent, waiting, draft }: Pick<State, 'sent' | 'waiting' | 'draft'>) => union(heldBy(sent, draft), heldBy(waiting, draft))
/** What the draft is an edit of: the saved start, or for a held field the newest value submitted */
const startOf = ({ base, sent, waiting, draft }: State) =>
  [sent, waiting].reduce((start, submitted) => submitted ? withFields(start, submitted.mine, heldBy(submitted, draft)) : start, base)
const touch = <T extends Waiting>(submitted: T, typed: readonly AssetLabelField[]): T =>
  ({ ...submitted, touched: union(submitted.touched, typed.filter(field => changedFields(submitted.before, submitted.mine).includes(field))) })

let reads = 0
/** Orders snapshots of one revision, whose usage and versions can differ: take the number before starting the read. */
export const beginRead = () => ++reads

const DEFINITE = ['invalid_params', 'forbidden', 'not_found', 'revision_conflict', 'method_not_found', 'invalid_transition', 'idempotency_conflict']
/** Without a definite refusal the update may have been saved and only its reply lost */
const outcomeUnknown = (error: unknown) => !(error instanceof LabelsWithdrawn) && !DEFINITE.some(code => isErrorCode(error, code))

/**
 * One editor's view of one asset: the newest known record, the draft and the values the draft started from. It outlives
 * the component, so a reply, an event or a remount always lands on the same state and in one order.
 */
export class AssetEditSession {
  private state: State
  private shown: AssetEditView
  private read = 0
  private epoch = 0
  /** Counts what the author typed, apart from what records changed in the draft */
  private edits = 0
  private operation: Operation | undefined
  private readonly listeners = new Set<() => void>()

  constructor(asset: LibraryAsset, private readonly scope: string | object, private readonly key: string) {
    const base = labelsOf(asset)
    this.state = { asset, base, draft: draftOf(base), busy: false, error: null, recheck: false, sent: undefined, waiting: undefined, disputed: UNDISPUTED, asked: undefined }
    this.shown = this.derive()
  }

  get assetId() { return this.state.asset.assetId }
  view = () => this.shown
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    this.register()
    return () => { this.listeners.delete(listener); this.release() }
  }

  /** Adopts a record unless a newer one is known */
  observe(asset: LibraryAsset, read = beginRead()) {
    const current = this.state.asset
    if (asset.assetId !== current.assetId || asset.revision < current.revision || (asset.revision === current.revision && read < this.read)) return
    this.read = read
    this.set({ asset, ...this.followed(asset) })
    if (!this.state.busy) this.recognise()
  }

  edit(patch: Partial<AssetDraft>) {
    this.edits++
    const { sent, waiting } = this.state
    const typed = (Object.keys(patch) as (keyof AssetDraft)[]).map(key => FIELDS[key])
    this.register()
    // A value passed through while typing settles nothing, so an open question stays open until the field is left
    this.set({ draft: { ...this.state.draft, ...patch }, recheck: false, ...(sent ? { sent: touch(sent, typed) } : {}), ...(waiting ? { waiting: touch(waiting, typed) } : {}) }, true)
  }

  /** The author left a field: one typed back to where it started has no edit left and follows the newest record */
  settle() {
    this.set(this.followed(this.state.asset))
    if (!this.state.busy) this.recognise()
  }

  /** The draft beside a record: open questions close where both agree, and only fields without one follow it */
  private followed(asset: LibraryAsset) {
    const { base, draft } = this.state
    const asked = this.state.asked && stillOpen(this.state.asked, draftLabels(draft), labelsOf(asset))
    return { asked, ...reconcile(base, draft, asset, union(heldFields(this.state), asked?.conflicts ?? [])) }
  }

  /** Editing was withdrawn: nothing further may be sent, though a request already on its way can still be acknowledged */
  revoke() {
    const { operation } = this
    if (!operation) return
    operation.revoked = true
    if (!operation.next) return
    operation.next.resolve(false)
    operation.next = undefined
    this.set({ waiting: undefined })
  }

  /** Drops the draft and everything pending, as when the account that typed it is gone */
  reset() {
    this.epoch++
    this.operation = undefined
    const base = labelsOf(this.state.asset)
    this.set({ base, draft: draftOf(base), busy: false, error: null, recheck: false, sent: undefined, waiting: undefined, disputed: UNDISPUTED, asked: undefined })
    this.release()
  }

  /** Sends the draft, or while something else is on its way keeps it as the next to be sent: a newer Save replaces a waiting one */
  save(host: HostRef): Promise<boolean> {
    if (this.shown.problem) return Promise.resolve(false)
    const { operation, edits } = this
    if (!operation) return this.send(host, this.state.draft, startOf(this.state))
    const permit = labelsPermit(host())
    if (permit === null || operation.submitted === edits) return Promise.resolve(false)
    return new Promise(resolve => {
      operation.next?.resolve(false)
      const { base, sent, draft: typed } = this.state
      const from = sent ? acknowledge(base, sent.before, sent.mine) : base
      operation.next = { host, permit, from, typed, edits, resolve }
      operation.submitted = edits
      this.set({ waiting: { before: from, mine: draftLabels(typed), touched: [] } })
    })
  }

  /** Sends the Save that waited. After an error it is dropped: the draft is still there, and the message asks the author. */
  private follow(next: Submission, saved: boolean): Promise<boolean> {
    const { host, permit, from, typed, edits } = next
    const drop = () => { this.settle(); return Promise.resolve(false) }
    if (this.state.error) return drop()
    // The draft kept up with newer records, so while it is still what was submitted it is the better copy
    if (this.edits === edits) return this.shown.dirty ? this.send(host, this.state.draft, startOf(this.state), permit) : Promise.resolve(true)
    // Typed on since: only what was submitted goes out, as an edit of the save it followed
    if (!saved || this.state.sent) return drop()
    // Compared with what it was an edit of when it was pressed: the draft's own start may have followed somebody else since
    const { base } = this.state
    const edited = changedFields(from, draftLabels(typed))
    return this.run(host, operation => this.submit(host, operation, withFields(base, from, edited), withFields(base, draftLabels(typed), edited), typed, { all: false, ...this.state.disputed, asked: this.state.asked }, true), edits, permit)
  }

  private send(host: HostRef, typed: AssetDraft, start: AssetLabels, permit?: LabelsPermit): Promise<boolean> {
    // The intent is fixed here: a retry works from it, never from what an earlier attempt merged or what is typed meanwhile
    let from = start
    const saved = this.state.base
    const { edits } = this
    return this.run(host, async operation => {
      // Whether an earlier save arrived decides what this one is an edit of, so that is found out first
      if (this.state.sent?.unknown !== undefined) {
        if (!await this.reread(host, operation)) return false
        if (operation.epoch !== this.epoch || operation.revoked) return false
        // It never arrived, so what it would have saved is part of this edit again
        if (!this.recognise() && !this.state.sent) from = saved
        // The answer was judged by what is typed now, so it says nothing for an older edit: that one is not sent
        if (this.edits !== edits) return false
        // Still unknown on a record that moved: the view asks about whatever the two sides do not agree on
        if (this.plan().conflicts.length) return false
      }
      const base = startOf(this.state)
      return this.submit(host, operation, base, applyEdit(base, from, draftLabels(typed)), typed, { all: this.unsure(), ...this.state.disputed, asked: this.state.asked })
    }, edits, permit)
  }

  /** Replaces exactly the values the author was shown */
  overwrite(host: HostRef, conflict: AssetConflict): Promise<boolean> {
    if (this.shown.problem) return Promise.resolve(false)
    const typed = this.state.draft
    const base = takeLabels(startOf(this.state), conflict.theirs, conflict)
    const { disputed, asked } = this.state
    const others = { all: false, ...without(disputed, conflict), asked: asked && without(asked, conflict) }
    return this.run(host, operation => this.submit(host, operation, base, draftLabels(typed), typed, others), this.edits)
  }

  /** Gives up the disputed edits only; other unsaved fields and tags stay */
  discard(conflict: AssetConflict) {
    const base = takeLabels(startOf(this.state), conflict.theirs, conflict)
    const draft = takeDraft(this.state.draft, conflict.theirs, conflict)
    const asked = this.state.asked && stillOpen(without(this.state.asked, conflict), draftLabels(draft), labelsOf(this.state.asset))
    this.set({ ...reconcile(base, draft, this.state.asset, asked?.conflicts), error: null, sent: undefined, asked })
  }

  /** Confirms the labels that were on screen at the click, never ones that arrived since */
  confirm(host: HostRef, labels: AssetLabels): Promise<boolean> {
    return this.run(host, operation => this.converge(host, operation, asset => {
      if (!sameLabels(labelsOf(asset), labels)) { this.set({ recheck: true }); return 'stop' }
      const fields: AssetLabelField[] = ['displayName', 'category', 'tags']
      return asset.labeledBy === 'user' && fields.every(field => asset.userFields.includes(field)) ? 'done' : { confirm: true }
    }))
  }

  /** Archiving leaves unsaved labels alone */
  archive(host: HostRef, archived: boolean): Promise<boolean> {
    return this.run(host, operation => this.converge(host, operation, asset => asset.archived === archived ? 'done' : { archived }))
  }

  /** `base` is what the edit is planned against: the draft's start, with the shown values where the author chose to overwrite */
  private async submit(host: HostRef, operation: Operation, base: AssetLabels, mine: AssetLabels, typed: AssetDraft, review: AssetReview, waited = false): Promise<boolean> {
    // Kept as the start of the draft: a field typed back after a lost save reads like its old start, yet it is what is being saved
    // Where the author was asked, overwriting is an edit of the value shown, also when the draft reads like its own start
    const before = withFields(startOf(this.state), base, this.state.asked?.conflicts ?? [])
    const earlier = this.state.sent
    this.set({ base: before, sent: { before, mine, touched: changedFields(draftLabels(this.state.draft), mine), unknown: undefined } })
    let saved = false
    let met = UNDISPUTED
    try {
      saved = await this.converge(host, operation, asset => {
        const plan = planLabels(base, mine, asset, review)
        met = plan
        // The notice or the limit message is derived from the record just observed, so stopping is enough
        if (plan.conflicts.length || plan.overflow) return 'stop'
        return Object.keys(plan.fields).length ? plan.fields : 'done'
      })
      if (saved) this.acknowledge(typed)
      return saved
    } catch (error) {
      const unknown = operation.unanswered
      if (operation.epoch !== this.epoch || unknown === undefined) throw error
      this.set({ sent: { ...this.state.sent!, unknown } })
      await this.reread(host, operation).catch(() => {})
      if (operation.epoch !== this.epoch) return false
      saved = this.recognise(typed)
      if (saved) return true
      throw error
    } finally {
      // Refused or stopped: nothing was saved, so typing back to the start is no edit again. An earlier unknown save stays unknown.
      if (operation.epoch === this.epoch && !saved && this.state.sent?.unknown === undefined) {
        const { sent, asked } = this.state
        this.set({
          sent: earlier && sent ? { ...earlier, touched: union(earlier.touched, sent.touched) } : undefined,
          // The author may have typed over a waited save since, even back to the start: that draft is kept and asked about
          ...(waited && met.conflicts.length ? { asked: { conflicts: union(asked?.conflicts ?? [], met.conflicts), conflictTags: union(asked?.conflictTags ?? [], met.conflictTags) } } : {}),
        })
        this.settle()
      }
    }
  }

  /** Whether a newer record answers what became of a save whose reply was lost, so that nothing of it is left to ask */
  private recognise(typed?: AssetDraft): boolean {
    const { sent, asset } = this.state
    if (sent?.unknown === undefined || asset.revision <= sent.unknown) return false
    const plan = planLabels(sent.before, sent.mine, asset)
    if (!plan.conflicts.length && !Object.keys(plan.fields).length) this.acknowledge(typed)
    else this.agree(sent)
    if (this.state.sent) return false
    this.set({ error: null })
    return true
  }

  /**
   * The author has typed over what was sent, and the record already says the same, as theirs. Whether the save ever
   * arrived no longer matters for that field; the others stay open.
   */
  private agree(sent: Sent) {
    const { base, draft, asset } = this.state
    const plan = this.plan()
    const agreed = heldBy(sent, draft).filter(field => !plan.conflicts.includes(field) && !(field in plan.fields))
    if (!agreed.length) return
    const latest = labelsOf(asset)
    // Tags agree when none of the author's own is missing or back; the record may hold others, which the field now shows
    const tags = agreed.includes('tags') && !sameTags(draftLabels(draft).tags, latest.tags) ? draftOf(latest) : draft
    const rest = { ...sent, before: withFields(sent.before, latest, agreed), mine: withFields(sent.mine, latest, agreed), touched: sent.touched.filter(field => !agreed.includes(field)) }
    this.set({
      base: withFields(base, latest, agreed), draft: { ...draft, tags: tags.tags, tokens: tags.tokens },
      sent: changedFields(rest.before, rest.mine).length ? rest : undefined,
    })
  }

  private acknowledge(typed?: AssetDraft) {
    const { sent, waiting, base, draft, asset } = this.state
    if (!sent) return
    const next = reconcile(acknowledge(base, sent.before, sent.mine), draft, asset, heldBy(waiting, draft))
    // Show what was saved, tidied, unless the author has typed on meanwhile
    if (typed && sameDraft(draft, typed) && sameLabels(draftLabels(next.draft), next.base)) next.draft = draftOf(next.base)
    this.set({ ...next, sent: undefined, disputed: UNDISPUTED, asked: undefined })
  }

  /** Sends at most two requests: a second revision conflict is reported, with the draft kept */
  private async converge(host: HostRef, operation: Operation, next: (asset: LibraryAsset) => 'done' | 'stop' | Parameters<typeof sendAssetUpdate>[3]): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
      const asset = this.state.asset
      const fields = next(asset)
      if (typeof fields === 'string') return fields === 'done'
      if (operation.revoked) throw new LabelsWithdrawn()
      const read = beginRead()
      try {
        operation.unanswered = asset.revision
        const saved = await sendAssetUpdate(host(), operation.permit, asset, fields)
        operation.unanswered = undefined
        if (operation.epoch !== this.epoch) return false
        this.observe(saved, read)
        return true
      } catch (error) {
        if (!outcomeUnknown(error)) operation.unanswered = undefined
        if (operation.epoch !== this.epoch) return false
        if (attempt || !isErrorCode(error, 'revision_conflict')) throw error
        if (!await this.reread(host, operation)) throw error
        if (operation.epoch !== this.epoch) return false
      }
    }
  }

  private async reread(host: HostRef, operation: Operation): Promise<boolean> {
    if (operation.revoked) throw new LabelsWithdrawn()
    const { asset } = this.state
    const read = beginRead()
    const cancelled = () => operation.revoked || operation.epoch !== this.epoch
    const fresh = await findLibraryAsset(host(), { assetId: asset.assetId, kind: asset.kind, archivedHint: asset.archived, cancelled })
    if (operation.epoch !== this.epoch) return false
    if (operation.revoked) throw new LabelsWithdrawn()
    if (!fresh) return false
    this.observe(fresh, read)
    // Every accepted update raises the revision, so an unchanged one means the unknown save never arrived. Only the
    // newest known record can say so: a read overtaken by a later revision proves nothing.
    const { sent } = this.state
    if (sent?.unknown !== undefined && fresh.revision === sent.unknown && this.state.asset.revision === sent.unknown) { this.set({ sent: undefined }); this.settle() }
    return true
  }

  private async run(host: HostRef, work: (operation: Operation) => Promise<boolean>, submitted?: number, permit = labelsPermit(host())): Promise<boolean> {
    if (this.state.busy || permit === null) return false
    const operation: Operation = { epoch: this.epoch, permit, revoked: false, unanswered: undefined, submitted, next: undefined }
    this.operation = operation
    this.register()
    this.set({ busy: true, error: null, recheck: false })
    let saved = false
    try { return saved = await work(operation) }
    catch (error) {
      if (operation.epoch === this.epoch && !operation.revoked && !(error instanceof LabelsWithdrawn)) this.set({ error })
      return false
    } finally {
      if (this.operation === operation) {
        this.operation = undefined
        this.set({ busy: false, waiting: undefined })
        // In the same step, so the form never shows the pause between the two
        if (operation.next) void this.follow(operation.next, saved).then(operation.next.resolve)
        this.release()
      } else operation.next?.resolve(false)
    }
  }

  private derive(): AssetEditView {
    const { asset, draft, busy, error, recheck } = this.state
    const start = startOf(this.state)
    const plan = this.plan()
    return {
      asset, draft, busy, error, recheck, dirty: plan.edited.length > 0,
      submitted: busy && this.operation?.submitted === this.edits,
      problem: draftProblem(start, draft),
      // While a save is out, the record may already show it without the draft knowing, so nothing is judged yet
      conflict: plan.conflicts.length && !busy ? { conflicts: plan.conflicts, conflictTags: plan.conflictTags, theirs: labelsOf(asset), unsure: this.unsure() } : null,
      overflow: busy ? null : plan.overflow,
    }
  }
  private unsure() { const { sent, asset } = this.state; return sent?.unknown !== undefined && asset.revision > sent.unknown }
  private plan() { return planLabels(startOf(this.state), draftLabels(this.state.draft), this.state.asset, { all: this.unsure(), ...this.state.disputed, asked: this.state.asked }) }

  private set(patch: Partial<State>, typing = false) {
    this.state = { ...this.state, ...patch }
    if (!this.state.busy) {
      const { conflicts, conflictTags } = this.plan()
      const { disputed } = this.state
      this.state = { ...this.state, disputed: typing ? { conflicts: union(disputed.conflicts, conflicts), conflictTags: union(disputed.conflictTags, conflictTags) } : { conflicts, conflictTags } }
    }
    this.shown = this.derive()
    // With no edit left there is nothing an unknown outcome could affect
    if (this.state.sent && !this.shown.dirty && !this.state.busy) this.state = { ...this.state, sent: undefined }
    for (const listener of [...this.listeners]) listener()
  }

  /** Listed only once somebody uses it, so a mount that never finished leaves nothing behind */
  private register() {
    const registry = registryOf(this.scope, true)!
    if (!registry.has(this.key)) registry.set(this.key, this)
  }
  /** Nothing unsaved and nobody watching: forget it, and the scope with its last session */
  private release() {
    if (this.listeners.size || this.shown.dirty || this.state.busy) return
    const registry = registryOf(this.scope, false)
    if (registry?.get(this.key) !== this) return
    registry.delete(this.key)
    if (!registry.size && typeof this.scope === 'string') stringScopes.delete(this.scope)
  }
}

type Registry = Map<string, AssetEditSession>
const objectScopes = new WeakMap<object, Registry>()
const stringScopes = new Map<string, Registry>()
function registryOf(scope: string | object, create: boolean): Registry | undefined {
  const known = typeof scope === 'string' ? stringScopes.get(scope) : objectScopes.get(scope)
  if (known || !create) return known
  const registry: Registry = new Map()
  if (typeof scope === 'string') stringScopes.set(scope, registry)
  else objectScopes.set(scope, registry)
  return registry
}
/** How many projects hold sessions; for tests that watch for leaks */
export const labelScopeCount = () => stringScopes.size

/** The editing session of one asset in one editor; `scope` is the project, and for cloud projects the signed-in session too. */
export function assetEditSession(scope: string | object, surface: AssetSurface, asset: LibraryAsset): AssetEditSession {
  const key = `${surface}:${asset.assetId}`
  return registryOf(scope, false)?.get(key) ?? new AssetEditSession(asset, scope, key)
}

/** Stops everything a scope still has to send, open or closed, when its edit rights end. Drafts stay. */
export function revokeLabelEdits(scope: string | object): void {
  for (const session of registryOf(scope, false)?.values() ?? []) session.revoke()
}

/** Drops every unsaved label edit of a scope, such as when access to a cloud project ends */
export function clearTagDraftScope(scope: string | object): void {
  for (const session of [...registryOf(scope, false)?.values() ?? []]) session.reset()
}
/** The same for every string scope with this prefix: signing out covers projects that are no longer open */
export function clearTagDraftScopes(prefix: string): void {
  for (const scope of [...stringScopes.keys()]) if (scope.startsWith(prefix)) clearTagDraftScope(scope)
}
