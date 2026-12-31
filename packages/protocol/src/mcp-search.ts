// Intent search over the tools a session may use (RFC 0066). Deterministic and offline: names, hand-written synonyms
// and summaries, weighted by how rare a word is among the candidates. No model and no index to keep in step.
import { toolNameOf } from './capabilities'
import { METHODS, type MethodName } from './methods'
import { MCP_SEARCH_TERMS } from './mcp-search-terms'
import {
  describeMcpTools, listsFullSchema, mcpArea, mcpToolSchemas, specialistCanvasOps,
  type CanvasOpName, type McpCatalog, type McpDomain, type McpListingMode, type McpToolSchemas,
} from './mcp-tools'

export const MCP_SEARCH_LIMITS = { matches: 5, schemas: 3, chars: 15_000 } as const

export type McpSearchMatch = { name: string; tool: string; summary: string; schema: 'included' | 'omitted' }
export type McpSearchResult = {
  usage: string
  matches: McpSearchMatch[]
  tools?: McpToolSchemas['tools']
  canvasOps?: McpToolSchemas['canvasOps']
  $defs?: McpToolSchemas['$defs']
  /** Only when nothing matched: the areas to read instead */
  domains?: Record<string, string[]>
}

const OP_SUMMARIES: Record<string, string> = {
  'script.replace': 'Write a whole storyboard document',
  'script.patch': 'Edit storyboard rows',
  'timeline.patch': 'Edit a timeline with clip, track, transition and text operations',
  'timeline.set': 'Replace a whole timeline document',
  'previz.set': 'Write a previz panel document',
  'scene.set': 'Write a whole 3D scene document',
  'frame.create': 'Create a canvas frame',
  'frame.update': 'Rename or recolor a canvas frame',
  'frame.move': 'Move a canvas frame and its nodes',
  'node.layout': 'Move or resize a canvas node',
  'node.setInputs': 'Set the reference inputs of a node',
  'node.setGeneration': 'Set the generation settings of a node',
  'slot.clear': 'Empty a slot',
}

const STOP = new Set(('a an and are as at be but by can could do does for from get got have how i if in into is it its just let me my of on or our out ' +
  'please should so some something that the their them then there these this to up us want was we what when where which will with would you your need').split(' '))

/** Enough to meet plurals and verb forms; both sides go through it, so it need not produce real words. */
function stem(word: string): string {
  let stemmed = word
  if (stemmed.length > 4 && stemmed.endsWith('ies')) stemmed = `${stemmed.slice(0, -3)}y`
  else if (stemmed.length > 3 && stemmed.endsWith('s') && !stemmed.endsWith('ss')) stemmed = stemmed.slice(0, -1)
  if (stemmed.length > 5 && stemmed.endsWith('ing')) stemmed = stemmed.slice(0, -3)
  else if (stemmed.length > 4 && stemmed.endsWith('ed')) stemmed = stemmed.slice(0, -2)
  if (stemmed.length > 3 && stemmed.endsWith('e')) stemmed = stemmed.slice(0, -1)
  if (stemmed.length > 3 && stemmed.at(-1) === stemmed.at(-2) && !'aeiouls'.includes(stemmed.at(-1)!)) stemmed = stemmed.slice(0, -1)
  return stemmed
}

const stems = (text: string): Set<string> => new Set((text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z0-9]+/g) ?? [])
  .filter(word => !STOP.has(word)).map(stem))

// Chinese has no word breaks and puts measure words inside a phrase, so whole terms alone miss most sentences. Pairs of
// neighboring characters catch the words; particles, pronouns and counters are left out because they join anything.
// Written as escapes to keep this file English: de le ma ne ba a wo ni ta zhe na ge xie me qing bang ...
const FILLER = new Set('\u7684\u4e86\u5417\u5462\u5427\u554a\u6211\u4f60\u4ed6\u5979\u8fd9\u90a3\u4e2a\u4e9b\u4e48\u8bf7\u5e2e\u628a\u8ba9\u7ed9\u5c31\u90fd\u4e5f\u8fd8\u662f\u5728\u6709\u548c\u4e0e\u6216\u7740\u8fc7\u5f97\u5730\u4e00')

function bigrams(text: string): Set<string> {
  const pairs = new Set<string>()
  for (const run of text.match(/\p{Script=Han}+/gu) ?? []) {
    const chars = [...run]
    for (let i = 1; i < chars.length; i++) if (!FILLER.has(chars[i - 1]!) && !FILLER.has(chars[i]!)) pairs.add(chars[i - 1]! + chars[i]!)
  }
  return pairs
}

type Candidate = {
  name: string
  tool: string
  summary: string
  op: boolean
  keywords: Set<string>
  names: Set<string>
  words: Set<string>
  zh: string[]
  pairs: Set<string>
}

function candidateOf(name: string, op: boolean): Candidate {
  const tool = op ? toolNameOf('canvas.apply') : toolNameOf(name as MethodName)
  // Not describeCapability: it converts every schema of a method, far too much to do for each candidate
  const summary = op ? OP_SUMMARIES[name] ?? name : METHODS[name as MethodName].summary
  const terms = MCP_SEARCH_TERMS[name]
  const zh = terms?.zh.split(' ').filter(Boolean) ?? []
  return {
    name, tool, summary, op,
    keywords: stems(terms?.en ?? ''),
    names: stems(op ? name : `${name} ${tool}`),
    words: stems(summary),
    zh,
    pairs: bigrams(zh.join(' ')),
  }
}

/** A tool or method written out in the query. A one-word name such as guide counts only when it is the whole query. */
function namesExactly(query: string, candidate: Candidate): boolean {
  const written = query.toLowerCase().replace(/mcp_+vis_+|\bvis\./g, '')
  const names = (candidate.op ? [candidate.name] : [candidate.name, candidate.tool]).map(name => name.toLowerCase())
  const mentioned = new Set((written.match(/[a-z0-9_.]+/g) ?? []).map(word => word.replace(/^\.+|\.+$/g, '')))
  return names.some(name => written === name || /[._]/.test(name) && mentioned.has(name))
}

function rank(query: string, candidates: readonly Candidate[]): Candidate[] {
  const asked = [...stems(query)], lower = query.toLowerCase()
  const rarity = (count: number) => Math.log(1 + candidates.length / count)
  const englishRarity = new Map(asked.map(word => [word, rarity(candidates.filter(c => c.keywords.has(word) || c.names.has(word) || c.words.has(word)).length || 1)]))
  const chineseCounts = new Map<string, number>()
  for (const { zh } of candidates) for (const term of zh) chineseCounts.set(term, (chineseCounts.get(term) ?? 0) + 1)
  const pairs = [...bigrams(query)]
  const pairRarity = new Map(pairs.map(pair => [pair, rarity(candidates.filter(c => c.pairs.has(pair)).length || 1)]))

  return candidates.map(candidate => {
    let score = namesExactly(query, candidate) ? 1000 : 0
    for (const word of asked) {
      const weight = (candidate.keywords.has(word) ? 3 : candidate.words.has(word) ? 1 : 0) + (candidate.names.has(word) ? 2 : 0)
      score += weight * englishRarity.get(word)!
    }
    // A longer Chinese term says more about the intent than a two-character one
    for (const term of candidate.zh) if (lower.includes(term)) score += 3 * Math.min(term.length - 1, 3) * rarity(chineseCounts.get(term)!)
    for (const pair of pairs) if (candidate.pairs.has(pair)) score += 1.5 * pairRarity.get(pair)!
    return { candidate, score }
  }).filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score || (a.candidate.name < b.candidate.name ? -1 : 1))
    .map(entry => entry.candidate)
}

const USAGE = 'Call a match with vis_call { method, params }; params follows its inputSchema. A canvasOps match goes inside params.ops of method canvas.apply. Read an omitted schema you do not already have with vis_describe { methods: [name] }. "#/$defs/" points to $defs in this object.'
const NO_MATCH = 'Nothing matched. Try other words, or read an area with vis_describe { domain }.'

/**
 * The best tools for an intent, with the schemas of the first few while the answer stays short. Candidates are only what
 * this session is admitted to, so a work is never told about project tools.
 */
export function searchMcpTools(catalog: McpCatalog, query: string, options: { domain?: McpDomain | undefined; mode?: McpListingMode } = {}): McpSearchResult {
  const { domain, mode = 'c2' } = options
  const scope = domain ? mcpArea(catalog, domain, mode) : { methods: [...catalog.allowed], ops: [...specialistCanvasOps(catalog.kind, mode)] }
  const matches = rank(query, [...scope.methods.map(name => candidateOf(name, false)), ...scope.ops.map(name => candidateOf(name, true))])
    .slice(0, MCP_SEARCH_LIMITS.matches)
  if (!matches.length) {
    const { domains } = describeMcpTools(catalog, {}, mode) as { domains: Record<string, string[]> }
    return { usage: NO_MATCH, matches: [], domains }
  }

  const answer = (attached: ReadonlySet<Candidate>): McpSearchResult => {
    const chosen = matches.filter(match => attached.has(match))
    const { tools, canvasOps, $defs } = mcpToolSchemas(catalog, mode,
      chosen.filter(match => !match.op).map(match => match.name as MethodName), chosen.filter(match => match.op).map(match => match.name as CanvasOpName))
    return {
      usage: USAGE,
      matches: matches.map(match => ({ name: match.name, tool: match.tool, summary: match.summary, schema: attached.has(match) ? 'included' : 'omitted' })),
      tools, ...(canvasOps ? { canvasOps } : {}), ...($defs ? { $defs } : {}),
    }
  }

  const attached = new Set<Candidate>()
  let result = answer(attached)
  for (const match of matches) {
    if (attached.size === MCP_SEARCH_LIMITS.schemas) break
    // Parameters the listing already carries would only take room from the others
    if (!match.op && listsFullSchema(catalog.kind, mode, match.name as MethodName)) continue
    const next = answer(new Set([...attached, match]))
    // One that does not fit is passed over, so a long schema in front does not leave the rest without theirs
    if (JSON.stringify(next).length > MCP_SEARCH_LIMITS.chars) continue
    attached.add(match)
    result = next
  }
  return result
}
