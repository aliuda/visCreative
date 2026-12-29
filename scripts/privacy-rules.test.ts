import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { exemptions, formatFinding, identityFindings, parseReviewed, parseWords, personalTerms, PUBLIC_AGENT_EMAILS, redact, scanText, selfTestProblem } from './privacy-rules.mjs'

// Samples are assembled at runtime so this file never holds a literal that looks private.
const at = '@'
const rules = (text: string, terms?: Map<string, string>) => scanText(text, terms).map(finding => finding.rule)

describe('generic rules', () => {
  it('flags real-looking addresses, private networks, home paths and key shapes', () => {
    expect(rules(`contact jane.doe${at}corp-mail.com`)).toEqual(['email address'])
    expect(rules(`host ${[10, 2, 3, 4].join('.')} and ${[192, 168, 1, 20].join('.')}:8080 and ${[172, 20, 0, 1].join('.')}`)).toEqual(['private IPv4 address', 'private IPv4 address', 'private IPv4 address'])
    expect(rules(`tailnet ${[100, 101, 2, 3].join('.')}`)).toEqual(['private IPv4 address'])
    expect(rules(`open '${'/Users/'}jdoe/Projects/vis'`)).toEqual(['home directory path'])
    expect(rules(`cwd ${'/home/'}jdoe/work`)).toEqual(['home directory path'])
    expect(rules(`dir C:${'\\Users\\'}jdoe\\AppData`)).toEqual(['home directory path'])
    expect(rules(`key ${'sk-'}${'a'.repeat(24)}`)).toEqual(['openai-style key'])
    expect(rules(`id ${'AKIA'}${'ABCDEFGHIJKLMNOP'}`)).toEqual(['AWS access key'])
    expect(rules(`token ${'ghp_'}${'x'.repeat(36)}`)).toEqual(['GitHub token'])
    expect(rules(`-----BEGIN ${'OPENSSH '}PRIVATE KEY-----`)).toEqual(['private key block'])
  })

  it('passes placeholders, public addresses and the shapes tests use on purpose', () => {
    for (const text of [
      `me${at}example.com`, `bot${at}users.noreply.github.com`, `Co-Authored-By: Codex <noreply${at}openai.com>`,
      `git${at}github.com:owner/repo.git`, `https://key${at}api.vendor.cn/v1`, `bad${at}name.js`, `a${at}b.com`,
      `pnpm${at}10.34.9`, `${'/Users/'}creative/project`, `HOME: '${'/home/'}u'`, `(subpath "<root>${'/home/'}Library")`,
      `${'/home/'}.ssh`, 'localhost 127.0.0.1 and 0.0.0.0', 'version 1.10.0.1 of the 8.8.8.8 resolver', 'docs 192.0.2.10',
    ]) expect(rules(text), text).toEqual([])
  })

  it('honors a privacy-allow marker with a reason on the line or the line before', () => {
    const value = `jane${at}corp-mail.com`
    expect(rules(`${value} // privacy-allow: published vendor contact`)).toEqual([])
    expect(rules(`<!-- privacy-allow: published vendor contact -->\n${value}`)).toEqual([])
    expect(rules(`${value} // privacy-allow:`)).toEqual(['email address'])
  })
})

describe('personal terms', () => {
  it('reads words, takes terms back with !, ignores short terms and placeholder names', () => {
    expect(parseWords('# internal\nProjectFalcon\n!falcon\nab\n')).toEqual({ add: new Set(['projectfalcon']), remove: new Set(['falcon']) })
    const terms = personalTerms({ wordsText: 'ProjectFalcon\n!jdoe\n', automatic: [['jdoe', 'home directory name'], ['me', 'git user.name'], ['corp-host', 'git user.email']] })
    expect([...terms]).toEqual([['corp-host', 'git user.email'], ['projectfalcon', 'private-words.txt']])
  })

  it('matches case-insensitively and reports only the source of the term', () => {
    const terms = personalTerms({ wordsText: 'ProjectFalcon\n' })
    const findings = scanText('Notes about PROJECTFALCON rollout', terms)
    expect(findings).toEqual([{ rule: 'personal term', source: 'private-words.txt', line: 1 }])
    expect(formatFinding('docs/a.md', findings[0]!)).toBe('docs/a.md:1  [personal term] (private-words.txt)')
  })
})

it('requires noreply identities for commits that reach the public repository', () => {
  expect(identityFindings([{ role: 'author', email: `123+me${at}users.noreply.github.com` }, { role: 'committer', email: `noreply${at}github.com` }])).toEqual([])
  expect(identityFindings([{ role: 'author', email: `jane${at}corp-mail.com` }])).toEqual([{ rule: 'author identity is not a noreply address', source: 'public rule' }])
})

it('reports a private display name behind a noreply address, by role and without the name', () => {
  const email = `me${at}users.noreply.github.com`
  const terms = personalTerms({ wordsText: 'Jane Falcon\n' })
  expect(identityFindings([{ role: 'author', name: 'Dr. Jane Falcon', email }, { role: 'committer', name: 'GitHub', email }], terms)).toEqual([{ rule: 'personal term in the author name', source: 'private-words.txt' }])
  expect(identityFindings([{ role: 'committer', name: `jane${at}corp-mail.com`, email }])).toEqual([{ rule: 'email address in the committer name', source: 'generic rule' }])
})

it('lists marker lines, and lines under a marker only when it hides something', () => {
  const marker = `// ${'privacy-'}allow: published contact`
  expect(exemptions(`a\n  ${marker}\n  jane${at}corp-mail.com\nb`)).toEqual([{ line: 2, text: marker }, { line: 3, text: `${marker}\njane${at}corp-mail.com` }])
  expect(exemptions(`${marker}\nplain`)).toEqual([{ line: 1, text: marker }])
})

it('self-test needs the canary from the words file and a quiet control', () => {
  const terms = personalTerms({ wordsText: 'canary-7f3a\n', automatic: [['machine-name', 'home directory name']] })
  expect(selfTestProblem(terms, 'Canary-7F3A')).toBeNull()
  expect(selfTestProblem(terms, undefined)).toBeNull()
  expect(selfTestProblem(terms, 'missing-term')).toContain('canary was not found')
  expect(selfTestProblem(terms, 'machine-name')).toContain('canary was not found')
  expect(selfTestProblem(personalTerms({ wordsText: 'clean\n' }), undefined)).toContain('too general')
})

it('self-test accepts only an exact, active term, never a match of something else', () => {
  const address = [10, 2, 3, 4].join('.')
  const home = `${'/Users/'}jdoe/work`
  const words = personalTerms({ wordsText: `falcon\n${address}\ntaken-back\n!taken-back\n` })
  // A generic rule finds these without any words file
  for (const canary of [address, home, `${'sk-'}${'a'.repeat(24)}`]) expect(selfTestProblem(personalTerms(), canary), canary).toContain('canary was not found')
  expect(selfTestProblem(words, address)).toContain('also matches another rule')
  // A shorter term matches inside this one, and this one was taken back
  expect(selfTestProblem(words, 'project-falcon')).toContain('canary was not found')
  expect(selfTestProblem(words, 'taken-back')).toContain('canary was not found')
  expect(selfTestProblem(words, 'falcon')).toBeNull()
})

it('redacts every match of any rule and control characters, and leaves other text alone', () => {
  const terms = personalTerms({ wordsText: 'falcon\ncon-east\n' })
  expect(redact(`docs/Falcon/FALCON-east/jane${at}corp-mail.com/${[10, 2, 3, 4].join('.')}.md`, terms)).toBe('docs/[redacted]/[redacted]/[redacted]/[redacted].md')
  expect(redact(`${'ghp_'}${'x'.repeat(36)} ${'ghp_'}${'y'.repeat(36)}`)).toBe('[redacted] [redacted]')
  expect(redact('docs/plain.md\n::error::x\r::y', terms)).toBe('docs/plain.md\n::error::x?::y')
  expect(redact('\u0130 falcon', terms)).toBe('[redacted]')
  expect(formatFinding('docs/falcon.md', { rule: 'personal term', source: 'private-words.txt', line: 3 }, terms)).toBe('docs/[redacted].md:3  [personal term] (private-words.txt)')
})

it('reads a reviewed list as shasum prints it and refuses other lines', () => {
  const hash = 'a'.repeat(64)
  expect(parseReviewed(`# images\n\n${hash}  docs/a b.png\n`)).toEqual(new Set([hash]))
  for (const bad of [hash, `${hash} a.png`, `${hash.slice(1)}  a.png`, 'docs/a.png']) expect(() => parseReviewed(bad)).toThrow('line 1')
})

it('allows every snapshot agent email in both text and public commit identities', () => {
  for (const email of PUBLIC_AGENT_EMAILS) {
    expect(rules(`Co-Authored-By: Agent <${email}>`)).toEqual([])
    expect(identityFindings([{ role: 'author', email }])).toEqual([])
  }
})

describe('check-privacy command', () => {
  const dirs: string[] = []
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
  const script = fileURLToPath(new URL('./check-privacy.mjs', import.meta.url))

  it('fails on a message with a private term without printing the term', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vis-privacy-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'words.txt'), 'ProjectFalcon\n')
    writeFileSync(join(dir, 'message.txt'), `Ship ProjectFalcon to jane${at}corp-mail.com\n`)
    let output = ''
    let status = 0
    try {
      execFileSync(process.execPath, [script, '--message', join(dir, 'message.txt')], { env: { ...process.env, CI: '', VIS_PRIVACY_WORDS: join(dir, 'words.txt') }, encoding: 'utf8', stdio: 'pipe' })
    } catch (error: any) {
      status = error.status
      output = `${error.stdout}${error.stderr}`
    }
    expect(status).toBe(1)
    expect(output).toContain('[personal term] (private-words.txt)')
    expect(output).toContain('[email address] (generic rule)')
    expect(output.toLowerCase()).not.toContain('projectfalcon')
    expect(output).not.toContain('corp-mail')
  })
})
