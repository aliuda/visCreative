import { defineMessages } from './i18n'

// Plugin-specific diagnostics live in Settings. These two failures can also reach the shared RPC error handler.
export const pluginReasons = defineMessages({
  'plugins.changed': () => '插件已更改。请重新加载并检查你的选择。',
  'plugins.unavailable': () => '当前环境不支持插件。',
}, {
  'plugins.changed': () => 'Plugins have changed. Reload and review your selection.',
  'plugins.unavailable': () => 'Plugins are unavailable in this runtime.',
})
