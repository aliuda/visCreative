import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { downloadFont } from './font-download.mjs'

const cleanups: (() => Promise<void>)[] = []
let warn: ReturnType<typeof vi.spyOn>

beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}) })
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

// A real server keeps the error shapes that Node's fetch produces. Each request takes the next
// handler; the last one repeats.
async function serve(...handlers: RequestListener[]) {
  let requests = 0
  const server = createServer((req, res) => { handlers[Math.min(requests++, handlers.length - 1)]!(req, res) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const close = () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
  cleanups.push(close)
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/font.otf`, requests: () => requests, close }
}

const status = (code: number): RequestListener => (_req, res) => { res.writeHead(code).end('error page') }
const font: RequestListener = (_req, res) => { res.end('font bytes') }

it.each([429, 500, 503])('retries HTTP %i and returns only the successful body', async code => {
  const server = await serve(status(code), font)
  expect((await downloadFont(server.url, [1, 1])).toString()).toBe('font bytes')
  expect(server.requests()).toBe(2)
  expect(warn).toHaveBeenCalledExactlyOnceWith(`Font download returned HTTP ${code}: ${server.url}; retry 1 of 2 in 1 ms`)
})

it.each([403, 404])('fails on HTTP %i without a retry', async code => {
  const server = await serve(status(code), font)
  await expect(downloadFont(server.url, [1, 1])).rejects.toThrow(`Font download returned HTTP ${code}: ${server.url}`)
  expect(server.requests()).toBe(1)
  expect(warn).not.toHaveBeenCalled()
})

it('reports the original HTTP error once the retries run out', async () => {
  const server = await serve(status(503))
  await expect(downloadFont(server.url, [1, 1])).rejects.toHaveProperty('message', `Font download returned HTTP 503: ${server.url}`)
  expect(server.requests()).toBe(3)
})

it('retries a connection dropped before the response', async () => {
  const server = await serve(req => { req.socket.destroy() }, font)
  expect((await downloadFont(server.url, [1])).toString()).toBe('font bytes')
  expect(server.requests()).toBe(2)
})

it('discards a partial body when the connection drops midway', async () => {
  const server = await serve((_req, res) => {
    res.writeHead(200, { 'content-length': '10' })
    res.write('font', () => setTimeout(() => res.destroy(), 20))
  }, font)
  expect((await downloadFont(server.url, [1])).toString()).toBe('font bytes')
  expect(server.requests()).toBe(2)
})

it('fails at once when the connection is refused', async () => {
  const server = await serve(font)
  await server.close()
  await expect(downloadFont(server.url, [1])).rejects.toMatchObject({ message: 'fetch failed', cause: { code: 'ECONNREFUSED' } })
  expect(warn).not.toHaveBeenCalled()
})
