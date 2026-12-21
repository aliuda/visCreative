// RFC 0058 1.4B, test only: a strict XML tokenizer and the subset of the FCPXML 1.11 DTD content models the writer
// uses. Apple's DTD is not redistributed; `xmllint --dtdvalid` against the DTD inside Final Cut Pro is a sign-off step
// on the Mac. This checks element order, allowed and required attributes, that ids are unique and every ref resolves.

export type XmlTree = { name: string; attrs: Record<string, string>; children: XmlTree[]; text: string }

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const decode = (raw: string, where: number) => raw.replace(/&([a-z]+);|&/g, (match, name: string | undefined) => {
  if (!name || !(name in ENTITIES)) throw new Error(`Bad entity near ${where}`)
  return ENTITIES[name]!
})

/** Parses one document with the FCPXML prolog; throws on anything not well-formed */
export function parseXml(source: string): XmlTree {
  let i = 0
  const expect = (literal: string) => {
    if (!source.startsWith(literal, i)) throw new Error(`Expected ${literal} at ${i}`)
    i += literal.length
  }
  const skipSpace = () => { while (/\s/.test(source[i] ?? '')) i++ }
  expect('<?xml version="1.0" encoding="UTF-8"?>')
  skipSpace()
  expect('<!DOCTYPE fcpxml>')
  skipSpace()
  const element = (): XmlTree => {
    expect('<')
    const name = /^[A-Za-z][\w.-]*/.exec(source.slice(i))?.[0]
    if (!name) throw new Error(`Bad element name at ${i}`)
    i += name.length
    const node: XmlTree = { name, attrs: {}, children: [], text: '' }
    for (;;) {
      skipSpace()
      if (source.startsWith('/>', i)) { i += 2; return node }
      if (source[i] === '>') { i++; break }
      const attr = /^([A-Za-z][\w.-]*)="([^"<]*)"/.exec(source.slice(i))
      if (!attr) throw new Error(`Bad attribute at ${i}`)
      if (attr[1]! in node.attrs) throw new Error(`Duplicate attribute ${attr[1]} at ${i}`)
      node.attrs[attr[1]!] = decode(attr[2]!, i)
      i += attr[0].length
    }
    for (;;) {
      if (source.startsWith(`</${name}>`, i)) { i += name.length + 3; return node }
      if (source[i] === '<') { node.children.push(element()); continue }
      const end = source.indexOf('<', i)
      if (end < 0) throw new Error(`Unclosed ${name}`)
      node.text += decode(source.slice(i, end), i)
      i = end
    }
  }
  const root = element()
  skipSpace()
  if (i !== source.length) throw new Error('Content after the root element')
  return root
}

type Model = { required: string[]; optional?: string[]; children: RegExp }
const ANCHORED = '(asset-clip |video |title )*'
const MODELS: Record<string, Model> = {
  'fcpxml': { required: ['version'], children: /^resources library $/ },
  'resources': { required: [], children: /^(format )+(asset )*(effect )*$/ },
  'format': { required: ['id', 'width', 'height'], optional: ['name', 'frameDuration'], children: /^$/ },
  'asset': { required: ['id', 'name', 'start', 'duration', 'hasVideo', 'hasAudio'], optional: ['format', 'videoSources', 'audioSources', 'audioChannels', 'audioRate'], children: /^media-rep $/ },
  'media-rep': { required: ['kind', 'src'], children: /^$/ },
  'effect': { required: ['id', 'name', 'uid'], children: /^$/ },
  'library': { required: [], children: /^event $/ },
  'event': { required: ['name'], children: /^project $/ },
  'project': { required: ['name'], children: /^sequence $/ },
  'sequence': { required: ['format', 'duration', 'tcStart', 'tcFormat', 'audioLayout', 'audioRate'], children: /^spine $/ },
  'spine': { required: [], children: /^(asset-clip |video |gap |transition )+$/ },
  'asset-clip': { required: ['ref', 'offset', 'name', 'start', 'duration'], optional: ['lane', 'tcFormat', 'enabled', 'srcEnable'], children: new RegExp(`^(timeMap )?${ANCHORED}(marker )*$`) },
  'video': { required: ['ref', 'offset', 'name', 'duration'], optional: ['lane', 'enabled'], children: new RegExp(`^${ANCHORED}(marker )*$`) },
  'gap': { required: ['name', 'offset', 'duration'], children: new RegExp(`^${ANCHORED}(marker )*$`) },
  'transition': { required: ['name', 'offset', 'duration'], children: /^filter-video (filter-audio )?$/ },
  'filter-video': { required: ['ref', 'name'], children: /^$/ },
  'filter-audio': { required: ['ref', 'name'], children: /^$/ },
  'timeMap': { required: [], children: /^timept timept $/ },
  'timept': { required: ['time', 'value', 'interp'], children: /^$/ },
  'title': { required: ['ref', 'lane', 'offset', 'name', 'duration'], optional: ['enabled'], children: /^text text-style-def $/ },
  'text': { required: [], children: /^text-style $/ },
  'text-style': { required: [], optional: ['ref', 'font', 'fontSize', 'fontColor', 'alignment'], children: /^$/ },
  'text-style-def': { required: ['id'], children: /^text-style $/ },
  'marker': { required: ['start', 'duration', 'value'], children: /^$/ },
}

export function walk(node: XmlTree, visit: (node: XmlTree, parent: XmlTree | undefined) => void, parent?: XmlTree) {
  visit(node, parent)
  for (const child of node.children) walk(child, visit, node)
}

/** Every violation of the content models, unique ids and resolvable refs; empty when the document conforms */
export function checkFcpxmlShape(root: XmlTree): string[] {
  const problems: string[] = []
  const ids = new Map<string, string>()
  walk(root, node => {
    const model = MODELS[node.name]
    if (!model) { problems.push(`unknown element ${node.name}`); return }
    const allowed = new Set([...model.required, ...(model.optional ?? [])])
    for (const attr of model.required) if (!(attr in node.attrs)) problems.push(`${node.name} lacks ${attr}`)
    for (const attr of Object.keys(node.attrs)) if (!allowed.has(attr)) problems.push(`${node.name} has ${attr}`)
    const sequence = node.children.map(child => `${child.name} `).join('')
    if (!model.children.test(sequence)) problems.push(`${node.name} children "${sequence.trim()}"`)
    if (node.text.trim() && node.name !== 'text-style') problems.push(`${node.name} has text`)
    const id = node.attrs.id
    if (id !== undefined) {
      if (ids.has(id)) problems.push(`duplicate id ${id}`)
      ids.set(id, node.name)
    }
  })
  const expectRef = (node: XmlTree, attr: string, kinds: string[]) => {
    const target = node.attrs[attr]
    if (target !== undefined && !kinds.includes(ids.get(target) ?? '')) problems.push(`${node.name}@${attr}=${target} does not resolve to ${kinds.join('/')}`)
  }
  walk(root, node => {
    if (node.name === 'asset' || node.name === 'sequence') expectRef(node, 'format', ['format'])
    if (node.name === 'asset-clip' || node.name === 'video') expectRef(node, 'ref', ['asset'])
    if (node.name === 'title' || node.name === 'filter-video' || node.name === 'filter-audio') expectRef(node, 'ref', ['effect'])
    if (node.name === 'text-style' && node.attrs.ref !== undefined) expectRef(node, 'ref', ['text-style-def'])
  })
  return problems
}

/** An FCPXML time string as an exact fraction of seconds */
export function parseTime(value: string): { n: bigint; d: bigint } {
  const match = /^(\d+)(?:\/(\d+))?s$/.exec(value)
  if (!match) throw new Error(`Bad time ${value}`)
  return { n: BigInt(match[1]!), d: BigInt(match[2] ?? '1') }
}
/** The time in frames of `rate`, or undefined when it is not a whole number of them */
export function framesOf(value: string, rate: { num: number; den: number }): number | undefined {
  const t = parseTime(value)
  const n = t.n * BigInt(rate.num)
  const d = t.d * BigInt(rate.den)
  return n % d === 0n ? Number(n / d) : undefined
}
