import { spawn } from 'node:child_process'

export type WindowsCommandRunner = (args: string[], input: string, options?: { signal?: AbortSignal }) => Promise<{ stdout: string; exitCode: number }>

/** Scripts go only through stdin; stderr may contain keys or script contents and must be discarded directly. */
export const runPowerShell: WindowsCommandRunner = (args, input, { signal } = {}) => new Promise((resolve, reject) => {
  const child = spawn('powershell.exe', args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], signal })
  let stdout = ''
  let failure: Error | undefined
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
  child.on('error', () => { failure ??= new Error('Windows system command failed') })
  child.stdin.on('error', () => {
    failure ??= new Error('Cannot write to the Windows system command')
    child.kill()
  })
  // Keep the picker slot occupied until the child and its pipes have closed, including on abort.
  child.once('close', code => {
    if (failure) reject(failure)
    else resolve({ stdout, exitCode: code ?? -1 })
  })
  child.stdin.end(input)
})

export const POWERSHELL_ARGS = ['-NoProfile', '-NonInteractive', '-Command', '-']

export function powershellString(value: string): string {
  return `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(value, 'utf8').toString('base64')}'))`
}
