import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { repo, repoEnv, temp } from './testing/git-repo'

// Assembled at runtime, so this file holds nothing that looks private
const at = '@'

// Each case starts several processes, so the limit only allows for slow machines
describe('check-privacy command on another checkout', { timeout: 60_000 }, () => {
  const script = fileURLToPath(new URL('./check-privacy.mjs', import.meta.url))
  const secret = `jane${at}corp-mail.com`

  /** The check of this checkout, run on another one as a release controller would. An absent `words` leaves the file missing. */
  function check(dir: string, args: string[], { words, env = {} }: { words?: string, env?: Record<string, string> } = {}) {
    const file = join(temp(), 'words.txt')
    if (words !== undefined) writeFileSync(file, words)
    const { status, stdout, stderr } = spawnSync(process.execPath, [script, '--repo', dir, ...args], { env: repoEnv({ CI: '', VIS_PRIVACY_WORDS: file, ...env }), encoding: 'utf8' })
    return { status, output: stdout + stderr }
  }

  it('scans the checkout named by --repo, also from a subdirectory and inside a hook of another repository', () => {
    const { dir, commit } = repo()
    const other = repo()
    expect(check(dir, []).status).toBe(0)
    commit('notes.md', `ask ${secret}\n`)
    commit('sub/a.md', 'a\n')
    for (const path of [dir, join(dir, 'sub')]) {
      const { status, output } = check(path, [], { env: { GIT_DIR: join(other.dir, '.git') } })
      expect(status).toBe(1)
      expect(output).toContain('notes.md:1  [email address]')
      expect(output).not.toContain('corp-mail')
    }
    expect(check(temp(), []).status).toBe(1)
  })

  it('refuses options it does not know and ranges it cannot read', () => {
    const { dir } = repo()
    for (const args of [['--stict'], ['--public'], ['--strict', '--reviewed', 'missing.txt'], ['--range', 'main'], ['--range', 'main...main'], ['--git-ref', 'missing'], ['--staged', '--git-ref', 'main']]) {
      expect(check(dir, args), args.join(' ')).toMatchObject({ status: 1, output: expect.stringContaining('could not run') })
    }
  })

  it('fails without a required words file, also in CI, and when it is empty or another one', () => {
    const { dir } = repo()
    const words = '# internal\nProjectFalcon\n'
    const sha = createHash('sha256').update(words).digest('hex')
    expect(check(dir, ['--strict']).status).toBe(0)
    for (const env of [{}, { CI: 'true' }] as Record<string, string>[]) expect(check(dir, ['--strict', '--require-words-file'], { env })).toMatchObject({ status: 1, output: expect.stringContaining('does not exist') })
    expect(check(dir, ['--strict', '--require-words-file'], { words: '# nothing\n' })).toMatchObject({ status: 1, output: expect.stringContaining('has no terms') })
    // Every term is taken back again, whatever its case, so the file would find nothing
    expect(check(dir, ['--strict', '--require-words-file'], { words: 'ProjectFalcon\n!projectfalcon\n!other\n' })).toMatchObject({ status: 1, output: expect.stringContaining('has no terms in effect') })
    expect(check(dir, ['--strict', '--require-words-file'], { words: 'ProjectFalcon\nkestrel\n!projectfalcon\n' }).status).toBe(0)
    expect(check(dir, ['--strict', '--require-words-file', '--expected-words-sha256', sha], { words })).toMatchObject({ status: 0, output: expect.stringContaining('strict') })
    expect(check(dir, ['--strict', '--require-words-file', '--expected-words-sha256', 'a'.repeat(64)], { words })).toMatchObject({ status: 1, output: expect.stringContaining('expected SHA-256') })
  })

  it('fails when the canary is not in the words file or the words match clean text', () => {
    const { dir } = repo()
    const canary = (term: string, words: string) => check(dir, ['--strict', '--require-words-file', '--canary', term], { words })
    expect(canary('canary-7f3a', 'canary-7f3a\n').status).toBe(0)
    const wrong = canary('canary-0000', 'canary-7f3a\n')
    expect(wrong).toMatchObject({ status: 1, output: expect.stringContaining('canary was not found') })
    expect(wrong.output).not.toContain('canary-')
    expect(canary('canary-7f3a', 'canary-7f3a\ncontrol\n')).toMatchObject({ status: 1, output: expect.stringContaining('too general') })
  })

  it('reads the commit, not the working tree, and does not skip the rule files', () => {
    const { dir, git, commit } = repo()
    const bad = commit('scripts/privacy-rules.mjs', `// ${secret}\n`)
    writeFileSync(join(dir, 'scripts/privacy-rules.mjs'), '')
    expect(check(dir, ['--strict']).status).toBe(0)
    expect(check(dir, ['--strict', '--git-ref', bad])).toMatchObject({ status: 1, output: expect.stringContaining('scripts/privacy-rules.mjs:1  [email address]') })
    git(['checkout', '-q', '--', '.'])
    expect(check(dir, []).status).toBe(0)
    expect(check(dir, ['--strict']).status).toBe(1)
  })

  it('refuses symlinks and submodules in the commit', () => {
    const { dir, git, base } = repo()
    const blob = git(['hash-object', '-w', 'README.md'])
    git(['update-index', '--add', '--cacheinfo', `120000,${blob},link`, '--cacheinfo', `160000,${base},module`, '--cacheinfo', `100755,${blob},run.sh`])
    git(['commit', '-qm', 'modes'])
    const { status, output } = check(dir, ['--strict', '--git-ref', 'HEAD'])
    expect(status).toBe(1)
    expect(output).toContain('link  [file mode 120000 is not allowed]')
    expect(output).toContain('module  [file mode 160000 is not allowed]')
    expect(output).not.toContain('run.sh')
  })

  it('reports every binary the reviewed list does not have, in a commit, a range and the working tree', () => {
    const { dir, git, base } = repo()
    const add = (path: string, content: Buffer) => { writeFileSync(join(dir, path), content); git(['add', '.']); git(['commit', '-qm', path]) }
    const nul = Buffer.from('PNG\0one')
    const latin = Buffer.from([0xff, 0xfe, 0x41])
    add('a.png', nul)
    add('b.dat', latin)
    const sha = (content: Buffer) => createHash('sha256').update(content).digest('hex')
    expect(check(dir, []).status).toBe(0)
    for (const args of [['--strict'], ['--git-ref', 'HEAD'], ['--strict', '--range', `${base}..HEAD`]]) {
      const { status, output } = check(dir, args)
      expect(status, args.join(' ')).toBe(1)
      expect(output).toMatch(/a\.png {2}\[unreviewed binary\]/)
      expect(output).toMatch(/b\.dat {2}\[unreviewed binary\]/)
      expect(output).toContain('Audited 0 exemptions and 2 binaries: 2 not reviewed')
    }
    expect(check(dir, ['--list-unreviewed'])).toEqual({ status: 0, output: `${sha(nul)}  a.png\n${sha(latin)}  b.dat\n` })
    const list = join(temp(), 'reviewed.txt')
    writeFileSync(list, `${sha(nul)}  a.png\n`)
    const partly = check(dir, ['--reviewed', list, '--git-ref', 'HEAD'])
    expect(partly.status).toBe(1)
    expect(partly.output).not.toMatch(/a\.png {2}\[/)
    writeFileSync(list, check(dir, ['--list-unreviewed']).output)
    expect(check(dir, ['--reviewed', list, '--git-ref', 'HEAD', '--range', `${base}..HEAD`]).status).toBe(0)
    // Another picture under a reviewed name
    add('a.png', Buffer.from('PNG\0two'))
    expect(check(dir, ['--reviewed', list, '--git-ref', 'HEAD']).output).toContain('a.png  [unreviewed binary]')
  })

  it('finds a value behind a late NUL', () => {
    const { dir, commit } = repo()
    commit('late.txt', `${'a\n'.repeat(5000)}\0${[...secret].join('\0')}\n`)
    expect(check(dir, []).output).toContain('late.txt:5001  [email address]')
  })

  it('names the line of every exemption and accepts only reviewed ones', () => {
    const { dir, commit, git, base } = repo()
    const marker = `// ${'privacy-'}allow: published contact`
    commit('a.ts', `${marker}\n${secret}\n`)
    const args = ['--git-ref', 'HEAD', '--range', `${base}..HEAD`]
    const { status, output } = check(dir, args)
    expect(status).toBe(1)
    for (const line of ['a.ts:1  [unreviewed exemption]', 'a.ts:2  [unreviewed exemption]', '  exemption at a.ts:1\n', '  exemption at a.ts:2\n']) expect(output).toContain(line)
    const list = join(temp(), 'reviewed.txt')
    writeFileSync(list, check(dir, ['--list-unreviewed']).output)
    const reviewed = ['--reviewed', list, ...args]
    git(['mv', 'a.ts', 'b.ts'])
    commit('c.ts', 'c\n')
    expect(check(dir, reviewed).status).toBe(0)
    // Another value under the reviewed marker, and a marker in a commit message
    commit('b.ts', `${marker}\nother-${secret}\n`)
    const changed = check(dir, reviewed).output
    expect(changed).toContain('b.ts:2  [unreviewed exemption]')
    expect(changed).not.toMatch(/b\.ts:1 {2}\[/)
    git(['revert', '--no-edit', 'HEAD'])
    git(['commit', '-q', '--allow-empty', '-m', 'Update', '-m', `${secret} ${marker}`])
    const message = check(dir, ['--reviewed', list, '--git-ref', 'HEAD'])
    expect(message.output).toMatch(/commit \w{12} \(message\):3 {2}\[unreviewed exemption\]/)
    expect(message.output).not.toContain('corp-mail')
  })

  it('checks identity, names and message of the commit named by --git-ref without a range', () => {
    const { dir, git, base } = repo()
    const email = `me${at}users.noreply.github.com`
    const make = (name: string, author: string, message: string) => git(['-c', 'user.name=Release Bot', '-c', `user.email=${email}`, 'commit', '-q', '--allow-empty', '--author', `${name} <${author}>`, '-m', message])
    const run = (...args: string[]) => check(dir, ['--git-ref', 'HEAD', ...args], { words: 'falcon\n' })
    make('Me', email, 'Update')
    expect(run('--public').status).toBe(0)
    make('Me', secret, 'Update')
    expect(run().status).toBe(0)
    expect(run('--public')).toMatchObject({ status: 1, output: expect.stringContaining('[author identity is not a noreply address]') })
    make('Jane Falcon', email, 'Update')
    const named = run('--public')
    expect(named).toMatchObject({ status: 1, output: expect.stringContaining('[personal term in the author name]') })
    expect(named.output).not.toMatch(/committer|falcon/i)
    make('Me', email, 'Update for Falcon')
    expect(run()).toMatchObject({ status: 1, output: expect.stringMatching(/\(message\):1 {2}\[personal term\]/) })
    // The same bad identities inside a range that ends clean
    make('Me', email, 'Update')
    const range = run('--public', '--range', `${base}..HEAD`)
    expect(range.status).toBe(1)
    for (const rule of ['author identity is not a noreply address', 'personal term in the author name', 'personal term']) expect(range.output).toContain(`[${rule}]`)
  })

  it('finds what a range introduces and removes again, also in a merge', () => {
    const { dir, git, commit, base } = repo()
    commit('gone.md', `${secret}\n`)
    git(['rm', '-q', 'gone.md'])
    commit('kept.md', 'kept\n')
    for (const strict of [[], ['--strict']]) expect(check(dir, [...strict, '--range', `${base}..HEAD`]).output).toMatch(/commit \w{12} gone\.md:1 {2}\[email address\]/)
    expect(check(dir, ['--strict', '--git-ref', 'HEAD']).status).toBe(0)

    const clean = git(['rev-parse', 'HEAD'])
    git(['checkout', '-qb', 'side'])
    commit('side.md', 'side\n')
    git(['checkout', '-q', 'main'])
    commit('main.md', 'main\n')
    git(['merge', '-q', '--no-ff', '--no-commit', 'side'])
    // Written while merging, so neither parent has it
    commit('evil.md', `${secret}\n`)
    git(['rm', '-q', 'evil.md'])
    commit('after.md', 'after\n')
    const { status, output } = check(dir, ['--range', `${clean}..HEAD`])
    expect(status).toBe(1)
    expect(output.match(/\[email address\]/g)).toHaveLength(1)
    expect(output).toMatch(/commit \w{12} evil\.md:1/)
    expect(check(dir, ['--strict', '--git-ref', clean, '--range', `${clean}..HEAD`]).output).toContain('must end at --git-ref')
  })

  it('redacts a value in a path, a listed place and an error message', () => {
    const { dir, git, commit } = repo()
    commit('falcon-notes.md', `${secret}\n`)
    writeFileSync(join(dir, 'falcon.png'), 'PNG\0')
    git(['add', '.'])
    for (const [args, expected] of [
      [['--strict'], '[redacted]-notes.md (path)  [personal term]'], [['--strict'], '[redacted]-notes.md:1  [email address]'],
      [['--list-unreviewed'], '  [redacted].png'], [['--message', join(dir, 'falcon-missing.txt')], '[redacted]-missing.txt'],
    ] as const) {
      const { output } = check(dir, [...args], { words: 'falcon\n' })
      expect(output).toContain(expected)
      expect(output).not.toMatch(/falcon|corp-mail/i)
    }
  })
})
