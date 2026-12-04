import { describe, expect, it } from 'vitest'
import { METHODS, ProxyConfigSchema, ProxyOrigin, describeCapability, parseProxyUrl, proxy } from './index'

describe('proxy addresses (RFC 0056)', () => {
  it('normalizes http and https origins and moves decoded credentials out of the origin', () => {
    expect(parseProxyUrl(' HTTP://Proxy.Example.Test:8080/ ')).toEqual({ origin: 'http://proxy.example.test:8080', username: '', password: '' })
    expect(parseProxyUrl('https://proxy.example.test:443')).toEqual({ origin: 'https://proxy.example.test', username: '', password: '' })
    expect(parseProxyUrl('http://proxy%20user:p%40ss%3Aword@127.0.0.1:3128')).toEqual({ origin: 'http://127.0.0.1:3128', username: 'proxy user', password: 'p@ss:word' })
    expect(parseProxyUrl('http://[::1]:8888')?.origin).toBe('http://[::1]:8888')
  })

  it.each([
    '', 'proxy.example.test:8080', 'socks5://proxy.example.test', 'ftp://proxy.example.test', 'file:///etc/hosts',
    'http://proxy.example.test/path', 'http://proxy.example.test//', 'http://proxy.example.test/?q=1', 'http://proxy.example.test#frag',
    'http://proxy.example.test?x', 'http://proxy .example.test', 'http:\\\\proxy.example.test', 'http://', 'http:///path',
    'http://user:%E0%A4%A@proxy.example.test', `http://${'a'.repeat(2050)}.test`,
  ])('refuses %j', value => { expect(parseProxyUrl(value)).toBeUndefined() })

  it('stores and returns only normalized origins without userinfo', () => {
    expect(ProxyOrigin.safeParse('http://proxy.example.test:8080').success).toBe(true)
    for (const value of ['http://Proxy.Example.Test', 'http://proxy.example.test/', 'http://user:pw@proxy.example.test', 'http://proxy.example.test:80']) {
      expect(ProxyOrigin.safeParse(value).success).toBe(false)
    }
    expect(ProxyConfigSchema.parse({})).toEqual({ global: null, providers: {} })
    expect(ProxyConfigSchema.safeParse({ global: { origin: 'http://u:p@proxy.example.test', auth: true } }).success).toBe(false)
    expect(ProxyConfigSchema.safeParse({ providers: { ark: { mode: 'custom', origin: 'http://proxy.example.test', auth: false, token: 'x' } } }).success).toBe(false)
  })
})

describe('proxy methods', () => {
  it('are reserved for the UI and never describe a credential in their results', () => {
    for (const method of ['proxy.get', 'proxy.update', 'proxy.setSecret', 'proxy.clearSecret'] as const) {
      expect(METHODS[method].callers).toEqual(['ui'])
      expect(describeCapability(method, 'agent')).toBeUndefined()
      const result = JSON.stringify(describeCapability(method, 'ui')?.result)
      expect(result).toContain('hasSecret')
      expect(result).not.toMatch(/username|password|token/)
    }
  })

  it('validate mode, address and credentials per scope', () => {
    const update = proxy.update.params
    expect(update.safeParse({ scope: { kind: 'global' }, mode: 'custom', url: 'http://u:p@proxy.example.test' }).success).toBe(true)
    expect(update.safeParse({ scope: { kind: 'global' }, mode: 'inherit' }).success).toBe(true)
    expect(update.safeParse({ scope: { kind: 'global' }, mode: 'direct' }).success).toBe(false)
    expect(update.safeParse({ scope: { kind: 'hosting' }, mode: 'direct' }).success).toBe(true)
    expect(update.safeParse({ scope: { kind: 'hosting' }, mode: 'direct', url: 'http://proxy.example.test' }).success).toBe(false)
    expect(update.safeParse({ scope: { kind: 'provider', providerId: 'ark-main' }, mode: 'custom' }).success).toBe(false)
    expect(update.safeParse({ scope: { kind: 'provider', providerId: 'ark-main' }, mode: 'custom', url: 'socks5://proxy.example.test' }).success).toBe(false)
    expect(update.safeParse({ scope: { kind: 'provider' }, mode: 'direct' }).success).toBe(false)

    const setSecret = proxy.setSecret.params
    const origin = 'http://proxy.example.test'
    expect(setSecret.safeParse({ scope: { kind: 'global' }, origin, username: 'proxy user', password: '' }).success).toBe(true)
    expect(setSecret.safeParse({ scope: { kind: 'global' }, username: 'proxy user', password: '' }).success).toBe(false)
    expect(setSecret.safeParse({ scope: { kind: 'global' }, origin: 'http://u@proxy.example.test', username: 'proxy user', password: '' }).success).toBe(false)
    expect(setSecret.safeParse({ scope: { kind: 'global' }, origin, username: '', password: 'pw' }).success).toBe(false)
    expect(setSecret.safeParse({ scope: { kind: 'global' }, origin, username: 'user', password: 'pw\r\nX-Injected: 1' }).success).toBe(false)

    // One update carries the address and its credentials together, so no concurrent save can pair them differently.
    const credentials = { username: 'proxy user', password: 'pw' }
    expect(update.safeParse({ scope: { kind: 'hosting' }, mode: 'custom', url: origin, credentials }).success).toBe(true)
    expect(update.safeParse({ scope: { kind: 'hosting' }, mode: 'custom', url: 'http://u:p@proxy.example.test', credentials }).success).toBe(false)
    expect(update.safeParse({ scope: { kind: 'hosting' }, mode: 'direct', credentials }).success).toBe(false)
    expect(update.safeParse({ scope: { kind: 'hosting' }, mode: 'custom', url: origin, credentials: { username: '', password: 'pw' } }).success).toBe(false)
  })
})
