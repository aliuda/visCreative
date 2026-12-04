import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttp } from 'node:http'
import { createServer as createHttps, type Server as HttpsServer } from 'node:https'
import { connect, type AddressInfo, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { InvalidStudiodProxyError, SAFE_NODE_DEBUG, studiodChildEnv } from '../runtime/studiod-env'
import { SAFE_NODE_DEBUG as DAEMON_SAFE_NODE_DEBUG, unsafeNativeDebug } from '../services/studiod/src/native-debug'
import { createLoopbackTls } from './testing/loopback-tls'

const invalidProxies = [
  ['SOCKS', 'socks5://fake:fixture-password@proxy.example.test'],
  ['scheme-less', 'proxy.example.test:7890'],
  ['path', 'https://fake:fixture-password@proxy.example.test/path'],
  ['double slash', 'https://proxy.example.test//'],
  ['query', 'https://proxy.example.test?credential=fixture-password'],
  ['fragment', 'https://proxy.example.test#fixture-password'],
  ['bad percent encoding', 'https://fake:%FF@proxy.example.test'],
] as const

describe('studiod environment', () => {
  it('honors Windows key casing and replaces whitespace-only switches without exposing proxy credentials', () => {
    const env = { Https_Proxy: 'http://test-user:test-password@proxy.example.test', Node_Use_Env_Proxy: '  ', No_Proxy: 'localhost,.example.test' }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(studiodChildEnv(env, 'win32')).toEqual({ Https_Proxy: env.Https_Proxy, No_Proxy: env.No_Proxy, NODE_USE_ENV_PROXY: '1' })
      expect(env.Node_Use_Env_Proxy).toBe('  ')
      expect(warn).not.toHaveBeenCalled()
      expect(log).not.toHaveBeenCalled()
      expect(error).not.toHaveBeenCalled()
    } finally { vi.restoreAllMocks() }
  })

  it('preserves an explicit opt-out or opt-in and keeps TLS validation enabled', () => {
    for (const flag of ['0', '1']) {
      const env = { http_proxy: 'http://proxy.example.test', node_use_env_proxy: flag, no_proxy: '.example.test' }
      expect(studiodChildEnv({ ...env, node_tls_reject_unauthorized: '0' }, 'win32')).toEqual(env)
    }
  })

  it('ignores blank and unrelated values and supports lowercase proxy names on POSIX', () => {
    const env = { HTTP_PROXY: '  ', https_proxy: '\t', NO_PROXY: '*', Http_Proxy: 'http://proxy.example.test' }
    expect(studiodChildEnv(env, 'linux')).toEqual({ NO_PROXY: env.NO_PROXY, Http_Proxy: env.Http_Proxy })
    expect(studiodChildEnv({ https_proxy: 'http://proxy.example.test' }, 'linux')).toMatchObject({ NODE_USE_ENV_PROXY: '1' })
  })

  it.each(invalidProxies)('falls back to direct connections for an implicit %s proxy', (_, HTTPS_PROXY) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(studiodChildEnv({ HTTPS_PROXY })).toEqual({ HTTPS_PROXY })
      expect(warn).toHaveBeenCalledExactlyOnceWith('Studiod will connect directly because HTTP_PROXY or HTTPS_PROXY is not a valid HTTP or HTTPS origin.')
    } finally { warn.mockRestore() }
  })

  it.each(invalidProxies)('rejects an explicitly enabled %s proxy before Node starts', (_, HTTPS_PROXY) => {
    expect(() => studiodChildEnv({ HTTPS_PROXY, NODE_USE_ENV_PROXY: '1' })).toThrow(InvalidStudiodProxyError)
    expect(() => studiodChildEnv({ HTTPS_PROXY, node_options: '--no-warnings "--use-env-proxy"', node_use_env_proxy: '0' }, 'win32')).toThrow(InvalidStudiodProxyError)
  })

  it('matches Node option precedence and ignores switch text inside another option value', () => {
    const HTTPS_PROXY = 'https://proxy.example.test/path'
    const optOut = { HTTPS_PROXY, NODE_OPTIONS: '--use-env-proxy --no-use-env-proxy', NODE_USE_ENV_PROXY: '1' }
    expect(studiodChildEnv(optOut)).toEqual(optOut)
    expect(studiodChildEnv({ HTTPS_PROXY, NODE_OPTIONS: '--title="fixture --use-env-proxy"', NODE_USE_ENV_PROXY: '0' })).toHaveProperty('NODE_USE_ENV_PROXY', '0')
    for (const NODE_OPTIONS of ['--use_env_proxy', '"\\--use-env-proxy"', '--use-env-proxy=false']) {
      expect(() => studiodChildEnv({ HTTPS_PROXY, NODE_OPTIONS })).toThrow(InvalidStudiodProxyError)
    }
  })
})

describe('studiod Node launcher with a loopback HTTPS origin and CONNECT proxy', () => {
  const host = '127.0.0.1'
  const launcher = fileURLToPath(new URL('../runtime/start-studiod.mjs', import.meta.url))
  const runChild = promisify(execFile)
  const sockets = new Set<Socket>()
  let origin: HttpsServer
  let tlsDir: string
  const proxy = createHttp((_, res) => res.writeHead(405).end())
  const tunnels: string[] = []
  const port = (server: Server) => (server.address() as AddressInfo).port
  const authority = () => `${host}:${port(origin)}`
  function track(socket: Socket) {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
  }
  async function listen(server: Server) {
    server.on('connection', track)
    server.listen(0, host)
    await once(server, 'listening')
  }
  beforeAll(async () => {
    tlsDir = mkdtempSync(join(tmpdir(), 'vis-proxy-tls-'))
    const { ca, cert, key } = createLoopbackTls()
    writeFileSync(join(tlsDir, 'ca.pem'), ca)
    origin = createHttps({ key, cert }, (_, res) => res.end('loopback origin'))
    await listen(origin)
    proxy.on('connect', (request, client, head) => {
      if (request.url !== authority()) { client.destroy(); return }
      tunnels.push(request.url)
      const upstream = connect(port(origin), host)
      track(upstream)
      client.once('close', () => upstream.destroy())
      upstream.once('close', () => client.destroy())
      upstream.once('connect', () => {
        client.write('HTTP/1.1 200 Connection established\r\n\r\n')
        if (head.length) upstream.write(head)
        upstream.pipe(client).pipe(upstream)
      })
    })
    await listen(proxy)
  })
  afterAll(async () => {
    for (const socket of sockets) socket.destroy()
    try { await Promise.all([proxy, origin].map(server => new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve()))) }
    finally { if (tlsDir) rmSync(tlsDir, { recursive: true, force: true }) }
  })

  async function fetchChild(env: NodeJS.ProcessEnv, trustTestCA = true) {
    const fetchScript = `
      fetch(process.env.VIS_TEST_ORIGIN, { signal: AbortSignal.timeout(2000) }).then(
        async response => console.log(await response.text()),
        error => { console.log(error.cause?.code ?? 'fetch failed'); process.exitCode = 1 },
      )
    `
    // Inject explicit options into the launcher after its own Node bootstrap, as the Desktop main process does.
    const loadLauncher = `
      Object.assign(process.env, JSON.parse(process.env.VIS_TEST_PROXY_ENV))
      delete process.env.VIS_TEST_PROXY_ENV
      process.argv.splice(1, 0, ${JSON.stringify(launcher)})
      await import(${JSON.stringify(new URL('../runtime/start-studiod.mjs', import.meta.url).href)})
    `
    const args = ['--eval', loadLauncher, '--', '--eval', fetchScript]
    return runChild(process.execPath, args, {
      env: {
        SystemRoot: process.env.SystemRoot,
        VIS_TEST_PROXY_ENV: JSON.stringify(env),
        VIS_TEST_ORIGIN: `https://${authority()}`,
        HTTPS_PROXY: `http://test-user:test-password@${host}:${port(proxy)}`,
        ...(trustTestCA ? { NODE_EXTRA_CA_CERTS: join(tlsDir, 'ca.pem') } : {}),
      },
      timeout: 4000, windowsHide: true,
    })
  }

  it.each([
    ['defaults to the proxy and ignores a blank HTTP proxy', { HTTP_PROXY: '  ' }, true],
    ['bypasses via NO_PROXY', { NO_PROXY: host }, false],
    ['bypasses via an explicit opt-out', { NODE_USE_ENV_PROXY: '0' }, false],
    ['honors a Node option that overrides the environment opt-out', { NODE_USE_ENV_PROXY: '0', NODE_OPTIONS: '--use-env-proxy' }, true],
  ] as const)('%s', async (_, env, proxied) => {
    const before = tunnels.length
    const result = await fetchChild(env)
    expect(result.stdout.trim()).toBe('loopback origin')
    expect(result.stderr).toBe('')
    expect(tunnels.slice(before)).toEqual(proxied ? [authority()] : [])
  })

  it('rejects the untrusted origin through the proxy even with a TLS disable switch in the parent', async () => {
    const before = tunnels.length
    await expect(fetchChild({ NODE_TLS_REJECT_UNAUTHORIZED: '0' }, false)).rejects.toMatchObject({
      stdout: expect.stringContaining('UNABLE_TO_VERIFY_LEAF_SIGNATURE'), stderr: '',
    })
    expect(tunnels.slice(before)).toEqual([authority()])
  })

  it('launches directly with an implicit unsupported proxy and reports only a fixed warning', async () => {
    const before = tunnels.length
    const result = await fetchChild({ HTTPS_PROXY: 'socks5://fake:fixture-password@proxy.example.test' })
    expect(result.stdout.trim()).toBe('loopback origin')
    expect(result.stderr.trim()).toBe('Studiod will connect directly because HTTP_PROXY or HTTPS_PROXY is not a valid HTTP or HTTPS origin.')
    expect(tunnels).toHaveLength(before)
  })

  it('refuses an explicitly enabled invalid proxy without letting Node print the configuration', async () => {
    const before = tunnels.length
    const value = 'https://fake:fixture-password@proxy.example.test?fixture-password'
    const failure = await fetchChild({ HTTPS_PROXY: value, NODE_OPTIONS: '--use-env-proxy' }).catch((error: unknown) => error)
    expect(failure).toMatchObject({ stdout: '', stderr: expect.stringContaining('InvalidStudiodProxyError') })
    expect((failure as { stderr: string }).stderr).not.toMatch(/fixture-password|proxy\.example\.test/)
    expect(tunnels).toHaveLength(before)
  })
})

describe('studiod native debug output', () => {
  it('passes on only the NODE_DEBUG sections known not to print credentials', () => {
    expect(studiodChildEnv({ NODE_DEBUG: 'ht*,worker,NET, tls,fetch,module,UNDICI,http2' }, 'linux')).toEqual({ NODE_DEBUG: 'worker,module' })
    expect(studiodChildEnv({ NODE_DEBUG: 'stream,child_process,stream_socket,esm,Timer,mod*' }, 'linux')).toEqual({ NODE_DEBUG: 'esm,Timer' })
    expect(studiodChildEnv({ node_debug: 'https' }, 'win32')).toEqual({})
    expect(studiodChildEnv({ NODE_DEBUG: '*' }, 'darwin')).toEqual({})
    expect(studiodChildEnv({ NODE_DEBUG: 'some_future_section' }, 'darwin')).toEqual({})
  })

  it('applies the same list in the launcher and in a directly started daemon', () => {
    expect(DAEMON_SAFE_NODE_DEBUG).toEqual(SAFE_NODE_DEBUG)
    for (const value of ['worker,module', 'ESM', '', undefined]) expect(unsafeNativeDebug(value)).toBe(false)
    for (const value of ['stream', 'worker,child_process', '*', 'mod*', 'stream_socket', 'some_future_section']) {
      expect(unsafeNativeDebug(value)).toBe(true)
      expect(studiodChildEnv({ NODE_DEBUG: value }, 'linux').NODE_DEBUG ?? '').not.toMatch(/stream|child|\*|future/i)
    }
  })

  it('keeps a credential read through a command pipe out of a real child started with NODE_DEBUG=stream,child_process', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vis-debug-stream-'))
    // A short synthetic credential record, shaped like the proxy record the Keychain reader returns.
    const record = JSON.stringify({ v: 1, origin: 'http://198.51.100.7:8080', credential: 'stream-user:stream-fixture-login' })
    const hex = Buffer.from(record.slice(0, 24)).toString('hex').replace(/(..)(?!$)/g, '$1 ')
    try {
      const script = join(dir, 'reader.mjs')
      // The same pattern as the macOS Keychain and Windows Credential Manager readers: a command's stdout pipe, decoded as UTF-8.
      writeFileSync(script, [
        "import { spawn } from 'node:child_process'",
        "const child = spawn(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', process.argv[2]], { stdio: ['pipe', 'pipe', 'ignore'] })",
        "let stdout = ''",
        "child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })",
        "child.on('close', () => process.exit(stdout === process.argv[2] ? 0 : 3))",
        'child.stdin.end()',
      ].join('\n'))
      const run = async (env: NodeJS.ProcessEnv) => (await promisify(execFile)(process.execPath, [script, record], { env, timeout: 10_000 })).stderr
      const base = { PATH: process.env.PATH, NODE_DEBUG: 'stream,child_process,worker' }
      // Control: Node prints the record, as the buffer pushed through the pipe (stream) and in the command line here (child_process).
      const leaked = await run(base)
      expect(leaked).toContain('stream-fixture-login')
      expect(leaked).toContain(hex)
      const filtered = studiodChildEnv(base)
      expect(filtered.NODE_DEBUG).toBe('worker')
      const stderr = await run(filtered)
      for (const secret of ['stream-fixture-login', 'stream-user', hex]) expect(stderr).not.toContain(secret)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // proxyEnv on node:https exists from Node 24.5; earlier releases have no such debug path to leak through.
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number)
  it.skipIf(major < 24 || (major === 24 && minor < 5))('keeps an authenticated proxy login out of a real child started with NODE_DEBUG=http,https', async () => {
    const proxy = createHttp()
    proxy.on('connect', (_request, client: Socket) => {
      // The child exits as soon as the request closes, which Windows reports as a reset on this handed-off socket.
      client.on('error', () => client.destroy())
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
    })
    proxy.listen(0, '127.0.0.1')
    await once(proxy, 'listening')
    const dir = mkdtempSync(join(tmpdir(), 'vis-debug-env-'))
    const user = 'debug-user'
    const secret = 'debug-fixture-login'
    const token = Buffer.from(`${user}:${secret}`).toString('base64')
    try {
      const script = join(dir, 'request.mjs')
      writeFileSync(script, [
        "import https from 'node:https'",
        'const agent = new https.Agent({ proxyEnv: { HTTPS_PROXY: process.argv[2] } })',
        "const request = https.request('https://origin.example.test/', { agent }, response => response.resume())",
        "request.on('error', () => {})",
        "request.on('close', () => process.exit(0))",
        'request.end()',
      ].join('\n'))
      const url = `http://${user}:${secret}@127.0.0.1:${(proxy.address() as AddressInfo).port}`
      const run = async (env: NodeJS.ProcessEnv) => (await promisify(execFile)(process.execPath, [script, url], { env, timeout: 10_000 })).stderr
      const base = { PATH: process.env.PATH, NODE_DEBUG: 'http,https,worker' }
      // Control: Node itself prints the login, so the launcher filter is what keeps it out.
      expect(await run(base)).toMatch(new RegExp(`${secret}|${token}`))
      const filtered = studiodChildEnv(base)
      expect(filtered.NODE_DEBUG).toBe('worker')
      const stderr = await run(filtered)
      for (const leaked of [user, secret, token]) expect(stderr).not.toContain(leaked)
    } finally {
      await new Promise<void>(resolve => proxy.close(() => resolve()))
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
