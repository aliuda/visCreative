import { Panel } from '@xyflow/react'
import { type ComponentProps, useEffect, useRef, useState } from 'react'
import { useMessages } from '@vis/ui-kit'
import { Icon } from './Icon'
import { messages } from './messages'
import { toolbarFocusIndex } from './toolbar'

export type CanvasTool = {
  id: string
  label: string
  title?: string
  icon: ComponentProps<typeof Icon>['kind']
  disabled?: boolean
  /** Stays in the bar when the canvas is too narrow for every tool. */
  primary?: boolean
  pressed?: boolean
  expanded?: boolean
  /** Draws the divider before this tool in the full bar. */
  divided?: boolean
  run(): void
}

/** Container queries in canvas.css pick the layout; the menu holds whatever the bar and the zoom controls leave out. */
export function CanvasToolbar({ tools, navigation }: { tools: readonly CanvasTool[]; navigation: readonly CanvasTool[] }) {
  const m = useMessages(messages)
  const [open, setOpen] = useState(false)
  const more = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!open) return
    more.current?.querySelector<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)')?.focus()
    const close = (event: PointerEvent) => { if (!(event.target instanceof Node) || !more.current?.contains(event.target)) setOpen(false) }
    // The canvas stops pointer events for panning, so listen before it sees them.
    window.addEventListener('pointerdown', close, true)
    return () => window.removeEventListener('pointerdown', close, true)
  }, [open])
  const item = (tool: CanvasTool, className?: string) => <button key={tool.id} type="button" className={className}
    role={tool.pressed === undefined ? 'menuitem' : 'menuitemcheckbox'} aria-checked={tool.pressed} disabled={tool.disabled}
    onClick={() => { setOpen(false); trigger.current?.focus(); tool.run() }}><Icon kind={tool.icon} size={16} /><span>{tool.label}</span></button>
  return <Panel position="bottom-center" className="vis-canvas-toolbar" data-canvas-obstacle="bottom">
    {tools.map(tool => [
      tool.divided ? <span key={`${tool.id}-divider`} className="vis-toolbar-divider" /> : null,
      <button key={tool.id} className={[tool.primary ? '' : 'is-secondary', tool.id === 'working' ? 'vis-working-toggle' : ''].filter(Boolean).join(' ') || undefined}
        aria-label={tool.label} title={tool.title ?? tool.label} disabled={tool.disabled} aria-pressed={tool.pressed} aria-expanded={tool.expanded} onClick={tool.run}><Icon kind={tool.icon} /></button>,
    ])}
    <div ref={more} className="vis-toolbar-more" onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false) }}
      onKeyDown={event => {
        if (!open) return
        event.stopPropagation()
        if (event.key === 'Escape') { event.preventDefault(); setOpen(false); trigger.current?.focus(); return }
        // Items hidden by the current layout have no box and cannot take focus.
        const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)')].filter(button => button.offsetParent)
        const next = toolbarFocusIndex(event.key, items.indexOf(event.target as HTMLButtonElement), items.length)
        if (next !== undefined) { event.preventDefault(); items[next]?.focus() }
      }}>
      <button ref={trigger} type="button" aria-label={m.moreTools} title={m.moreTools} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.5" /><circle cx="12" cy="12" r="1.5" /><circle cx="19" cy="12" r="1.5" /></svg>
      </button>
      {open ? <div className="vis-toolbar-menu nowheel" role="menu" aria-label={m.moreTools}>
        {tools.filter(tool => !tool.primary).map(tool => item(tool))}
        {navigation.map(tool => item(tool, 'vis-toolbar-menu-navigation'))}
      </div> : null}
    </div>
  </Panel>
}
