import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach } from 'vitest'
import { withoutGitEnv } from '../shift-left-select.mjs'

const dirs: string[] = []
// On Windows a finished git process can hold a handle for a moment, so retry instead of failing the test
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) })

/** A temporary directory that lasts until the end of the test */
export function temp() {
  const dir = mkdtempSync(join(tmpdir(), 'vis-gates-'))
  dirs.push(dir)
  return dir
}

export function write(dir: string, path: string, text: string) {
  mkdirSync(dirname(join(dir, path)), { recursive: true })
  writeFileSync(join(dir, path), text)
}

/** The environment for a process that works in one of these repositories, never in the one whose hook started the tests */
export const repoEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ ...withoutGitEnv(), ...extra })

/** A repository of its own, with one commit and without this repository's hooks */
export function repo() {
  const dir = temp()
  const git = (args: string[]): string => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=me@example.com', '-c', 'core.autocrlf=false', ...args], { cwd: dir, env: repoEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd()
  git(['init', '-q', '--initial-branch=main'])
  git(['config', 'core.hooksPath', ''])
  const commit = (path: string, text: string) => { write(dir, path, text); git(['add', '.']); git(['commit', '-qm', path]); return git(['rev-parse', 'HEAD']) }
  return { dir, git, commit, base: commit('README.md', 'a\n') }
}
