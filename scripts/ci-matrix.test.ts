import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { ALL_OS, CROSS_OS_PATTERNS, crossOsMatches, isCrossOsPath, selectMatrix } from './ci-matrix.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const pr = (...files: string[]) => selectMatrix({ event: 'pull_request', inputOs: '', files }).os

describe('pull request matrix', () => {
  it.each([
    ['README.md'], ['docs/rfc/0058-interchange.md'], ['packages/canvas/ui/src/CanvasView.tsx'],
    ['packages/workbench/core/src/session.ts'], ['apps/web/src/client/App.tsx'], ['apps/web/src/client/render.test.ts'],
    ['packages/assets/src/assets.ts'], ['apps/cli/src/main.ts'], ['runtime-notes.md'], ['scripts/check-privacy.mjs'], ['.github/workflows/other.yml'],
  ])('stays on Ubuntu for an ordinary change: %s', file => {
    expect(pr(file)).toEqual(['ubuntu-24.04'])
  })

  it.each([
    ['packages/assets/src/tool-spawner.ts'], ['packages/assets/src/media.ts'], ['packages/assets/src/media.test.ts'],
    ['packages/workbench/core/src/kill-tree.ts'], ['packages/workbench/core/src/resolve-executable.ts'],
    ['packages/workbench/core/src/agent-path.ts'], ['packages/workbench/codex/src/resolve.ts'],
    ['packages/workbench/deepseek/src/resolve-dsh.ts'], ['apps/desktop/src/main.ts'], ['apps/desktop/stage.mjs'],
    ['apps/web/src/client/collaboration-render.test.ts'], ['runtime/studiod-env.ts'], ['runtime/studiod-endpoint.ts'],
    ['runtime/app-paths.ts'], ['runtime/login-shell-path.ts'], ['runtime/start-studiod.mjs'],
    ['packages/assets/src/temp-dir.ts'], ['packages/assets/src/temp-dir.test.ts'],
    ['apps/cli/src/cloud-credentials.ts'], ['apps/cli/src/upload-containment.ts'], ['apps/cli/src/upload-containment.test.ts'],
    ['scripts/build-ffmpeg-windows.mjs'], ['scripts/ci-matrix.mjs'], ['.github/workflows/ci.yml'],
  ])('expands to every runner for a cross-OS change: %s', file => {
    expect(pr('README.md', file)).toEqual(ALL_OS)
  })

  it('accepts Windows separators and a leading ./', () => {
    expect(isCrossOsPath('packages\\assets\\src\\media.ts')).toBe(true)
    expect(isCrossOsPath('./apps/desktop/src/main.ts')).toBe(true)
  })

  it('matches only within one segment for a single star', () => {
    expect(isCrossOsPath('packages/workbench/core/nested/src/resolve.ts')).toBe(false)
    expect(isCrossOsPath('apps/web/src/client/nested/timeline-render.test.ts')).toBe(false)
    expect(isCrossOsPath('apps/desktop')).toBe(false)
    expect(isCrossOsPath('apps/desktop-other/main.ts')).toBe(false)
  })

  it('every pattern names a path that exists in the repository', () => {
    const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean)
    const claimed = new Set(tracked.flatMap(crossOsMatches))
    expect(CROSS_OS_PATTERNS.filter(pattern => !claimed.has(pattern))).toEqual([])
  })

  it('runs every runner when the changed files cannot be listed', () => {
    expect(selectMatrix({ event: 'pull_request', inputOs: '', files: null }).os).toEqual(ALL_OS)
  })

  it('stays on Ubuntu for an empty pull request', () => {
    expect(pr()).toEqual(['ubuntu-24.04'])
  })
})

describe('other events', () => {
  it('push runs every runner', () => {
    expect(selectMatrix({ event: 'push', inputOs: '', files: [] }).os).toEqual(ALL_OS)
  })

  it.each([
    ['all', ALL_OS], ['ubuntu', ['ubuntu-24.04']], ['windows', ['windows-2022']], ['macos', ['macos-15']], ['', ALL_OS],
  ])('workflow_dispatch with %s', (inputOs, os) => {
    expect(selectMatrix({ event: 'workflow_dispatch', inputOs, files: [] }).os).toEqual(os)
  })
})

describe('command line', () => {
  it('writes the pull request matrix from the merge commit diff to GITHUB_OUTPUT', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vis-ci-matrix-'))
    try {
      const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=me@example.com', ...args], { cwd: dir, encoding: 'utf8' })
      git('init', '-q')
      writeFileSync(join(dir, 'README.md'), 'a\n')
      git('add', '.')
      git('commit', '-qm', 'base')
      const run = () => {
        const output = join(dir, 'output.txt')
        writeFileSync(output, '')
        execFileSync(process.execPath, [join(root, 'scripts/ci-matrix.mjs')], { cwd: dir, env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: '' } })
        return readFileSync(output, 'utf8')
      }
      // A single commit has no HEAD^1: the lookup fails and every runner is selected.
      expect(run()).toBe(`os=${JSON.stringify(ALL_OS)}\n`)
      writeFileSync(join(dir, 'README.md'), 'b\n')
      git('commit', '-qam', 'docs')
      expect(run()).toBe('os=["ubuntu-24.04"]\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
