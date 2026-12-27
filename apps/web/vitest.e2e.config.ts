import { defineConfig } from 'vitest/config'
import { shardFiles } from '../../scripts/e2e-shards.mjs'

const shard = process.env.VIS_E2E_SHARD

export default defineConfig({
  // Each file starts studiod and Chrome. Private CI runners have two CPUs: two concurrent files still failed different tests on every run.
  // Only CI's whole-test budget grows for this real work; assertion waits and the local budget stay unchanged.
  test: {
    // A CI shard lists exact paths here because Vitest matches command-line filters as substrings.
    include: shard === undefined ? ['e2e/**/*.e2e.ts'] : shardFiles(shard), hookTimeout: 30_000,
    testTimeout: process.env.CI ? 40_000 : 20_000, maxWorkers: process.env.CI ? 1 : 4,
  },
})
