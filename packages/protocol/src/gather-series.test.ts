import { describe, expect, it } from 'vitest'
import { describeCapability } from './capabilities'
import { methodScope } from './method-scopes'
import { METHODS } from './methods'
import { CHAPTER_TITLE_MAX, gatherBody, gatherTitle, splitWork, WORK_IMPORT_LIMITS, writingWork } from './writing'

const pin = (nodeId: string, over: object = {}) => ({ spaceId: 'ep_1', nodeId, revision: 3, title: 'One', ...over })
const request = (chapters: unknown[], over: object = {}) => ({ requestId: 'r', name: 'Novel', source: { kind: 'series', seriesId: 's', chapters }, ...over })
const accepts = (value: unknown) => writingWork.createWork.params.safeParse(value).success

describe('RFC 0059 D3 gather contract', () => {
  it('is an author action with no host project, hidden from Agents', () => {
    expect(METHODS['writing.seriesPreview'].callers).toEqual(['ui'])
    expect(methodScope('writing.seriesPreview')).toEqual({ kind: 'global' })
    expect(describeCapability('writing.seriesPreview', 'agent', 'project')).toBeUndefined()
  })

  it('pins every text at a revision, once, within the import limit', () => {
    expect(accepts(request([pin('a'), pin('b')]))).toBe(true)
    // Node ids are unique only inside a project
    expect(accepts(request([pin('a'), pin('a', { spaceId: 'ep_2' })]))).toBe(true)
    expect(accepts(request([pin('a'), pin('a', { revision: 4 })]))).toBe(false)
    expect(accepts(request([]))).toBe(false)
    expect(accepts(request([pin('a', { revision: 0 })]))).toBe(false)
    expect(accepts(request([pin('a', { title: ' ' })]))).toBe(false)
    expect(accepts(request(Array.from({ length: WORK_IMPORT_LIMITS.maxChapters + 1 }, (_, index) => pin(`n${index}`))))).toBe(false)
  })

  it('refuses a split beside gathered chapters and leaves the other sources as they were', () => {
    const split = { level: 1, chapters: [{ index: 0, title: 'One' }] }
    expect(accepts(request([pin('a')], { split }))).toBe(false)
    expect(accepts({ requestId: 'r', name: 'Novel', source: { kind: 'file', fileName: 'a.md', body: '# One' }, split })).toBe(true)
  })

  it('previews metadata, source copies and unreadable episodes without a body', () => {
    const text = { nodeId: 'a', revision: 1, title: 'One', words: 2, units: 9 }
    const result = writingWork.seriesPreview.result.parse({ seriesId: 's', name: 'Series', episodes: [
      { spaceId: 'ep_1', name: 'One', episode: 1, texts: [{ ...text, body: 'prose' }, { ...text, nodeId: 'b', source: { workId: 'w', chapterId: 'c', revision: 2 } }] },
      { spaceId: 'ep_2', name: 'Two', episode: 2, texts: [], unavailable: true },
    ] })
    expect(result.episodes[0]!.texts[0]).toEqual(text)
    expect(result.episodes[0]!.texts[1]!.source).toEqual({ workId: 'w', chapterId: 'c', revision: 2 })
    expect(result.episodes[1]!.unavailable).toBe(true)
  })
})

describe('gathered titles and bodies', () => {
  const long = 'Chapter ' + 'x'.repeat(80)
  it.each([
    ['G1 the full heading beats a cut node title', `# ${long}\n\nText`, long.slice(0, 60), long, long],
    ['G2 a cut node title gives way to the episode name', 'Text', long.slice(0, 60), long, long],
    ['G3 a title of its own is kept', 'Text', 'Epilogue', 'Episode 9', 'Epilogue'],
    ['G4 an untitled text takes the episode name', 'Text', null, 'Episode 9', 'Episode 9'],
    ['G5 a heading after prose is not the title', 'Text\n\n# Later', null, 'Episode 9', 'Episode 9'],
    ['G6 an over-long heading is cut to the limit', `# ${'y'.repeat(CHAPTER_TITLE_MAX + 5)}`, null, 'E', 'y'.repeat(CHAPTER_TITLE_MAX)],
  ])('%s', (_name, body, title, episode, expected) => { expect(gatherTitle({ body, title }, episode)).toBe(expected) })

  it.each([
    ['B1 the heading that became the title leaves the body', '\n# One\n\nText\n', 'One', 'Text'],
    ['B2 a retitled chapter keeps every word', '# One\n\nText\n', 'Two', '# One\n\nText\n'],
    ['B3 only the opening heading leaves', '# One\nText\n\n# Two\nMore', 'One', 'Text\n\n# Two\nMore'],
    ['B4 a setext heading leaves with its underline', 'One\n===\nText', 'One', 'Text'],
    ['B5 a text without a heading is unchanged', '  Text\n', 'One', '  Text\n'],
  ])('%s', (_name, body, title, expected) => { expect(gatherBody(body, title)).toBe(expected) })

  it('keeps a cut heading in the body and otherwise agrees with splitWork', () => {
    const over = `# ${'y'.repeat(CHAPTER_TITLE_MAX + 5)}\nText`
    expect(gatherBody(over, gatherTitle({ body: over, title: null }, 'E'))).toBe(over)
    const [entry] = splitWork('# One\n\nText\n', 1)
    expect(gatherBody('# One\n\nText\n', 'One')).toBe(entry!.body)
  })
})
