/// <reference types="node" />
import { existsSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

// RFC 0056: the proxy editor offers inherit / direct / custom per service, an address-only global rule, and never shows a
// stored credential back.
let browser: Browser
let page: Page
let bundle: string
const SECRET = 'proxy-password-value'

describe.skipIf(!existsSync(chromePath()))('proxy settings editor', () => {
  beforeAll(async () => {
    const result = await build({
      stdin: { contents: `
        import { createElement } from 'react'
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { LocaleProvider } from '@vis/ui-kit'
        import { ProxyEditor } from './ProxySettings'
        import { ProviderSettings } from './ProviderSettings'
        const root = createRoot(document.getElementById('root'))
        let status = { global: { mode: 'inherit', hasSecret: false }, hosting: { mode: 'inherit', hasSecret: false }, providers: {} }
        const scoped = (scope, value) => {
          if (scope.kind === 'global') status = { ...status, global: value }
          else if (scope.kind === 'hosting') status = { ...status, hosting: value }
          else status = { ...status, providers: { ...status.providers, [scope.providerId]: value } }
        }
        const read = scope => scope.kind === 'global' ? status.global : scope.kind === 'hosting' ? status.hosting : status.providers[scope.providerId] ?? { mode: 'inherit', hasSecret: false }
        window.calls = []
        const rpc = {
          async call(method, params) {
            window.calls.push([method, params])
            if (method === 'hosting.get') return { config: { type: 'tos', region: 'cn-beijing', bucket: 'reference-clips', accessKeyId: 'testAK', prefix: 'vis-creative/refs/' }, hasSecret: true }
            if (!method.startsWith('proxy.')) return {}
            if (method === 'proxy.update') {
              const previous = read(params.scope)
              const url = params.url ? new URL(params.url) : undefined
              const origin = url?.origin
              const supplied = Boolean(params.credentials || url?.username || url?.password)
              scoped(params.scope, { mode: params.mode, ...(origin ? { origin } : {}), hasSecret: supplied || Boolean(origin && previous.origin === origin && previous.hasSecret) })
            }
            if (method === 'proxy.setSecret') scoped(params.scope, { ...read(params.scope), hasSecret: true })
            if (method === 'proxy.clearSecret') scoped(params.scope, { ...read(params.scope), hasSecret: false })
            return status
          },
        }
        const catalog = { providers: [{ id: 'ark-main', type: 'volcengine-ark', label: 'Ark', baseUrl: 'https://ark.example.test/api/v3', needsKey: true, hasKey: true, canTestConnection: true, available: true, models: [{ id: 'model', label: 'Model', kind: 'image', paramsSchema: {} }] }], providerTypes: [{ type: 'volcengine-ark', label: { zh: '火山方舟', en: 'Volcengine Ark' }, needsKey: true, kinds: ['image'], regions: [], allowCustomBaseUrl: true, knownModels: [], help: { consoleUrl: 'https://example.invalid', key: { zh: '', en: '' } }, verified: true }], defaults: {}, limits: { maxConcurrent: 2, dailyImage: 5, dailyVideo: 2, dailyAudio: 5 } }
        window.showSettings = (extra = {}) => {
          const shown = { ...catalog, ...extra }
          const providerCatalog = { list: async () => shown, update: async () => shown }
          flushSync(() => root.render(createElement(LocaleProvider, { locale: 'en', setLocale: () => {} }, createElement(ProviderSettings, { catalog: shown, rpc, providerCatalog, localePreference: null, onLocaleChange: async () => {}, onClose() {}, onUpdated() {} }))))
        }
        window.show = scope => flushSync(() => root.render(createElement(LocaleProvider, { locale: 'en', setLocale: () => {} }, createElement(ProxyEditor, { rpc, scope, active: true }))))
      `, resolveDir: import.meta.dirname, loader: 'tsx' },
      // The settings dialog imports stylesheets; esbuild needs an output path to split them off, though nothing is written.
      bundle: true, write: false, outdir: '/tmp/vis-proxy-settings-bundle', format: 'iife', platform: 'browser', jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
    })
    bundle = result.outputFiles.find(file => file.path.endsWith('.js'))!.text
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
  })
  beforeEach(async () => {
    page = await browser.newPage()
    page.setDefaultTimeout(8000)
    await page.setContent('<div id="root"></div>')
    await page.addScriptTag({ content: bundle })
  })
  afterEach(async () => { await page?.close() })
  afterAll(async () => { await browser?.close() }, 30_000)

  it('shows the address only for a custom service proxy and stores credentials without showing them again', async () => {
    await page.evaluate(`window.show({ kind: 'provider', providerId: 'ark-main' })`)
    const mode = page.getByLabel('Connection')
    await expect.poll(() => mode.inputValue()).toBe('inherit')
    expect(await page.getByLabel('Proxy address').count()).toBe(0)
    expect(await mode.locator('option').allTextContents()).toEqual(['Follow default', 'Force direct', 'Custom proxy'])

    await mode.selectOption('custom')
    await page.getByLabel('Proxy address').fill('http://proxy.example.test:3128/path')
    await expect.poll(() => page.getByRole('alert').textContent()).toContain('without a path')
    expect(await page.getByRole('button', { name: 'Save proxy settings' }).isDisabled()).toBe(true)

    await page.getByLabel('Proxy address').fill('http://proxy.example.test:3128')
    await page.getByLabel('Proxy username (optional)').fill('proxy user')
    await page.getByLabel('Proxy password (optional)').fill(SECRET)
    await page.getByRole('button', { name: 'Save proxy settings' }).click()
    await expect.poll(() => page.getByRole('status').textContent()).toBe('Proxy settings saved')
    // One call carries the address and its credentials, so no other save can pair them with another host.
    expect(await page.evaluate('window.calls.map(([method]) => method)')).toEqual(['proxy.get', 'proxy.update'])
    expect(await page.evaluate('window.calls[1][1]')).toEqual({ scope: { kind: 'provider', providerId: 'ark-main' }, mode: 'custom', url: 'http://proxy.example.test:3128', credentials: { username: 'proxy user', password: SECRET } })
    expect(await page.getByText('Credentials saved').count()).toBe(1)
    expect(await page.getByLabel('Proxy password (optional)').inputValue()).toBe('')
    expect(await page.getByLabel('Proxy username (optional)').inputValue()).toBe('')
    expect(await page.content()).not.toContain(SECRET)

    await page.getByRole('button', { name: 'Clear credentials' }).click()
    await expect.poll(() => page.getByRole('status').textContent()).toBe('Proxy credentials cleared')
    expect(await page.getByText('Credentials saved').count()).toBe(0)

    await mode.selectOption('direct')
    expect(await page.getByLabel('Proxy address').count()).toBe(0)
    await page.getByRole('button', { name: 'Save proxy settings' }).click()
    await expect.poll(() => page.evaluate('window.calls.at(-1)')).toEqual(['proxy.update', { scope: { kind: 'provider', providerId: 'ark-main' }, mode: 'direct' }])
  })

  it('treats an empty global address as inheriting the system environment', async () => {
    await page.evaluate(`window.show({ kind: 'global' })`)
    await expect.poll(() => page.getByText('Leave empty to inherit system HTTP_PROXY/HTTPS_PROXY').count()).toBe(1)
    expect(await page.getByLabel('Connection').count()).toBe(0)
    const address = page.getByLabel('Proxy address')
    // The global address takes https:// proxies too, so it carries the same host-name hint as a service's.
    expect(await page.getByText('Address an https:// proxy by host name, not by IP address').count()).toBe(1)
    await address.fill('https://proxy.example.test:8443')
    await address.press('Enter')
    await expect.poll(() => page.evaluate('window.calls.at(-1)')).toEqual(['proxy.update', { scope: { kind: 'global' }, mode: 'custom', url: 'https://proxy.example.test:8443' }])
    await address.fill('')
    await page.getByRole('button', { name: 'Save proxy settings' }).click()
    await expect.poll(() => page.evaluate('window.calls.at(-1)')).toEqual(['proxy.update', { scope: { kind: 'global' }, mode: 'inherit' }])
  })

  it('never saves or clears a password without a username, whether by button or Enter', async () => {
    await page.evaluate(`window.show({ kind: 'global' })`)
    const address = page.getByLabel('Proxy address')
    await expect.poll(() => address.isDisabled()).toBe(false)
    await address.fill('http://proxy.example.test:3128')
    const password = page.getByLabel('Proxy password (optional)')
    await password.fill(SECRET)
    await page.getByText('Enter a username with the password').waitFor()
    expect(await page.getByRole('button', { name: 'Save proxy settings' }).isDisabled()).toBe(true)
    for (const field of [password, address]) await field.press('Enter')
    expect(await page.evaluate('window.calls.map(([method]) => method)')).toEqual(['proxy.get'])
    expect(await password.inputValue()).toBe(SECRET)
    expect(await page.getByRole('status').textContent()).toBe('')

    await page.getByLabel('Proxy username (optional)').fill('proxy user')
    await password.press('Enter')
    await expect.poll(() => page.getByRole('status').textContent()).toBe('Proxy settings saved')
    expect(await page.evaluate('window.calls.at(-1)')).toEqual(['proxy.update', { scope: { kind: 'global' }, mode: 'custom', url: 'http://proxy.example.test:3128', credentials: { username: 'proxy user', password: SECRET } }])
  })

  // A service is opened from the list, which every other page leads back to
  const openArk = async () => {
    await page.getByRole('navigation').getByRole('button', { name: 'Generation services' }).click()
    await page.getByRole('button', { name: /^Ark/ }).click()
  }

  it('discloses on every credential page, the global network proxy included, that Windows Agents could read saved credentials', async () => {
    const notice = 'Agents on Windows run without an isolation sandbox and could read API keys and passwords stored on this computer. Only use agents in projects you trust.'
    const visible = () => page.getByText(notice, { exact: true }).filter({ visible: true }).count()
    await page.evaluate(`window.showSettings({ agentIsolation: 'none' })`)
    // One notice per page: the service and hosting proxy editors sit under the notice their page already shows.
    for (const name of ['Network proxy', 'Media hosting']) {
      await page.getByRole('button', { name }).click()
      await expect.poll(visible).toBe(1)
    }
    await openArk()
    await expect.poll(visible).toBe(1)
    await page.evaluate(`window.showSettings({ agentIsolation: 'sandbox' })`)
    await page.getByRole('button', { name: 'Network proxy' }).click()
    await expect.poll(() => page.getByLabel('Proxy address').isDisabled()).toBe(false)
    expect(await page.getByText(notice, { exact: true }).count()).toBe(0)
  })

  it('holds the service and hosting connection tests while the global proxy has unsaved changes', async () => {
    await page.evaluate('window.showSettings()')
    await openArk()
    const providerTest = page.getByRole('button', { name: 'Test connection' })
    await expect.poll(() => providerTest.isDisabled()).toBe(false)
    await page.getByRole('button', { name: 'Media hosting' }).click()
    const hostingTest = page.getByRole('button', { name: 'Test media hosting' })
    await expect.poll(() => hostingTest.isDisabled()).toBe(false)

    await page.getByRole('button', { name: 'Network proxy' }).click()
    await page.getByLabel('Proxy address').fill('http://proxy.example.test:3128')
    const hint = 'The network proxy has unsaved changes. Save them before testing the connection.'
    await openArk()
    expect(await providerTest.isDisabled()).toBe(true)
    // The hidden section keeps its own copy of the hint; only the visible one counts.
    await expect.poll(() => page.getByText(hint).filter({ visible: true }).count()).toBe(1)
    await page.getByRole('button', { name: 'Media hosting' }).click()
    expect(await hostingTest.isDisabled()).toBe(true)
    await expect.poll(() => page.getByText(hint).filter({ visible: true }).count()).toBe(1)

    // Once saved, the tests check the stored route again.
    await page.getByRole('button', { name: 'Network proxy' }).click()
    await page.getByRole('button', { name: 'Save proxy settings' }).click()
    await expect.poll(() => page.getByRole('status').filter({ hasText: 'Proxy settings saved' }).count()).toBe(1)
    await page.getByRole('button', { name: 'Media hosting' }).click()
    await expect.poll(() => hostingTest.isDisabled()).toBe(false)
    await openArk()
    await expect.poll(() => providerTest.isDisabled()).toBe(false)
  })
})
