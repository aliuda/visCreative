import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { describe, expect, it } from 'vitest'

describe('credential stores in a daemon started with NODE_DEBUG (RFC 0056)', () => {
  it('never runs the credential command while stream or child_process debug output is on', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vis-debug-store-'))
    try {
      // The real stores, bundled so a plain Node child can load them; only the fake .test service is ever named.
      await build({
        entryPoints: [fileURLToPath(new URL('./secret-store.ts', import.meta.url))],
        bundle: true, platform: 'node', format: 'esm', outfile: join(dir, 'secret-store.mjs'), logLevel: 'silent',
      })
      const script = join(dir, 'probe.mjs')
      writeFileSync(script, [
        "import { spawn } from 'node:child_process'",
        "import { createKeychainSecretStore, createWindowsCredentialStore } from './secret-store.mjs'",
        'const results = []',
        "for (const store of [createKeychainSecretStore({ platform: 'darwin', service: 'vis-creative.proxy.test' }), createWindowsCredentialStore({ platform: 'win32', resource: 'vis-creative.proxy.test' })]) {",
        "  results.push(await store.get('debug-probe').then(() => 'read', error => error.message))",
        '}',
        // Control: a command read the same way does show up in the debug output, so its absence above means nothing ran.
        "if (process.argv[2] === 'control') await new Promise(resolve => spawn(process.execPath, ['-e', 'process.stdout.write(String(1))'], { stdio: ['pipe', 'pipe', 'ignore'] }).on('close', resolve).stdout.on('data', () => {}))",
        'process.stdout.write(JSON.stringify(results))',
      ].join('\n'))
      const run = (mode: string) => promisify(execFile)(process.execPath, [script, mode], { env: { PATH: process.env.PATH, NODE_DEBUG: 'stream,child_process' }, timeout: 10_000 })
      const control = await run('control')
      expect(control.stderr).toMatch(/CHILD_PROCESS \d+: spawn/)
      expect(control.stderr).toMatch(/STREAM \d+: push <Buffer/)

      const { stdout, stderr } = await run('probe')
      expect(JSON.parse(stdout)).toEqual(['macOS Keychain operation failed', 'Windows Credential Manager operation failed'])
      expect(stderr).not.toMatch(/CHILD_PROCESS|STREAM \d+: push/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
