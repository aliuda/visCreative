import { spawn } from 'node:child_process'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { bounded } from './bounded'

export type MacTools = { ps: string; lsof: string; caffeinate: string; pmset: string; shasum: string; open: string }
/** Absolute, so nothing on PATH can stand in for them */
export const MAC_TOOLS: MacTools = { ps: '/bin/ps', lsof: '/usr/sbin/lsof', caffeinate: '/usr/bin/caffeinate', pmset: '/usr/bin/pmset', shasum: '/usr/bin/shasum', open: '/usr/bin/open' }

export type HandoffResult = 'not_observed' | 'wait_failed' | 'not_authorized' | 'app_still_running' | 'still_in_use' | 'payload_changed' | 'dmg_not_opened' | 'installer_not_opened' | 'handed_to_author'

/**
 * RFC 0065: opens the verified disk image once the app has really exited. It replaces nothing itself.
 *
 * The exit is the kernel's word: `caffeinate -w` waits on the process itself (EVFILT_PROC). A process list only confirms it,
 * because a partial one looks just like an exit. caffeinate also succeeds at once for a process that is already gone, so the
 * app is looked up by PID and start time on both sides of the registration. That it has registered is not a matter of time:
 * caffeinate begins to watch the process first and holds its power assertion afterwards, so the helper is armed only once
 * pmset lists that assertion under the waiter's own PID. One that refused or ended is never listed.
 *
 * Other users of the installation are looked for in two independent lists, and each has to prove that it was complete before
 * its silence counts. ps has to succeed and show the first process and this helper. lsof is asked about the app's executable
 * only, which this helper holds open itself: it then has to succeed and name the helper, while "nobody has it open", a scan
 * that broke off and a refused one all fail alike. The lists are read once more after the image was hashed, which takes long
 * enough for somebody to open the app again. Any doubt opens nothing.
 */
export const macHandoffScript = (tools: MacTools = MAC_TOOLS) => `#!/bin/sh
# args: attempt directory, app pid, app start time as ps prints it, app bundle, its executable, disk image, its SHA-256
dir=$1 pid=$2 born=$3 bundle=$4 exe=$5 dmg=$6 sha=$7
export LC_ALL=C TZ=UTC
waiter=

stop() {
  [ -n "$waiter" ] && kill "$waiter" 2>/dev/null
  printf '%s\\n' "$1" > "$dir/result.new" && mv -f "$dir/result.new" "$dir/result"
  exit 0
}
# Each list must have ended well and show this helper; ps must show the first process as well
observe() {
  rows=$('${tools.ps}' -axww -o pid=,lstart=,comm=) || return 1
  printf '%s\\n' "$rows" | grep -q '^ *1 ' || return 1
  printf '%s\\n' "$rows" | grep -q "^ *$$ " || return 1
  files=$('${tools.lsof}' -nPw -Fpf -- "$exe" 2>/dev/null) || return 1
  printf '%s\\n' "$files" | grep -qx "p$$" || return 1
}
app_listed() { printf '%s\\n' "$rows" | grep -q "^ *$pid  *$born "; }
# What runs from the executable has it as its text; the helper and its own children only hold it open
runs_exe() { printf '%s\\n' "$files" | grep -qx ftxt; }
in_use() { printf '%s\\n' "$rows" | grep -qF -- " $bundle/Contents/" || runs_exe; }

printf '%s\\n' "$$" > "$dir/helper.pid"
# A failed redirection would end the shell without a result
[ -r "$exe" ] || stop not_observed
exec 9<"$exe"
# Both lists see the running app, so both can see users of this bundle
observe && app_listed && printf '%s\\n' "$files" | grep -qx "p$pid" && runs_exe || stop not_observed
'${tools.caffeinate}' -w "$pid" &
waiter=$!
waiting() { kill -0 "$waiter" 2>/dev/null || { waiter=; stop wait_failed; }; }
registered() { held=$('${tools.pmset}' -g assertions 2>/dev/null) && printf '%s\\n' "$held" | grep -qF "pid $waiter("; }
# However long that takes on a busy machine. It ends with the waiter, which ends with the app, or when the app gives up on it
until registered; do waiting; sleep 0.1; done
observe && app_listed || stop not_observed
waiting
: > "$dir/armed"

wait "$waiter"; status=$?; waiter=
[ "$status" -eq 0 ] || stop wait_failed
[ "$(cat "$dir/step" 2>/dev/null)" = authorized ] || stop not_authorized
observe || stop not_observed
app_listed && stop app_still_running
tries=0
while :; do
  while in_use; do
    tries=$((tries + 1))
    [ "$tries" -ge 60 ] && stop still_in_use
    sleep 0.5
    observe || stop not_observed
  done
  [ "$('${tools.shasum}' -a 256 "$dmg" | cut -c1-64)" = "$sha" ] || stop payload_changed
  # Hashing takes seconds; whoever opened the app meanwhile is waited for like before, and the image is hashed again
  observe || stop not_observed
  in_use || break
done
'${tools.open}' "$dmg" || stop dmg_not_opened
stop handed_to_author
`

export type Handoff = {
  authorize(): void
  /** Takes the permission back at once, whether or not the helper can still be ended. Throws when it may still stand. */
  revoke(): void
  result(): HandoffResult | undefined
  /** Ends the helper. Rejects unless it is certain that it has ended. */
  cancel(): Promise<void>
}
/** Whether the file is certainly gone: removed just now, or the system says that there is none. Not being allowed to look is neither. */
export function removed(file: string): boolean {
  try { unlinkSync(file); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' }
}
/** How long a helper may take to end after it was told to */
export const CANCEL_MS = 5000
const START_TIME = /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/

/** Starts the helper in a fresh attempt directory and resolves once it waits on the app. Rejects, with nothing left running, otherwise. */
export async function startMacHandoff(opts: { dir: string; pid: number; born: string; bundle: string; exe: string; dmg: string; sha256: string; tools?: MacTools; armTimeoutMs?: number; signal?: AbortSignal }): Promise<Handoff> {
  // They become patterns in the helper
  if (!START_TIME.test(opts.born) || !Number.isSafeInteger(opts.pid) || opts.pid <= 1) throw new Error('The app could not be identified')
  opts.signal?.throwIfAborted()
  const script = join(opts.dir, 'handoff.sh')
  writeFileSync(script, macHandoffScript(opts.tools), { mode: 0o700, flag: 'wx' })
  // Its own process group: it outlives the app, and is stopped together with what it waits on
  const child = spawn('/bin/sh', [script, opts.dir, String(opts.pid), opts.born, opts.bundle, opts.exe, opts.dmg, opts.sha256], { detached: true, stdio: 'ignore', cwd: '/' })
  let running = true
  const ended = new Promise<void>(resolve => { for (const event of ['exit', 'error'] as const) child.once(event, () => { running = false; resolve() }) })
  child.unref()
  const result = () => { try { return readFileSync(join(opts.dir, 'result'), 'utf8').trim() as HandoffResult } catch { return undefined } }
  const cancel = async () => {
    if (running && child.pid) try { process.kill(-child.pid, 'SIGKILL') } catch { /* It has just ended, or the wait below says that it has not */ }
    await bounded(() => ended, { ms: CANCEL_MS, late: () => new Error('The install helper has not ended') })
  }
  // It starts about a dozen programs before it is ready, and the author can cancel meanwhile
  const deadline = Date.now() + (opts.armTimeoutMs ?? 15_000)
  while (!existsSync(join(opts.dir, 'armed'))) {
    if (!running || Date.now() >= deadline || opts.signal?.aborted) {
      // It has no permission and never gets one, so a helper that lingers opens nothing
      await cancel().catch(() => {})
      opts.signal?.throwIfAborted()
      throw new Error(`The install helper did not start: ${result() ?? 'no answer'}`)
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  const step = join(opts.dir, 'step')
  return {
    authorize: () => writeFileSync(step, 'authorized\n', { mode: 0o600, flush: true }),
    revoke() { if (!removed(step)) throw new Error('The permission to install could not be taken back') },
    result, cancel,
  }
}
