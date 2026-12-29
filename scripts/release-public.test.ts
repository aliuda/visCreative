import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { PUBLIC_AGENT_EMAILS, scanText } from './privacy-rules.mjs'
import { PUBLIC_AGENT_NAME, SNAPSHOT_SOURCE_REF, snapshotCoauthors, snapshotMessage, snapshotSince } from './release-public.mjs'
import { repoEnv } from './testing/git-repo'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const agent = 'Co-Authored-By: Example Agent <noreply@openai.com>'
const model = 'Co-Authored-By: Example Model 1.0 <noreply@anthropic.com>'
// What the mirror says, spelled out here so that a change of wording has to be deliberate
const publicOpenai = 'Co-Authored-By: AI Assistant <noreply@openai.com>'
const publicAnthropic = 'Co-Authored-By: AI Assistant <noreply@anthropic.com>'
const human = 'Co-Authored-By: Example Author <me@example.com>'
const unknown = `Co-Authored-By: Unknown Agent <noreply${'@'}unknown-agent.com>`

function archive() {
  const dir = mkdtempSync(join(tmpdir(), 'vis-release-'))
  dirs.push(dir)
  const env = repoEnv({ GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'me@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'me@example.com' })
  const git = (args: string[], input?: string) => execFileSync('git', args, { cwd: dir, env, input, encoding: 'utf8', stdio: 'pipe' }).trim()
  git(['init', '--quiet', '--initial-branch=main'])
  git(['config', 'core.hooksPath', ''])
  const commit = (message: string) => {
    git(['add', '.'])
    git(['commit', '--quiet', '--allow-empty', '--cleanup=verbatim', '-F', '-'], message)
    return git(['rev-parse', 'HEAD'])
  }
  const base = commit('Previous release')
  return { dir, git, commit, base }
}

describe('snapshot coauthors', () => {
  it('selects every commit in since-exclusive to source-inclusive, including merged branches', () => {
    const { git, commit, base } = archive()
    const old = commit(`Already published\n\n${model}`)
    git(['checkout', '-qb', 'feature'])
    commit(`Branch change\n\n${agent}`)
    git(['checkout', '-q', 'main'])
    commit('Main change')
    git(['merge', '--quiet', '--no-ff', 'feature', '-m', 'Merge feature'])
    const source = git(['rev-parse', 'HEAD'])
    commit('After source\n\nCo-Authored-By: Later Agent <noreply@openai.com>')
    expect(snapshotCoauthors(git, old, source)).toEqual({ trailers: [publicOpenai], excluded: 0, duplicates: 0 })
    expect(snapshotCoauthors(git, base, source).trailers).toEqual([publicAnthropic, publicOpenai])
    expect(snapshotCoauthors(git, source, source).trailers).toEqual([])
  })

  it('credits only the shared agent allowlist and counts unapproved or malformed candidates without their values', () => {
    const { git, commit, base } = archive()
    commit(`Attribution\n\n${human}\n${unknown}\nCo-Authored-By: Broken <noreply@openai.com> extra\nCo-Authored-By: <noreply@anthropic.com>\n${agent}\n${model}`)
    expect(snapshotCoauthors(git, base, 'HEAD')).toEqual({ trailers: [publicAnthropic, publicOpenai], excluded: 4, duplicates: 0 })
    expect([...PUBLIC_AGENT_EMAILS].sort()).toEqual(['noreply@anthropic.com', 'noreply@openai.com'])
  })

  it('does not credit body examples, malformed tokens or folded trailer values', () => {
    const { git, commit, base } = archive()
    commit(`A body example\n\n${agent}\n\nThis is ordinary prose after the example.`)
    commit('Malformed token\n\nCo-Authored-By Missing Colon <noreply@openai.com>')
    commit(`Folded trailer\n\n${model}\n continued value`)
    expect(snapshotCoauthors(git, base, 'HEAD')).toEqual({ trailers: [], excluded: 3, duplicates: 0 })
  })

  it('credits each approved address once, whatever its Agents were called, in an order no commit decides', () => {
    const { git, commit, base } = archive()
    const alternate = 'co-authored-by: example agent <NOREPLY@OPENAI.COM>'
    const variant = 'Co-Authored-By: Example Agent Review <noreply@openai.com>'
    commit(`First\n\n${agent}\n${variant}\n${model}`)
    commit(`Repeated\n\n${alternate}\n${model}\n${agent}`)
    expect(snapshotCoauthors(git, base, 'HEAD')).toEqual({ trailers: [publicAnthropic, publicOpenai], excluded: 0, duplicates: 4 })
    const reverse = (args: string[]) => git([args[0]!, '--reverse', ...args.slice(1)])
    expect(snapshotCoauthors(reverse, base, 'HEAD')).toEqual(snapshotCoauthors(git, base, 'HEAD'))
  })

  it('accepts separator spacing and counts a matching body example as excluded', () => {
    const { git, commit, base } = archive()
    const original = 'co-authored-by:\tExample Agent  <NOREPLY@OPENAI.COM>  '
    commit(`Body example\n\n${original}\n\nFurther details.\n\n${original}\n`)
    expect(snapshotCoauthors(git, base, 'HEAD')).toEqual({ trailers: [publicOpenai], excluded: 1, duplicates: 0 })
  })

  it.each([
    ['a model and its version', 'Example Model 1.0'],
    ['another vendor model version', 'Vendor-Model-9.9-Max (high)'],
    ['an internal bot', 'internal-helper-bot'],
    ['a dispatch identifier', 'Worker task_000000000000'],
  ])('never publishes %s from an archive trailer', (_, name) => {
    const { git, commit, base } = archive()
    commit(`Change\n\nCo-Authored-By: ${name} <noreply@openai.com>\nCo-Authored-By: ${name} <noreply@anthropic.com>`)
    const { trailers } = snapshotCoauthors(git, base, 'HEAD')
    const message = snapshotMessage('Public summary\n', trailers)
    expect(message).toBe(`Public summary\n\n${publicAnthropic}\n${publicOpenai}\n`)
    for (const part of name.split(/[\s()]+/).filter(Boolean)) expect(message.toLowerCase()).not.toContain(part.toLowerCase())
  })

  it('names no vendor, model or version in the credit itself', () => {
    expect(PUBLIC_AGENT_NAME).toBe('AI Assistant')
  })

  it('leaves a message byte-for-byte unchanged when there is nobody to credit', () => {
    const message = 'Public summary\n\nDetails.\n\n'
    expect(snapshotMessage(message, [])).toBe(message)
    expect(snapshotMessage(message, [publicAnthropic, publicOpenai])).toBe(`Public summary\n\nDetails.\n\n${publicAnthropic}\n${publicOpenai}\n`)
    expect(scanText(snapshotMessage(message, [publicAnthropic, publicOpenai]))).toEqual([])
  })

  it('refuses a credit that is not the generic one', () => {
    for (const trailer of [model, agent, human, `${publicOpenai} extra`]) expect(() => snapshotMessage('Summary\n', [publicOpenai, trailer])).toThrow('not one of the generic public trailers')
  })

  it.each([
    ['its own attribution', model],
    ['its own attribution', `  ${agent.toLowerCase()}`],
    ['its own attribution', 'Reviewed-by: internal-helper-bot'],
    ['its own attribution', '\u{1F916} Generated with Example Tool 9.9'],
    ['its own attribution', 'Generated by [Example Tool](https://example.com)'],
    ['a dispatch identifier', 'Finished under task_000000000000.'],
    ['a dispatch identifier', 'Reported to example_session_id:00000000-0000-4000-8000-000000000000'],
    ...['Generated with Example Model 1.0', 'generated with example-model-1.0', 'Built with Example Model', 'Assisted by Example Model 1.0.', 'Assisted by an AI assistant', 'Created using the help of an AI model',
      '_Generated with Example Model 1.0_', '- Generated with Example Model 1.0', 'This release was written by Example Model 1.0', 'Co-authored by Example Agent', 'Powered by: Example Model', 'generated by internal-helper-bot',
      '* Assisted-by : internal-helper-bot'].map(line => ['its own attribution', line]),
    ...['ctx_000000000000', 'example_session_id: 00000000-0000-4000-8000-000000000000', 'example_session_id = 00000000-0000-4000-8000-000000000000', 'example_session_id\t:\t00000000-0000-4000-8000-000000000000',
      'Task ID: task_000000000000', '(dispatch id : 000000000000)', '"itemId": "42"', 'item-id=1042', 'item #1042', 'Item number : 1042', 'example_session_id\u00A0: 00000000-0000-4000-8000-000000000000', 'session : 00000000-0000-4000-8000-000000000000', 'dispatch = 00000000'].map(line => ['a dispatch identifier', line]),
  ])('refuses a summary with %s: %s', (rule, line) => {
    for (const trailers of [[], [publicOpenai]]) {
      let message = ''
      try { snapshotMessage(`Public summary\n\n${line}\n`, trailers) } catch (error) { message = (error as Error).message }
      // The rule is named and the text is not repeated
      expect(message).toBe(`the release summary contains ${rule}; remove it`)
    }
  })

  it('accepts release notes that name models and use the same words', () => {
    const message = `Review clips generated by an Agent

- Generated with care: cards say who a task_list belongs to.
- Generated with Example Model 1.0, clips now keep their frame rate.
- Models: add Example Model 1.0 and Vendor Model 9.9, and let clips be
  generated with Example Model 1.0 from the canvas.
- Built with the new layout, boards open faster.
- Group the board by: status, owner.
- Side-by-side: compare versions.
- Session ID: copy it from the menu. Run: at most 32 at once. Item: 3 per row.
- Export 1920 x 1080 at 24 fps.

A film can now be
generated with Example Model 1.0 or made by hand.
`
    expect(snapshotMessage(message, [])).toBe(message)
  })
})

describe('snapshot archive source', () => {
  it('requires a local range record instead of guessing', () => {
    const { git } = archive()
    expect(() => snapshotSince(git, 'HEAD')).toThrow(`no previous archive source at ${SNAPSHOT_SOURCE_REF}`)
  })

  it('uses the local ref and allows --since to override it without changing it', () => {
    const { git, commit, base } = archive()
    const previous = commit('Published source')
    const source = commit('Next source')
    git(['update-ref', SNAPSHOT_SOURCE_REF, previous])
    expect(snapshotSince(git, source)).toBe(previous)
    expect(snapshotSince(git, source, base)).toBe(base)
    expect(git(['rev-parse', SNAPSHOT_SOURCE_REF])).toBe(previous)
    expect(() => snapshotSince(git, source, 'missing')).toThrow('cannot resolve --since')
    expect(() => snapshotSince(git, base)).toThrow('must be an ancestor')
  })

  it('accepts --since without a local record', () => {
    const { git, commit, base } = archive()
    const source = commit('Next source')
    expect(snapshotSince(git, source, base)).toBe(base)
  })
})

function releaseFixture() {
  const repo = archive()
  const scripts = join(repo.dir, 'scripts')
  mkdirSync(scripts)
  for (const name of ['release-public.mjs', 'check-privacy.mjs', 'privacy-rules.mjs']) {
    copyFileSync(fileURLToPath(new URL(name, import.meta.url)), join(scripts, name))
  }
  repo.commit('Release scripts')
  const home = mkdtempSync(join(tmpdir(), 'vis-release-home-'))
  dirs.push(home)
  const config = join(home, '.config', 'vis-creative')
  mkdirSync(config, { recursive: true })
  writeFileSync(join(config, 'release.json'), JSON.stringify({ name: 'Test', email: 'test@users.noreply.github.com' }))
  const words = join(config, 'private-words.txt')
  writeFileSync(words, '')
  const message = join(home, 'summary.txt')
  writeFileSync(message, 'Public release summary\n')
  // A local branch acts as the public mirror, without pushing or contacting any external service.
  const tree = repo.git(['mktree'], '')
  const parent = repo.git(['commit-tree', tree, '-F', '-'], 'Previous public snapshot\n')
  repo.git(['update-ref', 'refs/heads/published', parent])
  repo.git(['config', 'remote.public.url', repo.dir])
  repo.git(['config', 'remote.public.fetch', '+refs/heads/published:refs/remotes/public/main'])
  const run = (...args: string[]) => spawnSync(process.execPath, [join(scripts, 'release-public.mjs'), '--message', message, ...args], {
    cwd: repo.dir,
    env: repoEnv({ HOME: home, USERPROFILE: home, VIS_PRIVACY_WORDS: words, VIS_PUBLIC_REMOTE: 'public' }),
    encoding: 'utf8',
  })
  return { ...repo, run, message, words }
}

describe('release-public command', () => {
  it('fails clearly when the source range is missing, including an empty --since option', () => {
    const { run } = releaseFixture()
    const missing = run()
    expect(missing.status).toBe(1)
    expect(missing.stderr).toContain(`no previous archive source at ${SNAPSHOT_SOURCE_REF}`)
    const empty = run('--since')
    expect(empty.status).toBe(1)
    expect(empty.stderr).toContain('--since needs a value')
  })

  it('dry-runs --since with generic, private-checked trailers and leaves the local record untouched', () => {
    const { git, commit, base, run, message } = releaseFixture()
    const previous = git(['rev-parse', 'HEAD'])
    const source = commit(`Next snapshot\n\n${agent}\n${model}\n${human}\n${unknown}\n${agent}`)
    git(['update-ref', SNAPSHOT_SOURCE_REF, previous])
    const result = run('--since', base, '--source', source)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('2 added; 2 excluded (unapproved or malformed); 1 duplicates omitted')
    expect(result.stdout).toContain(`    ${publicAnthropic}\n    ${publicOpenai}`)
    for (const line of [model, agent]) expect(result.stdout).not.toContain(line)
    expect(result.stdout).not.toContain(human)
    expect(result.stdout).not.toContain(unknown)
    expect(result.stdout).toContain('Dry run: nothing was pushed.')
    const snapshot = /Snapshot ([a-f0-9]+)/.exec(result.stdout)![1]!
    expect(git(['show', '-s', '--format=%B', snapshot])).toBe(snapshotMessage(readFileSync(message, 'utf8'), [publicAnthropic, publicOpenai]).trim())
    expect(git(['rev-parse', SNAPSHOT_SOURCE_REF])).toBe(previous)
    expect(git(['show', '-s', '--format=%B', snapshot])).not.toContain(source)
  })

  it('refuses an untracked file that status.showUntrackedFiles hides', () => {
    const { dir, git, base, run } = releaseFixture()
    git(['config', 'status.showUntrackedFiles', 'no'])
    writeFileSync(join(dir, 'untracked.txt'), '')
    expect(git(['status', '--porcelain'])).toBe('')
    const result = run('--since', base)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('the working tree has uncommitted changes')
  }, 30_000)

  it('never prints a name from an archive trailer, and checks the final message for private ones', () => {
    const { commit, base, git, run, words, message } = releaseFixture()
    const source = commit('Next snapshot\n\nCo-Authored-By: PrivateDisplayName <noreply@openai.com>')
    writeFileSync(words, 'PrivateDisplayName\n')
    const generic = run('--since', base, '--source', source)
    expect(generic.status, generic.stderr).toBe(0)
    expect(generic.stdout).toContain(`    ${publicOpenai}`)
    expect(`${generic.stdout}${generic.stderr}${git(['show', '-s', '--format=%B', /Snapshot ([a-f0-9]+)/.exec(generic.stdout)![1]!])}`).not.toContain('PrivateDisplayName')

    writeFileSync(message, 'Public release summary for PrivateDisplayName\n')
    const refused = run('--since', base, '--source', source)
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain('privacy check failed; nothing was pushed')
    expect(`${refused.stdout}${refused.stderr}`).not.toContain('PrivateDisplayName')
  })

  it('stops before building a snapshot when the summary credits a model itself', () => {
    const { commit, base, run, message } = releaseFixture()
    const source = commit(`Next snapshot\n\n${agent}`)
    writeFileSync(message, `Public release summary\n\n${model}\n`)
    const result = run('--since', base, '--source', source)
    expect(result.status).toBe(1)
    expect(result.stderr.trim()).toBe('release-public: the release summary contains its own attribution; remove it')
    expect(result.stdout).not.toContain('Snapshot')
  })
})
