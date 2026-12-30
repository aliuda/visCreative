import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, win32 } from 'node:path'
import { CANCEL_MS, type Handoff, removed } from './mac-handoff'

export type PowerShell = (script: string) => Promise<{ stdout: string; exitCode: number }>
const text = (value: string) => `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(value, 'utf8').toString('base64')}'))`

export const runPowerShell: PowerShell = script => new Promise((resolve, reject) => {
  // Ended by force, it has no exit code, which counts as a failure
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], timeout: 30_000 })
  let stdout = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
  child.on('error', reject)
  child.stdin.on('error', () => {})
  child.once('close', code => resolve({ stdout, exitCode: code ?? -1 }))
  child.stdin.end(script)
})

/**
 * RFC 0065: opens the verified installer, visibly and without arguments, once the app has really exited. With `--updated` it
 * would stop running copies by force.
 *
 * The app is still running while this arms, so its PID is certainly its own, and the open handle keeps meaning that process
 * after the PID is reused. Other users of the installation are looked for in two lists that both have to show this helper; a
 * process that hides its path counts when it has the app's name. Both are read once more after the installer was hashed, which
 * takes long enough for somebody to open the app again.
 */
export function windowsHandoffScript({ dir, pid, exe, installer, sha256 }: { dir: string; pid: number; exe: string; installer: string; sha256: string }): string {
  return `$ErrorActionPreference = 'Stop'
$dir = ${text(dir)}
$exe = ${text(exe)}
$installer = ${text(installer)}
$root = [IO.Path]::GetDirectoryName($exe) + '\\'
function Finish($result) {
  [IO.File]::WriteAllText((Join-Path $dir 'result.new'), $result)
  Move-Item -LiteralPath (Join-Path $dir 'result.new') -Destination (Join-Path $dir 'result') -Force
  exit 0
}
function Observe {
  $script:rows = @(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ Id = [int]$_.ProcessId; Path = $_.ExecutablePath; Name = [IO.Path]::GetFileNameWithoutExtension($_.Name) } })
  $script:list = @(Get-Process | ForEach-Object { [pscustomobject]@{ Id = $_.Id; Path = $(try { $_.Path } catch { $null }); Name = $_.ProcessName } })
  if (-not ($script:rows.Id -contains $PID) -or -not ($script:list.Id -contains $PID)) { Finish 'not_observed' }
}
function InUse {
  $name = [IO.Path]::GetFileNameWithoutExtension($exe)
  foreach ($entry in $script:rows + $script:list) {
    if ($entry.Path) { if ($entry.Path.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) { return $true } }
    elseif ($entry.Name -eq $name) { return $true }
  }
  return $false
}
try {
  $app = [Diagnostics.Process]::GetProcessById(${pid})
  $handle = $app.Handle
  Observe
  if (-not ($script:rows.Id -contains ${pid}) -or -not ($script:list.Id -contains ${pid}) -or -not (InUse)) { Finish 'not_observed' }
  [IO.File]::WriteAllText((Join-Path $dir 'armed'), '')
  while (-not $app.WaitForExit(250)) { if (Test-Path -LiteralPath (Join-Path $dir 'cancel')) { Finish 'not_authorized' } }
} catch { Finish 'wait_failed' }
try {
  $step = Join-Path $dir 'step'
  if ((Test-Path -LiteralPath (Join-Path $dir 'cancel')) -or -not (Test-Path -LiteralPath $step) -or [IO.File]::ReadAllText($step).Trim() -ne 'authorized') { Finish 'not_authorized' }
  Observe
  $tries = 0
  do {
    while (InUse) {
      if (++$tries -ge 60) { Finish 'still_in_use' }
      Start-Sleep -Milliseconds 500
      Observe
    }
    if ((Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash -ne '${sha256}') { Finish 'payload_changed' }
    Observe
  } while (InUse)
} catch { Finish 'not_observed' }
try { Start-Process -FilePath $installer } catch { Finish 'installer_not_opened' }
Finish 'handed_to_author'
`
}

/** Start-Process creates the helper without the handles of this app, which could otherwise not exit (docs/lessons/tooling.md). */
export const windowsLaunchScript = (helper: string) =>
  `try { Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile -NonInteractive -EncodedCommand ${Buffer.from(helper, 'utf16le').toString('base64')}' -WindowStyle Hidden -ErrorAction Stop } catch { exit 1 }\n`

export async function startWindowsHandoff(opts: { dir: string; pid: number; exe: string; installer: string; sha256: string; run?: PowerShell; armTimeoutMs?: number; cancelTimeoutMs?: number; signal?: AbortSignal }): Promise<Handoff> {
  if (!Number.isSafeInteger(opts.pid) || opts.pid <= 0 || !/^[a-f0-9]{64}$/.test(opts.sha256)) throw new Error('The app could not be identified')
  opts.signal?.throwIfAborted()
  const result = () => { try { return readFileSync(join(opts.dir, 'result'), 'utf8').trim() as ReturnType<Handoff['result']> } catch { return undefined } }
  const wait = async (until: () => boolean, ms: number) => {
    for (const deadline = Date.now() + ms; !until();) {
      if (Date.now() >= deadline) return false
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    return true
  }
  const step = join(opts.dir, 'step')
  const marker = join(opts.dir, 'cancel')
  const mark = () => { try { writeFileSync(marker, ''); return true } catch { return false } }
  // Either is enough: the helper reads both after the exit, before anything else. Only what was seen to work counts. Asking whether
  // a file exists does not: in a directory that may not be read the answer is no, and the permission may still stand.
  const revoke = () => {
    const marked = mark()
    if (!removed(step) && !marked) throw new Error('The permission to install could not be taken back')
  }
  const cancel = async () => {
    mark()
    if (!await wait(() => result() !== undefined, opts.cancelTimeoutMs ?? CANCEL_MS)) throw new Error('The install helper has not ended')
  }
  const { exitCode } = await (opts.run ?? runPowerShell)(windowsLaunchScript(windowsHandoffScript(opts)))
  if (exitCode !== 0) throw new Error('The install helper did not start')
  const armed = () => existsSync(join(opts.dir, 'armed'))
  await wait(() => armed() || result() !== undefined || Boolean(opts.signal?.aborted), opts.armTimeoutMs ?? 5000)
  if (!armed() || result() !== undefined || opts.signal?.aborted) {
    // It has no permission and never gets one, so a helper that lingers opens nothing
    await cancel().catch(() => {})
    opts.signal?.throwIfAborted()
    throw new Error(`The install helper did not start: ${result() ?? 'no answer'}`)
  }
  return { authorize: () => writeFileSync(step, 'authorized\n', { flush: true }), revoke, result, cancel }
}

/** The ID electron-builder gives an app in its NSIS installer: a version 5 UUID of the app ID in its own namespace. */
export function nsisGuid(appId: string): string {
  const hash = createHash('sha1').update(Buffer.from('50e065bc313411e69bab38c9862bdaf3', 'hex')).update(appId).digest().subarray(0, 16)
  hash[6] = (hash[6]! & 0x0f) | 0x50
  hash[8] = (hash[8]! & 0x3f) | 0x80
  return hash.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
}

/**
 * Reads both scopes. OpenSubKey answers $null for a key that does not exist and throws for one that may not be read, so only a
 * real absence counts as one. A key without a location is reported as unclear, and `done` shows that nothing was cut off.
 */
export const windowsInstallScript = (guid: string) =>
  `try { foreach ($scope in [Microsoft.Win32.Registry]::CurrentUser, [Microsoft.Win32.Registry]::LocalMachine) { $key = $scope.OpenSubKey('Software\\${guid}'); if ($null -ne $key) { $at = [string]$key.GetValue('InstallLocation'); if ($at) { 'at ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($at)) } else { 'unclear' } } }; 'done' } catch { exit 3 }\n`

/** Where the installer recorded this app, per user and per machine. One place has to exist, and it has to be the running copy. */
export async function windowsInstallMatches(exe: string, guid: string, run: PowerShell = runPowerShell): Promise<boolean> {
  const { stdout, exitCode } = await run(windowsInstallScript(guid))
  const lines = stdout.split(/\r?\n/).filter(Boolean)
  if (exitCode !== 0 || lines.pop() !== 'done') return false
  const normal = (path: string) => win32.resolve(path).toLowerCase()
  const [place, ...others] = lines
  return !others.length && place !== undefined && place.startsWith('at ') && normal(Buffer.from(place.slice(3), 'base64').toString('utf8')) === normal(win32.dirname(exe))
}
