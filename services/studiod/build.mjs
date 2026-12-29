// Bundles the daemon. Native and self-locating packages stay external; packaging ships them beside the bundle.
import { build } from 'esbuild'
import { studiodBuildOptions } from './build-options.mjs'

await build({
  ...studiodBuildOptions(),
  entryPoints: ['src/main.ts'],
  outfile: 'dist/studiod.mjs',
  logLevel: 'info',
})
