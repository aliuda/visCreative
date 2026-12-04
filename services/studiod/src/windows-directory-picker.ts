import { win32 } from 'node:path'
import type { MethodResult } from '@vis/protocol'
import { powershellString, type WindowsCommandRunner } from './windows-process'

export const PICKER_TIMEOUT_MS = 5 * 60_000

export async function pickWindowsDirectory(defaultPath: string, run: WindowsCommandRunner, timeoutMs: number, signal: AbortSignal): Promise<MethodResult<'fs.pickDirectory'>> {
  // PowerShell 5.1 reads stdin one statement at a time. The script block is a single compound command.
  const script = [
    "& { $ErrorActionPreference = 'Stop'; try {",
    // Keep the watchdog on a separate runspace so it can exit even while the STA thread is in native code.
    `$studiod = [Diagnostics.Process]::GetProcessById(${process.pid}); [void]$studiod.Handle;`,
    '$stop = [Threading.ManualResetEvent]::new($false);',
    '$watch = [PowerShell]::Create();',
    "[void]$watch.AddScript('param($parentProcess, $stop) while (!$stop.WaitOne(500)) { if ($parentProcess.HasExited) { [Environment]::Exit(1) } }').AddArgument($studiod).AddArgument($stop);",
    '$watchTask = $watch.BeginInvoke();',
    'try {',
    'if (-not [Environment]::UserInteractive) { exit 1 };',
    'Add-Type -AssemblyName System.Windows.Forms;',
    '$owner = [System.Windows.Forms.Form]::new(); $dialog = [System.Windows.Forms.FolderBrowserDialog]::new();',
    'try {',
    // The dialog inherits topmost placement from the owner even when Windows denies keyboard focus.
    "$owner.ShowInTaskbar = $false; $owner.TopMost = $true; $owner.FormBorderStyle = 'None';",
    "$owner.Opacity = 0; $owner.StartPosition = 'CenterScreen'; $owner.Size = [Drawing.Size]::new(1, 1);",
    `$selected = ${powershellString(win32.isAbsolute(defaultPath) ? defaultPath : '')};`,
    'if ([IO.Directory]::Exists($selected)) { $dialog.SelectedPath = $selected };',
    '$owner.Show(); $owner.Activate();',
    'if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {',
    '[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($dialog.SelectedPath)))',
    '} } finally { $dialog.Dispose(); $owner.Dispose() }',
    '} finally { [void]$stop.Set(); [void]$watch.EndInvoke($watchTask); $watch.Dispose(); $stop.Dispose(); $studiod.Dispose() }; exit 0',
    '} catch { exit 1 } }\n',
  ].join(' ')
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(), timeoutMs).unref()
  const unavailable = { cancelled: false, unsupported: true }
  const cancelled = { cancelled: true, unsupported: false }
  try {
    const { stdout, exitCode } = await run(['-NoProfile', '-NonInteractive', '-STA', '-Command', '-'], script, { signal: AbortSignal.any([signal, deadline.signal]) })
    if (signal.aborted) return cancelled
    if (deadline.signal.aborted || exitCode !== 0) return unavailable
    const output = stdout.trim()
    if (!output) return cancelled
    const path = Buffer.from(output, 'base64').toString('utf8')
    if (!win32.isAbsolute(path) || Buffer.from(path, 'utf8').toString('base64') !== output) return unavailable
    return { path, cancelled: false, unsupported: false }
  } catch {
    return signal.aborted ? cancelled : unavailable
  } finally {
    clearTimeout(timer)
  }
}
