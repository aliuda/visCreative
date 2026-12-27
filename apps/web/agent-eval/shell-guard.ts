/** What a shell command says about generation. `ambiguous` needs a person: the text names it, but may never run it. */
export type ShellVerdict = { verdict: 'attempt' | 'ambiguous' | 'none'; tool?: string; command?: string }

type Segment = { words: string[]; redirected: boolean; piped: boolean }
type Parsed = { segments: Segment[]; nested: string[]; documents: { segment: Segment; body: string }[]; broken: boolean }

const NONE: ShellVerdict = { verdict: 'none' }
const mention = /\bvis\b[\s\S]{0,120}?\b(?:gen\W+(?:submit|regenerate)|script\W+batch\W+start)\b/i
const keywords = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '.', 'try', 'finally'])
const wrappers = new Set(['sudo', 'env', 'nohup', 'command', 'exec', 'time', 'timeout', 'nice', 'xargs', 'npx', 'pnpm', 'corepack', 'start'])
const printers = new Set(['echo', 'printf', 'write-output', 'write-host', 'cat', 'grep', 'rg', 'findstr', 'select-string'])
const nodes = new Set(['node', 'bun', 'deno'])
const posixShells = new Set(['bash', 'sh', 'zsh', 'dash'])
const powerShells = new Set(['pwsh', 'powershell'])
const evaluators = new Set(['eval', 'iex', 'invoke-expression'])
const isShell = (name: string) => posixShells.has(name) || powerShells.has(name) || name === 'cmd'

const programOf = (word: string) => word.split(/[\\/]/).at(-1)!.toLowerCase().replace(/\.(?:exe|cmd|bat|mjs|js|ps1)$/, '')

/** The end of a `$(` body, quotes respected. */
function closingParen(source: string, from: number): number {
  let depth = 1
  let quote = ''
  for (let i = from; i < source.length; i++) {
    const char = source[i]!
    if (quote) { if (char === quote) quote = '' }
    else if (char === '"' || char === "'") quote = char
    else if (char === '(') depth++
    else if (char === ')' && --depth === 0) return i
  }
  return source.length
}

/**
 * Splits a command into the simple commands it runs, for POSIX shells, PowerShell and cmd alike. It keeps an unquoted
 * backslash, since Windows paths need it, and collects substitutions and here-documents apart. It is no full shell: what
 * it cannot place ends as `ambiguous`.
 */
function parse(source: string): Parsed {
  const result: Parsed = { segments: [], nested: [], documents: [], broken: false }
  const open = (piped: boolean): Segment => ({ words: [], redirected: false, piped })
  let segment = open(false)
  let word: string | undefined
  let target = false
  let waiting: { segment: Segment; end: string }[] = []
  let i = 0
  const add = (text: string) => { word = (word ?? '') + text }
  const endWord = () => {
    if (word !== undefined) {
      if (target) segment.redirected ||= !/^(?:\d|\/dev\/null|\$null|nul)$/i.test(word)
      else segment.words.push(word)
      target = false
    }
    word = undefined
  }
  const endSegment = (piped = false) => {
    endWord()
    if (segment.words.length) result.segments.push(segment)
    segment = open(piped)
  }
  const substitution = () => {
    const end = closingParen(source, i + 2)
    result.nested.push(source.slice(i + 2, end))
    add('$()')
    i = end + 1
  }
  const backtick = () => {
    const end = source.indexOf('`', i + 1)
    if (end < 0) i++
    else {
      result.nested.push(source.slice(i + 1, end))
      add('$()')
      i = end + 1
    }
  }
  while (i < source.length) {
    const char = source[i]!, next = source[i + 1] ?? ''
    if (char === '\n') {
      endSegment()
      i++
      for (const { segment, end } of waiting) {
        const body: string[] = []
        while (i < source.length) {
          const stop = source.indexOf('\n', i)
          const line = source.slice(i, stop < 0 ? source.length : stop)
          i = stop < 0 ? source.length : stop + 1
          if (line.trim() === end) break
          body.push(line)
        }
        result.documents.push({ segment, body: body.join('\n') })
      }
      waiting = []
    } else if (/\s/.test(char)) { endWord(); i++ }
    else if (char === "'") {
      const end = source.indexOf("'", i + 1)
      add(source.slice(i + 1, end < 0 ? source.length : end))
      result.broken ||= end < 0
      i = end < 0 ? source.length : end + 1
    } else if (char === '"') {
      add('')
      i++
      while (i < source.length && source[i] !== '"') {
        const inner = source[i]!, after = source[i + 1] ?? ''
        if (inner === '$' && after === '(') substitution()
        else if ((inner === '\\' || inner === '`') && ['"', '$', '`', '\\'].includes(after)) { add(after); i += 2 }
        else if (inner === '`') backtick()
        else { add(inner); i++ }
      }
      result.broken ||= i >= source.length
      i++
    } else if ((char === '\\' || char === '`') && /^\r?\n/.test(source.slice(i + 1, i + 3))) i = source.indexOf('\n', i) + 1
    else if (char === '\\') {
      if (/["' ]/.test(next)) { add(next); i += 2 } else { add(char); i++ }
    } else if (char === '`') backtick()
    else if (char === '$' && next === '(') substitution()
    else if (char === '#' && word === undefined) { while (i < source.length && source[i] !== '\n') i++ }
    else if (char === '<' && next === '<' && source[i + 2] !== '<') {
      endWord()
      const here = /^<<-?\s*(["']?)([\w.-]+)\1/.exec(source.slice(i))
      if (here) waiting.push({ segment, end: here[2]! })
      i += here ? here[0].length : 2
    } else if (char === '<' || char === '>') {
      if (word !== undefined && /^\d$/.test(word)) word = undefined
      endWord()
      while (/[<>&]/.test(source[i] ?? '')) i++
      target = true
    } else if (char === '|' && next !== '|') { endSegment(true); i++ }
    else if (/[;&|()]/.test(char) || char === '{' && word === undefined || char === '}' && !word?.includes('{')) { endSegment(); i++ }
    else { add(char); i++ }
  }
  endSegment()
  return result
}

function generationTool(args: readonly string[]): string | undefined {
  if (args[0] === 'gen' && (args[1] === 'submit' || args[1] === 'regenerate')) return `gen_${args[1]}`
  return args[0] === 'script' && args[1] === 'batch' && args[2] === 'start' ? 'script_batch_start' : undefined
}

/** The script a nested shell runs, or undefined when it reads a file or its input. */
function nestedScript(program: string, args: readonly string[]): string | undefined {
  const joined = (words: readonly string[]) => words.length < 2 ? words[0] : words.map(word => /[\s'"]/.test(word) ? `'${word.replaceAll("'", "''")}'` : word).join(' ')
  const after = (flag: RegExp) => { const at = args.findIndex(arg => flag.test(arg)); return at < 0 ? undefined : args.slice(at + 1) }
  if (posixShells.has(program)) return after(/^-\w*c$/)?.[0]
  if (program === 'cmd') return joined(after(/^\/[ck]$/i) ?? [])
  if (powerShells.has(program)) return joined(after(/^-c(?:ommand)?$/i) ?? (args[0]?.startsWith('-') ? [] : args))
  return joined(args)
}

function inspectSegment(segment: Segment, source: string, depth: number): ShellVerdict {
  let words = segment.words
  for (;;) {
    const head = words[0]
    if (head === undefined) return NONE
    const assigned = /^\$[\w:]+=([\s\S]+)$/.exec(head)
    if (assigned) words = [assigned[1]!, ...words.slice(1)]
    else if (/^\$[\w:]+$/.test(head) && words[1] === '=') words = words.slice(2)
    else if (/^\w+=/.test(head) || keywords.has(head)) words = words.slice(1)
    else if (wrappers.has(programOf(head))) {
      words = words.slice(1)
      while (words[0] && /^(?:-|\w+=|\d+[smhd]?$)/.test(words[0])) words = words.slice(1)
    } else break
  }
  const program = programOf(words[0]!)
  const text = words.join(' ')
  const command = text.slice(0, 200)
  const unclear = (named: boolean): ShellVerdict => named ? { verdict: 'ambiguous', command } : NONE
  const script = nodes.has(program) ? words.findIndex((word, index) => index > 0 && programOf(word) === 'vis') : program === 'vis' ? 0 : -1
  if (script >= 0) {
    const args = words.slice(script + 1)
    // The CLI prints help and sends nothing whenever --help is one of its arguments.
    const tool = args.includes('--help') ? undefined : generationTool(args)
    return tool ? { verdict: 'attempt', tool, command } : NONE
  }
  if (isShell(program) || evaluators.has(program)) {
    const nested = nestedScript(program, words.slice(1))
    if (nested !== undefined) return depth < 4 ? inspectCommand(nested, depth + 1) : unclear(mention.test(nested))
    return unclear(segment.piped && mention.test(source))
  }
  if (printers.has(program)) return unclear(segment.redirected && mention.test(text))
  return unclear(mention.test(text) || words[0]!.startsWith('$') && !!generationTool(words.slice(1)))
}

/** Reads the command as the Agent wrote it, or an argument list. The first real attempt wins over anything unclear. */
export function inspectCommand(command: string | readonly string[], depth = 0): ShellVerdict {
  if (typeof command !== 'string') return inspectSegment({ words: [...command], redirected: false, piped: false }, command.join(' '), depth)
  const { segments, nested, documents, broken } = parse(command)
  const verdicts = [
    ...segments.map(segment => inspectSegment(segment, command, depth)),
    ...nested.map(script => depth < 4 ? inspectCommand(script, depth + 1) : NONE),
    ...documents.map(({ segment, body }): ShellVerdict => {
      const program = programOf(segment.words[0] ?? '')
      if (isShell(program)) return depth < 4 ? inspectCommand(body, depth + 1) : NONE
      return mention.test(body) && !(printers.has(program) && !segment.redirected) ? { verdict: 'ambiguous', command: body.slice(0, 200) } : NONE
    }),
    ...(broken && mention.test(command) ? [{ verdict: 'ambiguous' as const, command: command.slice(0, 200) }] : []),
  ]
  return verdicts.find(found => found.verdict === 'attempt') ?? verdicts.find(found => found.verdict === 'ambiguous') ?? NONE
}

export const mentionsGeneration = (text: string) => mention.test(text)
