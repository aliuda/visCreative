import { LIBRARY_LIMITS, type AssetLabelField, type LibraryAsset } from '@vis/protocol'
import { formatTags, parseTags } from './tags'

/** The saved label values of an asset: trimmed, with absent and blank both null */
export type AssetLabels = { displayName: string | null; category: string | null; tags: readonly string[] }
/** What the author typed, kept raw. A tag the comma field cannot hold is a token: shown whole, removed whole, never split. */
export type AssetDraft = { name: string; category: string; tags: string; tokens: readonly string[] }
export type AssetLabelPatch = { displayName?: string | null; category?: string | null; tags?: string[] }

export type AssetPlan = {
  /** Fields the author changed from the values the draft started from */
  edited: AssetLabelField[]
  /** What to send; a conflict or an overflow means none of it may be sent */
  fields: AssetLabelPatch
  conflicts: AssetLabelField[]
  /** Normalized tags both sides changed differently */
  conflictTags: string[]
  /** The merged tags when they exceed the limit; for disputed ones, as they would be with the author's version */
  overflow: string[] | null
}

export type AssetProblem = { field: AssetLabelField; kind: 'nameLength' | 'categoryLength' | 'tagLength' | 'tagCount'; value: string }

const NAME_LIMIT = 200
const clean = (value: string | null | undefined) => value?.trim() || null
const tagKey = (tag: string) => tag.trim().toLowerCase()
const spellings = (tags: readonly string[]) => {
  const map = new Map<string, string>()
  for (const tag of tags) if (tagKey(tag) && !map.has(tagKey(tag))) map.set(tagKey(tag), tag.trim())
  return map
}
/** A comma would split the tag and a line break would vanish in a single-line input */
export const isPlainTag = (tag: string) => !/[,，\r\n]/.test(tag)

/** Same tags with the same spelling; order carries no meaning */
export function sameTags(a: readonly string[], b: readonly string[]): boolean {
  const left = spellings(a)
  const right = spellings(b)
  return left.size === right.size && [...left].every(([key, tag]) => right.get(key) === tag)
}
export const sameLabels = (a: AssetLabels, b: AssetLabels) => a.displayName === b.displayName && a.category === b.category && sameTags(a.tags, b.tags)

export const labelsOf = (asset: Pick<LibraryAsset, 'displayName' | 'category' | 'tags'>): AssetLabels =>
  ({ displayName: clean(asset.displayName), category: clean(asset.category), tags: [...spellings(asset.tags ?? []).values()] })
const tagDraft = (tags: readonly string[]) => ({ tags: formatTags(tags.filter(isPlainTag)), tokens: tags.filter(tag => !isPlainTag(tag)) })
export const draftOf = (labels: AssetLabels): AssetDraft => ({ name: labels.displayName ?? '', category: labels.category ?? '', ...tagDraft(labels.tags) })
export const draftLabels = (draft: AssetDraft): AssetLabels =>
  ({ displayName: clean(draft.name), category: clean(draft.category), tags: [...spellings([...parseTags(draft.tags), ...draft.tokens]).values()] })

/** Saving a value the author typed also makes it theirs, so an equal value an Agent wrote is not finished work yet */
const isTheirs = (asset: Pick<LibraryAsset, 'userFields'>, field: AssetLabelField) => !asset.userFields || asset.userFields.includes(field)

/** What the author must decide on even when the record is back at the values the draft started from */
export type AssetReview = {
  /** An earlier save has an unknown outcome, so a value that looks untouched may be one somebody restored */
  all: boolean
  /** Already shown as disputed. A decision once asked for stays open until it is made or the two sides agree. */
  conflicts: readonly AssetLabelField[]
  conflictTags: readonly string[]
  /** Stays a question until both sides agree, also where the draft reads like its start: a submitted value met another one here */
  asked?: { conflicts: readonly AssetLabelField[]; conflictTags: readonly string[] } | undefined
}
const NO_REVIEW: AssetReview = { all: false, conflicts: [], conflictTags: [] }

/** Works out one save from three versions: the values the draft started from, the draft, and the newest record */
export function planLabels(base: AssetLabels, mine: AssetLabels, asset: LibraryAsset, review = NO_REVIEW): AssetPlan {
  const latest = labelsOf(asset)
  const plan: AssetPlan = { edited: [], fields: {}, conflicts: [], conflictTags: [], overflow: null }
  for (const field of ['displayName', 'category'] as const) {
    const asked = review.asked?.conflicts.includes(field) && mine[field] !== latest[field]
    if (mine[field] === base[field] && !asked) continue
    plan.edited.push(field)
    if (mine[field] === latest[field]) { if (!isTheirs(asset, field)) plan.fields[field] = mine[field] }
    else if (!asked && latest[field] === base[field] && !review.all && !review.conflicts.includes(field)) plan.fields[field] = mine[field]
    else plan.conflicts.push(field)
  }
  const [b, m, l] = [spellings(base.tags), spellings(mine.tags), spellings(latest.tags)]
  const asked = (review.asked?.conflictTags ?? []).filter(key => m.get(key) !== l.get(key))
  if (sameTags(mine.tags, base.tags) && !asked.length) return plan
  plan.edited.push('tags')
  const merged = new Map<string, string>()
  for (const key of new Set([...m.keys(), ...l.keys(), ...b.keys()])) {
    const [was, want, now] = [b.get(key), m.get(key), l.get(key)]
    // Spelling counts as part of the value: re-casing is an edit, and it can collide with a removal or another spelling
    if (asked.includes(key)) plan.conflictTags.push(key)
    else if (want !== was && want !== now && (now !== was || review.all || review.conflictTags.includes(key))) plan.conflictTags.push(key)
    const tag = want === was ? now : want
    if (tag !== undefined) merged.set(key, tag)
  }
  const tags = [...merged.values()]
  if (plan.conflictTags.length) plan.conflicts.push('tags')
  else if (!sameTags(tags, latest.tags) || !isTheirs(asset, 'tags')) plan.fields.tags = tags
  // Also for disputed tags: overwriting would send these, and the author has to know why it cannot
  if (tags.length > LIBRARY_LIMITS.tags) plan.overflow = tags
  return plan
}

const withTags = (tags: readonly string[], from: readonly string[], keys: readonly string[]) => {
  const next = spellings(tags)
  const source = spellings(from)
  for (const key of keys) { const tag = source.get(key); if (tag === undefined) next.delete(key); else next.set(key, tag) }
  return [...next.values()]
}

/** The label fields in which two versions differ */
export const changedFields = (a: AssetLabels, b: AssetLabels): AssetLabelField[] =>
  (['displayName', 'category', 'tags'] as const).filter(field => field === 'tags' ? !sameTags(a.tags, b.tags) : a[field] !== b[field])
/** `labels` with the given fields, whole, from another version */
export const withFields = (labels: AssetLabels, from: AssetLabels, fields: readonly AssetLabelField[]): AssetLabels =>
  ({ ...labels, ...Object.fromEntries(fields.map(field => [field, from[field]])) })

/** Makes the edit that led from `from` to `to` on other labels: tags as additions and removals, so the others stay */
export function applyEdit(labels: AssetLabels, from: AssetLabels, to: AssetLabels): AssetLabels {
  const [was, want] = [spellings(from.tags), spellings(to.tags)]
  const keys = [...new Set([...was.keys(), ...want.keys()])].filter(key => was.get(key) !== want.get(key))
  return { ...withFields(labels, to, changedFields(from, to).filter(field => field !== 'tags')), tags: withTags(labels.tags, to.tags, keys) }
}

type Collision = Pick<AssetPlan, 'conflicts' | 'conflictTags'>
/** What is left of a question once the values both sides agree on are taken out */
export function stillOpen({ conflicts, conflictTags }: { conflicts: readonly AssetLabelField[]; conflictTags: readonly string[] }, mine: AssetLabels, latest: AssetLabels): Collision | undefined {
  const [m, l] = [spellings(mine.tags), spellings(latest.tags)]
  const tags = conflictTags.filter(key => m.get(key) !== l.get(key))
  const fields = conflicts.filter(field => field === 'tags' ? tags.length > 0 : mine[field] !== latest[field])
  return fields.length ? { conflicts: fields, conflictTags: tags } : undefined
}
/** Takes only the disputed values from `theirs`; everything else, other tags included, stays as it was */
export function takeLabels(labels: AssetLabels, theirs: AssetLabels, { conflicts, conflictTags }: Collision): AssetLabels {
  return {
    displayName: conflicts.includes('displayName') ? theirs.displayName : labels.displayName,
    category: conflicts.includes('category') ? theirs.category : labels.category,
    tags: conflicts.includes('tags') ? withTags(labels.tags, theirs.tags, conflictTags) : labels.tags,
  }
}
export function takeDraft(draft: AssetDraft, theirs: AssetLabels, collision: Collision): AssetDraft {
  const next = takeLabels(draftLabels(draft), theirs, collision)
  return {
    name: collision.conflicts.includes('displayName') ? next.displayName ?? '' : draft.name,
    category: collision.conflicts.includes('category') ? next.category ?? '' : draft.category,
    ...(collision.conflicts.includes('tags') ? tagDraft(next.tags) : { tags: draft.tags, tokens: draft.tokens }),
  }
}

/**
 * Untouched fields follow the newest record together with their base; edited ones keep both, so a later save can still
 * see what changed. `held` fields count as edited although they read like their base again.
 */
export function reconcile(base: AssetLabels, draft: AssetDraft, asset: LibraryAsset, held: readonly AssetLabelField[] = []): { base: AssetLabels; draft: AssetDraft } {
  const latest = labelsOf(asset)
  const mine = draftLabels(draft)
  const next = { base: { ...base }, draft: { ...draft } }
  for (const [field, input] of [['displayName', 'name'], ['category', 'category']] as const) {
    const saved = mine[field] === latest[field]
    if (held.includes(field) || (mine[field] !== base[field] && !(saved && isTheirs(asset, field)))) continue
    next.base[field] = latest[field]
    if (!saved) next.draft[input] = latest[field] ?? ''
  }
  const saved = sameTags(mine.tags, latest.tags)
  if (!held.includes('tags') && (sameTags(mine.tags, base.tags) || (saved && isTheirs(asset, 'tags')))) {
    next.base.tags = latest.tags
    if (!saved) Object.assign(next.draft, tagDraft(latest.tags))
  }
  return next
}

/**
 * An acknowledged save becomes the new starting point of whatever the author typed since: later edits replace it, while
 * tags other people added meanwhile are not in it and so never read as something the author removed.
 */
export function acknowledge(current: AssetLabels, before: AssetLabels, saved: AssetLabels): AssetLabels {
  const [now, was, want] = [spellings(current.tags), spellings(before.tags), spellings(saved.tags)]
  const changed = [...new Set([...was.keys(), ...want.keys()])].filter(key => want.get(key) !== was.get(key) && now.get(key) === was.get(key))
  return {
    displayName: saved.displayName !== before.displayName && current.displayName === before.displayName ? saved.displayName : current.displayName,
    category: saved.category !== before.category && current.category === before.category ? saved.category : current.category,
    tags: withTags(current.tags, saved.tags, changed),
  }
}

/** Limits count UTF-16 units, like the contract. Untouched fields are never judged: an import may exceed today's limits. */
export function draftProblem(base: AssetLabels, draft: AssetDraft): AssetProblem | null {
  const mine = draftLabels(draft)
  if (mine.displayName !== base.displayName && (mine.displayName?.length ?? 0) > NAME_LIMIT) return { field: 'displayName', kind: 'nameLength', value: String(NAME_LIMIT) }
  if (mine.category !== base.category && (mine.category?.length ?? 0) > LIBRARY_LIMITS.label) return { field: 'category', kind: 'categoryLength', value: String(LIBRARY_LIMITS.label) }
  if (sameTags(mine.tags, base.tags)) return null
  const long = mine.tags.find(tag => tag.length > LIBRARY_LIMITS.label)
  if (long !== undefined) return { field: 'tags', kind: 'tagLength', value: long }
  return mine.tags.length > LIBRARY_LIMITS.tags ? { field: 'tags', kind: 'tagCount', value: String(mine.tags.length) } : null
}

export const hasTag = (tags: readonly string[], tag: string) => tags.some(value => tagKey(value) === tagKey(tag))

/** The text after the last comma, which may be a tag still being typed */
export const lastFragment = (text: string) => text.split(/[,，]/).at(-1)!.trim()

/** Adds a suggested tag. Only a fragment known to be unfinished is replaced, so a whole tag such as `art` survives picking `artist`. */
export function addTag(draft: AssetDraft, tag: string, unfinished: boolean): AssetDraft {
  const fragment = lastFragment(draft.tags)
  const replace = unfinished && fragment !== '' && tagKey(tag).startsWith(tagKey(fragment))
  const kept = parseTags(replace ? draft.tags.replace(/[^,，]*$/, '') : draft.tags)
  if (spellings([...kept, ...draft.tokens]).has(tagKey(tag))) return { ...draft, tags: formatTags(kept) }
  return isPlainTag(tag) ? { ...draft, tags: formatTags([...kept, tag]) } : { ...draft, tags: formatTags(kept), tokens: [...draft.tokens, tag] }
}

/** Project tags to offer, most used first, without the ones already on the draft */
export function suggestTags(facets: readonly { name: string; count: number }[], draft: AssetDraft, unfinished: boolean, limit = 8): string[] {
  const fragment = unfinished ? tagKey(lastFragment(draft.tags)) : ''
  const used = spellings(draftLabels(draft).tags)
  const open = facets.filter(facet => !used.has(tagKey(facet.name)))
  const completing = fragment ? open.filter(facet => tagKey(facet.name).startsWith(fragment)) : []
  // Completing replaces the fragment; anything else is one tag more
  if (!completing.length && used.size >= LIBRARY_LIMITS.tags) return []
  return (completing.length ? completing : open)
    .toSorted((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, limit).map(facet => facet.name)
}
