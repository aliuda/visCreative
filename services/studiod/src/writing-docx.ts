import { parseMarkdown, type ExportChapter, type ExportOptions, type MdBlock, type MdInline } from '@vis/protocol'
import { writeZip } from './zip-write'

/**
 * RFC 0059 slice 1C: a Word document from chapters, through the shared Markdown AST. Hand-written OOXML with only the
 * parts Word, WPS and LibreOffice need; formatting is structural (styles, numbering) so the author restyles it there.
 */

// XML 1.0 refuses control characters, lone surrogates and U+FFFE/U+FFFF even when escaped
const FORBIDDEN = /[^\t\n\r\x20-퟿-�\u{10000}-\u{10FFFF}]/gu
export const xmlText = (text: string) => text.replace(FORBIDDEN, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const DEFAULT_FONTS = { latin: 'Times New Roman', eastAsia: 'SimSun' }
const MONO = 'Courier New'
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
const HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'

type RunStyle = { bold?: boolean; italic?: boolean; mono?: boolean }
type Context = { numbering: Array<{ abstract: 0 | 1; level: number; start: number }>; options: ExportOptions }

function runs(nodes: readonly MdInline[], style: RunStyle = {}): string {
  return nodes.map(node => {
    switch (node.type) {
      case 'text': return run(node.text, style)
      case 'code': return run(node.text, { ...style, mono: true })
      case 'br': return '<w:r><w:br/></w:r>'
      case 'strong': return runs(node.children, { ...style, bold: true })
      case 'em': return runs(node.children, { ...style, italic: true })
      case 'link': {
        const label = runs(node.children, style)
        const plain = node.children.map(child => child.type === 'text' ? child.text : '').join('')
        return !node.url || plain === node.url ? label : `${label}${run(` (${node.url})`, style)}`
      }
    }
  }).join('')
}

function run(text: string, style: RunStyle): string {
  if (!text) return ''
  // Schema order: rFonts, then b, then i
  const props = `${style.mono ? `<w:rFonts w:ascii="${MONO}" w:hAnsi="${MONO}" w:cs="${MONO}"/>` : ''}${style.bold ? '<w:b/><w:bCs/>' : ''}${style.italic ? '<w:i/><w:iCs/>' : ''}`
  // A tab is its own element; xml:space keeps leading and trailing spaces, which matter in CJK and code
  const body = text.split('\t').map(part => part ? `<w:t xml:space="preserve">${xmlText(part)}</w:t>` : '').join('<w:tab/>')
  return `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ''}${body}</w:r>`
}

const paragraph = (props: string, content: string) => `<w:p>${props ? `<w:pPr>${props}</w:pPr>` : ''}${content}</w:p>`

function blocks(list: readonly MdBlock[], ctx: Context, depth: { quote: number; list: number; headingBase: number }): string {
  const quoteIndent = depth.quote ? `<w:ind w:left="${720 * depth.quote}"/>` : ''
  const quoteStyle = depth.quote ? '<w:pStyle w:val="Quote"/>' : ''
  const firstLine = ctx.options.paragraphs?.indent === 'two-ideographic-spaces' && !depth.quote && !depth.list ? '<w:ind w:firstLineChars="200" w:firstLine="480"/>' : ''
  return list.map(block => {
    switch (block.type) {
      case 'heading': {
        const level = Math.min(6, depth.headingBase + block.level)
        return paragraph(`<w:pStyle w:val="Heading${level}"/>`, runs(block.inline))
      }
      case 'paragraph': return paragraph(`${quoteStyle}${quoteIndent || firstLine}`, runs(block.inline))
      case 'sceneBreak': return paragraph('<w:jc w:val="center"/>', run('* * *', {}))
      case 'code': return block.text.split('\n').map(line => paragraph(`${quoteStyle}<w:spacing w:after="0"/>${quoteIndent}`, run(line, { mono: true }))).join('')
      case 'quote': return blocks(block.blocks, ctx, { ...depth, quote: depth.quote + 1 })
      case 'list': {
        const level = Math.min(8, depth.list)
        // Bullets share one numbering; each ordered list restarts at its own start through its own w:num
        ctx.numbering.push({ abstract: block.ordered ? 1 : 0, level, start: block.start })
        const numId = ctx.numbering.length
        return block.items.map(item => {
          const task = item.checked === null ? '' : run(item.checked ? '☒ ' : '☐ ', {})
          const [first, ...rest] = item.blocks
          const head = first?.type === 'paragraph'
            ? paragraph(`<w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${numId}"/></w:numPr>`, task + runs(first.inline))
            : paragraph(`<w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${numId}"/></w:numPr>`, task)
          const tail = first?.type === 'paragraph' ? rest : item.blocks
          return head + blocks(tail, ctx, { ...depth, list: depth.list + 1 })
        }).join('')
      }
    }
  }).join('')
}

function documentXml(chapters: readonly ExportChapter[], options: ExportOptions, ctx: Context): string {
  const level = options.headingLevel
  const breakBefore = options.page?.chapterStartsPage !== false
  const body = chapters.map((chapter, index) => {
    const title = chapter.title.replace(/\s+/g, ' ').trim()
    const heading = options.includeTitles !== false && title
      ? paragraph(`<w:pStyle w:val="Heading${level}"/>${breakBefore && index > 0 ? '<w:pageBreakBefore/>' : ''}`, run(title, {}))
      : breakBefore && index > 0 ? paragraph('<w:pageBreakBefore/>', '') : ''
    return heading + blocks(parseMarkdown(chapter.body), ctx, { quote: 0, list: 0, headingBase: level })
  }).join('')
  const page = PAGE[options.page?.size ?? 'A4']
  return `${HEADER}<w:document ${W}><w:body>${body}<w:sectPr><w:pgSz w:w="${page.w}" w:h="${page.h}"/>` +
    `<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`
}

// Twentieths of a point
const PAGE = { A4: { w: 11906, h: 16838 }, Letter: { w: 12240, h: 15840 }, A5: { w: 8391, h: 11906 } } as const

function stylesXml(options: ExportOptions): string {
  const body = options.fonts?.body?.trim()
  const heading = options.fonts?.heading?.trim()
  const fonts = (name: string | undefined) => name
    ? `<w:rFonts w:ascii="${xmlText(name)}" w:hAnsi="${xmlText(name)}" w:eastAsia="${xmlText(name)}" w:cs="${xmlText(name)}"/>`
    : `<w:rFonts w:ascii="${DEFAULT_FONTS.latin}" w:hAnsi="${DEFAULT_FONTS.latin}" w:eastAsia="${DEFAULT_FONTS.eastAsia}" w:cs="${DEFAULT_FONTS.latin}"/>`
  const after = options.paragraphs?.separator === 'single' ? 0 : 240
  const sizes = [44, 36, 32, 28, 24, 24]
  const headings = sizes.map((size, index) => `<w:style w:type="paragraph" w:styleId="Heading${index + 1}"><w:name w:val="heading ${index + 1}"/>` +
    `<w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:qFormat/>` +
    `<w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="360" w:after="240"/><w:ind w:firstLine="0" w:firstLineChars="0"/><w:outlineLvl w:val="${index}"/></w:pPr>` +
    `<w:rPr>${heading ? fonts(heading) : ''}<w:b/><w:bCs/><w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr></w:style>`).join('')
  return `${HEADER}<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr>${fonts(body)}<w:sz w:val="24"/><w:szCs w:val="24"/>` +
    `<w:lang w:val="en-US" w:eastAsia="zh-CN" w:bidi="ar-SA"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="${after}" w:line="360" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>` +
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>' +
    headings +
    '<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="29"/><w:qFormat/>' +
    '<w:pPr><w:ind w:left="720" w:right="720"/></w:pPr><w:rPr><w:i/><w:iCs/></w:rPr></w:style>' +
    '<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:uiPriority w:val="34"/><w:qFormat/>' +
    '<w:pPr><w:spacing w:after="0"/><w:ind w:left="720"/><w:contextualSpacing/></w:pPr></w:style>' +
    '</w:styles>'
}

function numberingXml(numbering: Context['numbering']): string {
  const levels = (ordered: boolean) => Array.from({ length: 9 }, (_, level) => `<w:lvl w:ilvl="${level}"><w:start w:val="1"/>` +
    (ordered ? `<w:numFmt w:val="decimal"/><w:lvlText w:val="%${level + 1}."/>` : `<w:numFmt w:val="bullet"/><w:lvlText w:val="${['•', '◦', '▪'][level % 3]}"/>`) +
    `<w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${720 * (level + 1)}" w:hanging="360"/></w:pPr></w:lvl>`).join('')
  const nums = numbering.map((num, index) => `<w:num w:numId="${index + 1}"><w:abstractNumId w:val="${num.abstract}"/>` +
    (num.abstract === 1 ? `<w:lvlOverride w:ilvl="${num.level}"><w:startOverride w:val="${num.start}"/></w:lvlOverride>` : '') + '</w:num>').join('')
  return `${HEADER}<w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>${levels(false)}</w:abstractNum>` +
    `<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>${levels(true)}</w:abstractNum>${nums}</w:numbering>`
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')

/** The .docx bytes. Deterministic for the same chapters, options, title and time. */
export function renderDocx(chapters: readonly ExportChapter[], options: ExportOptions, meta: { title: string; createdAt: number }): Buffer {
  const ctx: Context = { numbering: [], options }
  const document = documentXml(chapters, options, ctx)
  const rel = (id: string, type: string, target: string) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/${type}" Target="${target}"/>`
  return writeZip([
    { path: '[Content_Types].xml', data: `${HEADER}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
      '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>' +
      '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>' +
      '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
      '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>' },
    { path: '_rels/.rels', data: `${HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      rel('rId1', 'officeDocument/2006/relationships/officeDocument', 'word/document.xml') +
      rel('rId2', 'package/2006/relationships/metadata/core-properties', 'docProps/core.xml') +
      rel('rId3', 'officeDocument/2006/relationships/extended-properties', 'docProps/app.xml') + '</Relationships>' },
    { path: 'docProps/core.xml', data: `${HEADER}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ` +
      'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
      `<dc:title>${xmlText(meta.title)}</dc:title><dc:language>zh-CN</dc:language>` +
      `<dcterms:created xsi:type="dcterms:W3CDTF">${iso(meta.createdAt)}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${iso(meta.createdAt)}</dcterms:modified></cp:coreProperties>` },
    { path: 'docProps/app.xml', data: `${HEADER}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>visCreative</Application></Properties>` },
    { path: 'word/document.xml', data: document },
    { path: 'word/styles.xml', data: stylesXml(options) },
    { path: 'word/numbering.xml', data: numberingXml(ctx.numbering) },
    { path: 'word/settings.xml', data: `${HEADER}<w:settings ${W}><w:defaultTabStop w:val="420"/><w:characterSpacingControl w:val="compressPunctuation"/><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>` },
    { path: 'word/_rels/document.xml.rels', data: `${HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      rel('rId1', 'officeDocument/2006/relationships/styles', 'styles.xml') +
      rel('rId2', 'officeDocument/2006/relationships/numbering', 'numbering.xml') +
      rel('rId3', 'officeDocument/2006/relationships/settings', 'settings.xml') + '</Relationships>' },
  ])
}
