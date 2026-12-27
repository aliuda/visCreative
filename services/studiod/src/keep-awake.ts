import { spawn as spawnProcess, type ChildProcess } from 'node:child_process'

export type KeepAwake = {
  /** Idempotent. Asks the system to stay awake. */
  hold(): void
  release(): void
}

// ES_CONTINUOUS | ES_SYSTEM_REQUIRED, in decimal because PowerShell reads the hexadecimal form as negative. The request lasts
// as long as the thread that made it, which then waits for studiod's end of the pipe to close.
const WINDOWS_SCRIPT = `$ErrorActionPreference = 'Stop'; $power = Add-Type -Namespace Vis -Name Power -PassThru -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'; if ($power::SetThreadExecutionState(2147483649) -eq 0) { exit 1 }; [void][Console]::In.ReadToEnd()`

/**
 * RFC 0062: hold while a hand-over is active. The helper process must end with studiod even after a crash, and a missing or
 * failing helper is logged once and never fails a hand-over. Other platforms do nothing.
 */
export function createKeepAwake(options: { platform?: NodeJS.Platform; spawn?: typeof import('node:child_process').spawn } = {}): KeepAwake {
  const platform = options.platform ?? process.platform
  const spawn = options.spawn ?? spawnProcess
  let helper: ChildProcess | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let retries = 0
  let logged = false
  const failed = (reason: string) => {
    if (!logged) console.warn(`[keep-awake] This computer may go to sleep during a hand-over: ${reason}`)
    logged = true
    if (retries < 3) retry = setTimeout(hold, 1000 * 2 ** retries++).unref()
  }

  function start(): ChildProcess | undefined {
    // caffeinate watches studiod's pid; on Windows the closed pipe ends the helper.
    if (platform === 'darwin') return spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' })
    if (platform === 'win32') return spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCRIPT], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
    return undefined
  }

  function hold() {
    if (helper) return
    clearTimeout(retry)
    try {
      const child = start()
      if (!child) return
      helper = child
      const ended = (reason: string) => {
        // Only an end nobody asked for is a failure; release clears the helper first.
        if (helper !== child) return
        helper = undefined
        failed(reason)
      }
      child.once('error', error => ended(error.message))
      child.once('exit', code => ended(`the helper ended with ${code}`))
      child.stdin?.on('error', () => {})
      child.unref()
    } catch (error) { failed(error instanceof Error ? error.message : String(error)) }
  }

  return {
    hold,
    release() {
      clearTimeout(retry)
      retries = 0
      const child = helper
      helper = undefined
      child?.stdin?.end()
      child?.kill()
    },
  }
}
