import { ChildProcess, spawn } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, resolve } from 'node:path'
import type { ChildLike } from './stdio-rpc'

const groups = new WeakMap<ChildLike, number>()
const stopping = new WeakSet<ChildLike>()

// Arm this before sending the interrupt. An Agent can exit before answering it.
export function stopGroupOnExit(child: ChildLike) {
  stopping.add(child)
}

// The Agent gets stdin and its own TERM disposition. Wait through a graceful TERM, then preserve
// its exit status. Closing the private pipe releases the shell, including when the daemon disappears.
const supervise = `
term=no
trap 'term=yes' TERM
"$@" 3>&-
status=$?
trap '' PIPE
echo done >&3
read -r reply <&3
if [ "$term" = yes ] && [ "$status" = 143 ]; then trap - TERM; kill -TERM $$; fi
exit "$status"
`

/** Whether the program can start, looked up the way the child will: in its own directory and by its own PATH. */
function startable(command: string, { cwd = process.cwd(), env }: { cwd?: string; env: Record<string, string | undefined> }): boolean {
  const places = command.includes('/') ? [command] : (env.PATH ?? '').split(delimiter).map(dir => `${dir || '.'}/${command}`)
  return places.some(place => {
    const file = resolve(cwd, place)
    try { accessSync(file, constants.X_OK); return statSync(file).isFile() } catch { return false }
  })
}

/** Only locally spawned detached children have an owned process group. Never infer ownership from a pid. */
export function spawnAgentProcess(command: string, args: string[], options: { cwd?: string; env: Record<string, string | undefined> }) {
  // The shell would start and then report a missing program as its own exit
  const child = process.platform === 'darwin' && startable(command, options)
    ? spawn('/bin/sh', ['-p', '-c', supervise, 'vis-agent', command, ...args],
      { ...options, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] })
    : spawn(command, args, { ...options, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  if (process.platform !== 'win32' && child.pid) {
    groups.set(child, child.pid)
    const control = child.stdio[3]
    control?.once('data', () => {
      if (stopping.has(child)) void killTree(child, 'SIGKILL')
      else control.destroy()
    })
    child.once('exit', () => groups.delete(child))
    // The pid is the shell's, which holds TERM back until the Agent ends. A signal meant for the Agent has to reach the group.
    if (process.platform === 'darwin') child.kill = signal => { void killTree(child, signal as NodeJS.Signals | undefined); return true }
  }
  return child
}

type Taskkill = (pid: number) => Promise<void>

const taskkill: Taskkill = pid => new Promise(resolve => {
  // No shell: the pid is the only argument. /T takes the agent's MCP servers and shell commands with it.
  const child = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  child.once('error', () => resolve())
  child.once('exit', () => resolve())
})

/**
 * Stop the owned group. On Windows taskkill can reach attached tools only while the Agent still exists.
 * Once it has exited we cannot safely identify the tree by pid.
 */
export async function killTree(child: ChildLike, signal: NodeJS.Signals = 'SIGTERM', options: { platform?: NodeJS.Platform; taskkill?: Taskkill } = {}): Promise<void> {
  // Only a process this Node instance spawned is tree-killed by pid; injected test doubles carry made-up pids
  const real = options.taskkill !== undefined || child instanceof ChildProcess
  // An exited process's pid can be reused; tree-killing it could end an unrelated process tree
  const status = child as { exitCode?: number | null; signalCode?: string | null }
  if (status.exitCode != null || status.signalCode != null) return
  if ((options.platform ?? process.platform) === 'win32' && real && child.pid) {
    await (options.taskkill ?? taskkill)(child.pid)
    return
  }
  const group = groups.get(child)
  if (group !== undefined && group === child.pid) {
    // Freeze the group first. Otherwise a shell can start its next command as its current one dies.
    try {
      if (process.platform === 'darwin' && signal === 'SIGKILL') process.kill(-group, 'SIGSTOP')
      process.kill(-group, signal)
    } catch { /* already exited */ }
    return
  }
  try { child.kill(signal) } catch { /* already exited */ }
}
