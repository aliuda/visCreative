// First: Zod must see jitless before any schema is built (strict CSP, no eval).
import './jitless'
import '@vis/ui-kit/theme.css'
import '../client/app.css'
import { detectLocale, messagesFor } from '@vis/ui-kit'
import { createRoot } from 'react-dom/client'
import { cloudCanvasMessages } from '../client/cloud-canvas-messages'
import { BrowserHostApp } from './BrowserHostApp'
import { APP_VERSION, BUILD_CHANNEL, HOSTED_TELEMETRY_ENDPOINT } from '../../../../runtime/build-info'
import { buildCommitFromPath, createParentBridge, parseHostFragment } from './bridge'
import { browserTelemetry } from './telemetry'

// W4 §6.4: the standalone canvas document the site embeds at /canvas-app/<commit>/. It has its own React root, styles,
// locale and portals, and shares nothing with the Desktop entry beyond the cloud workspace components.
const fragment = parseHostFragment(location.hash)
const element = document.getElementById('root')!
if (fragment) {
  const telemetry = browserTelemetry({ endpoint: HOSTED_TELEMETRY_ENDPOINT, version: APP_VERSION, channel: BUILD_CHANNEL })
  let mounted = false
  const root = createRoot(element, {
    onUncaughtError(error) {
      // An error before the first screen is a failed start (RFC 0063); the browser reports it as it would without this handler
      if (!mounted) telemetry.startup('failed', performance.now())
      mounted = true
      reportError(error)
    },
  })
  root.render(<BrowserHostApp fragment={fragment} bridge={createParentBridge()} telemetry={telemetry} onMounted={() => { mounted = true }} buildCommit={buildCommitFromPath(location.pathname)} />)
} else {
  const locale = detectLocale()
  document.documentElement.lang = locale
  createRoot(element).render(<div className="app-loading" role="alert">{messagesFor(cloudCanvasMessages, locale).invalidLink}</div>)
}
