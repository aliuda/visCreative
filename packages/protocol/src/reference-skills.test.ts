import { describe, expect, it } from 'vitest'
import { listCapabilities } from './capabilities'
import { GLOBAL_METHODS } from './method-scopes'
import { METHODS } from './methods'
import { ReferenceSkill, ReferenceSkillId, SkillContent } from './runtime'

const reference = { referenceId: 'beat-cut', name: 'beat-cut', description: 'Cut on the beat', body: '# Beat cut' }
const list = METHODS['skill.libraryList'].result

describe('RFC 0058 2.5 reference skill contract', () => {
  it('ships seven examples in a fixed order, each named so it can be a project directory', () => {
    expect(ReferenceSkillId.options).toEqual(['beat-cut', 'tighten-to-duration', 'vertical-reframe', 'trim-silence', 'ground', 'reframe', 'sharpen'])
    for (const id of ReferenceSkillId.options) expect(SkillContent.shape.name.safeParse(id).success, id).toBe(true)
  })

  it('lists references beside the author library and tells which are shadowed', () => {
    const result = { skills: [], drafts: [], references: [reference, { ...reference, referenceId: 'trim-silence', name: 'trim-silence', shadowedBy: 'skill' }] }
    expect(list.parse(result)).toEqual(result)
    // A daemon from before this contract
    expect(list.parse({ skills: [], drafts: [] })).toEqual({ skills: [], drafts: [] })
    expect(list.safeParse({ skills: [], drafts: [], references: Array.from({ length: 17 }, () => reference) }).success).toBe(false)
  })

  it('holds a reference to the same content rules as an author skill', () => {
    expect(ReferenceSkill.safeParse(reference).success).toBe(true)
    for (const bad of [{ referenceId: 'color-grade' }, { name: '../escape' }, { description: ' ' }, { body: '' }, { shadowedBy: '' }]) {
      expect(ReferenceSkill.safeParse({ ...reference, ...bad }).success, JSON.stringify(bad)).toBe(false)
    }
  })

  it('installs by reference ID and request ID only, and returns an ordinary library skill', () => {
    const { params, result } = METHODS['skill.installReference']
    expect(params.safeParse({ requestId: 'r', referenceId: 'beat-cut' }).success).toBe(true)
    expect(params.safeParse({ referenceId: 'beat-cut' }).success).toBe(false)
    expect(params.safeParse({ requestId: 'r', referenceId: 'color-grade' }).success).toBe(false)
    expect(result).toBe(METHODS['skill.librarySave'].result)
  })

  it('leaves installing to the author, whichever space is open', () => {
    expect(METHODS['skill.installReference'].callers).toEqual(['ui'])
    expect(GLOBAL_METHODS.has('skill.installReference')).toBe(true)
    expect(listCapabilities('agent').map(capability => capability.method)).not.toContain('skill.installReference')
  })
})
