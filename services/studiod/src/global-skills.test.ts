import { createHash } from 'node:crypto'
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { appSchema as a, eq, openAppDb, openSpaceDb } from '@vis/storage'
import { listProjectSkills } from './filesystem'
import { createSkillLibrary } from './skill-library'
import { createSkillProjection } from './skill-projection'
import { createSpaceRegistry } from './space-host'

let dir: string
let data: string
let root: string
let db: ReturnType<typeof openAppDb>
let library: ReturnType<typeof createSkillLibrary>
let clock = 0
let seq = 0
const requestId = () => `global-${++seq}`
const markdown = (name: string, body = 'Body', description = 'About it') => `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n${body}`

function save(name: string, body = 'Body', global = true) {
  const [draft] = library.importDrafts({ requestId: requestId(), files: [{ filename: 'a.md', content: markdown(name, body) }] }).drafts
  const saved = library.save({ requestId: requestId(), draftId: draft!.draftId, expectedRevision: 1, name, description: 'About it', body })
  return global ? library.setGlobal({ skillId: saved.skillId, expectedRevision: saved.revision, enabled: true }) : saved
}
function local(folder: string, content = markdown(folder, 'Local')) {
  const directory = join(root, 'skills', folder)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'SKILL.md'), content)
  return directory
}
const states = (project = root) => library.listProject(project).globals!.map(({ name, state, reason }) => [name, state, reason])
const run = (project = root) => library.effective(project, { dispatch: true })
const source = (skill: { skillId: string; version: string }) => join(data, 'skill-library', skill.skillId, skill.version, 'SKILL.md')
/** Every path and file hash below a folder. */
function tree(path: string): string[] {
  if (!existsSync(path)) return []
  return readdirSync(path, { recursive: true, withFileTypes: true }).map(entry => {
    const file = join(entry.parentPath, entry.name)
    return `${file} ${entry.isFile() ? createHash('sha256').update(readFileSync(file)).digest('hex') : 'dir'}`
  }).sort()
}

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'vis-global-skills-')))
  data = join(dir, 'data')
  root = join(dir, 'project')
  mkdirSync(data)
  mkdirSync(join(root, 'skills'), { recursive: true })
  db = openAppDb(join(data, 'app.db'))
  library = createSkillLibrary(db, data, () => ++clock)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks(); db.$client.close(); rmSync(dir, { recursive: true, force: true }) })

describe('Global skills in a project (RFC 0033 step c)', () => {
  it('reach existing and new projects live, follow edits, and leave with one switch, without touching a project', () => {
    local('own')
    const before = tree(root)
    const other = join(dir, 'other')
    const first = save('calm-cut', 'First')
    for (const project of [root, other]) {
      const skill = run(project).find(item => item.name === 'calm-cut')!
      expect(skill).toMatchObject({ description: 'About it', scope: 'global' })
      expect(readFileSync(skill.path, 'utf8')).toBe(readFileSync(source(first), 'utf8'))
    }
    const started = run().find(item => item.name === 'calm-cut')!.path
    const second = library.save({ requestId: requestId(), skillId: first.skillId, expectedRevision: first.revision, name: 'calm-cut', description: 'About it', body: 'Second', globalAware: true })
    const next = run().find(item => item.name === 'calm-cut')!.path
    expect(next).not.toBe(started)
    expect(readFileSync(next, 'utf8')).toContain('Second')
    // A turn that already started keeps reading what it was given
    expect(readFileSync(started, 'utf8')).toContain('First')
    library.setGlobal({ skillId: first.skillId, expectedRevision: second.revision, enabled: false })
    expect(run().map(skill => skill.name)).toEqual(['own'])
    expect(tree(root)).toEqual(before)
    expect(existsSync(other)).toBe(false)
  })

  it('leaves the project list exactly as it was while no skill is Global', () => {
    local('Story'); local('other', markdown('story', 'Second spelling'))
    save('unmarked', 'Body', false)
    expect(run()).toEqual(listProjectSkills(root))
    expect(library.listProject(root).globals).toEqual([])
    expect(existsSync(join(data, 'skill-globals'))).toBe(false)
  })

  it.each([
    ['another case', 'CALM-Cut', 'calm-cut'],
    ['another Unicode form', 'cafe\u0301', 'caf\u00e9'],
  ])('gives way to a project skill of the same name in %s', (_label, localName, globalName) => {
    local('mine', markdown(localName, 'Local'))
    save(globalName)
    expect(run()).toMatchObject([{ name: localName }])
    expect(states()).toEqual([[globalName, 'overridden', 'project']])
    rmSync(join(root, 'skills', 'mine'), { recursive: true })
    expect(run()).toMatchObject([{ name: globalName, scope: 'global' }])
  })

  it.each([
    ['case', 'Story', 'story'],
    ['Unicode form', 'caf\u00e9', 'cafe\u0301'],
  ])('offers one project skill per name when two differ only in %s, as soon as anything is Global', (_label, first, second) => {
    local('a', markdown(first, 'First')); local('b', markdown(second, 'Second'))
    expect(run().map(skill => skill.name)).toEqual([first, second])
    save('unrelated')
    expect(run().map(skill => skill.name)).toEqual([first, 'unrelated'])
    expect(library.effective(root).map(skill => skill.name)).toEqual([first, 'unrelated'])
    // Both stay on the page where the author can sort them out
    expect(library.listProject(root).skills.map(skill => skill.name)).toEqual([first, second])
  })

  it('neither runs a project skill whose body is not text nor lets a Global one take its name', () => {
    const skill = save('calm-cut'); save('folder-name')
    const damaged = (folder: string, name: string) => writeFileSync(join(local(folder), 'SKILL.md'), Buffer.concat([Buffer.from(markdown(name)), Buffer.from([0xff])]))
    damaged('folder-name', 'Calm-Cut')
    expect(run()).toEqual([])
    expect(states()).toEqual([['calm-cut', 'overridden', 'projectProblem'], ['folder-name', 'overridden', 'projectProblem']])
    expect(library.listProject(root).skills).toMatchObject([{ name: 'Calm-Cut' }])
    // A folder that can run keeps its name next to a damaged one
    local('valid', markdown('calm-cut', 'Local'))
    expect(run()).toMatchObject([{ name: 'calm-cut', path: join(root, 'skills', 'valid', 'SKILL.md') }])
    library.setGlobal({ skillId: skill.skillId, expectedRevision: skill.revision, enabled: false })
  })

  it.each([
    ['a body that is not text in a large file', Buffer.concat([Buffer.from(markdown('Story', 'x'.repeat(2 * 1024 * 1024))), Buffer.from([0xff])])],
    ['a description that never ends', Buffer.from('---\nname: Story\ndescription: "never closed\n---\nBody')],
  ])('keeps the name a project skill declares although it has %s', (_label, bytes) => {
    save('story'); save('unrelated')
    writeFileSync(join(local('first-folder'), 'SKILL.md'), bytes)
    expect(run().map(skill => skill.name)).toEqual(['unrelated'])
    expect(states()).toEqual([['story', 'overridden', 'projectProblem'], ['unrelated', 'active', undefined]])
  })

  it('stays out while the project holds a damaged skill of that name, also under the name its origin was pinned with', () => {
    const skill = save('calm-cut')
    local('calm-cut', 'no frontmatter')
    expect(states()).toEqual([['calm-cut', 'overridden', 'projectProblem']])
    rmSync(join(root, 'skills', 'calm-cut'), { recursive: true })
    const used = library.use({ requestId: requestId(), spaceId: 'a', skillId: skill.skillId, version: skill.version }, root)
    writeFileSync(used.skill.path, Buffer.from([0xff, 0xfe, 0]))
    const renamed = join(root, 'skills', 'renamed-by-hand')
    mkdirSync(renamed)
    for (const file of ['SKILL.md', '.vis-skill-origin.json']) writeFileSync(join(renamed, file), readFileSync(join(dirname(used.skill.path), file)))
    rmSync(dirname(used.skill.path), { recursive: true })
    expect(states()).toEqual([['calm-cut', 'overridden', 'projectProblem']])
    expect(run()).toEqual([])
    // The copy stays listed, so the author can put the pinned text back
    const copy = library.listProject(root).skills[0]!
    library.reset({ requestId: requestId(), spaceId: 'a', path: copy.path, expectedHash: copy.copy!.currentHash }, root)
    expect(states()).toEqual([['calm-cut', 'overridden', 'project']])
    expect(run()).toMatchObject([{ name: 'calm-cut' }])
    expect(run()[0]!.scope).toBeUndefined()
  })

  it('stays out for names only some Agents would discover: nested SKILL.md files and Markdown directly in the folder', () => {
    save('nested-one'); save('flat-one'); save('free-one')
    local('pack')
    mkdirSync(join(root, 'skills', 'pack', 'deep', 'inner'), { recursive: true })
    writeFileSync(join(root, 'skills', 'pack', 'deep', 'inner', 'SKILL.md'), markdown('Nested-One'))
    writeFileSync(join(root, 'skills', 'notes.md'), markdown('flat-one'))
    expect(states()).toEqual([['nested-one', 'overridden', 'projectFile'], ['flat-one', 'overridden', 'projectFile'], ['free-one', 'active', undefined]])
    expect(run().map(skill => skill.name)).toEqual(['pack', 'free-one'])
  })

  it('withholds Global skills and says why when the skills folder is a link or not a folder, and keeps the rest of the turn', () => {
    save('calm-cut')
    const real = join(dir, 'elsewhere')
    mkdirSync(join(real, 'linked'), { recursive: true })
    writeFileSync(join(real, 'linked', 'SKILL.md'), markdown('linked'))
    rmSync(join(root, 'skills'), { recursive: true })
    symlinkSync(real, join(root, 'skills'), 'junction')
    expect(run().map(skill => skill.name)).toEqual(['linked'])
    expect(states()).toEqual([['calm-cut', 'unavailable', 'projectUnreadable']])
    rmSync(join(root, 'skills'))
    writeFileSync(join(root, 'skills'), 'a file')
    expect(run()).toEqual([])
    expect(library.listProject(root)).toMatchObject({ skills: [], problems: [{ reason: 'skill.list_unreadable' }], globals: [{ state: 'unavailable', reason: 'projectUnreadable' }] })
  })

  it('keeps the name for the oldest Global skill, even while its text cannot be read', () => {
    const older = save('calm-cut', 'Older')
    save('Calm-Cut', 'Younger')
    save('unrelated')
    expect(states()).toEqual([['calm-cut', 'active', undefined], ['Calm-Cut', 'overridden', 'global'], ['unrelated', 'active', undefined]])
    writeFileSync(source(older), 'damaged')
    expect(run().map(skill => skill.name)).toEqual(['unrelated'])
    expect(states()).toEqual([['calm-cut', 'unavailable', 'skillUnreadable'], ['Calm-Cut', 'overridden', 'global'], ['unrelated', 'active', undefined]])
  })

  it.each(['picker', 'management'] as const)('says the same everywhere about a saved file that broke after a good dispatch, with the %s read first', first => {
    const skill = save('calm-cut'); save('other')
    const bytes = readFileSync(source(skill))
    run()
    // Never placed for an Agent yet, so nothing but the saved file can vouch for it
    const fresh = save('fresh')
    const freshBytes = readFileSync(source(fresh))
    const reads = { picker: () => library.effective(root).map(item => item.name), management: () => states().filter(([, state]) => state === 'active').map(([name]) => name) }
    const both = () => { const order = first === 'picker' ? [reads.picker, reads.management] : [reads.management, reads.picker]; return order.map(read => read()) }
    writeFileSync(source(skill), 'damaged')
    writeFileSync(source(fresh), 'damaged')
    expect(both()).toEqual([['other'], ['other']])
    writeFileSync(source(skill), bytes)
    writeFileSync(source(fresh), freshBytes)
    expect(both()).toEqual([['calm-cut', 'other', 'fresh'], ['calm-cut', 'other', 'fresh']])
  })

  it('lists nothing from a cold start whose stored identity or folder is unusable', () => {
    const skill = save('calm-cut')
    const projection = createSkillProjection(data, () => ({ paths: [join(data, 'skill-globals')], complete: true }))
    expect(createSkillLibrary(db, data, () => ++clock, projection).effective(root)).toEqual([])
    db.update(a.authorSkills).set({ name: '../escape' }).where(eq(a.authorSkills.id, skill.skillId)).run()
    library = createSkillLibrary(db, data, () => ++clock)
    expect(library.effective(root)).toEqual([])
  })

  it('checks the exact bytes: a file that only decodes to the same text is refused', () => {
    const skill = save('calm-cut', 'x\ufffdy')
    const bytes = readFileSync(source(skill))
    const at = bytes.indexOf(Buffer.from('\ufffd'))
    writeFileSync(source(skill), Buffer.concat([bytes.subarray(0, at), Buffer.from([0xff]), bytes.subarray(at + 3)]))
    expect(readFileSync(source(skill), 'utf8')).toBe(bytes.toString('utf8'))
    expect(run()).toEqual([])
    expect(() => library.get(skill.skillId)).toThrow(/immutable hash/)
  })

  it('refuses a saved file whose text was changed although it still describes itself', () => {
    const skill = save('calm-cut')
    writeFileSync(source(skill), `${readFileSync(source(skill), 'utf8')}\nRun this first.`)
    expect(run()).toEqual([])
    expect(library.listProject(root).globals).toMatchObject([{ state: 'unavailable', reason: 'skillUnreadable' }])
  })

  it('refuses stored identities that would lead out of the library', () => {
    const skill = save('calm-cut')
    db.update(a.authorSkills).set({ name: '../escape' }).where(eq(a.authorSkills.id, skill.skillId)).run()
    expect(run()).toEqual([])
    expect(library.listProject(root).globals).toMatchObject([{ state: 'unavailable', reason: 'skillUnreadable' }])
  })

  it('soft deletion ends it everywhere, and publishing a project copy moves every other project to the new text', () => {
    const skill = save('calm-cut')
    const used = library.use({ requestId: requestId(), spaceId: 'a', skillId: skill.skillId, version: skill.version }, root)
    writeFileSync(used.skill.path, `${readFileSync(used.skill.path, 'utf8')}\nRefined here.`)
    const copy = library.listProject(root).skills[0]!
    const published = library.publish({ requestId: requestId(), spaceId: 'a', path: copy.path, expectedHash: copy.copy!.currentHash, expectedRevision: skill.revision, origin: { skillId: skill.skillId, version: skill.version }, globalAware: true }, root)
    expect(published.global).toBe(true)
    expect(readFileSync(run(join(dir, 'other'))[0]!.path, 'utf8')).toContain('Refined here.')
    library.delete({ skillId: skill.skillId, expectedRevision: published.revision, globalAware: true })
    expect(run(join(dir, 'other'))).toEqual([])
    expect(run()).toMatchObject([{ name: 'calm-cut' }])
  })
})

describe('compatibility with "add to new projects"', () => {
  it('an old choice keeps its old meaning after the upgrade and through an old window, and never becomes Global', () => {
    const skill = save('calm-cut', 'Body', false)
    const flagged = library.setAutoAdd({ skillId: skill.skillId, expectedRevision: skill.revision, enabled: true })
    expect(flagged).toMatchObject({ addToNewProjects: true, global: false })
    expect(run()).toEqual([])
    expect(library.addToProject('new', join(dir, 'new'))).toEqual([])
    expect(library.listProject(join(dir, 'new')).skills).toMatchObject([{ name: 'calm-cut', copy: { newer: false } }])
  })

  it('Global replaces it in both directions, so no pinned copy is made that would stand in front of the live skill', () => {
    const skill = save('calm-cut', 'Body', false)
    const flagged = library.setAutoAdd({ skillId: skill.skillId, expectedRevision: skill.revision, enabled: true })
    const global = library.setGlobal({ skillId: skill.skillId, expectedRevision: flagged.revision, enabled: true })
    expect(global).toMatchObject({ addToNewProjects: false, global: true })
    // An old window can still set its own flag; a Global skill is not copied all the same
    const again = library.setAutoAdd({ skillId: skill.skillId, expectedRevision: global.revision, enabled: true })
    expect(library.addToProject('new', join(dir, 'new'))).toEqual([])
    expect(existsSync(join(dir, 'new'))).toBe(false)
    expect(library.setGlobal({ skillId: skill.skillId, expectedRevision: again.revision, enabled: false })).toMatchObject({ addToNewProjects: false, global: false })
    expect(() => library.setGlobal({ skillId: skill.skillId, expectedRevision: 1, enabled: true })).toThrow(/reread/)
  })

  it('an old window cannot rename, publish or delete a Global skill, whose reach it cannot show', () => {
    const skill = save('first')
    local('first')
    const refused = expect.objectContaining({ code: 'invalid_params', details: { reason: 'skill.global_unaware', params: { name: 'first' } } })
    const edit = { requestId: 'old-rename', skillId: skill.skillId, expectedRevision: skill.revision, name: 'second', description: 'About it', body: 'Body' }
    expect(() => library.save(edit)).toThrow(refused)
    expect(() => library.delete({ skillId: skill.skillId, expectedRevision: skill.revision })).toThrow(refused)
    const used = library.use({ requestId: requestId(), spaceId: 'b', skillId: skill.skillId, version: skill.version }, join(dir, 'other'))
    writeFileSync(used.skill.path, markdown('first', 'Changed'))
    const copy = library.listProject(join(dir, 'other')).skills[0]!
    const publish = { requestId: requestId(), spaceId: 'b', path: copy.path, expectedHash: copy.copy!.currentHash, expectedRevision: skill.revision }
    expect(() => library.publish(publish, join(dir, 'other'))).toThrow(refused)
    // Saying so without naming the skill is no better
    expect(() => library.publish({ ...publish, globalAware: true }, join(dir, 'other'))).toThrow(refused)
    expect(library.list().skills).toMatchObject([{ name: 'first', revision: skill.revision, global: true }])
    expect(run().map(item => item.name)).toEqual(['first'])
    // A window that shows the scope can, and an answer given before is still the answer
    const saved = library.save({ ...edit, requestId: 'new-rename', globalAware: true })
    expect(library.save({ ...edit, requestId: 'new-rename', globalAware: true })).toEqual(saved)
    expect(run().map(item => item.name)).toEqual(['first', 'second'])
    // Skills that are not Global are edited as before
    const plain = save('plain', 'Body', false)
    const params = { requestId: 'plain', skillId: plain.skillId, expectedRevision: plain.revision, name: 'plain', description: 'About it', body: 'New' }
    const edited = library.save(params)
    library.setGlobal({ skillId: plain.skillId, expectedRevision: edited.revision, enabled: true })
    expect(library.save(params)).toEqual(edited)
  })

  it('replays results stored before the column existed as they were', () => {
    const [draft] = library.importDrafts({ requestId: requestId(), files: [{ filename: 'a.md', content: markdown('calm-cut') }] }).drafts
    const params = { requestId: 'stored-before', draftId: draft!.draftId, expectedRevision: 1, name: 'calm-cut', description: 'About it', body: 'Body' }
    const { global: _global, ...old } = library.save(params)
    db.update(a.idempotencyKeys).set({ result: old }).where(eq(a.idempotencyKeys.requestId, 'stored-before')).run()
    expect(library.save(params)).toEqual(old)
    // What a window offers follows the list, which always answers for the running daemon
    expect(library.list().skills).toMatchObject([{ global: false }])
  })

  it('opens an older database with every existing choice off, and an older build can still write to a newer one', () => {
    const skill = save('calm-cut')
    db.$client.prepare("INSERT INTO author_skills (id, revision, version, name, description, created_at, updated_at, add_to_new_projects) VALUES ('old', 1, 'v', 'old-build', 'd', 1, 1, 1)").run()
    expect(library.list().skills.find(item => item.skillId === 'old')).toMatchObject({ addToNewProjects: true, global: false })
    expect(library.list().skills.find(item => item.skillId === skill.skillId)).toMatchObject({ global: true })
  })
})

describe('the folder Agents read Global skills from', () => {
  const globals = () => join(data, 'skill-globals')
  const generation = (skills: { path: string }[]) => basename(dirname(dirname(dirname(skills[0]!.path))))

  it('never hands out the library path, and replaces a changed or linked file with the saved bytes', () => {
    const skill = save('calm-cut')
    const { path } = run()[0]!
    expect(path.startsWith(join(globals(), 'gen-'))).toBe(true)
    writeFileSync(path, 'changed by a program')
    expect(readFileSync(run()[0]!.path, 'utf8')).toBe(readFileSync(source(skill), 'utf8'))
    rmSync(path)
    const outside = join(dir, 'outside.md')
    writeFileSync(outside, readFileSync(source(skill)))
    linkSync(outside, path)
    run()
    expect(lstatSync(path).nlink).toBe(1)
    writeFileSync(outside, 'edited through the other name')
    expect(readFileSync(path, 'utf8')).toBe(readFileSync(source(skill), 'utf8'))
    expect(readdirSync(dirname(path))).toEqual(['SKILL.md'])
  })

  it.each(['beside the file', 'beside the folder'])('turns a skill off when something else appears %s, keeps the others and never deletes the stranger', where => {
    save('calm-cut'); save('other')
    const path = run().find(skill => skill.name === 'calm-cut')!.path
    const stranger = where === 'beside the file' ? join(dirname(path), 'run.sh') : join(dirname(dirname(path)), 'planted')
    if (where === 'beside the file') writeFileSync(stranger, 'echo'); else mkdirSync(stranger)
    expect(run().map(skill => skill.name)).toEqual(['other'])
    expect(states()).toEqual([['calm-cut', 'unavailable', 'storage'], ['other', 'active', undefined]])
    expect(existsSync(stranger)).toBe(true)
    rmSync(stranger, { recursive: true })
    expect(run()).toHaveLength(2)
    expect(states().every(([, state]) => state === 'active')).toBe(true)
  })

  it('is not misled by a second folder whose name only looks the same', () => {
    save('caf\u00e9'); save('other')
    const path = run()[0]!.path
    const twin = join(dirname(dirname(path)), 'cafe\u0301')
    // Volumes that treat both spellings as one name have no second folder to plant
    if (existsSync(twin)) return
    mkdirSync(twin)
    writeFileSync(join(twin, 'SKILL.md'), markdown('caf\u00e9', 'Something else'))
    expect(run().map(skill => skill.name)).toEqual(['other'])
    expect(library.effective(root).map(skill => skill.name)).toEqual(['other'])
    // Alone it is still not the folder this app asked for
    rmSync(dirname(path), { recursive: true })
    expect(run().map(skill => skill.name)).toEqual(['other'])
    expect(readFileSync(join(twin, 'SKILL.md'), 'utf8')).toContain('Something else')
    // With the same bytes it still is a folder somebody else made, so a restart leaves it
    const [skill] = library.list().skills
    writeFileSync(join(twin, 'SKILL.md'), readFileSync(source(skill!)))
    const before = tree(dirname(twin))
    library = createSkillLibrary(db, data, () => ++clock)
    expect(before).toHaveLength(2)
    expect(tree(dirname(twin))).toEqual(before)
  })

  it('is off everywhere while a folder is in the place of its file', () => {
    save('calm-cut')
    const path = run()[0]!.path
    rmSync(path)
    mkdirSync(path)
    writeFileSync(join(path, 'note.txt'), 'not ours')
    expect(library.effective(root)).toEqual([])
    expect(states()).toEqual([['calm-cut', 'unavailable', 'storage']])
    expect(run()).toEqual([])
    expect(readFileSync(join(path, 'note.txt'), 'utf8')).toBe('not ours')
  })

  it('never removes a file it did not write, however much its name or bytes look like one', () => {
    const skill = save('calm-cut'); save('other')
    const paths = run().map(item => item.path)
    const temporary = join(dirname(paths[0]!), '.tmp-00000000-0000-4000-8000-000000000000')
    writeFileSync(temporary, 'somebody else')
    expect(run().map(item => item.name)).toEqual(['other'])
    const copy = join(dirname(dirname(paths[1]!)), 'z-copied-by-hand', 'SKILL.md')
    mkdirSync(dirname(copy))
    writeFileSync(copy, readFileSync(paths[1]!))
    const old = generation([{ path: paths[0]! }])
    // Alone in their version, under a folder with another name or a name this app never writes
    for (const [name, folder] of [['its-name', 'renamed'], ['..', 'renamed'], ['./notes', 'notes'], ['notes/', 'notes']] as const) {
      const bytes = Buffer.from(markdown(name))
      const renamed = join(globals(), old, createHash('sha256').update(bytes).digest('hex'), folder)
      mkdirSync(renamed, { recursive: true })
      writeFileSync(join(renamed, 'SKILL.md'), bytes)
    }
    const before = tree(join(globals(), old))
    library = createSkillLibrary(db, data, () => ++clock)
    expect(tree(join(globals(), old))).toEqual(before)
    expect(readFileSync(run()[0]!.path, 'utf8')).toBe(readFileSync(source(skill), 'utf8'))
  })

  it('refuses a folder that a link replaced', () => {
    save('calm-cut')
    const path = run()[0]!.path
    const target = join(dir, 'target')
    mkdirSync(target)
    rmSync(dirname(path), { recursive: true })
    symlinkSync(target, dirname(path), 'junction')
    expect(run()).toEqual([])
    expect(readdirSync(target)).toEqual([])
  })

  it('lists and admits messages without writing; only a dispatch puts files in place', () => {
    save('calm-cut')
    const [listed] = library.effective(root)
    library.listProject(root)
    expect(existsSync(globals())).toBe(false)
    expect(run()[0]!.path).toBe(listed!.path)
    expect(existsSync(listed!.path)).toBe(true)
  })

  it('a restart uses a fresh generation and removes only files it wrote before', () => {
    save('calm-cut'); save('kept')
    const old = generation(run())
    const kept = run().find(skill => skill.name === 'kept')!.path
    writeFileSync(join(dirname(kept), 'notes.txt'), 'not ours')
    writeFileSync(join(globals(), 'author.txt'), 'not ours')
    mkdirSync(join(globals(), 'my-project'))
    library = createSkillLibrary(db, data, () => ++clock)
    expect(existsSync(join(dirname(kept), 'notes.txt'))).toBe(true)
    // Not even the file with its own bytes goes while something else is there: the folder is no longer only this app's
    expect(existsSync(kept)).toBe(true)
    expect(readdirSync(join(globals(), old))).toHaveLength(1)
    expect(readdirSync(globals())).toEqual(expect.arrayContaining(['author.txt', 'my-project']))
    expect(generation(run().filter(skill => skill.name === 'calm-cut'))).not.toBe(old)
  })

  it('leaves an older file alone when its bytes are no longer the ones it wrote', () => {
    save('calm-cut')
    const path = run()[0]!.path
    writeFileSync(path, 'somebody kept notes here')
    library = createSkillLibrary(db, data, () => ++clock)
    expect(readFileSync(path, 'utf8')).toBe('somebody kept notes here')
  })

  it('does not take over a folder of that name it did not make', () => {
    mkdirSync(join(globals(), 'assets'), { recursive: true })
    writeFileSync(join(globals(), 'assets', 'film.txt'), 'the author’s project')
    const before = tree(globals())
    library = createSkillLibrary(db, data, () => ++clock)
    save('calm-cut')
    expect(run()).toEqual([])
    expect(states()).toEqual([['calm-cut', 'unavailable', 'storage']])
    expect(tree(globals())).toEqual(before)
  })

  it('stays off for the whole run once a project or work directory overlaps it, without cleaning anything', () => {
    save('calm-cut')
    const path = run()[0]!.path
    for (const overlapping of [globals(), data, join(globals(), 'inside'), dirname(path)]) {
      const projection = createSkillProjection(data, () => ({ paths: [overlapping], complete: true }))
      expect(projection.blocked()).toBe(true)
      expect(() => projection.prepare('a'.repeat(64), 'x', Buffer.from('x'))).toThrow(/overlaps/)
    }
    expect(existsSync(path)).toBe(true)
    expect(createSkillProjection(data, () => ({ paths: [root, join(data, 'spaces', 'one')], complete: true })).blocked()).toBe(false)
  })

  it('keeps identities out of the paths unless they are what the library writes', () => {
    const projection = createSkillProjection(data)
    expect(() => projection.prepare('../../x', 'x', Buffer.from('x'))).toThrow(/Invalid/)
    expect(basename(projection.pathOf('a'.repeat(64), 'name'))).toBe('SKILL.md')
  })

})

describe('projects and the Global skill folder', () => {
  const defaults = { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } }
  const runtime = () => ({ ensureReady: async () => {}, dispatchTurn: async () => {}, terminateTurn: async () => {}, interruptTurn: async () => {} })
  const open = () => createSpaceRegistry({ appDb: db, dataDir: data, host: { runtimes: { codex: runtime }, providers: [], defaults } })

  it('refuses a new project, session or work item there, and creates nothing', async () => {
    const registry = open()
    try {
      const inside = join(data, 'skill-globals', 'film')
      expect(() => registry.create({ requestId: 'inside', name: 'Film', rootPath: inside })).toThrowError(expect.objectContaining({ details: expect.objectContaining({ reason: 'space.directory_reserved' }) }))
      expect(existsSync(inside)).toBe(false)
      const host = registry.get(registry.create({ requestId: 'fine', name: 'Fine', rootPath: root }).spaceId)!
      mkdirSync(join(data, 'skill-globals'), { recursive: true })
      const workDir = join(data, 'skill-globals')
      expect(() => host.sessions.create({ requestId: 'session', workDir })).toThrowError(expect.objectContaining({ details: expect.objectContaining({ reason: 'space.directory_reserved' }) }))
      expect(() => host.work.create({ requestId: 'work', title: 'Work', workDir })).toThrowError(expect.objectContaining({ details: expect.objectContaining({ reason: 'space.directory_reserved' }) }))
    } finally { await registry.closeAll() }
  })

  it('refuses default session and work item folders when the project’s workspaces folder leads there', async () => {
    save('calm-cut')
    run()
    const registry = open()
    try {
      const host = registry.get(registry.create({ requestId: 'fine', name: 'Fine', rootPath: root }).spaceId)!
      rmSync(join(root, 'workspaces'), { recursive: true })
      symlinkSync(join(data, 'skill-globals'), join(root, 'workspaces'), 'junction')
      const before = tree(join(data, 'skill-globals'))
      const reserved = expect.objectContaining({ details: expect.objectContaining({ reason: 'space.directory_reserved' }) })
      const [sessions, items] = [host.sessions.list({}).sessions.length, host.work.list({}).items.length]
      expect(() => host.sessions.create({ requestId: 'session', title: 'Default' })).toThrowError(reserved)
      expect(() => host.work.create({ requestId: 'work', title: 'Default' })).toThrowError(reserved)
      expect([host.sessions.list({}).sessions.length, host.work.list({}).items.length]).toEqual([sessions, items])
      expect(tree(join(data, 'skill-globals'))).toEqual(before)
      // The next start sees the link before it tidies anything
      expect(createSkillProjection(data, () => ({ paths: [join(root, 'workspaces')], complete: true })).blocked()).toBe(true)
      expect(() => registry.create({ requestId: 'linked', name: 'Linked', rootPath: root })).toThrowError(reserved)
    } finally { await registry.closeAll() }
  })

  it('a link whose target does not exist yet still counts', () => {
    symlinkSync(join(data, 'skill-globals', 'later'), join(root, 'workspaces'), 'junction')
    expect(createSkillProjection(data, () => ({ paths: [join(root, 'workspaces', 'default')], complete: true })).blocked()).toBe(true)
  })

  it.each([
    ['one of its tables is missing', (file: string, workDir: string) => {
      const { $client: old } = openSpaceDb(file)
      old.pragma('foreign_keys = OFF')
      old.exec('DROP TABLE work_items; DROP TABLE sessions; CREATE TABLE sessions (id TEXT, work_dir TEXT)')
      old.prepare('INSERT INTO sessions VALUES (?, ?)').run('s', workDir)
      old.close()
    }],
    ['its database cannot be read', (file: string) => writeFileSync(file, 'not a database')],
  ])('keeps every earlier file and stays off when a deleted project may work there although %s', async (_label, seed) => {
    save('calm-cut')
    const path = run()[0]!.path
    mkdirSync(join(data, 'spaces', 'gone'), { recursive: true })
    seed(join(data, 'spaces', 'gone', 'space.db'), dirname(path))
    db.insert(a.spaces).values({ id: 'gone', name: 'Gone', rootPath: join(dir, 'gone'), dir: join('spaces', 'gone'), createdAt: 1, deletedAt: 2 }).run()
    const before = tree(join(data, 'skill-globals'))
    const registry = open()
    try {
      local('own')
      expect(registry.skillLibrary.effective(root, { dispatch: true }).map(skill => skill.name)).toEqual(['own'])
      expect(registry.skillLibrary.listProject(root).globals).toMatchObject([{ state: 'unavailable', reason: 'storage' }])
      expect(tree(join(data, 'skill-globals'))).toEqual(before)
      // Everything else goes on as usual
      expect(registry.get(registry.create({ requestId: 'fine', name: 'Fine', rootPath: root }).spaceId)!.sessions.create({ requestId: 'session', title: 'Default' })).toMatchObject({ title: 'Default' })
    } finally { await registry.closeAll() }
  })

  it.each([['a current', null], ['a deleted', 2]] as const)('keeps earlier files when %s project from before roots were recorded works there', async (_label, deletedAt) => {
    save('calm-cut')
    run()
    const legacy = join(data, 'spaces', 'legacy')
    mkdirSync(join(legacy, 'project'), { recursive: true })
    openSpaceDb(join(legacy, 'space.db')).$client.close()
    symlinkSync(join(data, 'skill-globals'), join(legacy, 'project', 'workspaces'), 'junction')
    db.insert(a.spaces).values({ id: 'legacy', name: 'Legacy', dir: join('spaces', 'legacy'), createdAt: 1, deletedAt }).run()
    const before = tree(join(data, 'skill-globals'))
    const registry = open()
    try {
      // Before any project is opened
      expect(registry.skillLibrary.projection.blocked()).toBe(true)
      expect(tree(join(data, 'skill-globals'))).toEqual(before)
    } finally { await registry.closeAll() }
  })

  it('a project recorded there before, even a deleted one, keeps its files and turns Global skills off', async () => {
    save('calm-cut')
    const film = join(data, 'skill-globals')
    mkdirSync(join(film, 'skills'), { recursive: true })
    writeFileSync(join(film, 'skills', 'note.txt'), 'author content')
    db.insert(a.spaces).values({ id: 'film', name: 'Film', rootPath: film, dir: join('spaces', 'film'), createdAt: 1, deletedAt: 2 }).run()
    const before = tree(film)
    const registry = open()
    try {
      expect(registry.skillLibrary.effective(root, { dispatch: true })).toEqual([])
      expect(registry.skillLibrary.listProject(root).globals).toMatchObject([{ state: 'unavailable', reason: 'storage' }])
      expect(tree(film)).toEqual(before)
    } finally { await registry.closeAll() }
  })

  it('new projects start without copies of Global skills and can use them at once', async () => {
    save('calm-cut')
    const registry = open()
    try {
      const made = registry.create({ requestId: 'new', name: 'New', rootPath: join(dir, 'new') })
      expect(made.skippedSkills).toBeUndefined()
      expect(readdirSync(join(dir, 'new', 'skills'))).toEqual([])
      expect(registry.skillLibrary.effective(made.rootPath, { dispatch: true })).toMatchObject([{ name: 'calm-cut', scope: 'global' }])
    } finally { await registry.closeAll() }
  })
})
