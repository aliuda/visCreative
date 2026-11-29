import { createContext } from 'react'

/** RFC 0053: resolves the host user behind a slot version; null in local projects, which show no author. */
export const VersionAuthorContext = createContext<((userId: string) => string) | null>(null)
