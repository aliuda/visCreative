import { execFile, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'

type Tool = 'ffmpeg' | 'ffprobe'
/** Launchers receive absolute file arguments for hosted renders and enforce the declared process limits. */
export type ToolAccess = { inputs: string[]; fontsDir?: string; outputDir?: string; timeoutMs: number; maxOutputBytes: number }
export type ToolSpawner = {
  (tool: Tool, args: string[], options: ToolAccess): ChildProcess
  /** Before launch, resolve a declared input or read-only fonts directory to its name inside the tool. */
  mapInputPath?(path: string, access: ToolAccess): string
}
export type ToolLaunch = { spawn: ToolSpawner; access: ToolAccess }

const exec = promisify(execFile)

/** Small text results (metadata and capability probes). Media bytes use streaming pipes or output files. */
export async function captureTool(tool: Tool, executable: string, args: string[], access: ToolAccess, spawn?: ToolSpawner, signal?: AbortSignal) {
  if (!spawn) return exec(executable, args, { timeout: access.timeoutMs, maxBuffer: access.maxOutputBytes, windowsHide: true, signal })
  signal?.throwIfAborted()
  const child = spawn(tool, args, access)
  return new Promise<{ stdout: string }>((resolve, reject) => {
    const output: Buffer[] = []
    let size = 0
    let stderr = ''
    const kill = () => child.kill('SIGKILL')
    signal?.addEventListener('abort', kill, { once: true })
    if (signal?.aborted) kill()
    child.stdout?.on('data', (data: Buffer | string) => {
      const chunk = typeof data === 'string' ? Buffer.from(data) : data
      size += chunk.length
      if (size > access.maxOutputBytes) kill()
      else output.push(chunk)
    })
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-65536) })
    child.once('error', error => {
      signal?.removeEventListener('abort', kill)
      reject(error)
    })
    child.once('close', code => {
      signal?.removeEventListener('abort', kill)
      if (signal?.aborted) reject(signal.reason)
      else if (size > access.maxOutputBytes) reject(new Error('Media tool output exceeds the limit'))
      else if (code !== 0) reject(new Error(stderr.trim() || 'Media tool failed'))
      else resolve({ stdout: Buffer.concat(output).toString('utf8') })
    })
  })
}

export const probeAccess = (path: string, hosted: boolean): ToolAccess => ({
  inputs: [path], timeoutMs: hosted ? 20_000 : 30_000, maxOutputBytes: 4 * 1024 ** 2,
})

export const previewAccess = (path: string, outputDir?: string): ToolAccess => ({
  inputs: [path], ...(outputDir ? { outputDir } : {}), timeoutMs: 60_000, maxOutputBytes: 50 * 1024 ** 2,
})
