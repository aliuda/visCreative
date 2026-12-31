// Bundles the daemon. Native and self-locating packages stay external; packaging ships them beside the bundle.
import { cp, rm } from 'node:fs/promises'
import { build } from 'esbuild'
import { studiodBuildOptions } from './build-options.mjs'

await build({
  ...studiodBuildOptions(),
  entryPoints: ['src/main.ts'],
  outfile: 'dist/studiod.mjs',
  logLevel: 'info',
})

// Desktop staging ships dist beside the daemon, outside the shell archive. Drop retired bundles on rebuild.
await rm('dist/plugins', { recursive: true, force: true })
await cp('src/plugins', 'dist/plugins', { recursive: true })
