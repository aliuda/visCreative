import { captureTool, type ToolSpawner } from './tool-spawner'
import { resolve } from 'node:path'
import { VisError } from '@vis/domain'

const versions = new Map<string, Promise<string | undefined>>()

/** Share in-flight checks and results across exports using the same executable. */
export function detectFfmpegVersion(path: string, spawn?: ToolSpawner): Promise<string | undefined> {
  const executable = /[/\\]/.test(path) ? resolve(path) : path
  let pending = spawn ? undefined : versions.get(executable)
  if (!pending) {
    pending = captureTool('ffmpeg', executable, ['-version'], { inputs: [], timeoutMs: 5000, maxOutputBytes: 1024 * 1024 }, spawn)
      .then(({ stdout }) => /^ffmpeg version (?:n)?(\d+\.\d+(?:\.\d+)?)(?=[\s-]|$)/m.exec(stdout)?.[1], () => undefined)
    if (!spawn) versions.set(executable, pending)
  }
  return pending
}

export async function requireFfmpeg7(path: string, spawn?: ToolSpawner): Promise<void> {
  const version = await detectFfmpegVersion(path, spawn)
  // Git snapshots and vendor version schemes must get a chance to run.
  if (version && Number(version.split('.')[0]) < 7) {
    throw VisError.of('unavailable', 'media.ffmpeg_version_unsupported', { version, required: 7 }, `Found ffmpeg ${version}. Timeline export requires ffmpeg 7 or newer. Update ffmpeg and restart visCreative to export.`)
  }
}
