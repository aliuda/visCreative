/**
 * True for the failure a cancelled export ends with (media.cancelled), whether it arrives as the rejected export call
 * or as the task's error. The editor treats it as the author's own choice, not as a failure to report.
 */
export function exportCancelled(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { code?: unknown }).code === 'media.cancelled'
}
