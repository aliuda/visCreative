/** First Windows 11 build. Windows 11 still reports itself as 10.0. */
const WINDOWS_11_BUILD = 22_000

/**
 * The major version people know their system by: 15 for macOS 15.6, 11 for Windows 10.0.22631. Undefined when unknown.
 * On macOS pass the product version (Electron's `process.getSystemVersion()`), never `os.release()`, which is the Darwin
 * kernel's version and looks just as plausible. Linux has only a kernel version to offer, so it has no answer here.
 */
export function osVersionMajor(platform: NodeJS.Platform, version: string | undefined): number | undefined {
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(version?.trim() ?? '')
  if (!match) return undefined
  const [major, minor, build] = match.slice(1).map(part => part === undefined ? undefined : Number(part)) as [number, number?, number?]
  if (platform === 'darwin') {
    // macOS 11 and later answer 10.16 to programs built against an older SDK
    if (major === 10 && minor === 16) return undefined
    return major >= 10 ? major : undefined
  }
  if (platform === 'win32') {
    // Without a build number 10.0 could be either
    if (major !== 10 || build === undefined) return undefined
    return build >= WINDOWS_11_BUILD ? 11 : 10
  }
  return undefined
}

/**
 * The version string to normalize inside studiod. The desktop app passes Electron's answer in VIS_OS_VERSION. Without it
 * only Windows has a usable fallback, where the kernel release carries the real build number.
 */
export function systemVersion(platform: NodeJS.Platform, env: Record<string, string | undefined>, release: () => string): string | undefined {
  return env.VIS_OS_VERSION?.trim() || (platform === 'win32' ? release() : undefined)
}
