import { parseMarkdown, type ExportChapter, type ExportOptions, type MdBlock, type MdInline } from '@vis/protocol'

/**
 * RFC 0059 slice 1C: the print HTML behind the PDF and the browser print view. Self-contained: no scripts, no external
 * resources, every text escaped, so chapter text can never become markup. Layout follows the author's options.
 */

const FORBIDDEN = /[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu
const html = (text: string) => text.replace(FORBIDDEN, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

// Names reach CSS inside quotes; anything that could close the string or the rule is dropped
const cssFont = (name: string | undefined) => name?.replace(/["'\\<>;{}\n\r]/g, '').trim() || undefined
// A CJK serif and sans for every platform, so Han text never falls back to a Latin-only face
const SERIF = '"Noto Serif CJK SC", "Source Han Serif SC", "Songti SC", "SimSun", "Noto Serif", serif'
const SANS = '"Noto Sans CJK SC", "Source Han Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif'
/** Generic presets the UI offers; any other name is a font the author typed. */
export const PRINT_FONT_PRESETS = { serif: SERIF, sans: SANS } as const
const family = (name: string | undefined, fallback: string) => {
  const font = cssFont(name)
  if (!font) return fallback
  if (font === 'serif') return SERIF
  if (font === 'sans') return SANS
  return `"${font}", ${fallback}`
}

function inline(nodes: readonly MdInline[]): string {
  return nodes.map(node => {
    switch (node.type) {
      case 'text': return html(node.text)
      case 'code': return `<code>${html(node.text)}</code>`
      case 'br': return '<br>'
      case 'strong': return `<strong>${inline(node.children)}</strong>`
      case 'em': return `<em>${inline(node.children)}</em>`
      // Printed links are not clickable; the target is shown when it differs from the text
      case 'link': {
        const label = inline(node.children)
        const plain = node.children.map(child => child.type === 'text' ? child.text : '').join('')
        return !node.url || plain === node.url ? label : `${label} <span class="url">(${html(node.url)})</span>`
      }
    }
  }).join('')
}

function blocks(list: readonly MdBlock[], base: number): string {
  return list.map(block => {
    switch (block.type) {
      case 'heading': { const level = Math.min(6, base + block.level); return `<h${level}>${inline(block.inline)}</h${level}>` }
      case 'paragraph': return `<p>${inline(block.inline)}</p>`
      case 'sceneBreak': return '<p class="scene-break">* * *</p>'
      case 'code': return `<pre>${html(block.text)}</pre>`
      case 'quote': return `<blockquote>${blocks(block.blocks, base)}</blockquote>`
      case 'list': {
        const items = block.items.map(item => {
          const box = item.checked === null ? '' : `<span class="task">${item.checked ? '\u2612' : '\u2610'}</span> `
          const [first, ...rest] = item.blocks
          const head = first?.type === 'paragraph' ? `${box}${inline(first.inline)}` : box
          return `<li>${head}${blocks(first?.type === 'paragraph' ? rest : item.blocks, base)}</li>`
        }).join('')
        return block.ordered ? `<ol${block.start !== 1 ? ` start="${block.start}"` : ''}>${items}</ol>` : `<ul>${items}</ul>`
      }
    }
  }).join('')
}

const MARGIN = { A4: '22mm 20mm', Letter: '0.9in 0.85in', A5: '16mm 14mm' } as const

export function renderPrintHtml(chapters: readonly ExportChapter[], options: ExportOptions, title: string): string {
  const size = options.page?.size ?? 'A4'
  const level = options.headingLevel
  const startsPage = options.page?.chapterStartsPage !== false
  const indent = options.paragraphs?.indent === 'two-ideographic-spaces'
  const single = options.paragraphs?.separator === 'single'
  const body = chapters.map(chapter => {
    const name = chapter.title.replace(/\s+/g, ' ').trim()
    const heading = options.includeTitles !== false && name ? `<h${level} class="chapter-title">${html(name)}</h${level}>` : ''
    return `<section class="chapter">${heading}${blocks(parseMarkdown(chapter.body), level)}</section>`
  }).join('\n')
  const css = `@page { size: ${size}; margin: ${MARGIN[size]}; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; font-family: ${family(options.fonts?.body, SERIF)}; font-size: 11.5pt; line-height: 1.75; color: #000;
  text-align: start; line-break: strict; word-break: normal; overflow-wrap: anywhere; }
h1, h2, h3, h4, h5, h6 { font-family: ${family(options.fonts?.heading ?? options.fonts?.body, SERIF)}; line-height: 1.35; break-after: avoid; margin: 1.4em 0 0.8em; }
h1 { font-size: 1.9em; } h2 { font-size: 1.55em; } h3 { font-size: 1.3em; } h4, h5, h6 { font-size: 1.1em; }
${startsPage ? 'section.chapter + section.chapter { break-before: page; }' : 'section.chapter + section.chapter { margin-top: 2.5em; }'}
.chapter-title { margin-top: 0; }
p { margin: 0 0 ${single ? '0' : '0.9em'}; ${indent ? 'text-indent: 2em;' : ''} orphans: 2; widows: 2; }
blockquote { margin: 0 0 0.9em; padding-left: 1.2em; border-left: 2px solid #999; }
blockquote p, li p { text-indent: 0; }
.scene-break { text-align: center; text-indent: 0; margin: 1.2em 0; }
pre, code { font-family: "Cascadia Mono", Consolas, "Courier New", monospace; font-size: 0.9em; }
pre { white-space: pre-wrap; margin: 0 0 0.9em; }
ul, ol { margin: 0 0 0.9em; padding-left: 2em; }
.url { font-size: 0.85em; }
.task { font-family: sans-serif; }`
  // The print view opens this page in a tab; the CSP keeps it inert even if the route forgot its own header
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${html(title)}</title>
<style>
${css}
</style>
</head>
<body>
${body}
</body>
</html>
`
}
