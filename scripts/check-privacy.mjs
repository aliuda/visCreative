#!/usr/bin/env node
// Nothing private reaches the repository or the public mirror (RFC 0042 §1). Generic rules live in
// scripts/privacy-rules.mjs; personal terms live only on this machine, in ~/.config/vis-creative/private-words.txt.
//
//   node scripts/check-privacy.mjs                         tracked files, content and paths
//   node scripts/check-privacy.mjs --staged                what `git commit` is about to record
//   node scripts/check-privacy.mjs --message <file>        a commit message or release text (commit-msg hook)
//   node scripts/check-privacy.mjs --range <a>..<b>        every file version and message those commits introduce
//   ... --public                                           also check commit identities: noreply addresses, no private names
//   ... --repo <path>                                      check that checkout with these rules; nothing in it is executed
//
// Release and audit checks add --strict. It scans the rule files too, and reports every binary and every exemption that
// scripts/privacy-reviewed.txt does not list. Once a person has looked at one, its line from --list-unreviewed goes there.
//   --reviewed <file>                use another list, for example the one of a release controller
//   --list-unreviewed                print the lines to add, instead of the findings
// These options imply --strict:
//   --git-ref <ref>                  check the commit itself, with its message and Git objects, and refuse symlinks and submodules
//   --require-words-file             fail unless private-words.txt exists and has terms in effect, also in CI
//   --canary <term>                  prove that this term of the words file is found and that clean text is not
//   --expected-words-sha256 <hex>    fail unless the words file is exactly this one
//
// Findings name the rule, the place and the source of the term, never the matched value.
import { isUtf8 } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { exemptions, formatFinding, identityFindings, parseReviewed, parseWords, personalTerms, redact, scanLine, scanText, selfTestProblem } from './privacy-rules.mjs'

// The rules file and its tests hold the patterns and synthetic samples themselves.
const SKIP = new Set(['scripts/privacy-rules.mjs', 'scripts/privacy-rules.test.ts'])
const FILE_MODES = new Set(['100644', '100755'])
// Kept outside main, so the last error message is redacted with whatever terms were loaded.
let personal = new Map()

function main() {
  // Unknown options are refused: a misspelled --strict must not pass as an ordinary check.
  const { values: options } = parseArgs({
    options: {
      staged: { type: 'boolean' }, message: { type: 'string' }, range: { type: 'string' }, public: { type: 'boolean' }, repo: { type: 'string' },
      strict: { type: 'boolean' }, 'git-ref': { type: 'string' }, reviewed: { type: 'string' }, 'list-unreviewed': { type: 'boolean' },
      'require-words-file': { type: 'boolean' }, canary: { type: 'string' }, 'expected-words-sha256': { type: 'string' },
    },
  })
  for (const [name, value] of Object.entries(options)) if (value === '') throw new Error(`--${name} needs a value`)
  const { range, canary, 'git-ref': gitRef, 'expected-words-sha256': expectedWords } = options
  if (options.staged && (range || gitRef)) throw new Error('--staged cannot be combined with --range or --git-ref')
  if (range && (range.startsWith('-') || !/[^.]\.\.[^.]/.test(range))) throw new Error('--range must be <a>..<b>')
  if (options.public && !range && !gitRef) throw new Error('--public needs --range or --git-ref')
  const requireWords = options['require-words-file'] || canary !== undefined || expectedWords !== undefined
  const strict = options.strict || requireWords || gitRef !== undefined || options.reviewed !== undefined || options['list-unreviewed']

  const env = { ...process.env }
  // Inside a hook GIT_DIR outranks the working directory, so another checkout needs an environment without it.
  if (options.repo) for (const name of execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).split('\n')) delete env[name]
  // Replace refs could show other content than the objects that get published.
  env.GIT_NO_REPLACE_OBJECTS = '1'
  let root = options.repo ? resolve(options.repo) : fileURLToPath(new URL('..', import.meta.url))
  const gitBuffer = (args, input) => execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], { cwd: root, env, input, maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] })
  const git = (...args) => gitBuffer(args).toString('utf8')
  const quiet = fn => { try { return fn() } catch { return '' } }
  // From a subdirectory `git ls-files` would list only a part of the checkout.
  if (options.repo) root = git('rev-parse', '--show-toplevel').replace(/\r?\n$/, '')

  function terms() {
    const wordsPath = process.env.VIS_PRIVACY_WORDS ?? join(homedir(), '.config', 'vis-creative', 'private-words.txt')
    const words = existsSync(wordsPath) ? readFileSync(wordsPath) : null
    if (requireWords) {
      if (!words) throw new Error('the private words file is required but does not exist')
      // A term that a `!term` line takes back finds nothing, so it does not count
      const { add, remove } = parseWords(words.toString('utf8'))
      if (![...add].some(term => !remove.has(term))) throw new Error('the private words file is required but has no terms in effect')
      if (expectedWords && createHash('sha256').update(words).digest('hex') !== expectedWords.toLowerCase()) throw new Error('the private words file does not have the expected SHA-256')
    }
    // CI has neither words nor a personal identity; the generic rules still run there.
    if (process.env.CI && !process.env.VIS_PRIVACY_WORDS && !requireWords) return personalTerms()
    return personalTerms({
      wordsText: words?.toString('utf8') ?? '',
      automatic: [
        [quiet(() => git('config', 'user.email')).trim(), 'git user.email'],
        [quiet(() => git('config', 'user.name')).trim(), 'git user.name'],
        [basename(homedir()), 'home directory name'],
      ],
    })
  }

  const findings = new Set()
  const report = (where, list) => { for (const finding of list) findings.add(formatFinding(where, finding, personal)) }
  personal = terms()
  if (requireWords) {
    const problem = selfTestProblem(personal, canary)
    if (problem) throw new Error(`self-test failed: ${problem}`)
  }

  const reviewedPath = options.reviewed ?? fileURLToPath(new URL('./privacy-reviewed.txt', import.meta.url))
  // Without its default list the strict check reports everything, so only a list someone named has to exist
  const reviewed = strict && (options.reviewed || existsSync(reviewedPath)) ? parseReviewed(readFileSync(reviewedPath, 'utf8')) : new Set()
  const audited = { binary: new Set(), exemption: new Set() }
  const unreviewed = new Set()
  function audit(kind, content, where, line) {
    const hash = createHash('sha256').update(content).digest('hex')
    const place = redact(`${where}${line ? `:${line}` : ''}`, personal)
    audited[kind].add(place)
    if (reviewed.has(hash)) return
    unreviewed.add(`${hash}  ${place}`)
    report(where, [{ rule: `unreviewed ${kind}`, source: 'strict rule', line }])
  }

  function scanDocument(where, text) {
    report(where, scanText(text, personal))
    if (strict) for (const exemption of exemptions(text, personal)) audit('exemption', exemption.text, where, exemption.line)
  }

  /** `commit` is set for a version of the file that a range introduces, which the final tree may no longer have. */
  function scanFile(path, read, commit) {
    if (SKIP.has(path) && !strict) return
    const where = `${commit ? `commit ${commit.slice(0, 12)} ` : ''}${path}`
    report(`${where} (path)`, scanLine(path, personal))
    const content = read()
    if (content.subarray(0, 8000).includes(0) || strict && !isUtf8(content)) {
      if (strict) audit('binary', content, where)
      return
    }
    // A NUL further on is no reason to skip the file, and must not split a value either
    scanDocument(where, content.toString('utf8').replaceAll('\0', ''))
  }

  const commitOf = ref => git('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).trim()

  /** Raw blobs by object id, without the filters or text conversions a checkout's configuration can name. */
  function readBlobs(ids) {
    const blobs = new Map()
    const unique = [...new Set(ids)]
    for (let i = 0; i < unique.length; i += 200) {
      const output = gitBuffer(['cat-file', '--batch'], unique.slice(i, i + 200).join('\n') + '\n')
      for (let at = 0; at < output.length;) {
        const end = output.indexOf(10, at)
        const [id, type, size] = output.toString('utf8', at, end).split(' ')
        if (type !== 'blob') throw new Error(`cannot read Git object ${id}`)
        blobs.set(id, output.subarray(end + 1, end + 1 + Number(size)))
        at = end + 2 + Number(size)
      }
    }
    return blobs
  }

  function scanObjects(entries) {
    const isBlob = ({ mode }) => mode !== '160000'
    const blobs = readBlobs(entries.filter(isBlob).map(({ id }) => id))
    for (const entry of entries) {
      if (strict && !FILE_MODES.has(entry.mode)) report(entry.commit ? `commit ${entry.commit.slice(0, 12)} ${entry.path}` : entry.path, [{ rule: `file mode ${entry.mode} is not allowed`, source: 'strict rule' }])
      scanFile(entry.path, () => isBlob(entry) ? blobs.get(entry.id) : Buffer.alloc(0), entry.commit)
    }
  }

  /** Messages and, for --public, identities. NUL separates everything, because a message cannot contain one. */
  function scanCommits(...revisions) {
    const fields = git('log', '-z', '--no-show-signature', '--encoding=UTF-8', '--format=%H%x00%an%x00%ae%x00%cn%x00%ce%x00%B', ...revisions).split('\0')
    for (let i = 0; i + 5 < fields.length; i += 6) {
      const [hash, authorName, author, committerName, committer, message] = fields.slice(i, i + 6)
      const where = `commit ${hash.slice(0, 12)}`
      scanDocument(`${where} (message)`, message)
      if (options.public) report(where, identityFindings([{ role: 'author', name: authorName, email: author }, { role: 'committer', name: committerName, email: committer }], personal))
    }
  }

  /** The file versions one commit introduces; for a merge, those that no parent has. */
  function introduced(commit) {
    // One colon, old mode and old id for each parent, then the new ones: `:<modes> <ids> <status>`, then the path.
    const fields = git('diff-tree', '--root', '-r', '-c', '--raw', '--no-abbrev', '--no-renames', '--no-commit-id', '-z', commit).split('\0')
    const entries = []
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const parents = /^:+/.exec(fields[i])[0].length
      const parts = fields[i].slice(parents).split(' ')
      const mode = parts[parents]
      if (mode !== '000000') entries.push({ mode, id: parts[2 * parents + 1], path: fields[i + 1], commit })
    }
    return entries
  }

  if (options.staged) {
    const paths = git('diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR').split('\0').filter(Boolean)
    for (const path of paths) scanFile(path, () => gitBuffer(['cat-file', 'blob', `:${path}`]))
  }
  if (gitRef) {
    const commit = commitOf(gitRef)
    if (range && commitOf(range.slice(range.lastIndexOf('..') + 2)) !== commit) throw new Error('--range must end at --git-ref')
    scanObjects(git('ls-tree', '-r', '-z', '--full-tree', commit).split('\0').filter(Boolean).map(line => {
      const [, mode, id, path] = /^(\d+) \w+ (\w+)\t([^]*)$/.exec(line)
      return { mode, id, path }
    }))
    scanCommits('-1', commit)
  }
  if (range) {
    // Every revision, because a value that a later one removes is still published with the history
    const commits = git('rev-list', range).split('\n').filter(Boolean)
    scanObjects(commits.flatMap(introduced))
    if (commits.length) scanCommits(range)
  }
  if (!options.staged && !gitRef && !range && !options.message) {
    for (const path of git('ls-files', '-z').split('\0').filter(Boolean)) {
      const file = join(root, path)
      if (existsSync(file)) scanFile(path, () => readFileSync(file))
    }
  }
  if (options.message) scanDocument(`message ${basename(options.message)}`, readFileSync(options.message, 'utf8'))

  if (options['list-unreviewed']) {
    for (const line of unreviewed) console.log(line)
    return
  }
  // The places, so a reviewer sees what the check accepted and not only that it did
  if (strict) {
    for (const place of audited.exemption) console.log(`  exemption at ${place}`)
    console.log(`Audited ${audited.exemption.size} exemptions and ${audited.binary.size} binaries: ${unreviewed.size} not reviewed`)
  }
  if (findings.size) {
    console.error(`Privacy check failed (${findings.size}). Values are not printed; open each place to see what matched.`)
    console.error('Remove the value, use a placeholder (me@example.com, <project dir>), or add `privacy-allow: <reason>` on the line for a public value.')
    if (unreviewed.size) console.error('For each unreviewed place, look at it, then add its line from --list-unreviewed to scripts/privacy-reviewed.txt.')
    for (const line of findings) console.error(`  ${line}`)
    process.exitCode = 1
    return
  }
  console.log(`Privacy check passed${personal.size ? ` (${personal.size} personal terms)` : ' (generic rules only)'}${strict ? ', strict' : ''}`)
}

try { main() }
catch (error) {
  console.error(`Privacy check could not run: ${redact(error.message, personal)}`)
  process.exitCode = 1
}
