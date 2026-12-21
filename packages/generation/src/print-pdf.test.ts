import { describe, expect, it } from 'vitest'
import { printBrowserPath, printHtmlToPdf, PrintBrowserMissing } from './print-pdf'

const chrome = printBrowserPath()

const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
@page { size: A5; margin: 15mm; }
body { font-family: "Noto Serif CJK SC", "Songti SC", "SimSun", serif; line-break: strict; }
section + section { break-before: page; }
</style></head><body>
<section><h1>第一章</h1><p>清晨，雾气还没有散。</p></section>
<section><h1>第二章</h1><p>午后。</p></section>
<section><h1>第三章</h1><p>夜。</p></section>
</body></html>`

/** Text drawn in the PDF lives in Flate streams; count pages from the page objects. */
function pages(pdf: Buffer) {
  return pdf.toString('latin1').match(/\/Type\s*\/Page(?!s)/g)?.length ?? 0
}

describe('printHtmlToPdf', () => {
  it('reports a missing browser with its own error', async () => {
    expect(printBrowserPath('/no/such/chrome')).toBeUndefined()
    await expect(printHtmlToPdf('<p>x</p>', { chromePath: '/no/such/chrome' })).rejects.toBeInstanceOf(PrintBrowserMissing)
  })

  it.skipIf(!chrome)('prints CJK chapters with page breaks through the local Chrome', async () => {
    const pdf = await printHtmlToPdf(html, { footer: true, timeoutMs: 60_000 })
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
    expect(pages(pdf)).toBe(3)
    // Han text is embedded as a font subset: at least one CID font is present
    const text = pdf.toString('latin1')
    expect(text).toMatch(/\/Subtype\s*\/(?:Type0|CIDFontType[02])/)
  }, 120_000)

  if (!chrome) it('notes that no Chrome was found', () => { console.info('Chrome not found: skipping the real PDF print check') })
})
