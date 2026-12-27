import { describe, expect, it } from 'vitest'
import type { LibraryAsset } from '@vis/protocol'
import { acknowledge, addTag, draftLabels, draftOf, draftProblem, labelsOf, planLabels, reconcile, suggestTags, takeDraft, takeLabels, type AssetLabels } from './metadata'

const labels = (displayName: string | null, category: string | null = null, tags: string[] = []): AssetLabels => ({ displayName, category, tags })
const asset = (value: AssetLabels, userFields: LibraryAsset['userFields'] = ['displayName', 'category', 'tags']) =>
  ({ assetId: 'a', revision: 2, userFields, category: value.category, tags: value.tags, ...(value.displayName === null ? {} : { displayName: value.displayName }) }) as LibraryAsset
const tags = (base: string[], mine: string[], latest: string[]) => planLabels(labels(null, null, base), labels(null, null, mine), asset(labels(null, null, latest)))

describe('planning one save from base, draft and newest record', () => {
  it('sends only edited fields, trims every side and clears with null', () => {
    const base = labelsOf({ displayName: '  Dawn ', category: null, tags: ['hero'] })
    expect(base).toEqual(labels('Dawn', null, ['hero']))
    const mine = draftLabels({ ...draftOf(base), name: '   ' })
    expect(planLabels(base, mine, asset(base))).toMatchObject({ edited: ['displayName'], fields: { displayName: null }, conflicts: [] })
    expect(planLabels(base, base, asset(base))).toMatchObject({ edited: [], fields: {} })
  })

  it('treats a draft equal to its start as no edit even when the record moved on', () => {
    const plan = planLabels(labels('foo'), draftLabels({ ...draftOf(labels('foo')), name: ' foo ' }), asset(labels('bar')))
    expect(plan).toMatchObject({ edited: [], fields: {}, conflicts: [] })
  })

  it('stops the whole patch on a disputed name, independent tags included', () => {
    const plan = planLabels(labels('A'), labels('X', null, ['mine']), asset(labels('B')))
    expect(plan.conflicts).toEqual(['displayName'])
    expect(planLabels(labels('A'), labels('X'), asset(labels(null))).conflicts).toEqual(['displayName'])
  })

  it('compares the category to the stored one, not to the inherited one', () => {
    const inherited = { ...asset(labels('A')), effectiveCategory: '人物' } as LibraryAsset
    expect(planLabels(labels('A'), labels('A', '人物'), inherited).fields).toEqual({ category: '人物' })
  })

  it('merges tag additions and removals from both sides', () => {
    expect(tags(['a', 'b'], ['b', 'mine'], ['a', 'b', 'theirs']).fields.tags).toEqual(['b', 'mine', 'theirs'])
    expect(tags(['a', 'b'], ['a'], ['a']).fields).toEqual({})
    expect(tags(['a'], ['a', 'x'], ['a', 'x']).fields).toEqual({})
    expect(tags(['b', 'a'], ['a', 'b'], ['a', 'b', 'c']).edited).toEqual([])
  })

  it('keeps a re-casing made by one side and disputes competing ones', () => {
    expect(tags(['Hero'], ['hero'], ['Hero', 'x'])).toMatchObject({ fields: { tags: ['hero', 'x'] }, conflicts: [] })
    expect(tags(['Hero', 'x'], ['Hero'], ['hero', 'x']).fields.tags).toEqual(['hero'])
    expect(tags(['Hero'], ['hero'], ['hero']).conflicts).toEqual([])
    for (const [base, mine, latest] of [
      [['Hero'], ['hero'], ['HERO']],
      [['Hero'], [], ['hero']],
      [['Hero'], ['hero'], []],
      [[], ['hero'], ['Hero']],
    ] as const) expect(tags([...base], [...mine], [...latest]), JSON.stringify([base, mine, latest])).toMatchObject({ conflicts: ['tags'], conflictTags: ['hero'], fields: {} })
  })

  it('reports a merge over the limit instead of cutting it', () => {
    const ten = Array.from({ length: 10 }, (_, index) => `t${index}`)
    const plan = tags([], ten, ['late'])
    expect(plan.overflow).toEqual([...ten, 'late'])
    // Also beside a disputed spelling, as overwriting would send it
    expect(tags(['Hero'], ['hero', ...ten.slice(1)], ['HERO', 'extra'])).toMatchObject({ conflictTags: ['hero'], overflow: ['hero', ...ten.slice(1), 'extra'], fields: {} })
  })

  it('still sends a value an Agent happened to write first, so that it becomes the author’s', () => {
    expect(planLabels(labels('A'), labels('X'), asset(labels('X'), [])).fields).toEqual({ displayName: 'X' })
    expect(planLabels(labels('A'), labels('X'), asset(labels('X'), ['displayName'])).fields).toEqual({})
    expect(planLabels(labels('A', null, []), labels('A', null, ['x']), asset(labels('A', null, ['x', 'y']), [])).fields.tags).toEqual(['x', 'y'])
  })

  it('disputes a value that looks untouched when an earlier save has an unknown outcome', () => {
    expect(planLabels(labels('A'), labels('X'), asset(labels('A')), { all: true, conflicts: [], conflictTags: [] }).conflicts).toEqual(['displayName'])
    expect(planLabels(labels('A', null, []), labels('A', null, ['x']), asset(labels('A')), { all: true, conflicts: [], conflictTags: [] }).conflictTags).toEqual(['x'])
  })
})

describe('drafts', () => {
  it('follows the record in untouched fields and keeps edited ones with their start', () => {
    const base = labels('A', null, ['a'])
    const draft = { ...draftOf(base), tags: 'a, mine' }
    const next = reconcile(base, draft, asset(labels('Renamed', 'New', ['a', 'theirs'])))
    expect(next.draft).toMatchObject({ name: 'Renamed', category: 'New', tags: 'a, mine' })
    expect(next.base).toEqual(labels('Renamed', 'New', ['a']))
  })

  it('leaves text alone while it means the same, such as a comma just typed', () => {
    const base = labels(null, null, ['a'])
    expect(reconcile(base, { ...draftOf(base), tags: 'a, ' }, asset(base)).draft.tags).toBe('a, ')
  })

  it('keeps tags the comma field cannot hold whole', () => {
    const saved = labels('A', null, ['red,blue', '黄，绿', 'line\nbreak', 'plain'])
    const draft = draftOf(saved)
    expect(draft).toMatchObject({ tags: 'plain', tokens: ['red,blue', '黄，绿', 'line\nbreak'] })
    expect(planLabels(saved, draftLabels({ ...draft, name: 'B' }), asset(saved)).fields).toEqual({ displayName: 'B' })
    expect(planLabels(saved, draftLabels({ ...draft, tags: 'plain, new' }), asset(saved)).fields.tags?.toSorted()).toEqual([...saved.tags, 'new'].toSorted())
  })

  it('takes or gives up only the disputed values', () => {
    const collision = { conflicts: ['displayName' as const, 'tags' as const], conflictTags: ['hero'] }
    const theirs = labels('B', 'theirs', ['HERO', 'other'])
    expect(takeLabels(labels('A', 'c', ['Hero', 'x']), theirs, collision)).toEqual(labels('B', 'c', ['HERO', 'x']))
    expect(takeDraft({ name: 'X', category: ' mine ', tags: 'hero, x', tokens: [] }, theirs, collision)).toEqual({ name: 'B', category: ' mine ', tags: 'HERO, x', tokens: [] })
  })

  it('starts later edits from an acknowledged save without claiming tags others added', () => {
    const before = labels('A', null, ['external'])
    const saved = labels('A', null, ['older-save'])
    const base = acknowledge(before, before, saved)
    expect(base).toEqual(saved)
    const mine = labels('A', null, ['first', 'curated'])
    expect(planLabels(base, mine, asset(saved)).fields.tags).toEqual(['first', 'curated'])
    expect(planLabels(base, mine, asset(labels('A', null, ['older-save', 'foreign']))).fields.tags).toEqual(['first', 'curated', 'foreign'])
  })

  it('judges only edited fields against the limits, in UTF-16 units', () => {
    const long = labels('n'.repeat(230), null, [])
    expect(draftProblem(long, draftOf(long))).toBeNull()
    expect(draftProblem(long, { ...draftOf(long), name: 'n'.repeat(201) })).toMatchObject({ kind: 'nameLength' })
    expect(draftProblem(labels(null), { ...draftOf(labels(null)), tags: '😀'.repeat(10) })).toBeNull()
    expect(draftProblem(labels(null), { ...draftOf(labels(null)), tags: `${'😀'.repeat(10)}a` })).toMatchObject({ kind: 'tagLength' })
    expect(draftProblem(labels(null), { ...draftOf(labels(null)), tags: Array.from({ length: 11 }, (_, i) => i).join(',') })).toMatchObject({ kind: 'tagCount', value: '11' })
  })
})

describe('tag suggestions', () => {
  const draft = (text: string) => ({ name: '', category: '', tags: text, tokens: [] })
  const facets = [{ name: 'artist', count: 1 }, { name: 'dawn', count: 3 }, { name: 'art', count: 2 }, { name: 'red,blue', count: 1 }]

  it('offers the most used project tags that are not on the draft', () => {
    expect(suggestTags(facets, draft('Dawn'), false)).toEqual(['art', 'artist', 'red,blue'])
    expect(suggestTags(facets, draft('dawn, ar'), true)).toEqual(['art', 'artist'])
    // A word nothing completes is a new tag, and the others are still on offer
    expect(suggestTags(facets, draft('harbor'), true)).toEqual(['dawn', 'art', 'artist', 'red,blue'])
    expect(suggestTags(facets, draft(Array.from({ length: 10 }, (_, i) => `t${i}`).join(',')), false)).toEqual([])
  })

  it('completes an unfinished fragment but never replaces a whole tag', () => {
    expect(addTag(draft('dawn，art'), 'artist', true).tags).toBe('dawn, artist')
    expect(addTag(draft('art'), 'artist', false).tags).toBe('art, artist')
    expect(addTag(draft('art, '), 'artist', true).tags).toBe('art, artist')
    expect(addTag(draft('zz'), 'artist', true).tags).toBe('zz, artist')
    expect(addTag(draft('a'), 'red,blue', false)).toMatchObject({ tags: 'a', tokens: ['red,blue'] })
  })
})
