// Privacy rules for scripts/check-privacy.mjs (RFC 0042 §1). Pure functions, so tests can drive them without git.
// A finding names the rule and where it matched, never the matched value: the check's own output must not leak it.

/** Hosts that only ever appear as placeholders (RFC 2606, RFC 6761) or are published on purpose. */
const PLACEHOLDER_EMAIL_DOMAINS = /(^|\.)(example\.(com|org|net)|example|test|invalid|localhost|users\.noreply\.github\.com)$/i
/** The only agent addresses that archive co-author trailers may contribute to public snapshots; names are never copied. */
export const PUBLIC_AGENT_EMAILS = new Set(['noreply@anthropic.com', 'noreply@openai.com'])
/** Addresses published on purpose: attribution trailers and the SSH user every GitHub remote uses. */
const PUBLIC_EMAILS = new Set([...PUBLIC_AGENT_EMAILS, 'noreply@github.com', 'git@github.com'])
/** Home-directory names tests and docs use as placeholders. */
const PLACEHOLDER_USERS = new Set(['creative', 'me', 'you', 'user', 'username', 'name', 'example', 'alice', 'bob', 'test', 'runner', 'someone', 'shared', 'public', 'guest', 'default'])

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g
const IPV4 = /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d.]*\d)/g
// Only a path that starts at the root: `<root>/home/...` in a test is a fake home inside a temporary directory.
const HOME = /(?<![\w>.~-])(?:\/Users\/|\/home\/|[A-Za-z]:\\{1,2}Users\\{1,2})([^/\\\s'"`<>$*{}()[\],:;]+)/g
const SECRETS = [
  ['openai-style key', /\bsk-[A-Za-z0-9_-]{20,}/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ['Slack token', /\bxox[abpr]-[A-Za-z0-9-]{10,}/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['private key block', /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/],
]
/** A line carrying this marker (or following a line that does) is exempt; the marker must give a reason. */
export const ALLOW_MARKER = /privacy-allow:\s*\S/

/** Code file extensions: `bad@name.js` is a file name in a test, not an address. */
const FILE_EXTENSIONS = new Set(['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'json', 'md', 'css', 'html', 'png', 'jpg', 'svg', 'mp4', 'wav', 'yml', 'yaml', 'txt', 'sh', 'py'])

export function isPublicEmail(address) {
  const lower = address.toLowerCase()
  const [local = '', domain = ''] = lower.split('@')
  const labels = domain.split('.')
  // Throwaway test values such as a@b.com have one-letter parts.
  if (local.length <= 1 || (labels.at(-2) ?? '').length <= 1) return true
  return PUBLIC_EMAILS.has(lower) || PLACEHOLDER_EMAIL_DOMAINS.test(domain) || FILE_EXTENSIONS.has(labels.at(-1) ?? '')
}

function isPrivateIpv4(parts) {
  const [a, b, c, d] = parts.map(Number)
  if ([a, b, c, d].some(n => n > 255)) return false
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
}

/**
 * Parse private-words.txt: one term per line, `#` comments, and `!term` lines that take a term back
 * (an automatic term that is also an ordinary word). Terms shorter than three characters are ignored.
 */
export function parseWords(text) {
  const add = new Set()
  const remove = new Set()
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('!')) remove.add(line.slice(1).trim().toLowerCase())
    else if (line.length >= 3) add.add(line.toLowerCase())
  }
  return { add, remove }
}

/**
 * Build the personal term list. Each term keeps its source so a finding can say where it came from.
 * `automatic` holds machine values the check adds on its own (git identity, home directory name).
 */
export function personalTerms({ wordsText = '', automatic = [] } = {}) {
  const { add, remove } = parseWords(wordsText)
  const terms = new Map()
  for (const [term, source] of automatic) {
    const lower = term?.trim().toLowerCase()
    if (lower && lower.length >= 3 && !PLACEHOLDER_USERS.has(lower) && !remove.has(lower)) terms.set(lower, source)
  }
  for (const term of add) if (!remove.has(term)) terms.set(term, 'private-words.txt')
  return terms
}

/** Every match in one line with its position. `repeat` marks further occurrences of a key or term already matched. */
function matchesIn(line, terms) {
  const found = []
  const add = (rule, source, index, length, repeat = false) => found.push({ rule, source, index, end: index + length, repeat })
  for (const match of line.matchAll(EMAIL)) {
    // `scheme://user@host` is URL userinfo (tests of endpoints that must refuse credentials), not an address.
    if (line.slice(Math.max(0, match.index - 3), match.index) === '://') continue
    if (!isPublicEmail(match[0])) add('email address', 'generic rule', match.index, match[0].length)
  }
  for (const match of line.matchAll(IPV4)) if (isPrivateIpv4(match.slice(1, 5))) add('private IPv4 address', 'generic rule', match.index, match[0].length)
  for (const match of line.matchAll(HOME)) {
    const name = match[1]
    // Dot directories (/home/.ssh) are policy paths, and one- or two-letter names (/home/u) are placeholders.
    if (name.startsWith('.') || name.length <= 2 || PLACEHOLDER_USERS.has(name.toLowerCase())) continue
    add('home directory path', 'generic rule', match.index, match[0].length)
  }
  for (const [rule, pattern] of SECRETS) [...line.matchAll(new RegExp(pattern, 'g'))].forEach((match, i) => add(rule, 'generic rule', match.index, match[0].length, i > 0))
  const lower = line.toLowerCase()
  for (const [term, source] of terms) for (let at = lower.indexOf(term), i = 0; at >= 0; at = lower.indexOf(term, at + 1), i++) add('personal term', source, at, term.length, i > 0)
  return found
}

/** Generic and personal findings for one line of text; `public` adds nothing here (identities are checked separately). */
export function scanLine(line, terms = new Map()) {
  return matchesIn(line, terms).filter(({ repeat }) => !repeat).map(({ rule, source }) => ({ rule, source }))
}

/** The same text without the values the rules match, for output: a file name or an error message can hold one too. */
export function redact(text, terms = new Map()) {
  return text.split(/\r?\n/).map(line => {
    const found = matchesIn(line, terms).sort((a, b) => a.index - b.index)
    // Lowercasing can change the length of some letters, and then positions of terms do not fit the original
    if (found.length && line.toLowerCase().length !== line.length) return '[redacted]'
    let result = ''
    let at = 0
    for (const { index, end } of found) {
      if (index >= at) result += `${line.slice(at, index)}[redacted]`
      at = Math.max(at, end)
    }
    // Control characters could start a line of their own, which a CI log reads as a command
    return (result + line.slice(at)).replace(/[\x00-\x1f\x7f]/g, '?')
  }).join('\n')
}

/** Scan a text (file, message or path list); returns findings with 1-based line numbers. */
export function scanText(text, terms = new Map()) {
  const lines = text.split(/\r?\n/)
  const findings = []
  lines.forEach((line, index) => {
    if (ALLOW_MARKER.test(line) || ALLOW_MARKER.test(lines[index - 1] ?? '')) return
    for (const finding of scanLine(line, terms)) findings.push({ ...finding, line: index + 1 })
  })
  return findings
}

/**
 * What a text exempts: each line with a marker, and each line under one that would be a finding without it. `text` holds
 * both lines for the second kind, so a review of one value never covers another value under the same marker.
 */
export function exemptions(text, terms = new Map()) {
  const lines = text.split(/\r?\n/).map(line => line.trim())
  return lines.flatMap((line, index) => {
    if (ALLOW_MARKER.test(line)) return [{ line: index + 1, text: line }]
    const above = lines[index - 1] ?? ''
    return ALLOW_MARKER.test(above) && scanLine(line, terms).length ? [{ line: index + 1, text: `${above}\n${line}` }] : []
  })
}

/** Parse the list of reviewed binaries and exemptions: `<sha256>  <place>` lines as shasum prints them, and `#` comments. */
export function parseReviewed(text) {
  const reviewed = new Set()
  text.split(/\r?\n/).forEach((line, index) => {
    if (!line.trim() || line.startsWith('#')) return
    const hash = /^([0-9a-f]{64}) {2}\S/.exec(line)?.[1]
    if (!hash) throw new Error(`line ${index + 1} of the reviewed list is not "<sha256>  <place>"`)
    reviewed.add(hash)
  })
  return reviewed
}

/**
 * Why the personal layer cannot be trusted, or null. The canary must itself be a term of the words file and be found as one:
 * a match of a generic rule, of a shorter term or of an automatic term would not prove that the file is active.
 */
export function selfTestProblem(terms, canary) {
  const isWord = ({ rule, source }) => rule === 'personal term' && source === 'private-words.txt'
  if (scanText('0 clean control 0', terms).length) return 'the clean control was reported; a term in the words file is too general'
  if (canary === undefined) return null
  const found = scanText(`0 ${canary} 0`, terms)
  if (terms.get(canary.trim().toLowerCase()) !== 'private-words.txt' || !found.some(isWord)) return 'the canary was not found as a term of the words file'
  if (!found.every(isWord)) return 'the canary also matches another rule, so it does not prove that the words file works'
  return null
}

/** A commit identity reaching the public repository must be a noreply address without a private name (RFC 0042 §1, §2). */
export function identityFindings(identities, terms = new Map()) {
  return identities.flatMap(({ role, email, name = '' }) => [
    ...(/@(users\.)?noreply\.github\.com$/i.test(email) || PUBLIC_EMAILS.has(email.toLowerCase()) ? [] : [{ rule: `${role} identity is not a noreply address`, source: 'public rule' }]),
    ...scanLine(name, terms).map(({ rule, source }) => ({ rule: `${rule} in the ${role} name`, source })),
  ])
}

/** Render findings without values: `where  [rule] (source)`. The place is redacted too, because a path can hold a value. */
export function formatFinding(where, { rule, source, line }, terms) {
  return `${redact(where, terms)}${line ? `:${line}` : ''}  [${rule}] (${source})`
}
