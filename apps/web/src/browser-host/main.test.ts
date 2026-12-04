import { messagesFor } from '@vis/ui-kit'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { cloudCanvasMessages } from '../client/cloud-canvas-messages'

const render = vi.hoisted(() => vi.fn<typeof renderToStaticMarkup>())
vi.mock('react-dom/client', () => ({ createRoot: () => ({ render }) }))
vi.mock('./BrowserHostApp', () => ({ BrowserHostApp: () => null }))
afterEach(() => vi.unstubAllGlobals())

it('announces a direct-link error in the same language as its text', async () => {
  const documentElement = { lang: 'en' }
  vi.stubGlobal('document', { documentElement, getElementById: () => ({}) })
  vi.stubGlobal('navigator', { languages: ['zh-TW'] })
  vi.stubGlobal('location', { hash: '' })
  await import('./main')

  expect(documentElement.lang).toBe('zh-CN')
  const html = renderToStaticMarkup(render.mock.calls[0]![0])
  expect(html).toContain('role="alert"')
  expect(html).toContain(messagesFor(cloudCanvasMessages, 'zh-CN').invalidLink)
})
