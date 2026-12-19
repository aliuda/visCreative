import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { analyzeTimelineMix, type TimelineMixOverview } from '@vis/assets'
import { artifactKey } from './inspect-cache'
import type { InspectRun } from './timeline-inspect'

export type MixRequest = {
  range: { startMs: number; endMs: number }
  windowMs: number
  silence: { thresholdDb: number; minSilenceMs: number }
}

/** Measure the export mix over range. */
export async function inspectMix(run: InspectRun, request: MixRequest): Promise<TimelineMixOverview> {
  const { prep, cache, signal } = run
  const key = artifactKey(prep.keyBase, 'mix', request.range, request.windowMs, request.silence)
  const lookup = async () => {
    signal.throwIfAborted()
    const hit = await cache.lookup(key)
    if (hit) return JSON.parse(await readFile(join(hit.dir, 'overview.json'), { encoding: 'utf8', signal })) as TimelineMixOverview
  }
  return await lookup() ?? run.limit(async () => {
    const hit = await lookup()
    if (hit) return hit
    // The flight already probed every pinned source. Reuse those results even when two versions share a blob.
    const streams = new Map([...prep.sources.values()].map(source => [resolve(source.path), source]))
    const overview = await analyzeTimelineMix(prep.doc, prep.sources, {
      ...request, signal, timeoutMs: 15 * 60_000, ffmpegPath: prep.ffmpegPath,
      ...(prep.spawn ? { spawn: prep.spawn } : {}),
      probe: async path => streams.get(path)!, onProgress: run.progress,
    })
    signal.throwIfAborted()
    await cache.publish(key, async dir => {
      await writeFile(join(dir, 'overview.json'), JSON.stringify(overview), { signal })
      return { files: ['overview.json'] }
    })
    return overview
  })
}
