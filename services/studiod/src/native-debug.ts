/**
 * NODE_DEBUG sections known to print only module, timer and worker bookkeeping. The launcher keeps the same list
 * (`runtime/studiod-env.ts`). Most other sections print data that can hold credentials: proxy logins and CONNECT requests
 * (http, https, net, tls, undici, fetch), credential store output read through a pipe (stream) and every child's environment
 * (child_process). A section that is not on this list, including one a newer Node adds, counts as unsafe.
 */
export const SAFE_NODE_DEBUG: readonly string[] = ['esm', 'module', 'module_hooks', 'source_map', 'timer', 'worker']

/**
 * Whether NODE_DEBUG enables anything beyond the safe sections. Entries are compared literally, so a wildcard or anything
 * else Node might expand counts as unsafe. Read at call time: Node parses the variable at startup, and a later change only
 * makes this stricter.
 */
export function unsafeNativeDebug(value = process.env.NODE_DEBUG): boolean {
  return (value ?? '').split(',').some(entry => entry.trim() !== '' && !SAFE_NODE_DEBUG.includes(entry.trim().toLowerCase()))
}
