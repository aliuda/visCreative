import { existsSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { DEFAULT_CHROME_PATHS } from './providers/render'

export class PrintBrowserMissing extends Error {
  constructor() {
    super('Cannot find Chrome or Edge to print a PDF')
    this.name = 'PrintBrowserMissing'
  }
}

export type PrintPdfOptions = {
  /** Page numbers in the footer as `n / total`. */
  footer?: boolean
  timeoutMs?: number
  chromePath?: string
}

/** The browser printPdf would use, or undefined; callers offer the browser print view instead when it is missing. */
export function printBrowserPath(chromePath?: string): string | undefined {
  const path = chromePath ?? process.env.VIS_CHROME_PATH ?? DEFAULT_CHROME_PATHS.find(candidate => existsSync(candidate))
  return path && existsSync(path) ? path : undefined
}

/**
 * RFC 0059 slice 1C: print self-contained HTML to PDF with the local Chrome the render provider already uses. Page size
 * and margins come from the HTML's own @page rule. Scripts are off and every request is refused, so the HTML cannot
 * reach anything; one browser per call, always closed.
 */
export async function printHtmlToPdf(html: string, options: PrintPdfOptions = {}): Promise<Buffer> {
  const executablePath = printBrowserPath(options.chromePath)
  if (!executablePath) throw new PrintBrowserMissing()
  const timeout = options.timeoutMs ?? 120_000
  const browser = await chromium.launch({ executablePath, headless: true, timeout })
  try {
    const context = await browser.newContext({ javaScriptEnabled: false, offline: true })
    await context.route('**/*', route => route.abort())
    const page = await context.newPage()
    page.setDefaultTimeout(timeout)
    await page.setContent(html, { waitUntil: 'load', timeout })
    return await page.pdf({
      displayHeaderFooter: options.footer ?? false,
      headerTemplate: '<span></span>',
      footerTemplate: '<div style="width:100%;font-size:9px;text-align:center;color:#555"><span class="pageNumber"></span> / <span class="totalPages"></span></div>',
      printBackground: false,
      preferCSSPageSize: true,
    })
  } finally {
    await browser.close().catch(() => {})
  }
}
