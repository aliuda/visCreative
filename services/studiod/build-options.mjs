import { buildDefines } from '../../scripts/build-info.mjs'

// Keep the evaluation daemon on the same build identity and runtime dependencies as studiod.
export function studiodBuildOptions() {
  return {
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: ['better-sqlite3', '@anthropic-ai/claude-agent-sdk', 'playwright-core'],
    define: buildDefines(),
    // Bundled CommonJS dependencies call require.
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  }
}
