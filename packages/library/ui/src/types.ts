import type { LibraryCoreHost } from './host'
import type { MediaHost } from './media/host'
import type { MemoryHost } from './memory/host'
import type { SettingsHost } from './settings/host'

export type LibraryHost = LibraryCoreHost & MediaHost & SettingsHost & MemoryHost
export type LibraryTab = 'media' | 'settings' | 'memory'
