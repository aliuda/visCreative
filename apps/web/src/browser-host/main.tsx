// First: Zod must see jitless before any schema is built (strict CSP, no eval).
import './jitless'
import '@vis/ui-kit/theme.css'
import '../client/app.css'
import { detectLocale, messagesFor } from '@vis/ui-kit'
import { createRoot } from 'react-dom/client'
import { cloudCanvasMessages } from '../client/cloud-canvas-messages'
import { BrowserHostApp } from './BrowserHostApp'
import { buildCommitFromPath, createParentBridge, parseHostFragment } from './bridge'

// W4 §6.4: the standalone canvas document the site embeds at /canvas-app/<commit>/. It has its own React root, styles,
// locale and portals, and shares nothing with the Desktop entry beyond the cloud workspace components.
const fragment = parseHostFragment(location.hash)
const root = createRoot(document.getElementById('root')!)
if (fragment) {
  root.render(<BrowserHostApp fragment={fragment} bridge={createParentBridge()} buildCommit={buildCommitFromPath(location.pathname)} />)
} else {
  const locale = detectLocale()
  document.documentElement.lang = locale
  root.render(<div className="app-loading" role="alert">{messagesFor(cloudCanvasMessages, locale).invalidLink}</div>)
}
