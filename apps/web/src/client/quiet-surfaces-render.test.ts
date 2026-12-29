/// <reference types="node" />
import { existsSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

let browser: Browser
let js: string
let css: string

/** Both surfaces at the smallest width the dock can have, 320px */
async function open(touch = false): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 320, height: 800 }, ...(touch ? { hasTouch: true, isMobile: true } : {}) })
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  await page.setContent('<meta name="viewport" content="width=device-width"><div id="root" style="display:flex;height:100vh"></div>')
  await page.addStyleTag({ content: css })
  await page.addScriptTag({ content: js })
  return page
}

describe.skipIf(!existsSync(chromePath()))('Library and sessions in the narrowest dock', () => {
  beforeAll(async () => {
    const built = await build({
      stdin: { resolveDir: import.meta.dirname, loader: 'tsx', contents: `
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { LocaleProvider } from '@vis/ui-kit'
        import '@vis/ui-kit/theme.css'
        import { LibraryPanel } from '@vis/library-ui'
        import '../../../../packages/library/ui/src/library.css'
        import { WorkTree } from '../../../../packages/workbench/ui/src/work/WorkTree'
        import { WorkCard } from '../../../../packages/workbench/ui/src/work/WorkCard'
        import '../../../../packages/workbench/ui/src/session.css'
        const names = ['Birds', 'Characters', 'Establishing shots of the harbor at dawn', 'Keyframes', 'Lighting', 'Locations', 'Trees']
        const assets = names.map((category, index) => ({ assetId: 'asset-' + index, kind: 'image', displayName: category + ' plate', category, effectiveCategory: category,
          archived: false, revision: 1, tags: [], entityIds: [], labeledBy: null, userFields: [], origin: 'import', usage: { count: 0, nodeIds: [] }, createdAt: 1, versionCount: 1,
          latest: { assetVersionId: 'v-' + index, version: 1, kind: 'image', url: '', mime: 'image/png' } }))
        const host = {
          call: async (method, params) => {
            if (method === 'entity.list') return { items: [] }
            if (method === 'library.state') return { sessionId: null, unlabeled: { total: 0, needsViewing: 0 }, pendingProposals: 0 }
            if (method === 'library.runList') return { runs: [] }
            if (method !== 'asset.list') return {}
            const matching = params.kind === 'image' ? assets.filter(asset => asset.displayName.includes(params.query ?? '')) : []
            return { items: matching.filter(asset => params.category === undefined || asset.category === params.category), facets: { categories: matching.map(asset => ({ name: asset.category, count: 1 })), tags: [] } }
          },
          onEvent: () => () => {}, sessions: async () => [], assetUrl: () => '', posterUrl: () => '', onClose() {}, importFiles: async () => {}, focusNode() {}, nodeTitle() {}, versions: async () => [],
          showMedia() {}, openSession() {}, sendLibraryTask: async () => {},
        }
        const render = (locale, children) => flushSync(() => createRoot(document.getElementById('root')).render(<LocaleProvider locale={locale} setLocale={() => {}}>{children}</LocaleProvider>))
        window.library = () => render('en', <LibraryPanel host={host} tab="media" docked onTabChange={() => {}} />)
        const now = Date.now()
        const item = (workItemId, patch) => ({ workItemId, spaceId: 'space', parentId: null, childIds: [], title: 'Harbor storyboard keyframes', brief: '', status: 'in_progress', pinned: false, reviewBy: 'user', workDir: '/work',
          createdBy: { kind: 'user' }, revision: 1, activationSeq: null, waitingSlotSince: null, pendingFeedback: false, reviewReportId: null, activity: 'idle', sessions: [],
          unreadCount: 0, unresolvedCount: 0, waitingOn: null, todayGenerations: 0, changeCount: 0, lastChangeSeq: null, statusChangedAt: now, createdAt: now, archivedAt: null, ...patch })
        const sessions = ['codex', 'claude', 'deepseek', 'agy', 'minimax', 'codebuddy'].map(agentKind => ({ sessionId: agentKind, agentKind, title: agentKind, archived: false, activeTurnId: null, doing: null, lastActivityAt: now, agentConfig: { model: null, effort: null, serviceTier: null } }))
        const items = [item('parent', {}), item('child', { parentId: 'parent', status: 'in_review', unreadCount: 12, sessions }), item('pair', { parentId: 'parent', sessions: sessions.slice(0, 2) })]
        const says = { lastMessage: { from: 'agent', excerpt: 'The harbor at dawn is ready, and the second shot waits for the light you chose yesterday' } }
        const lines = (id, words, running, patch = {}) => item(id, { title: id, sessions: [{ ...sessions[0], sessionId: id, activeTurnId: running ? 'turn' : null, ...(words ? says : {}) }], ...patch })
        const child = { parentId: 'top' }
        window.previews = () => render('en', <aside className="vis-session-panel"><div className="vis-session-stack"><WorkTree view={{ query: '', doneOpen: true, expandedChildren: new Set() }} onViewChange={() => {}} onSelect={() => {}} onSession={() => {}} items={[
          lines('top', true, true), lines('one', false, false, child), lines('two', true, false, child), lines('three', true, true, child),
          lines('done', false, false, { ...child, status: 'done' }), lines('done with words', true, false, { ...child, status: 'done' })]} /></div></aside>)
        window.board = () => render('en', <WorkCard variant="board" item={item('board', {})} parentTitle="Harbor" />)
        window.sessions = locale => render(locale, <aside className="vis-session-panel" style={{ background: 'var(--vis-panel)' }}><div className="vis-session-stack"><WorkTree items={items} onSelect={() => {}} onSession={() => {}} /></div></aside>)
        window.alphaTile = () => render('en', <button type="button" className="vis-report-tile vis-alpha-media" style={{ width: 120, height: 90 }}>Alpha tile</button>)
      ` }, bundle: true, write: false, outdir: '/tmp/vis-quiet-surfaces-bundle', format: 'iife', platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
    })
    js = built.outputFiles.find(file => file.path.endsWith('.js'))!.text
    css = built.outputFiles.find(file => file.path.endsWith('.css'))!.text
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
  }, 30_000)
  afterAll(async () => { await browser?.close() }, 30_000)

  it('keeps the way back from a category that was folded and then filtered to nothing', async () => {
    const page = await open()
    await page.evaluate(() => (window as any).library())
    const images = page.getByRole('region', { name: 'Images', exact: true })
    const search = page.getByRole('searchbox', { name: 'Search media', exact: true })
    await images.getByRole('button', { name: /^Birds/ }).first().click()
    await images.getByRole('button', { name: 'Collapse Images', exact: true }).click()
    await search.fill('Trees')
    await images.getByText('No matching media', { exact: true }).waitFor()
    await images.getByRole('button', { name: 'Expand Images', exact: true }).click()
    await images.getByRole('button', { name: 'All', exact: true }).click()
    await images.getByRole('button', { name: 'Trees plate', exact: true }).waitFor()
    // Folded with no category chosen, an empty search can be unfolded too
    await images.getByRole('button', { name: 'Collapse Images', exact: true }).click()
    await search.fill('nothing like it')
    await images.getByText('No matching media', { exact: true }).waitFor()
    await images.getByRole('button', { name: 'Expand Images', exact: true }).click()
    // A kind that is only empty has nothing to fold
    expect(await page.getByRole('region', { name: 'Audio', exact: true }).getByRole('button').count()).toBe(0)
    await page.context().close()
  })

  it('brings a category reached with the keyboard clear of the fades, both ways', async () => {
    const page = await open()
    await page.evaluate(() => (window as any).library())
    const row = page.getByRole('group', { name: 'Images · Category', exact: true })
    await row.getByRole('button', { name: /^Trees/ }).waitFor()
    const hidden = () => row.evaluate(async element => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const { left, right } = element.getBoundingClientRect(), pill = document.activeElement!.getBoundingClientRect()
      const more = element.dataset.more!.split(' ')
      return { inRow: element.contains(document.activeElement), under: Math.round(Math.max(0, left + (more.includes('start') ? 36 : 0) - pill.left, pill.right - (right - (more.includes('end') ? 36 : 0)))) }
    })
    const pills = row.getByRole('button')
    const count = await pills.count()
    expect(count).toBe(8)
    expect(await row.evaluate(element => element.scrollWidth - element.clientWidth)).toBeGreaterThan(200)
    // Wherever the row was scrolled before, and also for a name wider than the space between the fades
    const failures: string[] = []
    for (const [key, step] of [['Tab', 1], ['Shift+Tab', -1]] as const) for (let from = step > 0 ? 0 : count - 1; from + step >= 0 && from + step < count; from += step) for (let scroll = 0; scroll <= 400; scroll += 40) {
      await pills.nth(from).evaluate((pill, scroll) => { (pill as HTMLElement).focus({ preventScroll: true }); pill.parentElement!.scrollLeft = scroll }, scroll)
      await page.keyboard.press(key)
      const { inRow, under } = await hidden()
      if (!inRow || under) failures.push(`${key} from ${from} at ${scroll}: ${under}px under a fade`)
    }
    expect(failures).toEqual([])
    await page.context().close()
  }, 30_000)

  it('adds 17 pixels to a row for its last words, on one line, with whole guides and three lines at most', async () => {
    const page = await open()
    await page.evaluate(() => (window as any).previews())
    const measured = await page.evaluate(() => {
      const rows = [...document.querySelectorAll<HTMLElement>('.vis-slim-card')].map(card => {
        const box = card.getBoundingClientRect(), preview = card.querySelector<HTMLElement>('.vis-unit-preview')
        return [card.querySelector('.vis-work-card-title')!.textContent, box.height, preview && [preview.getBoundingClientRect().height, preview.scrollWidth > preview.clientWidth, preview.getBoundingClientRect().right <= box.right]]
      })
      // Each child's elbow ends at the middle of its title, and its guide covers the whole child
      const children = [...document.querySelectorAll<HTMLElement>('.vis-work-tree-children > *')].map((child, index, all) => {
        const title = child.querySelector('.vis-work-card-heading')!.getBoundingClientRect(), box = child.getBoundingClientRect()
        const elbow = getComputedStyle(child, '::before'), guide = getComputedStyle(child, '::after')
        return [box.top + parseFloat(elbow.height) - (title.top + title.height / 2), index === all.length - 1 ? 0 : box.height - parseFloat(guide.height)]
      })
      const colors = ['.vis-unit-line', '.vis-unit-preview'].map(selector => getComputedStyle(document.querySelector(selector)!).color)
      return { rows, children, colors }
    })
    const cut = [16, true, true]
    expect(measured.rows).toEqual([['top', 77, cut], ['one', 60, null], ['two', 77, cut], ['three', 77, cut], ['done', 78, null], ['done with words', 78, null]])
    expect(measured.children).toHaveLength(3)
    for (const [elbow, guide] of measured.children) { expect(Math.abs(elbow!)).toBeLessThanOrEqual(1); expect(Math.abs(guide!)).toBeLessThanOrEqual(1) }
    expect(new Set(measured.colors).size).toBe(2)
    await page.context().close()
  })

  it('leaves the parent line of a board card as high as its font', async () => {
    const page = await open()
    await page.evaluate(() => (window as any).board())
    const parent = page.locator('.vis-work-card.is-board > .vis-work-parent')
    expect(await parent.evaluate(line => getComputedStyle(line).lineHeight)).toBe('normal')
    await page.context().close()
  })

  it.each(['en', 'zh-CN'])('keeps Candidate B two-line rows legible and contrasted at 320px on a touch screen, in %s', async locale => {
    const page = await open(true)
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true)
    await page.evaluate(locale => (window as any).sessions(locale), locale)
    const result = await page.evaluate(() => {
      const tree = document.querySelector<HTMLElement>('.vis-work-tree')!
      const rootNode = tree.querySelector<HTMLElement>('.vis-work-tree-node')!
      const rootStyle = getComputedStyle(rootNode)
      const panelBg = getComputedStyle(document.querySelector<HTMLElement>('.vis-session-panel')!).backgroundColor
      const parseRgb = (color: string) => {
        const match = color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/)
        return match ? [Number(match[1]), Number(match[2]), Number(match[3]), match[4] === undefined ? 1 : Number(match[4])] : [0, 0, 0, 1]
      }
      const composite = (fg: number[], bg: number[]) => [0, 1, 2].map(i => fg[i]! * fg[3]! + bg[i]! * (1 - fg[3]!))
      const luminance = (rgb: number[]) => {
        const [r, g, b] = rgb.map(v => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 })
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
      }
      const contrast = (fgColor: string, bgColor: string) => {
        const bg = parseRgb(bgColor), fg = composite(parseRgb(fgColor), bg)
        const [l1, l2] = [luminance(fg), luminance(bg)].sort((a, b) => b - a)
        return Number(((l1! + 0.05) / (l2! + 0.05)).toFixed(2))
      }
      const rows = Array.from(tree.querySelectorAll<HTMLElement>('.vis-work-tree-children .vis-slim-card')).map(card => {
        const rect = card.getBoundingClientRect()
        const heading = card.querySelector<HTMLElement>('.vis-work-card-heading')!.getBoundingClientRect()
        const titleEl = card.querySelector<HTMLElement>('.vis-work-card-title')!
        const titleBox = titleEl.getBoundingClientRect()
        const unreadEl = card.querySelector<HTMLElement>('.vis-work-unread')
        const unreadBox = unreadEl?.getBoundingClientRect() ?? null
        const ageEl = card.querySelector<HTMLElement>('.vis-slim-meta time')!
        const ageBox = ageEl.getBoundingClientRect()
        const menuEl = card.querySelector<HTMLElement>('.vis-work-menu-trigger')!
        const menuBox = menuEl.getBoundingClientRect()
        const line2 = card.querySelector<HTMLElement>('.vis-unit-line')!
        const line2Box = line2.getBoundingClientRect()
        const line2Text = line2.querySelector<HTMLElement>('span')!
        const line1Parts = [titleBox, ...(unreadBox ? [unreadBox] : []), ageBox, menuBox]
        const unreadBg = unreadEl ? composite(parseRgb(getComputedStyle(unreadEl).backgroundColor), parseRgb(panelBg)) : null
        return {
          titleWidth: Math.round(titleBox.width),
          unread: unreadEl?.textContent ?? null,
          ageText: ageEl.textContent ?? '',
          ageOpacity: getComputedStyle(card.querySelector<HTMLElement>('.vis-slim-meta')!).opacity,
          menuOpacity: getComputedStyle(menuEl).opacity,
          line1Apart: line1Parts.slice(1).every((part, index) => part.left >= line1Parts[index]!.right - 0.5),
          line1Inside: menuBox.right <= rect.right + 0.5,
          twoLines: line2Box.top >= heading.bottom - 1 && line2Box.height >= 14,
          aligned: Math.abs(line2Box.left - titleBox.left) <= 2,
          line2Inside: line2Box.right <= rect.right + 0.5,
          icons: line2.querySelectorAll('.vis-agent-icon').length,
          line2Text: line2Text.textContent ?? '',
          agentsCount: (line2Text.getAttribute('title') ?? '').split(', ').filter(Boolean).length,
          titleContrast: contrast(getComputedStyle(titleEl).color, panelBg),
          line2Contrast: contrast(getComputedStyle(line2Text).color, panelBg),
          ageContrast: contrast(getComputedStyle(ageEl).color, panelBg),
          unreadContrast: unreadEl && unreadBg ? contrast(getComputedStyle(unreadEl).color, `rgb(${Math.round(unreadBg[0]!)}, ${Math.round(unreadBg[1]!)}, ${Math.round(unreadBg[2]!)})`) : null,
        }
      })
      return {
        hasDataUnit: tree.hasAttribute('data-unit'),
        previewCount: tree.querySelectorAll('.vis-unit-preview').length,
        hairlineTop: rootStyle.borderTopWidth,
        hairlineBottom: rootStyle.borderBottomWidth,
        rows,
      }
    })
    expect(result.hasDataUnit).toBe(false)
    expect(result.previewCount).toBe(0)
    expect(result.hairlineTop).toBe('1px')
    expect(result.hairlineBottom).toBe('1px')
    expect(result.rows).toHaveLength(2)
    const [pair, review] = result.rows.sort((a, b) => a.agentsCount - b.agentsCount)
    expect(review).toMatchObject({
      unread: '12', ageOpacity: '1', menuOpacity: '1', line1Apart: true, line1Inside: true,
      twoLines: true, aligned: true, line2Inside: true, icons: 2, agentsCount: 6,
    })
    expect(review!.titleWidth).toBeGreaterThanOrEqual(72)
    expect(review!.ageText.length).toBeGreaterThan(0)
    expect(review!.line2Text).toContain('+4 · ')
    expect(review!.line2Text).toContain(locale === 'zh-CN' ? '待审阅' : 'In review')
    expect(review!.titleContrast).toBeGreaterThanOrEqual(7)
    expect(review!.line2Contrast).toBeGreaterThanOrEqual(4.5)
    expect(review!.ageContrast).toBeGreaterThanOrEqual(4.5)
    expect(review!.unreadContrast).toBeGreaterThanOrEqual(4.5)
    expect(pair).toMatchObject({
      unread: null, ageOpacity: '1', menuOpacity: '1', line1Apart: true, line1Inside: true,
      twoLines: true, aligned: true, line2Inside: true, icons: 2, agentsCount: 2,
    })
    expect(pair!.titleWidth).toBeGreaterThanOrEqual(72)
    expect(pair!.line2Text).not.toContain('+')
    expect(pair!.titleContrast).toBeGreaterThanOrEqual(7)
    expect(pair!.line2Contrast).toBeGreaterThanOrEqual(4.5)
    await page.context().close()
  })

  it('keeps the repeating checkerboard on alpha hand-over report tile buttons', async () => {
    const page = await open()
    await page.evaluate(() => (window as any).alphaTile())
    const tile = await page.locator('button.vis-report-tile.vis-alpha-media').evaluate(el => {
      const style = getComputedStyle(el)
      return { backgroundImage: style.backgroundImage, backgroundRepeat: style.backgroundRepeat, backgroundSize: style.backgroundSize }
    })
    expect(tile.backgroundImage).toContain('conic-gradient')
    expect(tile.backgroundRepeat).toBe('repeat')
    expect(tile.backgroundSize).toBe('24px 24px')
    await page.context().close()
  })
})
