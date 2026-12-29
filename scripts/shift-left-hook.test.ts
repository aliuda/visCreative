import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { repo, repoEnv, temp, write } from './testing/git-repo'

const root = fileURLToPath(new URL('..', import.meta.url))
const ZERO = '0'.repeat(40)

describe('pre-push hook', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  /** The real hook with stand-ins for the two scripts it starts; each records its arguments and can fail. `broken` is shell code that replaces a command. */
  function hooked(broken = '') {
    const project = repo()
    const { dir, git, commit } = project
    const stub = (name: string) => `import { appendFileSync, readFileSync } from 'node:fs'
const input = '${name}' === 'gate' ? readFileSync(0, 'utf8') : ''
appendFileSync('calls.txt', JSON.stringify(['${name}', ...process.argv.slice(2), input.trim()]) + '\\n')
if (process.env.FAIL === '${name}') process.exit(1)\n`
    write(dir, 'package.json', '{"type":"module"}')
    write(dir, 'scripts/check-privacy.mjs', stub('privacy'))
    write(dir, 'scripts/shift-left.mjs', stub('gate'))
    mkdirSync(join(dir, 'scripts/hooks'), { recursive: true })
    writeFileSync(join(dir, 'scripts/hooks/pre-push'), readFileSync(join(root, 'scripts/hooks/pre-push'), 'utf8').replace('\n', () => `\n${broken}\n`))
    chmodSync(join(dir, 'scripts/hooks/pre-push'), 0o755)
    const head = commit('.gitignore', 'calls.txt\n')
    git(['config', 'core.hooksPath', 'scripts/hooks'])
    for (const remote of ['origin', 'public']) { const bare = temp(); git(['init', '-q', '--bare', bare]); git(['remote', 'add', remote, bare]) }
    const push = (failing: string, ...args: string[]) => {
      writeFileSync(join(dir, 'calls.txt'), '')
      const { VIS_PUBLIC_REMOTE: _remote, ...env } = repoEnv({ FAIL: failing })
      const { status, stderr } = spawnSync('git', ['push', '-q', ...args], { cwd: dir, env, encoding: 'utf8' })
      if (status !== 0 && !failing) throw new Error(`git push failed: ${stderr}`)
      return { pushed: status === 0, calls: readFileSync(join(dir, 'calls.txt'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]) }
    }
    return { ...project, head, push }
  }

  it('gives L0 the pushed refs, and blocks the push when it fails', () => {
    const { git, head, push } = hooked()
    const gate = ['gate', 'l0', '--pre-push', 'origin', `refs/heads/main ${head} refs/heads/main ${ZERO}`]
    expect(push('gate', 'origin', 'main')).toEqual({ pushed: false, calls: [gate] })
    expect(git(['ls-remote', 'origin'])).toBe('')
    expect(push('', 'origin', 'main')).toEqual({ pushed: true, calls: [gate] })
  }, 60_000)

  it('keeps the privacy check in front of every push to the mirror', () => {
    const { head, commit, push } = hooked()
    expect(push('privacy', 'public', 'main')).toMatchObject({ pushed: false, calls: [['privacy', '--range', expect.stringMatching(new RegExp(`\\.\\.${head}$`)), '--public', '']] })
    expect(push('', 'public', 'main').calls.map(([name]) => name)).toEqual(['privacy', 'gate'])
    const next = commit('next.txt', 'a')
    expect(push('', 'public', 'main').calls[0]).toEqual(['privacy', '--range', `${head}..${next}`, '--public', ''])
    // A deletion has nothing to check
    expect(push('', 'public', 'main:other').pushed).toBe(true)
    expect(push('', 'public', ':other').calls.map(([name]) => name)).toEqual(['gate'])
  }, 60_000)

  it.each([
    ['the pushed refs cannot be read', 'cat() { command cat; return 1; }'],
    // It printed nothing, which used to look like a branch without new commits
    ['the new commits cannot be listed', 'git() { [ "$1" = rev-list ] && return 128; command git "$@"; }'],
    ['the first new commit cannot be read', 'tail() { return 1; }'],
    ['the first new commit comes back empty', 'tail() { command cat >/dev/null; }'],
  ])('blocks a push to the mirror before any check when %s', (_name, broken) => {
    const { git, push } = hooked(broken)
    expect(push('the hook itself', 'public', 'main')).toEqual({ pushed: false, calls: [] })
    expect(git(['ls-remote', 'public'])).toBe('')
  }, 60_000)

  it('leaves the repository alone whose own hook started the tests', () => {
    const outer = repo()
    const state = () => [outer.git(['rev-parse', 'HEAD']), outer.git(['for-each-ref']), outer.git(['ls-files', '-s']), outer.git(['status', '--porcelain']), readFileSync(join(outer.dir, '.git/config'), 'utf8')]
    const before = state()
    vi.stubEnv('GIT_DIR', join(outer.dir, '.git'))
    vi.stubEnv('GIT_WORK_TREE', outer.dir)
    vi.stubEnv('GIT_INDEX_FILE', join(outer.dir, '.git/index'))
    const inner = hooked()
    expect(inner.push('', 'origin', 'main').pushed).toBe(true)
    expect(inner.git(['rev-parse', 'HEAD'])).toBe(inner.head)
    vi.unstubAllEnvs()
    expect(state()).toEqual(before)
  }, 60_000)
})
