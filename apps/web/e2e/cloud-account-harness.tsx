import { createRoot } from 'react-dom/client'
import { LocaleProvider } from '@vis/ui-kit'
import { CloudAccountPanel, CloudConnection, ProjectSwitcher, TeamInbox } from '@vis/workbench-ui'
import type { CloudHost } from '@vis/workbench-ui'
import '@vis/ui-kit/theme.css'

const query = new URLSearchParams(location.search)
const locale = query.get('locale') === 'zh-CN' ? 'zh-CN' : 'en'
const openedUrls: string[] = []
const canvasTickets: unknown[] = []
Object.assign(window, { openedUrls, canvasTickets })
const token = new URLSearchParams(location.hash.slice(1)).get('t') ?? ''
const socket = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/ws?t=${encodeURIComponent(token)}`)
let nextId = 0
const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>()
const call: CloudHost['call'] = (method, params) => new Promise((resolve, reject) => {
  const id = ++nextId
  pending.set(id, { resolve, reject })
  socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
})
const connection = new CloudConnection({ call, openExternal(url) { openedUrls.push(url) }, openCanvas(ticket) { canvasTickets.push(ticket) } })
socket.onmessage = event => {
  const message = JSON.parse(String(event.data))
  if (message.id !== undefined) {
    const entry = pending.get(message.id)
    pending.delete(message.id)
    if (message.error) entry?.reject(new Error(message.error.message))
    else entry?.resolve(message.result)
  } else connection.notify(message.method)
}
socket.onopen = () => { void connection.refresh() }
socket.onclose = () => { connection.dispose() }
createRoot(document.getElementById('root')!).render(<LocaleProvider locale={locale} setLocale={() => {}}>
  <CloudAccountPanel connection={connection} />
  <ProjectSwitcher cloud={connection} projects={[{ spaceId: 'local', name: 'Local film', rootPath: '' }]} projectsDir="" projectId="local"
    onSelectProject={async () => {}} onCreateProject={async () => {}} onPickDirectory={async () => undefined} onRevealProject={() => {}} />
  <TeamInbox connection={connection} />
</LocaleProvider>)
