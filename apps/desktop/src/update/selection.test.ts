import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { expect, it } from 'vitest'
import { buildDefines, packagingEnv } from '../../../../scripts/build-info.mjs'
import type { selectUpdates } from './selection'

const VERSION = '0.2.0-preview.6'
/** The selection as package.mjs compiles it into a build of this version; undefined is a build from source. */
async function compiled(version: string | undefined, shell: Record<string, string> = {}) {
  const { outputFiles } = await build({ entryPoints: [fileURLToPath(new URL('./selection.ts', import.meta.url))], bundle: true, write: false, format: 'esm', platform: 'node', define: buildDefines(packagingEnv(shell, version)) })
  const { selectUpdates: select } = await import(`data:text/javascript,${encodeURIComponent(outputFiles[0]!.text)}`) as { selectUpdates: typeof selectUpdates }
  return (change: Partial<Parameters<typeof selectUpdates>[0]> = {}) => select({ platform: 'darwin', arch: 'arm64', packaged: true, version: version ?? '0.0.0', dataDir: undefined, ...change })
}

// P1.2: a gate opens with the evidence of a real packaged build and a change to this test, not with a release
it('hands over on no platform yet in a packaged preview, and still looks for new versions', async () => {
  const select = await compiled(VERSION)
  expect(select()).toEqual({ platform: 'darwin-arm64', handoff: false })
  expect(select({ platform: 'win32', arch: 'x64' })).toEqual({ platform: 'win32-x64', handoff: false })
})

it('cannot be talked into it by the shell that packages or runs the app', async () => {
  const shell = { VIS_UPDATE_HANDOFF: 'true', UPDATE_HANDOFF: 'true', VIS_BUILD_CHANNEL: 'preview' }
  for (const [name, value] of Object.entries(shell)) process.env[name] = value
  try { expect((await compiled(VERSION, shell))()).toEqual({ platform: 'darwin-arm64', handoff: false }) } finally { for (const name of Object.keys(shell)) delete process.env[name] }
})

it('looks for nothing in other builds, on other platforms and in other profiles', async () => {
  for (const version of [undefined, '0.2.0']) expect((await compiled(version))()).toBeUndefined()
  const select = await compiled(VERSION)
  for (const change of [{ platform: 'linux' }, { arch: 'x64' }, { platform: 'win32' }, { packaged: false }, { dataDir: '/tmp/profile' }, { version: '0.2.0-preview.5' }]) expect(select(change)).toBeUndefined()
  expect(select({ dataDir: ' ' })).toBeDefined()
})
