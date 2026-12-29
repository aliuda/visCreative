import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ReferenceSkillId, SkillContent } from '@vis/protocol'
import { appSchema as a, openAppDb } from '@vis/storage'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { REFERENCE_SKILLS } from './reference-skills'
import { createSkillLibrary } from './skill-library'

let dir: string
let db: ReturnType<typeof openAppDb>
let library: ReturnType<typeof createSkillLibrary>
let seq = 0
const requestId = () => `reference-${++seq}`
const install = (id = requestId()) => library.installReference({ requestId: id, referenceId: 'beat-cut' })
const shadows = () => Object.fromEntries(library.references().map(reference => [reference.referenceId, reference.shadowedBy]))
const nameConflict = expect.objectContaining({ code: 'invalid_params', details: expect.objectContaining({ reason: 'skill.library_name_conflict', params: { name: 'beat-cut' } }) })
function own(name: string) {
  const content = { name, description: 'My own way to cut', body: '# Mine\nHold every shot a little longer.\n' }
  const { draft } = library.propose({ ...content, requestId: requestId() }, 'project', 'session')
  return library.save({ ...content, draftId: draft.draftId, expectedRevision: draft.revision, requestId: requestId() })
}

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'vis-reference-skills-')); db = openAppDb(join(dir, 'app.db')); library = createSkillLibrary(db, dir) })
afterEach(() => { db.$client.close(); rmSync(dir, { recursive: true, force: true }) })

describe('RFC 0058 2.5 reference skill precedence', () => {
  it('S1: lists every reference in contract order, unshadowed, without adding anything to the library', () => {
    const references = library.references()
    expect(references.map(reference => reference.referenceId)).toEqual(ReferenceSkillId.options)
    for (const reference of references) {
      expect(reference.name).toBe(reference.referenceId)
      expect(reference).not.toHaveProperty('shadowedBy')
      // Parsing trims, so an exact match means the installed text is the text shown in the preview
      expect(SkillContent.parse(reference)).toEqual({ name: reference.name, description: reference.description, body: reference.body })
    }
    expect(library.list()).toEqual({ skills: [], drafts: [] })
    expect(existsSync(join(dir, 'skill-library'))).toBe(false)
  })

  it('S2: installs an ordinary library skill that then shadows only its own reference', () => {
    const installed = install()
    expect(installed).toMatchObject({ name: 'beat-cut', revision: 1, addToNewProjects: false })
    expect(installed.version).toBe(installed.contentHash)
    expect(library.list().skills).toEqual([installed])
    expect(library.get(installed.skillId).body).toBe(REFERENCE_SKILLS[0]!.body)
    expect(shadows()).toEqual({ 'beat-cut': installed.skillId, 'tighten-to-duration': undefined, 'vertical-reframe': undefined, 'trim-silence': undefined, ground: undefined, reframe: undefined, sharpen: undefined })
  })

  it('S3: returns the same skill for a repeated request, also after a restart', () => {
    const id = requestId()
    const installed = install(id)
    expect(install(id)).toEqual(installed)
    db.$client.close()
    db = openAppDb(join(dir, 'app.db'))
    library = createSkillLibrary(db, dir)
    expect(install(id)).toEqual(installed)
    expect(library.list().skills).toEqual([installed])
    expect(db.select().from(a.authorSkillVersions).all()).toHaveLength(1)
    expect(() => library.installReference({ requestId: id, referenceId: 'trim-silence' })).toThrow(/Request ID/)
  })

  it('S4: refuses a second copy under a new request', () => {
    const installed = install()
    expect(() => install()).toThrow(nameConflict)
    expect(library.list().skills).toEqual([installed])
  })

  it('S5: never replaces the author\'s own skill, whatever case its name uses', () => {
    const mine = own('BEAT-CUT')
    const path = join(dir, 'skill-library', mine.skillId, mine.version, 'SKILL.md')
    const bytes = readFileSync(path)
    expect(shadows()['beat-cut']).toBe(mine.skillId)
    expect(() => install()).toThrow(nameConflict)
    expect(readFileSync(path).equals(bytes)).toBe(true)
    expect(library.list().skills).toEqual([mine])
  })

  it('S6: installs a new skill after the author deletes the first copy', () => {
    const first = install()
    library.delete({ skillId: first.skillId, expectedRevision: first.revision })
    expect(shadows()['beat-cut']).toBeUndefined()
    const second = install()
    expect(second.skillId).not.toBe(first.skillId)
    expect(second.revision).toBe(1)
    expect(library.list().skills).toEqual([second])
    expect(shadows()['beat-cut']).toBe(second.skillId)
  })

  it('reaches a project only when the author uses the copy, with an origin that points at the library', () => {
    const root = join(dir, 'project')
    const installed = install()
    expect(library.addToProject('project', root)).toEqual([])
    expect(library.listProject(root).skills).toEqual([])
    expect(existsSync(join(root, 'skills'))).toBe(false)
    const used = library.use({ requestId: requestId(), spaceId: 'project', skillId: installed.skillId, version: installed.version }, root)
    expect(JSON.parse(readFileSync(join(root, 'skills/beat-cut/.vis-skill-origin.json'), 'utf8'))).toEqual({ skillId: installed.skillId, version: installed.version, contentHash: installed.contentHash })
    expect(readFileSync(used.skill.path, 'utf8')).toContain(REFERENCE_SKILLS[0]!.body)
    expect(library.listProject(root).skills).toMatchObject([{ name: 'beat-cut', copy: { edited: false, newer: false, missing: false } }])
  })
})
