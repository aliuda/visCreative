/**
 * RFC 0063: VIS_TELEMETRY_DISABLED=1 or DO_NOT_TRACK=1 beats a stored yes. Any other value than an explicit "no" also counts,
 * so a spelling such as DO_NOT_TRACK=true errs towards silence.
 */
export function telemetryOptedOut(env: Record<string, string | undefined>): boolean {
  return [env.VIS_TELEMETRY_DISABLED, env.DO_NOT_TRACK].some(value => !['', '0', 'false'].includes(value?.trim().toLowerCase() ?? ''))
}
