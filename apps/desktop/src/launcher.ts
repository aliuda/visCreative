import { ClientDeclaration } from '@vis/protocol'
import { telemetryOptedOut } from '../../../runtime/telemetry-opt-out'

type Launch = { platform: NodeJS.Platform; appVersion: string; buildChannel: string; endpoint: string; env: Record<string, string | undefined> }

/**
 * RFC 0063: what this app tells studiod about itself. The daemon can be another build's, still running from before, so an app
 * that cannot send telemetry itself never speaks for it: a dev build, one without an endpoint, and a version outside the
 * release grammar declare nothing, and silence turns telemetry off for everyone on that daemon. An opt-out is always said.
 */
export function launcherDeclaration({ platform, appVersion, buildChannel, endpoint, env }: Launch): ClientDeclaration | undefined {
  const surface = platform === 'darwin' ? 'desktop_mac' : platform === 'win32' ? 'desktop_win' : undefined
  const optedOut = telemetryOptedOut(env)
  if (!optedOut && (!endpoint || buildChannel === 'dev')) return undefined
  const parsed = ClientDeclaration.safeParse({ surface, appVersion, telemetry: optedOut ? 'opted_out' : 'allowed' })
  return parsed.success ? parsed.data : undefined
}

/** Handed to the running app by a second start of it, whose environment and build can differ. */
export const secondInstanceData = (client: ClientDeclaration | undefined) => ({ telemetry: client?.telemetry ?? 'undeclared' })

/**
 * A second start only focuses the running app, so its opt-out has to travel through that app. Anything but a plain
 * "allowed" counts, including nothing, which an older version sends. The declaration is changed in place: the page's own
 * connections, and any made after the daemon restarts, say the same from here on.
 */
export function adoptSecondInstance(client: ClientDeclaration | undefined, data: unknown, declare: () => Promise<void>): void {
  if ((data as { telemetry?: unknown } | null | undefined)?.telemetry === 'allowed') return
  // Without a declaration this app has already turned telemetry off
  if (!client || client.telemetry === 'opted_out') return
  client.telemetry = 'opted_out'
  // Existing connections introduced themselves earlier; one new one tells the daemon now
  declare().catch(() => { /* not running yet: its first connection says so */ })
}
