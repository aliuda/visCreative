import { execFile } from 'node:child_process'
import { win32 } from 'node:path'
import { MAC_TOOLS } from './mac-handoff'
import { type PowerShell, runPowerShell } from './windows-handoff'

export type ProcessRow = { pid: number; parent: number; path: string }

const output = (file: string, args: string[]) => new Promise<string>((resolve, reject) => {
  execFile(file, args, { env: { LC_ALL: 'C', TZ: 'UTC' }, maxBuffer: 16 * 1024 ** 2, timeout: 10_000 }, (error, stdout) => error ? reject(error) : resolve(stdout))
})

export const parsePs = (text: string): ProcessRow[] => text.split('\n').flatMap(line => {
  const match = /^ *(\d+) +(\d+) +(.+)$/.exec(line)
  return match ? [{ pid: Number(match[1]), parent: Number(match[2]), path: match[3]! }] : []
})

export async function listProcesses(platform: NodeJS.Platform, run: PowerShell = runPowerShell): Promise<ProcessRow[]> {
  if (platform !== 'win32') return parsePs(await output(MAC_TOOLS.ps, ['-axww', '-o', 'pid=,ppid=,comm=']))
  // A process that hides its path is listed by name, which is then judged as one
  const { stdout, exitCode } = await run(`Get-CimInstance Win32_Process | ForEach-Object { $path = if ($_.ExecutablePath) { $_.ExecutablePath } else { $_.Name }
"$($_.ProcessId) $($_.ParentProcessId) $([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$path)))" }\n`)
  if (exitCode !== 0) throw new Error('The processes could not be listed')
  return parsePs(stdout.replaceAll('\r', '')).map(row => ({ ...row, path: Buffer.from(row.path, 'base64').toString('utf8') }))
}

/** When this process started, as the macOS helper will read it. */
export const macStartTime = async (pid: number) => (await output(MAC_TOOLS.ps, ['-o', 'lstart=', '-p', String(pid)])).trim()

/**
 * Whether anything but this app and its daemon runs from the installation. Theirs are found by descent, because Agents' tools
 * run from the same program. Throws when the list does not even show this app: it proves nothing then.
 */
export function otherUsers(rows: readonly ProcessRow[], { root, exe, own, platform }: { root: string; exe: string; own: readonly number[]; platform: NodeJS.Platform }): ProcessRow[] {
  const windows = platform === 'win32'
  const normal = (path: string) => windows ? path.toLowerCase() : path
  const byPid = new Map(rows.map(row => [row.pid, row]))
  const inside = ({ path }: ProcessRow) => normal(path).startsWith(normal(root)) || (windows && !path.includes('\\') && normal(path) === normal(win32.basename(exe)))
  const [app] = own
  if (app === undefined || !byPid.has(app) || !inside(byPid.get(app)!)) throw new Error('The process list is incomplete')
  const ours = (row: ProcessRow) => {
    const seen = new Set<number>()
    for (let current: ProcessRow | undefined = row; current && !seen.has(current.pid); current = byPid.get(current.parent)) {
      if (own.includes(current.pid)) return true
      seen.add(current.pid)
    }
    return false
  }
  return rows.filter(row => inside(row) && !ours(row))
}
