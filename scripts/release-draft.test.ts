import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { repoEnv, temp, write } from './testing/git-repo'

const workflow = readFileSync(new URL('../.github/workflows/desktop-preview.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n')

/** The shell script of one workflow step, read by its indentation because the repository has no YAML parser */
function stepScript(name: string) {
  const [, rest] = workflow.split(`      - name: ${name}\n`)
  const lines = rest!.split('        run: |\n')[1]!.split('\n')
  const end = lines.findIndex(line => line.trim() && !line.startsWith('          '))
  return lines.slice(0, end < 0 ? undefined : end).map(line => line.slice(10)).join('\n')
}

it('has no way to delete a release or a tag', () => {
  expect(workflow).not.toMatch(/release delete|-X\s*DELETE|--method\s+DELETE|--cleanup-tag/i)
  expect(workflow.match(/gh release \w+/g)).toEqual(['gh release create'])
})

// The step runs in bash on Ubuntu; on Windows `bash` may be the one of WSL
describe.skipIf(process.platform === 'win32')('draft step', () => {
  /** Runs the step with a stand-in for gh that prints `releases` and `tags`, records its calls and fails when it should create */
  function run({ releases = '', tags = '' }) {
    const dir = temp()
    write(dir, 'bin/gh', `#!/bin/sh
printf '%s\\n' "$*" >> "$CALLS"
case "$*" in
  *matching-refs*) printf '%s' "$TAGS" ;;
  'api --paginate'*) printf '%s' "$RELEASES" ;;
  *) exit 7 ;;
esac
`)
    chmodSync(join(dir, 'bin/gh'), 0o755)
    write(dir, 'release/SHA256SUMS', `${'a'.repeat(64)}  app.dmg\n`)
    const { status, stdout } = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', stepScript('Create the draft release')], {
      env: repoEnv({ PATH: `${join(dir, 'bin')}:${process.env.PATH}`, CALLS: join(dir, 'calls'), RELEASES: releases, TAGS: tags, RUNNER_TEMP: dir, GH_REPO: 'owner/repo', TAG: 'v1.2.0', VIS_RELEASE_VERSION: '1.2.0', GITHUB_SHA: 'c'.repeat(40), GITHUB_OUTPUT: join(dir, 'output') }),
      encoding: 'utf8',
    })
    const calls = readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n')
    expect(existsSync(join(dir, 'output'))).toBe(false)
    return { status, stdout, calls }
  }

  it.each([
    ['a draft', '5 true\n', ['ID 5, a draft']], ['a published release', '6 false\n', ['ID 6, published']], ['both', '5 true\n6 false\n', ['ID 5, a draft', 'ID 6, published']],
  ])('refuses %s of the same version and only reads', (_, releases, named) => {
    const { status, stdout, calls } = run({ releases })
    expect(status).toBe(1)
    for (const text of named) expect(stdout).toContain(`::error::A release for v1.2.0 already exists: ${text}`)
    expect(stdout).toContain('Nothing was changed')
    expect(calls).toEqual([expect.stringMatching(/^api --paginate repos\/owner\/repo\/releases/)])
  })

  it('refuses an existing tag and only reads', () => {
    const { status, stdout, calls } = run({ tags: 'refs/tags/v1.2.0\n' })
    expect(status).toBe(1)
    expect(stdout).toContain('The tag v1.2.0 exists')
    expect(calls.filter(call => !call.startsWith('api '))).toEqual([])
  })

  it('creates a draft for the commit of the run when nothing is in the way', () => {
    const { status, calls } = run({})
    expect(status).toBe(7)
    expect(calls.at(-1)).toMatch(new RegExp(`^release create v1\\.2\\.0 app\\.dmg SHA256SUMS --draft --prerelease --target ${'c'.repeat(40)} `))
  })
})
