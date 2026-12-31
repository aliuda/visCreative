import { existsSync, readFileSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { expect, it } from 'vitest'
import { parsePluginManifest, PluginColorKey } from '@vis/protocol'
import { checkTheme, type ThemeColors, type ThemeKey } from '@vis/ui-kit'
import { chromePath } from '../../e2e/platform'

const bytes = readFileSync(new URL('../../../../services/studiod/src/plugins/vis.deep-sea/plugin.json', import.meta.url))
const deepSea = parsePluginManifest(bytes, 'bundled', 'vis.deep-sea')

it('accepts the bundled bytes through the same manifest and save gates as local themes', () => {
  expect(deepSea.problems).toEqual([])
  expect(checkTheme(deepSea.manifest!.contributes.themes![0]!.colors)).toEqual([])
  expect(parsePluginManifest(bytes, 'local').problems).toContainEqual({ code: 'invalid_id', path: 'id' })
  // Check both directions without introducing a protocol dependency in ui-kit.
  const keys: ThemeKey[] = PluginColorKey.options
  expect(keys).toHaveLength(18)
  for (const key of keys) expect(checkTheme({ [key]: '#ffffff' }).some(p => p.check === 'color')).toBe(false)
})

it.skipIf(!existsSync(chromePath()))('applies, switches and removes whole palettes on the root, including forced colors and invalidation', async () => {
  const { outputFiles } = await build({
    stdin: { resolveDir: import.meta.dirname, contents: `
      import { createElement } from 'react'
      import { createRoot } from 'react-dom/client'
      import { flushSync } from 'react-dom'
      import { usePluginTheme } from './plugin-theme'
      const root = createRoot(document.getElementById('root'))
      const html = document.documentElement
      html.style.setProperty('--unrelated', 'keep')
      window.storageReads = 0
      Object.defineProperty(window, 'localStorage', { get() { window.storageReads++ } })
      const observer = new MutationObserver(() => {})
      observer.observe(html, { attributes: true, attributeFilter: ['style'] })
      function App({ colors }) {
        const problem = usePluginTheme(colors)
        return problem?.foreground
      }
      window.choose = colors => {
        flushSync(() => root.render(createElement(App, { colors })))
        return observer.takeRecords().length
      }
      window.unmount = () => root.unmount()
    ` },
    bundle: true, write: false, format: 'iife', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  const browser = await chromium.launch({ executablePath: chromePath(), headless: true })
  try {
    const page = await browser.newPage()
    await page.setContent('<div id="root"></div>')
    for (const path of ['../../../../packages/ui-kit/src/theme.css', './app.css']) {
      await page.addStyleTag({ content: readFileSync(new URL(path, import.meta.url), 'utf8') })
    }
    await page.addScriptTag({ content: outputFiles[0]!.text })
    const choose = (colors?: ThemeColors) => page.evaluate(value =>
      (window as typeof window & { choose(colors?: ThemeColors): number }).choose(value), colors)
    const inline = () => page.evaluate(() => document.documentElement.style.cssText)
    const token = (name: string) => page.evaluate(key => getComputedStyle(document.documentElement).getPropertyValue('--vis-' + key).trim(), name)
    const original = await inline()
    const sea = { ...deepSea.manifest!.contributes.themes![0]!.colors, ok: '#70ddb0', warn: '#ffd056' }
    expect(await choose(sea)).toBe(1)
    expect(await token('bg')).toBe('#0c131d')
    expect(await token('scene-grid-minor')).toBe('#2b313a')
    expect(await token('frame-gray')).toBe('#b4b4b4')
    expect(await token('frame-green')).toBe('#4cc38a')
    expect(await token('frame-amber')).toBe('#e8b04b')
    expect(await token('frame-red')).toBe('#f17474')
    expect(await choose({ text: '#FfFfFf' })).toBe(1)
    expect(await token('text')).toBe('#ffffff')
    expect(await token('bg')).toBe('#121212')
    expect(await token('accent-fill')).toBe('#7b7fff')
    expect(await choose()).toBe(1)
    expect(await inline()).toBe(original)
    expect(await choose(sea)).toBe(1)
    expect(await choose({ 'input-edge': '#121212' })).toBe(1)
    expect(await inline()).toBe(original)
    expect(await page.locator('#root').textContent()).toBe('input-edge')
    expect(await choose(sea)).toBe(1)
    await page.emulateMedia({ forcedColors: 'active' })
    await expect.poll(inline).toBe(original)
    await page.emulateMedia({ forcedColors: 'none' })
    await expect.poll(() => token('bg')).toBe('#0c131d')
    await page.evaluate('window.unmount()')
    expect(await inline()).toBe(original)
    expect(await page.evaluate('window.storageReads')).toBe(0)
  } finally {
    await browser.close()
  }
}, 30_000)
