import { describe, expect, it, vi } from 'vitest'
import { buildCommitFromPath, createParentBridge, MAX_MESSAGE_BYTES, parseHostFragment, parseParentMessage } from './bridge'

// W4 §6.5: the fragment the parent opens this document with, and the same-origin message contract both ways.

describe('parseHostFragment', () => {
  it('reads the project, locale, thread and review flag', () => {
    expect(parseHostFragment('#project=p_1&locale=en&thread=t-9&review=1')).toEqual({ projectId: 'p_1', locale: 'en', threadId: 't-9', review: true })
    expect(parseHostFragment('#project=p&locale=zh')).toEqual({ projectId: 'p', locale: 'zh', threadId: null, review: false })
  })

  it('keeps a review link without a thread', () => {
    expect(parseHostFragment('#project=p&locale=en&review=1')).toEqual({ projectId: 'p', locale: 'en', threadId: null, review: true })
  })

  it.each([
    '', '#locale=en', '#project=p', '#project=p&locale=fr', '#project=a/b&locale=en', '#project=..&locale=en',
    `#project=${'a'.repeat(129)}&locale=en`, '#project=p&locale=en&thread=x%20y', '#project=p&locale=en&review=true',
    '#project=p&locale=en&ticket=secret', '#project=p&project=q&locale=en',
  ])('refuses %j whole', hash => {
    expect(parseHostFragment(hash)).toBeNull()
  })
})

describe('parseParentMessage', () => {
  it('accepts exactly the two parent messages', () => {
    expect(parseParentMessage({ v: 1, type: 'target', threadId: 't', review: false })).toEqual({ v: 1, type: 'target', threadId: 't', review: false })
    expect(parseParentMessage({ v: 1, type: 'target', threadId: null, review: true })).toEqual({ v: 1, type: 'target', threadId: null, review: true })
    expect(parseParentMessage({ v: 1, type: 'locale', locale: 'zh' })).toEqual({ v: 1, type: 'locale', locale: 'zh' })
  })

  it.each([
    null, 'target', [], { type: 'locale', locale: 'en' }, { v: 2, type: 'locale', locale: 'en' }, { v: 1, type: 'locale', locale: 'de' },
    { v: 1, type: 'locale', locale: 'en', extra: 1 }, { v: 1, type: 'target', threadId: 't' }, { v: 1, type: 'target', threadId: '../t', review: false },
    { v: 1, type: 'target', threadId: 't', review: 'yes' }, { v: 1, type: 'ready' }, { v: 1, type: 'navigate', path: '/' },
  ])('refuses %j', data => {
    expect(parseParentMessage(data)).toBeNull()
  })
})

function frame(options: { embedded?: boolean } = {}) {
  const listeners = new Set<(event: MessageEvent) => void>()
  const parent = { postMessage: vi.fn() }
  const win = {
    location: { origin: 'https://site.example' },
    addEventListener: (_: string, listener: (event: MessageEvent) => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: (event: MessageEvent) => void) => listeners.delete(listener),
  } as unknown as Window & { parent: unknown }
  ;(win as { parent: unknown }).parent = options.embedded === false ? win : parent
  const dispatch = (event: Partial<MessageEvent>) => { for (const listener of listeners) listener(event as MessageEvent) }
  return { win, parent, dispatch, listeners }
}

describe('createParentBridge', () => {
  it('posts to the parent on this exact origin only', () => {
    const { win, parent } = frame()
    const bridge = createParentBridge(win)
    bridge.post({ v: 1, type: 'ready' })
    bridge.post({ v: 1, type: 'connection', state: 'ended', reason: 'cloud.access_ended' })
    expect(parent.postMessage.mock.calls).toEqual([
      [{ v: 1, type: 'ready' }, 'https://site.example'],
      [{ v: 1, type: 'connection', state: 'ended', reason: 'cloud.access_ended' }, 'https://site.example'],
    ])
  })

  it('hears only the parent, on this origin, with a valid message within 4 KiB', () => {
    const { win, parent, dispatch } = frame()
    const handler = vi.fn()
    const off = createParentBridge(win).listen(handler)
    const message = { v: 1, type: 'target', threadId: 't', review: false }
    dispatch({ origin: 'https://evil.example', source: parent as never, data: message })
    dispatch({ origin: 'https://site.example', source: {} as never, data: message })
    dispatch({ origin: 'https://site.example', source: parent as never, data: { ...message, threadId: 'a b' } })
    dispatch({ origin: 'https://site.example', source: parent as never, data: { ...message, pad: 'x'.repeat(MAX_MESSAGE_BYTES) } })
    expect(handler).not.toHaveBeenCalled()
    dispatch({ origin: 'https://site.example', source: parent as never, data: message })
    expect(handler).toHaveBeenCalledWith(message)
    off()
    dispatch({ origin: 'https://site.example', source: parent as never, data: message })
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('stays silent and deaf when nothing embeds it', () => {
    const { win, dispatch } = frame({ embedded: false })
    const bridge = createParentBridge(win)
    const handler = vi.fn()
    bridge.listen(handler)
    expect(bridge.embedded).toBe(false)
    expect(() => bridge.post({ v: 1, type: 'ready' })).not.toThrow()
    dispatch({ origin: 'https://site.example', source: win as never, data: { v: 1, type: 'locale', locale: 'en' } })
    expect(handler).not.toHaveBeenCalled()
  })

  it('never posts a message over 4 KiB', () => {
    const { win, parent } = frame()
    createParentBridge(win).post({ v: 1, type: 'navigate', path: `/${'x'.repeat(MAX_MESSAGE_BYTES)}` })
    expect(parent.postMessage).not.toHaveBeenCalled()
  })
})

describe('buildCommitFromPath', () => {
  it('reads the commit from the served path and nothing else', () => {
    const commit = 'a'.repeat(40)
    expect(buildCommitFromPath(`/canvas-app/${commit}/index.html`)).toBe(commit)
    expect(buildCommitFromPath(`/canvas-app/${commit}/`)).toBe(commit)
    expect(buildCommitFromPath('/index.html')).toBeUndefined()
    expect(buildCommitFromPath(`/canvas-app/${'A'.repeat(40)}/`)).toBeUndefined()
  })
})
