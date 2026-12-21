// RFC 0059 slice 1C: one Markdown subset and one AST behind every export (Markdown, plain text, DOCX, print HTML).
// It covers exactly what the editor produces; anything else stays literal text. Raw HTML is never interpreted: it is
// text here, and each renderer escapes text. Zero dependencies, so the client's chapter copy runs the same code.

export type MdInline =
  | { type: 'text'; text: string }
  | { type: 'strong'; children: MdInline[] }
  | { type: 'em'; children: MdInline[] }
  | { type: 'code'; text: string }
  | { type: 'link'; children: MdInline[]; url: string }
  | { type: 'br' }

export type MdListItem = { checked: boolean | null; blocks: MdBlock[] }
export type MdBlock =
  | { type: 'heading'; level: number; inline: MdInline[] }
  | { type: 'paragraph'; inline: MdInline[] }
  | { type: 'quote'; blocks: MdBlock[] }
  | { type: 'list'; ordered: boolean; start: number; items: MdListItem[] }
  | { type: 'sceneBreak' }
  | { type: 'code'; text: string }

const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/
const SCENE_BREAK = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/
const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/
const QUOTE = /^ {0,3}> ?(.*)$/
const LIST_ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])(?:[ \t]+(.*))?$/
const blank = (line: string) => line.trim() === ''

/** Parse a chapter body. Line endings are normalized and tabs in leading indentation count as four spaces. */
export function parseMarkdown(source: string): MdBlock[] {
  return parseBlocks(source.replace(/\r\n?/g, '\n').split('\n').map(expandIndent), 0)
}

function expandIndent(line: string) {
  const match = /^[ \t]+/.exec(line)
  if (!match) return line
  let width = 0
  for (const char of match[0]) width = char === '\t' ? width + 4 - (width % 4) : width + 1
  return ' '.repeat(width) + line.slice(match[0].length)
}

const indentOf = (line: string) => line.length - line.trimStart().length

function startsBlock(line: string) {
  return HEADING.test(line) || SCENE_BREAK.test(line) || FENCE.test(line) || QUOTE.test(line) || (LIST_ITEM.test(line) && !blank(LIST_ITEM.exec(line)![3] ?? ''))
}

function parseBlocks(lines: string[], depth: number): MdBlock[] {
  const blocks: MdBlock[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (blank(line)) { i++; continue }
    const fence = FENCE.exec(line)
    if (fence && !(fence[2]![0] === '`' && fence[3]!.includes('`'))) {
      const marker = fence[2]!
      const body: string[] = []
      i++
      while (i < lines.length && !new RegExp(`^ {0,3}${marker[0] === '`' ? '`' : '~'}{${marker.length},}[ \\t]*$`).test(lines[i]!)) {
        body.push(lines[i]!.slice(Math.min(fence[1]!.length, indentOf(lines[i]!))))
        i++
      }
      i++
      blocks.push({ type: 'code', text: body.join('\n') })
      continue
    }
    const heading = HEADING.exec(line)
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1]!.length, inline: parseInline(heading[2] ?? '') })
      i++
      continue
    }
    if (SCENE_BREAK.test(line)) { blocks.push({ type: 'sceneBreak' }); i++; continue }
    if (QUOTE.test(line) && depth < 16) {
      const inner: string[] = []
      while (i < lines.length && !blank(lines[i]!)) {
        const quoted = QUOTE.exec(lines[i]!)
        if (quoted) inner.push(quoted[1]!)
        // Lazy continuation: a plain line right after quoted text continues its paragraph
        else if (!startsBlock(lines[i]!)) inner.push(lines[i]!)
        else break
        i++
      }
      blocks.push({ type: 'quote', blocks: parseBlocks(inner, depth + 1) })
      continue
    }
    const item = LIST_ITEM.exec(line)
    if (item && depth < 16) {
      const parsed = parseList(lines, i, depth)
      blocks.push(parsed.block)
      i = parsed.next
      continue
    }
    const text: string[] = [line.trim()]
    i++
    while (i < lines.length && !blank(lines[i]!) && !startsBlock(lines[i]!)) text.push(lines[i++]!.trim())
    blocks.push({ type: 'paragraph', inline: parseInline(text.join('\n')) })
  }
  return blocks
}

function parseList(lines: string[], from: number, depth: number): { block: MdBlock; next: number } {
  const first = LIST_ITEM.exec(lines[from]!)!
  const ordered = /\d/.test(first[2]!)
  const delimiter = ordered ? first[2]!.slice(-1) : first[2]!
  const baseIndent = first[1]!.length
  const items: MdListItem[] = []
  let i = from
  while (i < lines.length) {
    const match = LIST_ITEM.exec(lines[i]!)
    if (!match || match[1]!.length !== baseIndent || (ordered ? !/\d/.test(match[2]!) || match[2]!.slice(-1) !== delimiter : match[2] !== delimiter)) break
    const content = baseIndent + match[2]!.length + 1
    const body: string[] = [match[3] ?? '']
    i++
    let lastBlank = false
    while (i < lines.length) {
      const line = lines[i]!
      if (blank(line)) {
        // A blank line ends the item unless indented content or another item follows
        const next = lines.slice(i + 1).find(candidate => !blank(candidate))
        if (next === undefined || indentOf(next) < content) break
        body.push('')
        lastBlank = true
        i++
        continue
      }
      if (indentOf(line) >= content) { body.push(line.slice(content)); lastBlank = false; i++; continue }
      if (!lastBlank && !startsBlock(line)) { body.push(line.trim()); i++; continue }
      break
    }
    let checked: boolean | null = null
    const task = /^\[([ xX])\][ \t]+/.exec(body[0]!)
    if (task) { checked = task[1] !== ' '; body[0] = body[0]!.slice(task[0].length) }
    items.push({ checked, blocks: parseBlocks(body, depth + 1) })
    // Blank lines between items do not end the list
    while (i < lines.length && blank(lines[i]!)) {
      const next = lines.slice(i).find(candidate => !blank(candidate))
      const nextItem = next !== undefined ? LIST_ITEM.exec(next) : null
      if (!nextItem || nextItem[1]!.length !== baseIndent) break
      i++
    }
  }
  return { block: { type: 'list', ordered, start: ordered ? Number.parseInt(first[2]!, 10) : 1, items }, next: i }
}

// -- Inline -------------------------------------------------------------

const ASCII_PUNCTUATION = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/
// Han, kana, Hangul, CJK symbols and full-width forms count as letters, so emphasis next to CJK punctuation still
// opens and closes: strong around a corner-bracket quote followed by Han text is strong in the editor and must be
// strong in every export.
const CJK = /[\u2E80-\u2FFF\u3000-\u303F\u3040-\u30FF\u3100-\u31FF\u3200-\u9FFF\uA960-\uA97F\uAC00-\uD7FF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/
const isWhitespace = (char: string | undefined) => char === undefined || /\s/u.test(char)
const isPunctuation = (char: string | undefined) => char !== undefined && !CJK.test(char) && (ASCII_PUNCTUATION.test(char) || /\p{P}|\p{S}/u.test(char))

type Token = { kind: 'text'; text: string } | { kind: 'delim'; count: number; open: boolean; close: boolean; origCount: number } | { kind: 'node'; node: MdInline }

/** Inline Markdown: escapes, code spans, links, `*` emphasis with flanking rules; `_` stays literal (it is common in CJK). */
export function parseInline(source: string): MdInline[] {
  const tokens: Token[] = []
  let text = ''
  const flush = () => { if (text) { tokens.push({ kind: 'text', text }); text = '' } }
  for (let i = 0; i < source.length;) {
    const char = source[i]!
    if (char === '\\' && i + 1 < source.length && ASCII_PUNCTUATION.test(source[i + 1]!)) { text += source[i + 1]; i += 2; continue }
    if (char === '\\' && source[i + 1] === '\n') { flush(); tokens.push({ kind: 'node', node: { type: 'br' } }); i += 2; continue }
    if (char === '\n') {
      text = text.replace(/ +$/, '')
      flush()
      tokens.push({ kind: 'node', node: { type: 'br' } })
      i++
      while (source[i] === ' ') i++
      continue
    }
    if (char === '`') {
      let run = 1
      while (source[i + run] === '`') run++
      const close = findBacktickRun(source, i + run, run)
      if (close >= 0) {
        let code = source.slice(i + run, close).replace(/\n/g, ' ')
        if (code.length > 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim()) code = code.slice(1, -1)
        flush()
        tokens.push({ kind: 'node', node: { type: 'code', text: code } })
        i = close + run
        continue
      }
      text += source.slice(i, i + run)
      i += run
      continue
    }
    if (char === '[') {
      const link = matchLink(source, i)
      if (link) {
        flush()
        tokens.push({ kind: 'node', node: { type: 'link', children: parseInline(link.label), url: link.url } })
        i = link.end
        continue
      }
    }
    if (char === '*') {
      let run = 1
      while (source[i + run] === '*') run++
      const before = i > 0 ? source[i - 1] : undefined
      const after = source[i + run]
      const left = !isWhitespace(after) && (!isPunctuation(after) || isWhitespace(before) || isPunctuation(before))
      const right = !isWhitespace(before) && (!isPunctuation(before) || isWhitespace(after) || isPunctuation(after))
      flush()
      tokens.push({ kind: 'delim', count: run, origCount: run, open: left, close: right })
      i += run
      continue
    }
    text += char
    i++
  }
  flush()
  return resolveEmphasis(tokens)
}

function findBacktickRun(source: string, from: number, run: number) {
  for (let i = from; i < source.length; i++) {
    if (source[i] !== '`') continue
    let length = 1
    while (source[i + length] === '`') length++
    if (length === run) return i
    i += length - 1
  }
  return -1
}

function matchLink(source: string, at: number): { label: string; url: string; end: number } | null {
  let depth = 0
  for (let i = at; i < source.length; i++) {
    const char = source[i]
    if (char === '\\') { i++; continue }
    if (char === '[') depth++
    else if (char === ']' && --depth === 0) {
      const target = /^\(([^()\s]*)(?:\s+"[^"]*")?\)/.exec(source.slice(i + 1))
      if (!target) return null
      return { label: source.slice(at + 1, i), url: target[1]!, end: i + 1 + target[0].length }
    }
  }
  return null
}

/** The CommonMark delimiter algorithm, reduced to `*`: pair closers with the nearest compatible opener. */
function resolveEmphasis(tokens: Token[]): MdInline[] {
  type Item = Token | { kind: 'group'; strong: boolean; children: Item[] }
  const items: Item[] = [...tokens]
  for (let c = 0; c < items.length; c++) {
    const closer = items[c]!
    if (closer.kind !== 'delim' || !closer.close || closer.count === 0) continue
    let matched = false
    for (let o = c - 1; o >= 0; o--) {
      const opener = items[o]!
      if (opener.kind !== 'delim' || !opener.open || opener.count === 0) continue
      // Rule of three: a run that can both open and close does not pair when the sum is a multiple of 3
      if ((opener.close || closer.open) && (opener.origCount + closer.origCount) % 3 === 0 && !(opener.origCount % 3 === 0 && closer.origCount % 3 === 0)) continue
      const use = opener.count >= 2 && closer.count >= 2 ? 2 : 1
      opener.count -= use
      closer.count -= use
      const children = items.splice(o + 1, c - o - 1)
      items.splice(o + 1, 0, { kind: 'group', strong: use === 2, children })
      c = o + 2
      matched = true
      if (opener.count === 0) { items.splice(o, 1); c-- }
      if (closer.count === 0) { items.splice(c, 1); c-- }
      else c--
      break
    }
    if (!matched && !closer.open) closer.close = false
  }
  const build = (list: Item[]): MdInline[] => {
    const out: MdInline[] = []
    const push = (node: MdInline) => {
      const last = out[out.length - 1]
      if (node.type === 'text' && last?.type === 'text') last.text += node.text
      else if (node.type !== 'text' || node.text) out.push(node)
    }
    for (const item of list) {
      if (item.kind === 'text') push({ type: 'text', text: item.text })
      else if (item.kind === 'delim') push({ type: 'text', text: '*'.repeat(item.count) })
      else if (item.kind === 'node') push(item.node)
      else push({ type: item.strong ? 'strong' : 'em', children: build(item.children) })
    }
    return out
  }
  return build(items)
}

// -- Plain text and chapter assembly --------------------------------------

export type PlainTextOptions = { separator?: 'blank' | 'single'; indent?: 'none' | 'two-ideographic-spaces' }

export function inlineText(nodes: readonly MdInline[]): string {
  return nodes.map(node => node.type === 'text' || node.type === 'code' ? node.text
    : node.type === 'br' ? '\n'
      : node.type === 'link' ? (inlineText(node.children) === node.url || !node.url ? inlineText(node.children) : `${inlineText(node.children)} (${node.url})`)
        : inlineText(node.children)).join('')
}

/**
 * Markers stripped: emphasis and code become their text, headings their text, list items keep a `•` or `n.` prefix,
 * a scene break is a `* * *` line. Paragraphs are joined and indented as the author chose; defaults are neutral.
 */
export function blocksToPlainText(blocks: readonly MdBlock[], options: PlainTextOptions = {}): string {
  const indent = options.indent === 'two-ideographic-spaces' ? '　　' : ''
  const joiner = options.separator === 'single' ? '\n' : '\n\n'
  const render = (list: readonly MdBlock[], prefix: string): string[] => list.flatMap(block => {
    switch (block.type) {
      case 'heading': return [prefix + inlineText(block.inline)]
      case 'paragraph': return [prefix + indent + inlineText(block.inline).replace(/\n/g, `\n${prefix}${indent}`)]
      case 'code': return [block.text.split('\n').map(line => prefix + line).join('\n')]
      case 'sceneBreak': return [`${prefix}* * *`]
      case 'quote': return render(block.blocks, prefix)
      case 'list': return [block.items.map((item, index) => {
        const marker = `${block.ordered ? `${block.start + index}.` : '•'} ${item.checked === null ? '' : item.checked ? '[x] ' : '[ ] '}`
        const inner = item.blocks.map(child => render([child], '').join('\n')).join('\n')
        return prefix + marker + inner.replace(/\n/g, `\n${prefix}${' '.repeat(marker.length)}`)
      }).join('\n')]
    }
  })
  return render(blocks, '').join(joiner)
}

export function markdownToPlainText(body: string, options: PlainTextOptions = {}): string {
  return blocksToPlainText(parseMarkdown(body), options)
}

export type ExportChapter = { title: string; body: string }
export type ChapterTextOptions = { headingLevel?: number; includeTitles?: boolean }

/** Markdown of chapters in order: each title as a heading at the chosen level, then the body verbatim; `\n`, no BOM. */
export function chaptersToMarkdown(chapters: readonly ExportChapter[], options: ChapterTextOptions = {}): string {
  const level = Math.min(6, Math.max(1, options.headingLevel ?? 1))
  const parts = chapters.map(chapter => {
    const body = chapter.body.replace(/\r\n?/g, '\n').trim()
    const title = chapter.title.replace(/\s+/g, ' ').trim()
    return options.includeTitles === false || !title ? body : `${'#'.repeat(level)} ${title}${body ? `\n\n${body}` : ''}`
  })
  return `${parts.filter(Boolean).join('\n\n')}\n`
}

export function chaptersToPlainText(chapters: readonly ExportChapter[], options: ChapterTextOptions & PlainTextOptions = {}): string {
  const joiner = options.separator === 'single' ? '\n' : '\n\n'
  return chapters.map(chapter => {
    const body = markdownToPlainText(chapter.body, options)
    const title = chapter.title.replace(/\s+/g, ' ').trim()
    return options.includeTitles === false || !title ? body : body ? `${title}${joiner}${body}` : title
  }).filter(Boolean).join(joiner) + '\n'
}
