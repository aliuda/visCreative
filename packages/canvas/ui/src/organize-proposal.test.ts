import type { OrganizeProposal } from '@vis/protocol'
import { LocaleProvider, messagesFor, formatter } from '@vis/ui-kit'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { OrganizeProposalBar } from './OrganizeProposalBar'
import { editOrganizeReview, editableGroupsFromSpecs, sameOrganizeGroups, sanitizeOrganizeGroups, seedOrganizeGroups } from './organize-proposal'
import { controlMessages, messages, organizeProposalMessages } from './messages'

const proposal: OrganizeProposal = { proposalId: 'proposal', sessionId: 'session', mode: 'category', columns: 'auto', nodeIds: ['a', 'b'], reason: 'Keep the result area together.', changed: 3, status: 'pending', createdAt: 1 }

describe('Organize proposal preview', () => {
  it('keeps unchanged parameters locked and permanently detaches a changed mode or column count', () => {
    const review = { proposal, detached: false }
    expect(editOrganizeReview(review, 'category', 'auto')).toBe(review)
    for (const [mode, columns] of [['script', 'auto'], ['category', 2]] as const) {
      const changed = editOrganizeReview(review, mode, columns)
      expect(changed).toEqual({ proposal, detached: true })
      expect(editOrganizeReview(changed, 'category', 'auto')).toBe(changed)
    }
    expect(editOrganizeReview(null, 'category', 2)).toBeNull()
    expect(proposal.nodeIds).toEqual(['a', 'b'])
  })

  it('formats the floating island summary for singular and plural counts across all modes in both locales without a project prefix', () => {
    for (const locale of ['en', 'zh-CN'] as const) {
      const m = messagesFor(organizeProposalMessages, locale)
      const plural = formatter(locale).number(1234)
      const single = formatter(locale).number(1)
      for (const mode of ['category', 'script', 'inPlace', 'groups'] as const) {
        const text = m.summary(plural, m.mode(mode))
        expect(text).toContain(plural)
        expect(text).toContain(m.mode(mode))
        expect(text).not.toContain('suggests organizing')
      }
      if (locale === 'en') {
        expect(m.summary(single, m.mode('groups'))).toBe('Organize 1 node by groups')
        expect(m.summary(plural, m.mode('category'))).toBe('Organize 1,234 nodes by category')
        expect(m.position('1', '2')).toBe('Suggestion 1 of 2')
      } else {
        expect(m.summary(single, m.mode('groups'))).toBe('建议按分组整理 1 个节点')
        expect(m.summary(plural, m.mode('category'))).toBe('建议按类别整理 1,234 个节点')
        expect(m.position('1', '2')).toBe('第 1 / 2 条建议')
      }
    }
  })

  it('omits session attribution for a single proposal and shows index and muted source only when multiple proposals exist', () => {
    const second: OrganizeProposal = { ...proposal, proposalId: 'proposal-2', sessionId: 'session-2' }
    const titles = new Map([['session', 'Alpha session'], ['session-2', 'Beta session']])
    const renderBar = (items: OrganizeProposal[], locale: 'en' | 'zh-CN' = 'en') => renderToStaticMarkup(createElement(LocaleProvider, {
      locale,
      setLocale() {},
      children: createElement(OrganizeProposalBar, { proposals: items, sessionTitles: titles, busy: false, onPreview() {}, onDismiss() {} }),
    }))
    const singleHtml = renderBar([proposal])
    expect(singleHtml).toContain('Organize 3 nodes by category')
    expect(singleHtml).not.toContain('Alpha session')
    expect(singleHtml).not.toContain('vis-organize-proposal-index')
    expect(singleHtml).not.toContain('vis-organize-proposal-source')

    const multiHtml = renderBar([second, proposal])
    expect(multiHtml).toContain('Organize 3 nodes by category')
    expect(multiHtml).toContain('aria-label="Suggestion 1 of 2"')
    expect(multiHtml).toContain('>1/2<')
    expect(multiHtml).toContain('vis-organize-proposal-source')
    expect(multiHtml).toContain('Beta session')
    expect(multiHtml).not.toContain('Beta session suggests')

    const multiZhHtml = renderBar([second, proposal], 'zh-CN')
    expect(multiZhHtml).toContain('建议按类别整理 3 个节点')
    expect(multiZhHtml).toContain('aria-label="第 1 / 2 条建议"')
  })

  it('formats proposal scope, outside-scope counts, in-place hint and open-canvas label in both locales', () => {
    const en = messagesFor(messages, 'en')
    const zh = messagesFor(messages, 'zh-CN')
    expect(en.organizeProposalHint('1')).toContain('1 suggested artifact node')
    expect(en.organizeProposalHint('108')).toContain('108 suggested artifact nodes')
    expect(en.organizeProposalOutsideScope('1')).toContain('1 other artifact node')
    expect(en.organizeProposalOutsideScope('1')).toContain('is outside this scope')
    expect(en.organizeProposalOutsideScope('3')).toContain('3 other artifact nodes')
    expect(en.organizeProposalOutsideScope('3')).toContain('are outside this scope')
    expect(en.organizeInPlaceHint).toContain('no frames or headings')
    expect(zh.organizeProposalHint('108')).toContain('108')
    expect(zh.organizeProposalOutsideScope('1')).toContain('1')
    expect(zh.organizeInPlaceHint).toContain('不新建框')
    expect(messagesFor(controlMessages, 'en').organizationOpenCanvas).toBe('Open canvas')
    expect(messagesFor(controlMessages, 'zh-CN').organizationOpenCanvas).toBe('画布空白区')
  })

  it('keeps a groups review attached and distinguishes edited titles, order and membership from reverts', () => {
    const groupsProposal: OrganizeProposal = {
      ...proposal,
      mode: 'groups',
      nodeIds: undefined,
      groups: [{ title: 'Characters', nodeIds: ['a'] }, { title: 'Shots', nodeIds: ['b'] }],
    }
    const review = { proposal: groupsProposal, detached: false }
    expect(editOrganizeReview(review, 'groups', 'auto')).toBe(review)
    expect(sameOrganizeGroups(groupsProposal.groups, [{ title: 'Characters', nodeIds: ['a'] }, { title: 'Shots', nodeIds: ['b'] }])).toBe(true)
    expect(sameOrganizeGroups(groupsProposal.groups, [{ title: 'Cast', nodeIds: ['a'] }, { title: 'Shots', nodeIds: ['b'] }])).toBe(false)
    expect(sameOrganizeGroups(groupsProposal.groups, [...groupsProposal.groups!].reverse())).toBe(false)
    expect(sameOrganizeGroups(groupsProposal.groups, [{ title: 'Characters', nodeIds: ['a', 'b'] }])).toBe(false)

    const nodes = [
      { nodeId: 'a', kind: 'image' as const, title: 'Hero', category: 'Cast', x: 0, y: 0, w: 320, h: 320, z: 0, layoutRevision: 0, slots: [] },
      { nodeId: 'b', kind: 'video' as const, title: 'Shot 1', x: 400, y: 0, w: 320, h: 320, z: 1, layoutRevision: 0, slots: [] },
    ]
    const seeded = seedOrganizeGroups(nodes, undefined, 'Uncategorized')
    expect(seeded.map(group => ({ title: group.title, nodeIds: group.nodeIds }))).toEqual([
      { title: 'Cast', nodeIds: ['a'] },
      { title: 'Uncategorized', nodeIds: ['b'] },
    ])
    const editable = editableGroupsFromSpecs([{ title: '  Hero  ', nodeIds: ['a', 'missing', 'a'] }, { title: 'Empty', nodeIds: ['missing'] }])
    expect(sanitizeOrganizeGroups(editable, nodes)).toEqual([{ title: 'Hero', nodeIds: ['a'] }])

    // Seeding more than ORGANIZE_LIMITS.groups folds overflow into the fallback bucket and caps title length.
    const manyNodes = Array.from({ length: 55 }, (_, i) => ({
      nodeId: `n${i}`, kind: 'image' as const, title: `Item ${i}`, category: `Cat-${i}-${'x'.repeat(80)}`,
      x: i * 100, y: 0, w: 320, h: 320, z: i, layoutRevision: 0, slots: [],
    }))
    const capped = seedOrganizeGroups(manyNodes, undefined, 'Uncategorized')
    expect(capped).toHaveLength(50)
    expect(capped.every(group => group.title.length <= 60)).toBe(true)
    expect(capped.flatMap(group => group.nodeIds)).toHaveLength(55)
  })
})
