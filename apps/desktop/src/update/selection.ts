import type { UpdatePlatform } from '@vis/protocol'
import { APP_VERSION, UPDATE_ENGINE, UPDATE_HANDOFF } from '../../../../runtime/build-info'

/**
 * RFC 0065: what this very app does about updates, from what was compiled in and where it runs. Nothing an author, an Agent or
 * a feed can set makes it do more. Only a packaged build on its default data directory looks for updates: a second profile
 * would share the files.
 */
export function selectUpdates(app: { platform: string; arch: string; packaged: boolean; version: string; dataDir: string | undefined }): { platform: UpdatePlatform; handoff: boolean } | undefined {
  const platform = ({ 'darwin-arm64': 'darwin-arm64', 'win32-x64': 'win32-x64' } as Record<string, UpdatePlatform | undefined>)[`${app.platform}-${app.arch}`]
  if (UPDATE_ENGINE === 'off' || !platform || !app.packaged || app.dataDir?.trim() || app.version !== APP_VERSION) return undefined
  return { platform, handoff: UPDATE_HANDOFF[platform] }
}
