/// <reference types="node" />
import { existsSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

// The Settings window in a real browser with a scripted daemon: what the author typed, what each form sends, where focus goes.
let browser: Browser
let page: Page
let js: string
let css: string
const SECRET = 'typed-secret-value'

describe.skipIf(!existsSync(chromePath()))('Settings window', () => {
  beforeAll(async () => {
    const built = await build({
      stdin: { resolveDir: import.meta.dirname, loader: 'tsx', contents: `
        import { useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { LocaleProvider } from '@vis/ui-kit'
        import '@vis/ui-kit/theme.css'
        import './app.css'
        import { ProviderSettings } from './ProviderSettings'
        import { usePlugins } from './plugin-catalog'
        import { usePluginRuntime } from './plugin-views'
        const type = (id, extra = {}) => ({ type: id.toLowerCase(), label: { zh: id, en: id }, needsKey: true, kinds: ['image'], regions: [], allowCustomBaseUrl: true, knownModels: [], help: { consoleUrl: 'https://example.invalid', key: { zh: '', en: 'Get a key.' } }, verified: true, ...extra })
        const service = (name, kind, extra = {}, id = name.toLowerCase()) => ({ id, type: kind.toLowerCase(), label: name, baseUrl: 'https://' + id + '.example.test', needsKey: true, hasKey: true, canTestConnection: true, available: true, models: [{ id: id + '-model', label: id + ' model', kind: 'image', paramsSchema: {} }], ...extra })
        window.service = service
        window.initial = { agentIsolation: 'none', providerTypes: [type('Studio'), type('Keyless', { needsKey: false })], defaults: { image: { provider: 'alpha', model: 'alpha-model' } }, limits: { maxConcurrent: 2, dailyImage: 5, dailyVideo: 2, dailyAudio: 5 },
          providers: [service('Alpha', 'Studio'), service('Beta', 'Studio'), service('Local', 'Keyless', { needsKey: false, hasKey: false }), { id: 'mock', type: 'mock', label: 'Mock', needsKey: false, hasKey: false, available: true, models: [] }] }
        window.calls = []
        window.hold = null
        window.gates = {}
        window.saved = catalog => catalog
        let proxies = { global: { mode: 'inherit', hasSecret: false }, hosting: { mode: 'inherit', hasSecret: false }, providers: { beta: { mode: 'custom', origin: 'http://beta.proxy.test:1', hasSecret: true } } }
        const read = scope => scope.kind === 'provider' ? proxies.providers[scope.providerId] ?? { mode: 'inherit', hasSecret: false } : proxies[scope.kind]
        const write = (scope, value) => { proxies = scope.kind === 'provider' ? { ...proxies, providers: { ...proxies.providers, [scope.providerId]: value } } : { ...proxies, [scope.kind]: value } }
        const listeners = new Set()
        const rpc = { onProvidersChanged: listener => { listeners.add(listener); return () => listeners.delete(listener) }, onSkillsChanged: () => () => {}, onHabitsChanged: () => () => {}, async call(method, params) {
          if (!method.endsWith('.get') && !method.endsWith('List') && !method.endsWith('.list')) window.calls.push([method, params])
          if (window.gates[method]) await window.gates[method]
          if (method === 'plugins.list') return window.plugins
          if (method === 'plugins.rescan') return { revision: window.plugins.revision }
          if (method === 'plugins.setActive') {
            const change = params.change
            const { placement } = window.plugins
            if (change.kind === 'disable') {
              if (placement.theme?.plugin === change.plugin) placement.theme = null
              for (const key of Object.keys(placement.surfaces)) placement.surfaces[key] = placement.surfaces[key].filter(p => p.plugin !== change.plugin)
            } else if (change.kind === 'theme') {
              placement.theme = change.target && { plugin: change.target.plugin, theme: change.target.theme }
            } else {
              const targets = placement.surfaces[change.surface]
              if (change.active) targets.splice(0, 1, { plugin: change.plugin, view: change.view })
              else targets.splice(targets.findIndex(p => p.view === change.view && p.plugin === change.plugin), 1)
            }
            return { revision: ++window.plugins.revision }
          }
          if (method === 'plugins.setConfig') {
            const config = window.plugins.config[params.plugin] ??= {}
            config[params.key] = params.value
            return { revision: ++window.plugins.revision }
          }
          if (method === 'plugins.remove') {
            window.plugins.problems = window.plugins.problems.filter(p => p.id !== params.id)
            return { revision: ++window.plugins.revision }
          }
          if (method === 'fs.pickDirectory') return { path: '/plugins/test.speed', unsupported: false, cancelled: false }
          if (method === 'plugins.previewImport') return window.preview
          if (method === 'plugins.commitImport') return { revision: ++window.plugins.revision }
          if (method === 'proxy.get') { const answer = proxies; if (window.hold) await window.hold; return answer }
          if (method === 'proxy.update') { const url = params.url ? new URL(params.url) : null; write(params.scope, { mode: params.mode, ...(url ? { origin: url.origin } : {}), hasSecret: Boolean(params.credentials || url?.username) }); return proxies }
          if (method === 'proxy.clearSecret') { write(params.scope, { ...read(params.scope), hasSecret: false }); return proxies }
          if (method === 'hosting.get') return { config: { type: 'tos', region: 'r', bucket: 'b', accessKeyId: 'a', prefix: 'p/' }, hasSecret: true }
          if (method === 'hosting.setSecret' || method === 'hosting.clearSecret') return { hasSecret: method === 'hosting.setSecret' }
          if (method === 'providers.setKey' || method === 'providers.clearKey') return { providerId: params.providerId, hasKey: method === 'providers.setKey' }
          if (method === 'skill.libraryList') return { skills: [], drafts: [] }
          if (method === 'habit.list') return { habits: [], drafts: [], budget: { tokens: 0, limit: 100 } }
          if (method === 'work.setSlotLimit') return { used: 0, queue: [], bySpace: [{ spaceId: 'p1', used: 0, limit: params.limit }] }
          return {}
        } }
        const merge = (catalog, config) => ({ ...catalog, defaults: config.defaults, limits: config.limits, providers: [...config.providers.map(item => ({ ...catalog.providers.find(saved => saved.id === item.id), ...service(item.id, item.type), label: item.label, baseUrl: item.baseUrl, models: item.imageModels.map(model => ({ ...model, kind: 'image', paramsSchema: {} })) })), ...catalog.providers.filter(item => item.type === 'mock')] })
        const root = createRoot(document.getElementById('root'))
        const local = { rpc }
        const hosted = { rpc, mediaUrl: () => '' }
        // One session whose turns begin and end when the test says so
        const views = new Set(), turns = new Set()
        const speedView = activeTurnId => ({ status: 'open', ready: true, space: { spaceId: 'p1' }, state: { sessions: new Map([['one', { sessionId: 'one', activeTurnId }]]) } })
        let measured = speedView(null), seq = 0
        const setTurn = id => { measured = speedView(id); for (const listener of views) listener() }
        const session = { getView: () => measured, subscribe: listener => { views.add(listener); return () => views.delete(listener) }, onEvent: listener => { turns.add(listener); return () => turns.delete(listener) } }
        window.endTurn = payload => flushSync(() => { const turnId = 'turn-' + ++seq; setTurn(turnId); for (const listener of turns) listener({ seq, type: 'turn.stateChanged', payload: { turnId, status: 'completed', ...payload } }); setTurn(null) })
        function Host({ props }) {
          const [catalog, setCatalog] = useState(window.initial)
          const [open, setOpen] = useState(true)
          const plugins = usePlugins(props.hosted ? hosted : local, props.pluginsAvailable === true)
          const runtime = usePluginRuntime(session, plugins?.catalog)
          window.breakDisplay = (plugin, surface) => flushSync(() => runtime.failures.report(plugin, surface, plugins.catalog.revision))
          window.setCatalog = next => flushSync(() => setCatalog(next))
          const providerCatalog = { list: async () => catalog, update: async config => { window.calls.push(['providers.update', config]); const next = window.saved(merge(catalog, config)); setCatalog(next); return next } }
          return <><button id="opener" onClick={() => setOpen(true)}>Open</button>{open ? <ProviderSettings plugins={plugins && props.monitored ? { ...plugins, monitor: { runtime, sessionId: 'one' } } : plugins} catalog={catalog} rpc={rpc} providerCatalog={providerCatalog} localePreference={null} onLocaleChange={async () => {}} onClose={() => { window.closedTimes = (window.closedTimes ?? 0) + 1; setOpen(false) }} onUpdated={setCatalog}
            projects={[{ spaceId: 'p1', name: 'First' }]} slots={{ used: 0, queue: [], bySpace: [{ spaceId: 'p1', used: 0, limit: 2 }] }} telemetry={{ consent: { choice: false }, choose: async () => {} }} {...props} /> : null}</>
        }
        window.show = (props = {}) => flushSync(() => root.render(<LocaleProvider locale="en" setLocale={() => {}}><Host key={Math.random()} props={props} /></LocaleProvider>))
      ` }, bundle: true, write: false, outdir: '/tmp/vis-settings-bundle', format: 'iife', platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
    })
    js = built.outputFiles.find(file => file.path.endsWith('.js'))!.text
    css = built.outputFiles.find(file => file.path.endsWith('.css'))!.text
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
  }, 30_000)
  beforeEach(async () => {
    page = await browser.newPage({ viewport: { width: 1200, height: 800 }, reducedMotion: 'reduce' })
    await page.route('http://localhost/**', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
    await page.goto('http://localhost/')
    await page.addStyleTag({ content: css })
    await page.addScriptTag({ content: js })
    page.setDefaultTimeout(5000)
  })
  afterEach(async () => { await page?.close() })
  afterAll(async () => { await browser?.close() }, 30_000)

  const show = (props = {}) => page.evaluate(value => (window as any).show(value), props)
  const dialog = () => page.getByRole('dialog', { name: 'Settings', exact: true })
  const button = (name: string | RegExp) => dialog().getByRole('button', { name, ...(typeof name === 'string' ? { exact: true } : {}) })
  const nav = (name: string) => page.getByRole('navigation', { name: 'Settings sections' }).getByRole('button', { name, exact: true })
  const service = (id: string) => page.locator(`[data-service="${id.toLowerCase()}"]`)
  const back = () => button('Back to Generation services')
  const focused = () => page.evaluate(() => { const e = document.activeElement as HTMLElement; return e.dataset.service ?? e.dataset.path ?? (e.id === 'opener' ? 'opener' : e.getAttribute('aria-label') ?? e.textContent) })
  const calls = () => page.evaluate(() => (window as any).calls as [string, any][])
  const answers: string[] = []
  /** Answers the next questions in order; any other question fails the test. */
  const answer = (...values: boolean[]) => {
    answers.length = 0
    page.removeAllListeners('dialog')
    page.on('dialog', question => { answers.push(question.message()); const next = values.shift(); void (next ? question.accept() : question.dismiss()) })
  }
  const proxyCard = () => page.locator('.settings-proxy-card:not([hidden])')
  const openProxy = async () => { const fold = proxyCard().getByRole('button', { name: /^Proxy/ }); if (await fold.getAttribute('aria-expanded') !== 'true') await fold.click() }

  it('fits every section without a sidebar scrollbar and opens one service from the list and back', async () => {
    await show()
    const sidebar = page.getByRole('navigation', { name: 'Settings sections' })
    expect(await sidebar.getByRole('button').count()).toBe(9)
    expect(await sidebar.evaluate(element => element.scrollHeight - element.clientHeight)).toBe(0)
    await page.setViewportSize({ width: 1200, height: 600 })
    expect(await sidebar.evaluate(element => element.scrollHeight - element.clientHeight)).toBe(0)
    await service('Beta').click()
    await page.getByRole('heading', { name: 'Beta', exact: true }).waitFor()
    expect(await focused()).toBe('Beta')
    await back().click()
    await expect.poll(focused).toBe('beta')
    expect(await service('Beta').evaluate(element => element === document.activeElement)).toBe(true)
    expect(await nav('Generation services').getAttribute('aria-current')).toBe('page')
  })

  it('hides the Plugins page without local daemon support and on hosted connections', async () => {
    for (const props of [{}, { pluginsAvailable: true, hosted: true }]) {
      await show(props)
      await nav('General').waitFor()
      expect(await nav('Plugins').count()).toBe(0)
    }
  })

  async function openPlugins(invalid = false, props = {}) {
    await page.evaluate(invalid => {
      const manifest = (id: string, text: string) => ({
        apiVersion: 'vis.plugin/1', id, version: '1.0.0', name: { en: text }, capabilities: ['metrics.outputSpeed'],
        settings: [
          { key: 'round', type: 'boolean', label: { en: 'Round speed' }, default: true },
          { key: 'show-average', type: 'boolean', label: { en: 'Show turn average' }, default: true },
          { key: 'units', type: 'select', label: { en: 'Units' }, default: 'seconds', options: [
            { value: 'seconds', label: { en: 'Seconds' } }, { value: 'minutes', label: { en: 'Minutes' } },
          ] },
        ],
        contributes: { views: [{ id: 'speed', name: { en: text }, surfaces: {
          'chat.statusChip': { live: 'speed.live', idle: 'speed.average' }, 'sidebar.panel': { rows: ['speed.live'] },
        } }] },
      })
      const ids = ['test.first', 'test.second', 'test.third', 'test.fourth', 'test.fifth']
      const plugins = ids.map(id => ({ manifest: manifest(id, id.split('.')[1]!), source: 'local', granted: true, digest: 'sha256:' + 'a'.repeat(64) }))
      const refs = ids.map(plugin => ({ plugin, view: 'speed' }))
      const w = window as any
      w.plugins = {
        revision: 7, grants: {}, config: {}, problems: [
          { id: 'test.broken', digest: 'sha256:' + 'c'.repeat(64), problems: [{ code: 'invalid_manifest', path: 'contributes' }] },
          { id: 'test.unsafe', problems: [{ code: 'unsafe_file' }] },
        ],
        plugins: [...plugins, {
          manifest: { apiVersion: 'vis.plugin/1', id: 'vis.harbor', version: '1.0.0', name: { en: 'Harbor' },
            capabilities: ['theme'], contributes: { themes: [{ id: 'night', name: { en: 'Harbor Night' }, base: 'dark', colors: invalid ? { 'input-edge': '#121212' } : {} }] } },
          source: 'bundled', granted: true, digest: 'sha256:' + 'd'.repeat(64),
        }],
        placement: { theme: invalid ? { plugin: 'vis.harbor', theme: 'night' } : null, surfaces: { 'chat.statusChip': [refs[0]], 'canvas.hudChip': [], 'sidebar.panel': refs.slice(0, 4) } },
      }
      w.submits = 0
      document.addEventListener('submit', () => w.submits++, true)
      w.preview = {
        manifest: manifest('test.speed', 'Newest'), handle: crypto.randomUUID(), added: ['metrics.outputSpeed'], removed: [],
        digest: 'sha256:' + 'b'.repeat(64), installedVersion: null, installedDigest: null,
      }
    }, invalid)
    await show({ pluginsAvailable: true, ...props })
    await nav('Plugins').click()
    await button('Harbor').waitFor()
  }

  it('filters cards, opens diagnostics and removes only a digest-bound local folder', async () => {
    await openPlugins()
    await dialog().getByText('Needs attention').waitFor()
    await button('Themes').click()
    expect(await button('fifth').count()).toBe(0)
    await button('Harbor').click()
    await dialog().getByText('Theme palette').waitFor()
    await dialog().getByText('16/16 contrast and brightness checks passed').waitFor()
    expect(await button('Remove plugin').count()).toBe(0)
    await button('Back to Plugins').click()
    expect(await button('Themes').getAttribute('aria-pressed')).toBe('true')
    await button('Views').click()
    expect(await button('Harbor').count()).toBe(0)
    const search = dialog().getByRole('searchbox')
    await search.fill('FiFtH')
    await search.press('Enter')
    expect(await button('first').count()).toBe(0)
    await button('fifth').waitFor()
    await search.clear()
    await button('All').click()
    await button('test.unsafe').click()
    expect(await button('Remove plugin').count()).toBe(0)
    await button('Back to Plugins').click()
    await button('test.broken').click()
    await dialog().getByText(/contributes — Check the fields/).waitFor()
    answer(true)
    await button('Remove plugin').click()
    await button('Harbor').waitFor()
    await expect.poll(() => button('test.broken').count()).toBe(0)
    expect((await calls()).at(-1)).toEqual(['plugins.remove', {
      id: 'test.broken', digest: 'sha256:' + 'c'.repeat(64), requestId: expect.any(String), expectedRevision: 7,
    }])
    expect(await page.evaluate(() => (window as any).submits)).toBe(0)
  })

  it('disables a failed palette before saving, names the pair and offers a reset for an invalidated theme', async () => {
    await openPlugins(true)
    const toggle = dialog().getByRole('switch', { name: 'Enable or disable Harbor' })
    expect(await toggle.isChecked()).toBe(false)
    expect(await toggle.isDisabled()).toBe(true)
    await button('Harbor').click()
    expect(await button('Enable').isDisabled()).toBe(true)
    expect(await dialog().getByRole('radio', { name: 'Harbor Night' }).isDisabled()).toBe(true)
    await dialog().getByText('15/16 contrast and brightness checks passed').waitFor()
    await dialog().getByText(/input-edge and surface-canvas/).first().waitFor()
    expect((await calls()).map(([method]) => method)).toEqual(['plugins.rescan'])
    await button('Reset to default theme').click()
    await expect.poll(() => button('Reset to default theme').count()).toBe(0)
    expect((await calls()).at(-1)?.[1].change).toEqual({ kind: 'theme', target: null })
  })

  it('uses the switch directly for one unoccupied choice and clears that plugin alone', async () => {
    await openPlugins()
    const toggle = dialog().getByRole('switch', { name: 'Enable or disable Harbor' })
    await toggle.click()
    await expect.poll(() => toggle.isChecked()).toBe(true)
    await toggle.click()
    await expect.poll(() => toggle.isChecked()).toBe(false)
    expect(await dialog().getByRole('switch', { name: 'Enable or disable first' }).isChecked()).toBe(true)
    const digest = 'sha256:' + 'd'.repeat(64)
    expect((await calls()).slice(1).map(([, params]) => params.change)).toEqual([
      { kind: 'theme', target: { plugin: 'vis.harbor', theme: 'night', digest } },
      { kind: 'disable', plugin: 'vis.harbor', digest },
    ])
  })

  it('saves declarative settings immediately without submitting the outer form', async () => {
    await openPlugins()
    await button('first').click()
    await dialog().getByText('Permissions and source').waitFor()
    await dialog().getByText('plugins/test.first').waitFor()
    const toggle = dialog().getByRole('switch', { name: 'Round speed' })
    expect(await toggle.isChecked()).toBe(true)
    await toggle.click()
    await expect.poll(() => toggle.isChecked()).toBe(false)
    const units = dialog().getByLabel('Units')
    await units.selectOption('minutes')
    await expect.poll(() => units.inputValue()).toBe('minutes')
    await button('Back to Plugins').click()
    await button('first').click()
    expect(await toggle.isChecked()).toBe(false)
    expect(await units.inputValue()).toBe('minutes')
    const base = { plugin: 'test.first', digest: 'sha256:' + 'a'.repeat(64), requestId: expect.any(String) }
    expect((await calls()).slice(1)).toEqual([
      ['plugins.setConfig', { ...base, key: 'round', value: false, expectedRevision: 7 }],
      ['plugins.setConfig', { ...base, key: 'units', value: 'minutes', expectedRevision: 8 }],
    ])
    expect(await page.evaluate(() => (window as any).submits)).toBe(0)
  })

  it('says why a speed is missing in the open session, follows the switches and names a display that broke', async () => {
    await openPlugins(false, { monitored: true })
    await button('first').click()
    const status = dialog().locator('aside')
    await status.getByText('Chat · Sidebar').waitFor()
    await status.getByText('Figures appear after the Agent finishes a turn.', { exact: true }).waitFor()
    await page.evaluate(() => (window as any).endTurn({}))
    await status.getByText('No average: this Agent did not report token usage.', { exact: true }).waitFor()
    await page.evaluate(() => (window as any).endTurn({ usage: { source: 'sdk', inputTokens: 1, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 300, totalTokens: 301 }, timing: { activeMs: 10_000 } }))
    await status.getByText('30 tok/s', { exact: true }).waitFor()
    expect(await status.getByText(/^No average/).count()).toBe(0)
    await dialog().getByRole('switch', { name: 'Show turn average' }).click()
    await expect.poll(() => status.getByText('Last turn average', { exact: true }).count()).toBe(0)
    await page.evaluate(() => (window as any).breakDisplay('test.first', 'chat.statusChip'))
    await status.getByText('The Chat display stopped after an error. Disable and enable the plugin to try again.', { exact: true }).waitFor()
    // Another plugin's page says nothing of it, and a plugin without displays has no figures
    await button('Back to Plugins').click()
    await button('Harbor').click()
    expect(await status.getByRole('definition').count()).toBe(2)
    expect(await page.evaluate(() => (window as any).submits)).toBe(0)
  })

  it('opens a plugin from anywhere on its row, keeps the switch apart and shows focus around the row', async () => {
    await openPlugins()
    const row = dialog().getByRole('article').filter({ has: page.getByRole('button', { name: 'Harbor', exact: true }) })
    const box = (await row.boundingBox())!
    const heights = await dialog().locator('.plugin-list').first().getByRole('article').evaluateAll(items => new Set(items.map(item => Math.round(item.getBoundingClientRect().height))).size)
    expect([box.height <= 64, heights]).toEqual([true, 1])
    // Every row starts, ends and stands its switch on the same lines
    const edges = await dialog().locator('.plugin-list').first().getByRole('switch').evaluateAll(items => new Set(items.map(item => Math.round(item.getBoundingClientRect().left))).size)
    expect(edges).toBe(1)
    await row.getByRole('switch').click()
    await expect.poll(() => row.getByRole('switch').isChecked()).toBe(true)
    await button('Harbor').focus()
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Tab')
    expect(await button('Harbor').evaluate(element => getComputedStyle(element, '::after').outlineStyle)).toBe('solid')
    await page.mouse.click(box.x + box.width - 8, box.y + box.height / 2)
    await dialog().getByText('Theme palette').waitFor()
  })

  it('asks where to place a view, warns before a chip change and blocks a fifth panel without submitting Settings', async () => {
    await openPlugins()
    await dialog().getByRole('switch', { name: 'Enable or disable fifth' }).click()
    await dialog().getByText(/Choose a theme or display placement/).waitFor()
    expect((await calls()).map(([method]) => method)).toEqual(['plugins.rescan'])
    const fifth = dialog().getByRole('group', { name: 'fifth' })
    await fifth.getByText('Replaces “first”').waitFor()
    expect(await fifth.getByRole('checkbox').count()).toBe(2)
    expect(await fifth.getByLabel('Sidebar').isDisabled()).toBe(true)
    const chat = fifth.getByLabel('Chat')
    await chat.press('Enter')
    await chat.click()
    await expect.poll(() => chat.isChecked()).toBe(true)
    await button('Back to Plugins').click()
    await button('first').click()
    expect(await dialog().getByRole('group', { name: 'first' }).getByLabel('Sidebar').isChecked()).toBe(true)
    await button('Back to Plugins').click()
    const firstCalls = await calls()
    expect(firstCalls.map(([method]) => method)).toEqual(['plugins.rescan', 'plugins.setActive'])
    expect(firstCalls[1]![1]).toEqual({
      requestId: expect.any(String), expectedRevision: 7,
      change: { kind: 'view', plugin: 'test.fifth', view: 'speed', surface: 'chat.statusChip', active: true, digest: 'sha256:' + 'a'.repeat(64) },
    })
    await button('Import folder').click()
    await dialog().getByText('Newest').waitFor()
    expect((await calls()).map(([method]) => method)).not.toContain('plugins.commitImport')
    await button('Install plugin').click()
    await button('Install plugin').waitFor({ state: 'detached' })
    expect((await calls()).at(-1)).toEqual(['plugins.commitImport', {
      handle: await page.evaluate(() => (window as any).preview.handle), installedDigest: null, expectedRevision: 8, requestId: expect.any(String),
    }])
    expect(await page.evaluate(() => (window as any).submits)).toBe(0)
  })

  it('keeps an unsaved proxy address of each service while the author looks elsewhere, and holds only that service’s test', async () => {
    answer()
    await show()
    await service('Alpha').click()
    await openProxy()
    await proxyCard().getByLabel('Connection').selectOption('custom')
    await proxyCard().getByLabel('Proxy address').fill('http://alpha.proxy.tes')
    expect(await button('Test connection').isDisabled()).toBe(true)
    await back().click()
    await service('Alpha').getByText('Unsaved', { exact: true }).waitFor()
    expect(await service('Beta').getByText('Unsaved', { exact: true }).count()).toBe(0)
    await service('Beta').click()
    // A service with a route of its own opens its card by itself
    await expect.poll(() => proxyCard().getByLabel('Proxy address').inputValue()).toBe('http://beta.proxy.test:1')
    expect(await button('Test connection').isDisabled()).toBe(false)
    await nav('General').click()
    await nav('Generation services').click()
    await service('Alpha').click()
    expect(await proxyCard().getByLabel('Proxy address').inputValue()).toBe('http://alpha.proxy.tes')
    expect(await proxyCard().getByLabel('Connection').inputValue()).toBe('custom')
    expect(answers).toEqual([])
    answer(true)
    await button('Close settings').click()
    expect(answers).toHaveLength(1)
  })

  it.each([
    ['an API key', async () => { await dialog().getByLabel('API Key').fill(SECRET) }, () => dialog().getByLabel('API Key').inputValue()],
    ['a proxy password', async () => { await openProxy(); await proxyCard().getByLabel('Connection').selectOption('custom'); await proxyCard().getByLabel('Proxy address').fill('http://p.test:1'); await proxyCard().getByLabel(/password/).fill(SECRET) }, () => proxyCard().getByLabel(/password/).inputValue()],
    ['a proxy user name', async () => { await openProxy(); await proxyCard().getByLabel('Connection').selectOption('custom'); await proxyCard().getByLabel('Proxy address').fill('http://p.test:1'); await proxyCard().getByLabel(/username/).fill(SECRET) }, () => proxyCard().getByLabel(/username/).inputValue()],
    ['credentials inside the address', async () => { await openProxy(); await proxyCard().getByLabel('Connection').selectOption('custom'); await proxyCard().getByLabel('Proxy address').fill(`http://me:${SECRET}@p.test:1`) }, () => proxyCard().getByLabel('Proxy address').inputValue()],
    ['half an address with credentials', async () => { await openProxy(); await proxyCard().getByLabel('Connection').selectOption('custom'); await proxyCard().getByLabel('Proxy address').fill(`http://me:${SECRET}`) }, () => proxyCard().getByLabel('Proxy address').inputValue()],
  ] as const)('asks before a page with %s goes away; staying keeps it, leaving clears it everywhere', async (_name, type, value) => {
    await show()
    await service('Alpha').click()
    await type()
    const typed = await value()
    expect(typed).toContain(SECRET)
    for (const leave of [() => back().click(), () => nav('Media hosting').click(), () => nav('Generation services').click()]) {
      answer(false)
      await leave()
      expect(answers).toEqual(['The key or password you just typed is not saved, and continuing clears it. Continue?'])
      expect(await value()).toBe(typed)
      await page.getByRole('heading', { name: 'Alpha', exact: true }).waitFor()
    }
    answer(true)
    await back().click()
    await service('Alpha').waitFor()
    expect(await page.evaluate(secret => [...document.querySelectorAll('input')].some(input => input.value.includes(secret)), SECRET)).toBe(false)
    answer()
    await service('Beta').click()
    expect(answers).toEqual([])
    expect(await calls()).toEqual([])
  })

  it('keeps only the safe part of an address when its credentials are given up', async () => {
    await show()
    await service('Alpha').click()
    await openProxy()
    await proxyCard().getByLabel('Connection').selectOption('custom')
    await proxyCard().getByLabel('Proxy address').fill(`http://me:${SECRET}@p.test:81/`)
    answer(true)
    await back().click()
    answer()
    await service('Alpha').click()
    expect(await proxyCard().getByLabel('Proxy address').inputValue()).toBe('http://p.test:81')
  })

  it('asks before folding the card or changing the mode takes a password away, and clearing stored credentials leaves the edit alone', async () => {
    await show()
    await service('Beta').click()
    const address = proxyCard().getByLabel('Proxy address')
    await expect.poll(() => address.inputValue()).toBe('http://beta.proxy.test:1')
    await address.fill('http://edited.proxy.test:2')
    await proxyCard().getByLabel(/password/).fill(SECRET)
    answer(false, false)
    await proxyCard().getByLabel('Connection').selectOption('direct')
    expect(await proxyCard().getByLabel('Connection').inputValue()).toBe('custom')
    await proxyCard().getByRole('button', { name: /^Proxy/ }).click()
    expect(answers).toHaveLength(2)
    expect(await proxyCard().getByLabel(/password/).inputValue()).toBe(SECRET)
    answer()
    await proxyCard().getByRole('button', { name: 'Clear credentials' }).click()
    await expect.poll(async () => (await calls()).map(([method]) => method)).toEqual(['proxy.clearSecret'])
    expect(await address.inputValue()).toBe('http://edited.proxy.test:2')
    expect(await proxyCard().getByLabel(/password/).inputValue()).toBe(SECRET)
    answer(true)
    await proxyCard().getByLabel('Connection').selectOption('direct')
    await proxyCard().getByLabel('Connection').selectOption('custom')
    expect(await proxyCard().getByLabel(/password/).inputValue()).toBe('')
    // The flag went with the field, so nothing claims a password that is not there
    expect(await proxyCard().getByText('Enter a username with the password').count()).toBe(0)
  })

  it('asks before leaving a typed hosting secret, and hosting has the notice above its first credential', async () => {
    await show({ initialSection: 'hosting' })
    const secret = dialog().getByLabel('Secret access key')
    await expect.poll(() => secret.isEnabled()).toBe(true)
    await secret.fill(SECRET)
    answer(false)
    await nav('General').click()
    expect(answers).toHaveLength(1)
    expect(await secret.inputValue()).toBe(SECRET)
    answer(true)
    await nav('General').click()
    await nav('Media hosting').click()
    expect(await secret.inputValue()).toBe('')
  })

  it('shows the Windows notice once per page that takes a credential, also for a service without a key', async () => {
    await show()
    const notice = dialog().getByText(/^Agents on Windows run without an isolation sandbox/).filter({ visible: true })
    expect(await notice.count()).toBe(0)
    await service('Alpha').click()
    expect(await notice.count()).toBe(1)
    expect(await notice.evaluate((element, field) => Boolean(element.compareDocumentPosition(document.querySelector(field)!) & Node.DOCUMENT_POSITION_FOLLOWING), 'input[id$="-key"]')).toBe(true)
    await back().click()
    await service('Local').click()
    await openProxy()
    await expect.poll(() => notice.count()).toBe(1)
  })

  it('a deleted service can come back until the configuration is saved, with its default and proxy draft', async () => {
    await show()
    await service('Alpha').click()
    await openProxy()
    await proxyCard().getByLabel('Connection').selectOption('direct')
    answer(true)
    await button('Delete service').click()
    await button('Undo deleting Alpha').waitFor()
    expect(await service('Alpha').count()).toBe(0)
    await button('Undo deleting Alpha').click()
    await expect.poll(focused).toBe('alpha')
    expect(await page.locator('[data-service]').evaluateAll(rows => rows.map(row => (row as HTMLElement).dataset.service))).toEqual(['alpha', 'beta', 'local', 'mock'])
    await service('Alpha').click()
    expect(await proxyCard().getByLabel('Connection').inputValue()).toBe('direct')
    await nav('Defaults and limits').click()
    expect(await dialog().getByLabel('Default image model').inputValue()).toContain('alpha-model')
    expect(await calls()).toEqual([])
  })

  it('a service that disappears or is replaced elsewhere leads back to the list; a draft waits for the author instead', async () => {
    await show()
    await service('Beta').click()
    await page.evaluate(() => { const w = window as any; w.setCatalog({ ...w.initial, providers: w.initial.providers.filter((p: any) => p.id !== 'beta') }) })
    await service('Alpha').waitFor()
    await dialog().getByText('This service was deleted or replaced elsewhere.').waitFor()
    await expect.poll(focused).toBe('Generation services')

    await service('Alpha').click()
    await openProxy()
    await proxyCard().getByLabel('Connection').selectOption('direct')
    // The same ID now names a service of another type: its key and proxy are not this page's to change
    await page.evaluate(() => { const w = window as any; w.setCatalog({ ...w.initial, providers: [w.service('Alpha', 'Keyless'), ...w.initial.providers.slice(2)] }) })
    await dialog().getByText('The service configuration changed elsewhere', { exact: false }).or(button('Load latest configuration')).first().waitFor()
    await page.getByRole('heading', { name: 'Alpha', exact: true }).waitFor()
    expect(await proxyCard().getByLabel('Connection').inputValue()).toBe('direct')
    expect(await dialog().getByLabel('API Key').isEditable()).toBe(false)
    expect(await button('Test connection').isDisabled()).toBe(true)
    expect(await button('Clear key').isDisabled()).toBe(true)
    await dialog().getByText('This service was changed or replaced elsewhere.', { exact: false }).waitFor()
    // Nothing here may reach the service that has this ID now, by any way of saving
    expect(await proxyCard().getByRole('button', { name: 'Save proxy settings' }).isDisabled()).toBe(true)
    await page.evaluate(() => { for (const form of document.querySelectorAll<HTMLFormElement>('body > form')) form.requestSubmit() })
    expect(await calls()).toEqual([])
    answer(false)
    await button(/^Load latest/).click()
    expect(await proxyCard().getByLabel('Connection').inputValue()).toBe('direct')
    answer(true)
    await button(/^Load latest/).click()
    await service('Alpha').waitFor()
    await service('Alpha').click()
    await openProxy()
    expect(await proxyCard().getByLabel('Connection').inputValue()).toBe('inherit')
  })

  const alpha = (extra: Record<string, unknown>, types?: string[]) => page.evaluate(([extra, types]) => {
    const w = window as any
    w.setCatalog({ ...w.initial, providerTypes: types ? w.initial.providerTypes.filter((type: any) => (types as string[]).includes(type.type)) : w.initial.providerTypes, providers: [w.service('Alpha', 'Studio', extra), ...w.initial.providers.slice(1)] })
  }, [extra, types] as const)

  it('a key typed for an address that changed elsewhere stays here, unsent, until the author loads the change', async () => {
    answer()
    await show()
    await service('Alpha').click()
    const key = dialog().getByLabel('API Key')
    await key.fill(SECRET)
    await alpha({ baseUrl: 'https://moved.example.test' })
    await dialog().getByText('This service was changed or replaced elsewhere.', { exact: false }).waitFor()
    expect(await dialog().getByLabel('Base URL').inputValue()).toBe('https://alpha.example.test')
    await key.press('Enter')
    expect(await button('Save key').isDisabled()).toBe(true)
    expect(await key.inputValue()).toBe(SECRET)
    expect(await calls()).toEqual([])
    expect(answers).toEqual([])
    answer(false)
    await button(/^Load latest/).click()
    expect(await key.inputValue()).toBe(SECRET)
    answer(true)
    await button(/^Load latest/).click()
    await expect.poll(() => dialog().getByLabel('Base URL').inputValue()).toBe('https://moved.example.test')
    expect(answers).toHaveLength(1)
    expect(await key.inputValue()).toBe('')
    await key.fill(SECRET)
    await key.press('Enter')
    // The daemon can refuse it if the service moves again on the way
    await expect.poll(calls).toEqual([['providers.setKey', { providerId: 'alpha', apiKey: SECRET, expected: { type: 'studio', baseUrl: 'https://moved.example.test' } }]])
  })

  it.each(['unavailable', 'without its type'] as const)('a service that becomes %s elsewhere takes no typed credential away without a question', async how => {
    answer()
    await show()
    await service('Alpha').click()
    await openProxy()
    await proxyCard().getByLabel('Connection').selectOption('custom')
    await proxyCard().getByLabel('Proxy address').fill('http://alpha.proxy.test:3')
    await proxyCard().getByLabel('Username').fill('someone')
    await proxyCard().locator('input[type="password"]').fill(SECRET)
    await dialog().getByLabel('API Key').fill(SECRET)
    if (how === 'unavailable') await alpha({ available: false, hasKey: false }); else await alpha({}, ['keyless'])
    await button(/^Load latest/).waitFor()
    expect(await proxyCard().getByLabel('Username').inputValue()).toBe('someone')
    expect(await proxyCard().locator('input[type="password"]').inputValue()).toBe(SECRET)
    expect(await dialog().getByLabel('API Key').inputValue()).toBe(SECRET)
    expect(await proxyCard().getByRole('button', { name: 'Save proxy settings' }).isDisabled()).toBe(true)
    expect(answers).toEqual([])
    answer(true)
    await button(/^Load latest/).click()
    await expect.poll(() => page.locator('.settings-proxy-card').count()).toBe(0)
    expect(answers).toHaveLength(1)
    expect(await page.locator('input[type="password"]').evaluateAll(inputs => inputs.map(input => (input as HTMLInputElement).value).filter(Boolean))).toEqual([])
    expect(await calls()).toEqual([])
  })

  it('saving the configuration does not hide an editor in use when the service comes back unavailable', async () => {
    answer()
    await show()
    await service('Alpha').click()
    await openProxy()
    await proxyCard().getByLabel('Connection').selectOption('custom')
    await proxyCard().getByLabel('Proxy address').fill('http://alpha.proxy.test:3')
    await proxyCard().getByLabel('Username').fill('someone')
    await dialog().getByLabel('Name', { exact: true }).fill('Renamed')
    await page.evaluate(() => { const w = window as any; w.saved = (catalog: any) => ({ ...catalog, providers: catalog.providers.map((p: any) => p.id === 'alpha' ? { ...p, available: false } : p) }) })
    await button('Save configuration').click()
    await button(/^Load latest/).waitFor()
    expect(await proxyCard().getByLabel('Username').inputValue()).toBe('someone')
    expect(await proxyCard().getByRole('button', { name: 'Save proxy settings' }).isDisabled()).toBe(true)
    expect(answers).toEqual([])
  })

  it('an answer about a service that was replaced meanwhile is not reported for the new one', async () => {
    await show()
    await service('Alpha').click()
    await page.evaluate(() => { const w = window as any; w.gates['providers.setKey'] = new Promise(resolve => { w.release = resolve }) })
    await dialog().getByLabel('API Key').fill(SECRET)
    await button('Save key').click()
    await expect.poll(async () => (await calls()).length).toBe(1)
    await alpha({ baseUrl: 'https://moved.example.test', hasKey: false })
    await page.evaluate(() => { (window as any).release() })
    await expect.poll(() => dialog().getByLabel('API Key').isEnabled()).toBe(true)
    await expect.poll(() => dialog().getByLabel('Base URL').inputValue()).toBe('https://moved.example.test')
    expect(await dialog().getByText('Not configured', { exact: true }).filter({ visible: true }).count()).toBe(1)
    expect(await dialog().getByText('Key saved to', { exact: false }).count()).toBe(0)
  })

  it('saves and clears no key while the address on screen is not the saved one, nor a key typed for another address', async () => {
    answer(false, false, false)
    await show()
    await service('Alpha').click()
    const key = dialog().getByLabel('API Key'), url = dialog().getByLabel('Base URL')
    const unsaved = dialog().getByText('The service address is not saved yet.', { exact: false })
    const other = dialog().getByText('This key was typed for another address.', { exact: false })
    // A name says nothing about where requests go
    await dialog().getByLabel('Name', { exact: true }).fill('Renamed')
    await key.fill(SECRET)
    expect(await button('Save key').isEnabled()).toBe(true)
    await url.fill('https://intended.example.test')
    await unsaved.waitFor()
    expect(await button('Save key').isDisabled()).toBe(true)
    expect(await button('Clear key').isDisabled()).toBe(true)
    await key.press('Enter')
    await button('Save configuration').click()
    await unsaved.waitFor({ state: 'detached' })
    // Typed while the old address was shown, so it is not for the new one
    await other.waitFor()
    await key.press('Enter')
    expect(await button('Save key').isDisabled()).toBe(true)
    expect(await key.inputValue()).toBe(SECRET)
    expect((await calls()).map(([method]) => method)).toEqual(['providers.update'])
    // Spaces around it are not part of a key, so this is still the one typed for the old address
    for (const edit of ['Space', 'Backspace', 'Home', 'Space']) {
      await key.press(edit)
      expect(await other.count()).toBe(1)
      expect(await button('Save key').isDisabled()).toBe(true)
      await key.press('Enter')
      if (edit === 'Backspace') expect(await key.inputValue()).toBe(SECRET)
    }
    expect((await calls()).map(([method]) => method)).toEqual(['providers.update'])
    // Entered again after clearing, even the same key is meant for this address
    await key.fill('')
    expect(await other.count()).toBe(0)
    await key.fill(SECRET)
    expect(await button('Save key').isEnabled()).toBe(true)
    await key.fill('typed-for-the-new-one')
    expect(await other.count()).toBe(0)
    await key.press('Enter')
    await expect.poll(async () => (await calls()).at(-1)).toEqual(['providers.setKey', { providerId: 'alpha', apiKey: 'typed-for-the-new-one', expected: { type: 'studio', baseUrl: 'https://intended.example.test' } }])
    // A key typed for the new address waits for the save and then goes there
    await url.fill('https://third.example.test')
    await key.fill(SECRET)
    expect(await button('Save key').isDisabled()).toBe(true)
    await button('Save configuration').click()
    await expect.poll(() => button('Save key').isEnabled()).toBe(true)
    await button('Save key').click()
    await expect.poll(async () => (await calls()).at(-1)![1].expected?.baseUrl).toBe('https://third.example.test')
    expect(answers).toEqual([])
  })

  it('a different key of the same length replaces one typed for another address in a single edit', async () => {
    await show()
    await service('Alpha').click()
    const key = dialog().getByLabel('API Key')
    await key.fill(SECRET)
    await dialog().getByLabel('Base URL').fill('https://intended.example.test')
    await button('Save configuration').click()
    await dialog().getByText('This key was typed for another address.', { exact: false }).waitFor()
    await key.fill([...SECRET].reverse().join(''))
    expect(await button('Save key').isEnabled()).toBe(true)
  })

  it('loading a service that moved starts its proxy editor over, and only after a yes', async () => {
    await show()
    await service('Alpha').click()
    await openProxy()
    await proxyCard().getByLabel('Connection').selectOption('custom')
    await proxyCard().getByLabel('Proxy address').fill('http://old.proxy.test:3')
    await proxyCard().getByLabel('Username').fill('someone')
    await alpha({ baseUrl: 'https://moved.example.test' })
    answer(false)
    await button(/^Load latest/).click()
    expect(await proxyCard().getByLabel('Proxy address').inputValue()).toBe('http://old.proxy.test:3')
    expect(await proxyCard().getByLabel('Username').inputValue()).toBe('someone')
    answer(true)
    await button(/^Load latest/).click()
    await expect.poll(() => dialog().getByLabel('Base URL').inputValue()).toBe('https://moved.example.test')
    await openProxy()
    await expect.poll(() => proxyCard().getByLabel('Connection').isEnabled()).toBe(true)
    expect(await proxyCard().getByLabel('Connection').inputValue()).toBe('inherit')
    expect(await proxyCard().getByRole('button', { name: 'Save proxy settings' }).isDisabled()).toBe(true)
    expect(await proxyCard().getByText('Unsaved', { exact: true }).count()).toBe(0)
    expect(await calls()).toEqual([])
  })

  it('asks before a pasted login in the service address is left behind, and keeps only the address', async () => {
    await show()
    await service('Alpha').click()
    const url = dialog().getByLabel('Base URL')
    await url.fill('https://someone:hunter2@gateway.example.test/v1')
    answer(false)
    await back().click()
    expect(answers).toHaveLength(1)
    expect(await url.inputValue()).toBe('https://someone:hunter2@gateway.example.test/v1')
    answer(true)
    await back().click()
    await service('Alpha').click()
    expect(await url.inputValue()).toBe('https://gateway.example.test/v1')
    // Half a login has no safe part, so the saved address comes back
    await url.fill('https://someone:hun')
    answer(true)
    await back().click()
    await service('Alpha').click()
    expect(await url.inputValue()).toBe('https://alpha.example.test')
    // An address with a port or an IPv6 host carries no login
    for (const plain of ['https://gateway.example.test:8443/v1', 'http://[::1]:1234']) {
      await url.fill(plain)
      answer()
      await back().click()
      await service('Alpha').click()
      expect(answers).toEqual([])
      expect(await url.inputValue()).toBe(plain)
    }
  })

  it('asks before another region replaces an address with a login', async () => {
    await page.evaluate(() => { const w = window as any; w.initial.providerTypes[0].regions = [{ id: 'north', label: { zh: 'North', en: 'North' }, baseUrl: 'https://north.example.test' }] })
    await show()
    await service('Alpha').click()
    const url = dialog().getByLabel('Base URL')
    await url.fill('https://someone:hunter2@gateway.example.test')
    const region = dialog().getByLabel('Region', { exact: true })
    answer(false)
    await region.selectOption('north')
    expect(answers).toHaveLength(1)
    expect(await region.inputValue()).toBe('custom')
    expect(await url.inputValue()).toContain('hunter2')
    answer(true)
    await region.selectOption('north')
    await expect.poll(() => region.inputValue()).toBe('north')
    expect(answers).toHaveLength(1)
  })

  it('an IPv6 proxy address asks nothing, and a folded card saves nothing', async () => {
    await show()
    await service('Alpha').click()
    await openProxy()
    await proxyCard().getByLabel('Connection').selectOption('custom')
    await proxyCard().getByLabel('Proxy address').fill('http://[::1]:1234')
    answer()
    const submit = () => proxyCard().getByLabel('Proxy address').evaluate((input: HTMLInputElement) => { input.form!.requestSubmit() })
    await proxyCard().getByRole('button', { name: /^Proxy/ }).click()
    expect(answers).toEqual([])
    expect(await proxyCard().getByLabel('Proxy address').isVisible()).toBe(false)
    await submit()
    await page.waitForTimeout(50)
    expect(await calls()).toEqual([])
    await openProxy()
    await submit()
    await expect.poll(calls).toEqual([['proxy.update', { scope: { kind: 'provider', providerId: 'alpha' }, mode: 'custom', url: 'http://[::1]:1234', expected: { type: 'studio', baseUrl: 'https://alpha.example.test' } }]])
  })

  it('a late read never puts an older proxy rule over a saved one', async () => {
    await show()
    await service('Alpha').click()
    await openProxy()
    await expect.poll(() => proxyCard().getByLabel('Connection').isEnabled()).toBe(true)
    await back().click()
    await page.evaluate(() => { const w = window as any; w.hold = new Promise(resolve => { w.release = resolve }) })
    await service('Alpha').click()
    await openProxy()
    await proxyCard().getByLabel('Connection').selectOption('direct')
    await proxyCard().getByRole('button', { name: 'Save proxy settings' }).click()
    await expect.poll(() => proxyCard().getByRole('status').textContent()).toBe('Proxy settings saved')
    await page.evaluate(() => { const w = window as any; w.hold = null; w.release() })
    await page.waitForTimeout(50)
    expect(await proxyCard().getByLabel('Connection').inputValue()).toBe('direct')
  })

  it('every Enter and Save sends exactly its own request, with other editors open and the configuration unsaved', async () => {
    await show()
    await service('Beta').click()
    await expect.poll(() => proxyCard().getByLabel('Proxy address').inputValue()).toBe('http://beta.proxy.test:1')
    // Left unsaved: a hidden editor with something to save is the one that could send it by accident
    await proxyCard().getByLabel('Connection').selectOption('direct')
    await back().click()
    await service('Alpha').click()
    await dialog().getByLabel('Name', { exact: true }).fill('Alpha renamed')
    await openProxy()
    await proxyCard().getByLabel('Connection').selectOption('custom')
    const address = proxyCard().getByLabel('Proxy address')
    await address.fill('http://alpha.proxy.test:3')
    const composing = (locator: typeof address) => locator.evaluate(element => element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })))
    await composing(address)
    expect(await calls()).toEqual([])
    await address.press('Enter')
    await expect.poll(async () => (await calls()).map(([method, params]) => [method, params.scope?.providerId])).toEqual([['proxy.update', 'alpha']])
    // Submitting the hidden credential form itself, as a password manager can, stays inside it too
    await proxyCard().getByLabel('Connection').selectOption('direct')
    // and the editors of other services, of hosting and of the whole app, which are mounted but hidden, send nothing
    expect(await page.evaluate(() => { const forms = [...document.querySelectorAll<HTMLFormElement>('body > form')]; for (const form of forms) form.requestSubmit(); return forms.length })).toBe(4)
    await expect.poll(async () => (await calls()).map(([method]) => method)).toEqual(['proxy.update', 'proxy.update'])
    const key = dialog().getByLabel('API Key')
    await key.fill(SECRET)
    await composing(key)
    expect(await calls()).toHaveLength(2)
    await key.press('Enter')
    await expect.poll(async () => (await calls()).map(([method]) => method)).toEqual(['proxy.update', 'proxy.update', 'providers.setKey'])
    await nav('Defaults and limits').click()
    const slot = dialog().getByLabel('First limit', { exact: true })
    await slot.fill('4')
    await composing(slot)
    expect(await calls()).toHaveLength(3)
    await slot.press('Enter')
    await expect.poll(async () => (await calls()).at(-1)![0]).toBe('work.setSlotLimit')
    await nav('Network proxy').click()
    await dialog().getByLabel('Proxy address').filter({ visible: true }).fill('http://all.proxy.test:4')
    await dialog().getByLabel('Proxy address').filter({ visible: true }).press('Enter')
    await expect.poll(async () => (await calls()).at(-1)![1].scope).toEqual({ kind: 'global' })
    expect((await calls()).some(([method]) => method === 'providers.update')).toBe(false)
    await nav('Defaults and limits').click()
    await button('Save configuration').click()
    await expect.poll(async () => (await calls()).filter(([method]) => method === 'providers.update').length).toBe(1)
    expect(await calls()).toHaveLength(6)
  })

  it('an invalid configuration opens the page of the first problem and focuses that field, not a hidden one', async () => {
    await show()
    await service('Alpha').click()
    await openProxy()
    await proxyCard().getByLabel('Connection').selectOption('custom')
    await proxyCard().getByLabel('Proxy address').fill('not a proxy')
    await back().click()
    await service('Beta').click()
    await dialog().getByLabel('Model ID').fill('')
    await nav('Defaults and limits').click()
    await button('Save configuration').click()
    await page.getByRole('heading', { name: 'Beta', exact: true }).waitFor()
    await expect.poll(focused).toBe('providers.1.imageModels.0.id')
    await dialog().getByLabel('Model ID').fill('beta-model')
    await nav('Defaults and limits').click()
    await dialog().getByLabel('Agent daily image limit').fill('')
    await nav('Generation services').click()
    await button('Save configuration').click()
    await expect.poll(focused).toBe('limits.dailyImage')
    expect((await calls())).toEqual([])
  })

  it('the type chooser is the only layer: nothing behind it takes focus, one Escape closes it alone, and adding leads to the new service', async () => {
    await show()
    await button('+ Add service').click()
    const chooser = page.getByRole('dialog', { name: 'Choose a generation service' })
    await chooser.waitFor()
    expect(await page.locator('.provider-settings-list, .provider-settings-main, .provider-settings-header').evaluateAll(elements => elements.map(element => element.hasAttribute('inert')))).toEqual([true, true, true])
    for (let i = 0; i < 6; i++) { await page.keyboard.press('Tab'); expect(await chooser.evaluate(element => element.contains(document.activeElement))).toBe(true) }
    await page.keyboard.press('Shift+Tab')
    expect(await chooser.evaluate(element => element.contains(document.activeElement))).toBe(true)
    await page.keyboard.press('Escape')
    await chooser.waitFor({ state: 'detached' })
    await expect.poll(focused).toBe('+ Add service')
    expect(await dialog().isVisible()).toBe(true)
    await button('+ Add service').click()
    await chooser.getByRole('button', { name: /^Studio/ }).click()
    await page.getByRole('heading', { name: 'Studio', exact: true }).waitFor()
    await expect.poll(focused).toBe('Studio')
    await back().click()
    await expect.poll(() => page.evaluate(() => (document.activeElement as HTMLElement).dataset.service?.startsWith('studio-'))).toBe(true)
  })

  it('Tab stays inside from textareas, summaries and links, skips hidden pages, and starts over after focus is lost', async () => {
    await show({ initialSection: 'mySkills' })
    const reachable = async () => {
      const seen: string[] = []
      await button('Close settings').focus()
      for (let i = 0; i < 40; i++) {
        await page.keyboard.press('Tab')
        const state = await page.evaluate(() => { const e = document.activeElement as HTMLElement; return { inside: Boolean(e.closest('dialog.provider-settings')), hidden: Boolean(e.closest('[hidden]')), name: e.getAttribute('aria-label') ?? e.textContent ?? '' } })
        expect(state).toMatchObject({ inside: true, hidden: false })
        if (state.name === 'Close settings') return seen
        seen.push(state.name)
      }
      throw new Error('Tab never came back to the first control')
    }
    expect((await reachable()).length).toBeGreaterThan(9)
    await page.evaluate(() => {
      const pane = document.querySelector('.provider-settings-content')!
      pane.insertAdjacentHTML('beforeend', '<details id="closed"><summary>More</summary><button>Folded</button></details><fieldset disabled><button>Off</button></fieldset><a href="#x" id="last">Link</a>')
    })
    await page.locator('#last').focus()
    await page.keyboard.press('Tab')
    expect(await focused()).toBe('Close settings')
    await page.keyboard.press('Shift+Tab')
    expect(await focused()).toBe('Link')
    const names = await reachable()
    expect(names).toContain('More')
    expect(names).not.toContain('Folded')
    expect(names).not.toContain('Off')
    await page.evaluate(() => (document.activeElement as HTMLElement).blur())
    await page.keyboard.press('Tab')
    expect(await dialog().evaluate(element => element.contains(document.activeElement))).toBe(true)
  })

  it('stays open and usable however often Escape is refused, and gives focus back when it closes', async () => {
    await show()
    await service('Alpha').click()
    await dialog().getByLabel('Name', { exact: true }).fill('Edited')
    answer(false, false, false, false, true)
    for (let i = 0; i < 4; i++) await page.keyboard.press('Escape')
    await expect.poll(() => answers.length).toBe(4)
    expect(await dialog().evaluate((element: HTMLDialogElement) => element.open && element.matches(':modal'))).toBe(true)
    expect(await dialog().getByLabel('Name', { exact: true }).inputValue()).toBe('Edited')
    // Chromium can also close a modal without asking; React still shows it, so it has to come back
    await dialog().evaluate((element: HTMLDialogElement) => element.close())
    await expect.poll(() => page.locator('dialog.provider-settings').evaluate((element: HTMLDialogElement) => element.open)).toBe(true)
    await page.keyboard.press('Escape')
    await dialog().waitFor({ state: 'detached' })
    expect(await page.evaluate(() => (window as any).closedTimes)).toBe(1)
    await page.locator('#opener').click()
    await dialog().waitFor()
    answer()
    await page.keyboard.press('Escape')
    await dialog().waitFor({ state: 'detached' })
    await expect.poll(focused).toBe('opener')
  })

  it('opens the limits entry on the merged page with the limits in view', async () => {
    await show({ initialSection: 'guardrails' })
    await expect.poll(focused).toBe('Generation limits (all projects)')
    expect(await nav('Defaults and limits').getAttribute('aria-current')).toBe('page')
    expect(await dialog().getByLabel('Default image model').count()).toBe(1)
    expect(await dialog().getByLabel('First limit', { exact: true }).inputValue()).toBe('2')
  })

  it.each([320, 375, 640, 641])('fits a %s px window: only the section row scrolls sideways, and the current section is in view', async width => {
    await page.setViewportSize({ width, height: 600 })
    await show({ initialSection: 'network' })
    const list = page.getByRole('navigation', { name: 'Settings sections' })
    const row = width <= 640
    expect(await list.evaluate(element => getComputedStyle(element).flexDirection)).toBe(row ? 'row' : 'column')
    for (const [open, name] of [[() => nav('Generation services').click(), 'Generation services'], [() => service('Alpha').click(), 'Alpha'], [() => nav('Defaults and limits').click(), 'Defaults and limits'], [() => nav('Media hosting').click(), 'Media hosting']] as const) {
      await open()
      await page.getByRole('heading', { name, exact: true }).waitFor()
      const overflow = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('dialog.provider-settings, .provider-settings-content')].map(element => element.scrollWidth - element.clientWidth))
      expect(overflow, name).toEqual([0, 0])
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    }
    const current = await list.locator('[aria-current="page"]').evaluate((element, box) => { const a = element.getBoundingClientRect(), b = document.querySelector(box)!.getBoundingClientRect(); return a.left >= b.left - 1 && a.right <= b.right + 1 }, '.provider-settings-list')
    expect(current).toBe(true)
    const frame = (await page.locator('dialog.provider-settings').boundingBox())!
    expect(frame.y).toBeGreaterThanOrEqual(0)
    expect(frame.y + frame.height).toBeLessThanOrEqual(600)
    await nav('Generation services').click()
    await button('+ Add service').click()
    const chooser = (await page.getByRole('dialog', { name: 'Choose a generation service' }).boundingBox())!
    expect(chooser.x).toBeGreaterThanOrEqual(frame.x)
    expect(chooser.x + chooser.width).toBeLessThanOrEqual(frame.x + frame.width)
  })

  it('draws a switch with a 24 px target whose state shows without fills', async () => {
    await show()
    await nav('Usage data').click()
    const control = dialog().getByRole('switch')
    const box = (await control.boundingBox())!
    expect([box.width, box.height]).toEqual([36, 20])
    expect(await page.evaluate(([x, y]) => (document.elementFromPoint(x!, y!) as HTMLElement).getAttribute('role'), [box.x + 18, box.y - 2])).toBe('switch')
    await control.focus()
    await page.keyboard.press('Space')
    await page.emulateMedia({ forcedColors: 'active' })
    const thumb = await control.evaluate(element => { const style = getComputedStyle(element, '::after'); return { fill: style.backgroundColor, border: getComputedStyle(element).borderTopColor } })
    expect(thumb.fill).not.toBe('rgba(0, 0, 0, 0)')
    expect(thumb.border).not.toBe('rgba(0, 0, 0, 0)')
  })
})
