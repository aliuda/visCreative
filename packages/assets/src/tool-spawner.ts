import { spawn, type ChildProcess } from 'node:child_process'

type Tool = 'ffmpeg' | 'ffprobe'
/** Launchers receive absolute file arguments for hosted renders and enforce the declared process limits. */
export type ToolAccess = { inputs: string[]; fontsDir?: string; outputDir?: string; timeoutMs: number; maxOutputBytes: number }
export type ToolSpawner = {
  (tool: Tool, args: string[], options: ToolAccess): ChildProcess
  /** Before launch, resolve a declared input or read-only fonts directory to its name inside the tool. */
  mapInputPath?(path: string, access: ToolAccess): string
}
export type ToolLaunch = { spawn: ToolSpawner; access: ToolAccess }

const stoppedMediaProcesses = new WeakSet<ChildProcess>()

/** Stop a media process and its descendants. Windows package-manager shims leave the real tool alive. */
export function killMediaProcess(child: ChildProcess): void {
  if (stoppedMediaProcesses.has(child)) return
  stoppedMediaProcesses.add(child)
  if (process.platform === 'win32' && child.pid) {
    try {
      const tree = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' })
      tree.once('error', () => { try { child.kill('SIGKILL') } catch {} })
      tree.once('exit', code => {
        if (code && child.exitCode === null && child.signalCode === null) try { child.kill('SIGKILL') } catch {}
      })
      tree.unref()
      return
    } catch { /* Fall through when taskkill cannot be started. */ }
  }
  try { child.kill('SIGKILL') } catch {}
}

/** Small text results (metadata and capability probes). Media bytes use streaming pipes or output files. */
export async function captureTool(tool: Tool, executable: string, args: string[], access: ToolAccess, spawner?: ToolSpawner, signal?: AbortSignal) {
  signal?.throwIfAborted()
  // execFile's own timeout and abort only kill the direct child, which on Windows is often a package-manager
  // shim; every stop goes through killMediaProcess so the real tool dies with it.
  const child = spawner
    ? spawner(tool, args, access)
    : spawn(executable, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  return new Promise<{ stdout: string }>((resolve, reject) => {
    const output: Buffer[] = []
    let size = 0
    let stderr = ''
    let timedOut = false
    const kill = () => killMediaProcess(child)
    const timer = access.timeoutMs > 0 ? setTimeout(() => { timedOut = true; kill() }, access.timeoutMs) : undefined
    const settle = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', kill)
    }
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
      settle()
      reject(error)
    })
    child.once('close', code => {
      settle()
      if (signal?.aborted) reject(signal.reason)
      else if (timedOut) reject(Object.assign(new Error(`Media tool timed out after ${access.timeoutMs} ms`), { killed: true, stderr }))
      else if (size > access.maxOutputBytes) reject(new Error('Media tool output exceeds the limit'))
      else if (code !== 0) reject(Object.assign(new Error(stderr.trim() || 'Media tool failed'), { code, stderr }))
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
