#!/usr/bin/env node
// Publish a verified commit of the archive as the next snapshot on the public mirror (RFC 0042 §2).
// The snapshot has the source tree, one parent (the mirror's current tip) and a noreply identity, so the mirror
// is a linear series of snapshots that shares no history with the archive.
//
//   node scripts/release-public.mjs --message <file>            dry run: build and check the snapshot, print it
//   node scripts/release-public.mjs --message <file> --push     also push after typing the confirmation
//
// Options: --source <ref> (default main), --since <ref> (default local refs/vis/public-snapshot),
// --remote <name> (default public, or VIS_PUBLIC_REMOTE).
// Identity: ~/.config/vis-creative/release.json, {"name": "...", "email": "...@users.noreply.github.com"}.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { identityFindings, PUBLIC_AGENT_EMAILS } from './privacy-rules.mjs'

export const SNAPSHOT_SOURCE_REF = 'refs/vis/public-snapshot'

export function snapshotSince(git, sourceCommit, override) {
  let sinceCommit
  try { sinceCommit = git(['rev-parse', '--verify', '--end-of-options', `${override ?? SNAPSHOT_SOURCE_REF}^{commit}`]) }
  catch {
    throw new Error(override
      ? 'cannot resolve --since to an archive commit'
      : `no previous archive source at ${SNAPSHOT_SOURCE_REF}; seed it with git update-ref or pass --since <ref>`)
  }
  try { git(['merge-base', '--is-ancestor', sinceCommit, sourceCommit]) }
  catch { throw new Error('the previous archive source must be an ancestor of --source; pass --since <ref> to correct the range') }
  return sinceCommit
}

/** What every published credit calls its Agent. The mirror says that an assistant helped, never which model, version or bot. */
export const PUBLIC_AGENT_NAME = 'AI Assistant'
/** Written here and never copied, so nothing an archive trailer says besides its approved address can reach the mirror. */
const publicTrailer = email => `Co-Authored-By: ${PUBLIC_AGENT_NAME} <${email}>`

export function snapshotCoauthors(git, sinceCommit, sourceCommit) {
  // Keep bodies as well as Git's parsed trailers: malformed candidates still count, but body text never earns a credit.
  const records = git(['log', '--format=%B%x00%(trailers:only,unfold=false)%x00', `${sinceCommit}..${sourceCommit}`]).split('\0')
  const emails = new Set()
  let excluded = 0
  let duplicates = 0
  for (let i = 0; i + 1 < records.length; i += 2) {
    const candidates = records[i].split(/\r?\n/).filter(line => /^[ \t]*Co-Authored-By\b/i.test(line))
    excluded += candidates.length
    // Git normalizes separator spacing. Count each original once, so a body example does not pass for a trailer.
    const normalized = line => line.replace(/^([^:]+):[ \t]*/, '$1: ').trimEnd()
    const originals = new Map()
    for (const line of candidates) originals.set(normalized(line), (originals.get(normalized(line)) ?? 0) + 1)
    for (const parsed of records[i + 1].split(/\r?\n(?![ \t])/)) {
      if (!/^Co-Authored-By:/i.test(parsed) || /[\r\n]/.test(parsed)) continue
      const line = normalized(parsed)
      const left = originals.get(line) ?? 0
      if (!left) continue
      originals.set(line, left - 1)
      const email = /^Co-Authored-By:[ \t]+[^<>\x00-\x1f\x7f]*[^<>\s\x00-\x1f\x7f][ \t]+<([^<>\s]+)>$/i.exec(line)?.[1].toLowerCase()
      if (!email || !PUBLIC_AGENT_EMAILS.has(email)) continue
      excluded--
      if (emails.has(email)) duplicates++
      emails.add(email)
    }
  }
  // Lexical order is independent of the machine's locale and of the order of the commits.
  return { trailers: [...emails].sort().map(publicTrailer), excluded, duplicates }
}

const TRAILER = /^[\s>*+-]*(?:[a-z]+-)*(?:[a-z]+ed|written|built|made|off)-by\s*:/i
const FOOTER = /^\s*([-*+]\s+)?([^\p{L}\p{N}]*)(?:th(?:is|e)\s+[\w-]+(?:\s+\w+)?\s+(?:was|were|is)\s+)?((?:co-?)?(?:generated|built|created|written|authored|made|produced|drafted|developed|assisted|powered))\s+(?:with|by|using|via)\b\s*:?\s*(.+)$/iu
const NAME = /^["'`*_(]*(?:the\s+|an?\s+)?(?:(?:help|assistance)\s+(?:of|from)\s+(?:the\s+|an?\s+)?)?(?:\[|\p{Lu}|[\w.-]*\d|(?:ai|llm|assistants?)\b)/u

/**
 * Whether the summary says who or what made it. That is a line of its own that begins with such words and goes on with a name.
 * The same words are ordinary prose in the middle of a sentence, and in a list item that goes on to say something.
 */
function creditsItself(message) {
  const lines = message.split(/\r?\n/)
  return lines.some((line, i) => {
    if (TRAILER.test(line)) return true
    const [, bullet, mark, verb, rest] = FOOTER.exec(line) ?? []
    if (!rest) return false
    // A wrapped sentence can put these words at the start of a line, but not in capitals
    const begins = bullet || mark || /^\p{Lu}/u.test(verb) || !lines[i - 1]?.trim()
    if (!begins) return false
    const words = rest.replace(/[\s.)*_]+$/, '').split(/\s+/)
    if (!NAME.test(rest)) return !bullet && words.length === 1
    return !bullet || rest.startsWith('[') || words.every(word => /^[("'`]*(?:[\p{Lu}\d]|(?:the|an?|ai|llm|assistants?|and|v\d)\b)/u.test(word) && !/[,:;]$/.test(word))
  })
}

/** Work-tracking identifiers: ctx_0123abcd, "session_id = 0123…", "Task ID: 0123", "item #12" and "dispatch: 0123abcd", however they are spaced. */
const GAP = String.raw`[^\S\r\n]*`
const IDENTIFIER = new RegExp([
  String.raw`\b(?:task|ctx|msg|dispatch|run|session|item)_[0-9a-f]{8,}\b`,
  String.raw`(?:\b|_)(?:task|ctx|context|msg|message|dispatch|run|session|item)(?:${GAP}|[_-])id["'\x60]?${GAP}[:=]${GAP}["'\x60<(]*(?=[\w-]*\d)[\w-]+`,
  String.raw`\b(?:task|ctx|dispatch|run|session|item)${GAP}[:=]${GAP}["'\x60<(]*(?=[0-9a-f-]*\d)[0-9a-f]{8,}\b`,
  String.raw`\b(?:task|dispatch|session|item)${GAP}(?:#|(?:number|no\.?)${GAP}[:=#]?)${GAP}\d+\b`,
].join('|'), 'i')

/** What a release summary may not carry: credits come only from publicTrailer, and work-tracking identifiers are internal. */
const SUMMARY_RULES = [['its own attribution', creditsItself], ['a dispatch identifier', message => IDENTIFIER.test(message)]]

export function snapshotMessage(message, trailers) {
  // Names the rule, never the matched text, like the privacy check.
  for (const [rule, matches] of SUMMARY_RULES) if (matches(message)) throw new Error(`the release summary contains ${rule}; remove it`)
  const approved = new Set([...PUBLIC_AGENT_EMAILS].map(publicTrailer))
  if (trailers.some(trailer => !approved.has(trailer))) throw new Error('a snapshot credit is not one of the generic public trailers')
  return trailers.length ? `${message.trimEnd()}\n\n${trailers.join('\n')}\n` : message
}

async function main() {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const args = process.argv.slice(2)
  const value = name => {
    const i = args.indexOf(name)
    if (i < 0) return undefined
    if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`${name} needs a value`)
    return args[i + 1]
  }
  const git = (cmd, env, input) => execFileSync('git', cmd, { cwd: root, encoding: 'utf8', input, env: { ...process.env, ...env }, maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] }).trim()
  const fail = message => { throw new Error(message) }

  const source = value('--source') ?? 'main'
  const remote = value('--remote') ?? process.env.VIS_PUBLIC_REMOTE ?? 'public'
  const messageFile = value('--message')
  if (!messageFile || !existsSync(messageFile)) fail('--message <file> is required: a release summary written for the public')

  // The snapshot must be exactly what was verified: a clean checkout of the source ref.
  // Explicit, because status.showUntrackedFiles can hide new files
  if (git(['status', '--porcelain', '--untracked-files=all'])) fail('the working tree has uncommitted changes')
  const sourceCommit = git(['rev-parse', '--verify', '--end-of-options', `${source}^{commit}`])
  if (git(['rev-parse', 'HEAD']) !== sourceCommit) fail(`check out ${source} first; the privacy check scans the working tree`)
  const sinceCommit = snapshotSince(git, sourceCommit, value('--since'))
  const coauthors = snapshotCoauthors(git, sinceCommit, sourceCommit)
  const message = snapshotMessage(readFileSync(messageFile, 'utf8'), coauthors.trailers)

  const identityPath = join(homedir(), '.config', 'vis-creative', 'release.json')
  if (!existsSync(identityPath)) fail(`no release identity; create ${identityPath} with a noreply name and email`)
  const identity = JSON.parse(readFileSync(identityPath, 'utf8'))
  if (!identity.name || identityFindings([{ role: 'release', email: String(identity.email ?? '') }]).length) fail('the release identity must have a name and a noreply email')

  git(['fetch', '--quiet', remote])
  const parent = git(['rev-parse', '--verify', `${remote}/main^{commit}`])
  const tree = git(['rev-parse', `${sourceCommit}^{tree}`])
  if (git(['rev-parse', `${parent}^{tree}`]) === tree) {
    console.log('The public mirror already has this tree; nothing to publish.')
    return
  }

  const env = { GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email, GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email }
  const snapshot = git(['commit-tree', tree, '-p', parent, '-F', '-'], env, message)

  // Whole tree with both layers, then the snapshot's changed files, final message and identity as the mirror will see them.
  const check = extra => {
    try { execFileSync(process.execPath, [join(root, 'scripts/check-privacy.mjs'), ...extra], { cwd: root, stdio: 'inherit', env: { ...process.env, CI: '' } }) }
    catch { fail('privacy check failed; nothing was pushed') }
  }
  check([])
  check(['--range', `${parent}..${snapshot}`, '--public'])

  const stat = git(['diff', '--shortstat', parent, snapshot])
  console.log(`\nSnapshot ${snapshot.slice(0, 12)} of ${source} (${sourceCommit.slice(0, 12)})`)
  console.log(`  parent  ${remote}/main ${parent.slice(0, 12)}`)
  console.log(`  author  ${identity.name} (noreply)`)
  console.log(`  change  ${stat}`)
  console.log(`  coauthors  ${coauthors.trailers.length} added; ${coauthors.excluded} excluded (unapproved or malformed); ${coauthors.duplicates} duplicates omitted`)
  for (const trailer of coauthors.trailers) console.log(`    ${trailer}`)

  if (!args.includes('--push')) {
    console.log('\nDry run: nothing was pushed. Add --push to publish.')
    return
  }
  if (!process.stdin.isTTY) fail('--push needs an interactive terminal to confirm')
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await rl.question(`\nType "publish" to push this snapshot to ${remote}/main: `)
  rl.close()
  if (answer.trim() !== 'publish') fail('not confirmed; nothing was pushed')
  execFileSync('git', ['push', remote, `${snapshot}:refs/heads/main`], { cwd: root, stdio: 'inherit' })
  try { git(['update-ref', SNAPSHOT_SOURCE_REF, sourceCommit]) }
  catch { fail(`snapshot published, but the local archive source was not recorded; run git update-ref ${SNAPSHOT_SOURCE_REF} ${sourceCommit} before the next release`) }
  console.log(`Published ${snapshot.slice(0, 12)} to ${remote}/main; recorded the archive source locally.`)
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main() }
  catch (error) {
    console.error(`release-public: ${error.message}`)
    process.exitCode = 1
  }
}
