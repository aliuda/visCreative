import { describe, expect, it } from 'vitest'
import { METHODS, type MethodName } from './methods'
import { GLOBAL_METHODS, WORK_ADMITTED, WORK_ONLY, admits, methodScope } from './method-scopes'
import { describeCapability, listCapabilities } from './capabilities'
import { SpaceSummary, space } from './runtime'
import { ADAPTATION_LIMITS, AdaptationShot, CHAPTER_TITLE_MAX, defaultSplitLevel, quoteStatus, splitWork, writingWork } from './writing'
import { PACKAGE_COLUMNS } from './project-package'
import { NOTIFICATIONS } from './events'

describe('RFC 0059 admission', () => {
  it('classifies every method in at most one set and fails closed for the rest', () => {
    for (const method of Object.keys(METHODS) as MethodName[]) {
      const sets = [GLOBAL_METHODS, WORK_ADMITTED, WORK_ONLY].filter(set => set.has(method))
      expect(sets.length, method).toBeLessThanOrEqual(1)
    }
    expect(methodScope('generation.submit')).toEqual({ kind: 'space', spaceKinds: ['project'] })
    expect(admits('generation.submit', 'work')).toBe(false)
    expect(admits('generation.submit', 'project')).toBe(true)
    expect(admits('writing.chapterCreate', 'project')).toBe(false)
    expect(admits('writing.chapterCreate', 'work')).toBe(true)
    expect(admits('space.list', 'work')).toBe(true)
    expect(admits('canvas.apply', 'work')).toBe(true)
  })

  it('pins what an Agent in a work can see', () => {
    expect(listCapabilities('agent', 'work').map(capability => capability.method)).toEqual([
      'text.requestDelete', 'text.propose', 'text.proposal.list', 'writing.outline', 'writing.chapterRead', 'session.setTitle', 'providers.list',
      'canvas.apply', 'canvas.get', 'font.list',
      'work.list', 'work.get', 'work.agentOptions', 'work.setAgentConfig', 'work.activate', 'work.recall',
      'skill.proposeDraft', 'habit.proposeDraft', 'capabilities.list', 'capabilities.describe', 'guide.get', 'slot.history',
      'entity.list', 'entity.get', 'entity.create', 'entity.update', 'entity.propose', 'entity.proposalList',
      'memory.list', 'memory.get', 'memory.query', 'memory.propose', 'memory.proposalList', 'history.search',
    ])
    // Filtered methods are not described either, so a work Agent cannot learn their schemas
    expect(describeCapability('generation.submit', 'agent', 'work')).toBeUndefined()
    expect(describeCapability('series.textRead', 'agent', 'work')).toBeUndefined()
    expect(describeCapability('writing.outline', 'agent', 'work')).toBeDefined()
    expect(describeCapability('writing.chapterRead', 'agent', 'work')).toBeDefined()
    expect(describeCapability('writing.chapterRead', 'agent', 'project')).toBeDefined()
    expect(METHODS['writing.chapterRead'].callers).toEqual(['ui', 'agent'])
    expect(METHODS['writing.dailyProgress'].callers).toEqual(['ui'])
    expect(methodScope('writing.dailyProgress')).toEqual({ kind: 'space', spaceKinds: ['work'] })
    expect(methodScope('writing.chapterRead')).toEqual({ kind: 'space', spaceKinds: ['project', 'work'] })
    // No host kind keeps the old unfiltered behavior for static catalogs
    expect(listCapabilities('agent')).toEqual(listCapabilities('agent', 'project'))
  })

  it('keeps chapter structure and work creation with the author', () => {
    for (const method of ['writing.createWork', 'writing.chapterCreate', 'writing.chapterPromote', 'writing.chapterUpdate', 'writing.chapterMove', 'writing.chapterPublish', 'writing.chapterDelete'] as const) {
      expect(METHODS[method].callers, method).toEqual(['ui'])
    }
    expect(METHODS['writing.outline'].callers).toEqual(['ui', 'agent'])
  })

  it('requires a space kind in summaries and defaults space.create to a project', () => {
    expect(SpaceSummary.safeParse({ spaceId: 'space_1', name: 'a', rootPath: '/p', createdAt: 1 }).success).toBe(false)
    expect(space.create.params.parse({ requestId: 'r1', name: 'a', rootPath: '/p' }).kind).toBe('project')
  })

  it('bounds a work import before anything is written', () => {
    const base = { requestId: 'r1', name: 'Novel', source: { kind: 'empty' } }
    expect(writingWork.createWork.params.safeParse(base).success).toBe(true)
    expect(writingWork.createWork.params.safeParse({ ...base, split: { level: 1, chapters: [] } }).success).toBe(false)
    expect(writingWork.createWork.params.safeParse({ ...base, source: { kind: 'manuscript', spaceId: 's', nodeId: 'n', revision: 0 } }).success).toBe(false)
    expect(writingWork.chapterCreate.params.safeParse({ requestId: 'r', title: 'x'.repeat(CHAPTER_TITLE_MAX + 1), beforeNodeId: null }).success).toBe(false)
  })
})

describe('splitWork', () => {
  it('moves full headings into titles, with no 60-character cut', () => {
    const long = '第一章 ' + '长'.repeat(80)
    const entries = splitWork(`序言\n\n# ${long}\n正文一\n\n# 第二章\n正文二\n`, 1)
    expect(entries.map(entry => entry.title)).toEqual([null, long, '第二章'])
    expect(entries.map(entry => entry.body)).toEqual(['序言', '正文一', '正文二'])
    expect(entries[1]!.titleCut).toBe(false)
  })

  it('keeps an over-long heading in the body and cuts the title at a code point', () => {
    const heading = `${'a'.repeat(CHAPTER_TITLE_MAX - 1)}😀tail`
    const [entry] = splitWork(`# ${heading}\nbody`, 1)
    expect(entry!.titleCut).toBe(true)
    expect(entry!.title).toBe('a'.repeat(CHAPTER_TITLE_MAX - 1))
    expect(entry!.body).toBe(`# ${heading}\nbody`)
  })

  it('carries a volume heading into the first chapter after it', () => {
    const entries = splitWork('# 第一卷\n\n## 第一章\n甲\n## 第二章\n乙', 2)
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({ title: '第一章', body: '# 第一卷\n\n甲' })
    expect(entries[1]).toMatchObject({ title: '第二章', body: '乙' })
  })

  it('handles setext headings, no headings and the default level', () => {
    expect(splitWork('One\n===\nbody', 1)).toEqual([{ title: 'One', body: 'body', from: 0, to: 12, titleCut: false }])
    expect(splitWork('plain text', 1)).toEqual([{ title: null, body: 'plain text', from: 0, to: 10, titleCut: false }])
    expect(defaultSplitLevel('# A\n## a\n## b\n# B')).toBe(1)
    expect(defaultSplitLevel('# A\n## a\n## b\n## c')).toBe(2)
    expect(defaultSplitLevel('none')).toBeNull()
  })
})

describe('RFC 0059 slice 1B contract', () => {
  it('gives Agents only outline and pin; attach, compare, refresh and rebind stay with the author', () => {
    expect(METHODS['writing.pinChapter'].callers).toEqual(['ui', 'agent'])
    for (const method of ['writing.attach', 'writing.detach', 'writing.sourceStatus', 'writing.compare', 'writing.rebind', 'writing.adaptations', 'writing.adaptTargets'] as const) {
      expect(METHODS[method].callers, method).toEqual(['ui'])
    }
  })

  it('scopes pins and their reads to projects and the adaptation list to works', () => {
    for (const method of ['writing.pinChapter', 'writing.sourceStatus', 'writing.compare', 'writing.rebind'] as const) {
      expect(methodScope(method), method).toEqual({ kind: 'space', spaceKinds: ['project'] })
    }
    expect(methodScope('writing.adaptations')).toEqual({ kind: 'space', spaceKinds: ['work'] })
    for (const method of ['writing.attach', 'writing.detach', 'writing.adaptTargets'] as const) expect(methodScope(method), method).toEqual({ kind: 'global' })
    // An Agent in a work cannot discover the pin
    expect(describeCapability('writing.pinChapter', 'agent', 'work')).toBeUndefined()
    expect(describeCapability('writing.pinChapter', 'agent', 'project')).toBeDefined()
  })

  it('carries provenance in package nodes and only metadata in writing.workChanged', () => {
    expect(Object.keys(PACKAGE_COLUMNS.nodes)).toEqual(expect.arrayContaining(['source_work_id', 'source_chapter_id', 'source_revision']))
    expect(PACKAGE_COLUMNS.nodes.source_revision!.safeParse(0).success).toBe(false)
    expect(PACKAGE_COLUMNS.nodes.source_work_id!.safeParse(null).success).toBe(true)
    const changed = NOTIFICATIONS['writing.workChanged']
    expect(changed.safeParse({ workId: 'w', chapterId: 'c', revision: 3 }).success).toBe(true)
    expect(changed.safeParse({ workId: 'w', chapterId: 'c', revision: null }).success).toBe(true)
    expect(changed.safeParse({ workId: 'w', chapterId: 'c', revision: 3, body: 'text' }).success).toBe(false)
  })

  it('reads quotes with the literal matcher: missing, unique or ambiguous, overlaps included', () => {
    expect(quoteStatus('甲乙丙', '丁')).toBe('missing')
    expect(quoteStatus('甲乙丙', '乙')).toBe('unique')
    expect(quoteStatus('甲乙甲乙', '甲乙')).toBe('ambiguous')
    expect(quoteStatus('aaa', 'aa')).toBe('ambiguous')
    expect(quoteStatus('abc', '')).toBe('missing')
  })
})

describe('RFC 0059 slice 1C contract', () => {
  it('keeps exports and backups with the author, in works; restore has no host', () => {
    for (const method of ['writing.export', 'writing.printView', 'writing.exportDownload', 'writing.backupExport', 'writing.backupList', 'writing.backupRestore'] as const) {
      expect(METHODS[method].callers, method).toEqual(['ui'])
    }
    for (const method of ['writing.export', 'writing.printView', 'writing.exportDownload', 'writing.backupExport', 'writing.backupList'] as const) {
      expect(methodScope(method), method).toEqual({ kind: 'space', spaceKinds: ['work'] })
    }
    expect(methodScope('writing.backupRestore')).toEqual({ kind: 'global' })
  })

  it('bounds selections, options and download IDs', () => {
    const exp = METHODS['writing.export'].params
    expect(exp.parse({ chapters: 'all', format: 'md' }).options).toEqual({ headingLevel: 1, includeTitles: true })
    expect(exp.safeParse({ chapters: { ids: [] }, format: 'md' }).success).toBe(false)
    expect(exp.safeParse({ chapters: { from: 'a', to: 'b' }, format: 'docx', options: { headingLevel: 4 } }).success).toBe(false)
    expect(exp.safeParse({ chapters: 'all', format: 'html' }).success).toBe(false)
    const parsed = exp.parse({ chapters: 'all', format: 'pdf', options: { page: {}, paragraphs: {} } })
    expect(parsed.options.page).toEqual({ size: 'A4', chapterStartsPage: true, pageNumbers: true })
    expect(parsed.options.paragraphs).toEqual({ separator: 'blank', indent: 'none' })
    const download = METHODS['writing.exportDownload'].params
    expect(download.parse({ exportId: 'a'.repeat(32) }).consume).toBe(true)
    expect(download.safeParse({ exportId: '../etc/passwd' }).success).toBe(false)
    expect(download.safeParse({ exportId: 'a'.repeat(32), path: '/tmp/x' }).success).toBe(false)
  })
})

describe('RFC 0059 W2-1 reverse adaptation contract', () => {
  const result = METHODS['writing.adaptations'].result
  const copy = { projectSpaceId: 'project', projectName: 'Pilot', nodeId: 'copy', sourceRevision: 2 }
  const shot = { scriptNodeId: 'script', scriptTitle: null, shotId: 'shot', shotNumber: 1, quote: 'Two.' }

  it('still reads copies from a daemon that sends no shots', () => {
    expect(result.parse({ copies: [copy] })).toEqual({ copies: [copy] })
  })

  it('carries quoting shots, omitted counts and unreadable projects on each copy', () => {
    const copies = [
      { ...copy, shots: [shot, { ...shot, shotId: 'other', scriptTitle: 'Scene one', shotNumber: 2 }], shotsOmitted: 3 },
      { ...copy, nodeId: 'unquoted', shots: [] },
      { ...copy, nodeId: 'unreadable', shotsUnavailable: true },
    ]
    expect(result.parse({ copies })).toEqual({ copies })
  })

  it('refuses values that would read as a real position, quote or count', () => {
    for (const bad of [{ ...shot, shotNumber: 0 }, { ...shot, shotNumber: 1.5 }, { ...shot, quote: '' }, { ...shot, scriptTitle: undefined }]) {
      expect(AdaptationShot.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
    }
    // Absent means none or readable, so the zero and false forms do not exist
    expect(result.safeParse({ copies: [{ ...copy, shotsOmitted: 0 }] }).success).toBe(false)
    expect(result.safeParse({ copies: [{ ...copy, shotsUnavailable: false }] }).success).toBe(false)
  })

  it('stays an author read in works, with pinned limits', () => {
    expect(METHODS['writing.adaptations'].callers).toEqual(['ui'])
    expect(methodScope('writing.adaptations')).toEqual({ kind: 'space', spaceKinds: ['work'] })
    expect(ADAPTATION_LIMITS).toEqual({ shots: 500, quoteUnits: 1_000_000 })
  })
})
