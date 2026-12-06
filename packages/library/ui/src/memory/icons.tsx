// Inline icons for the Memory tab; stroke icons inherit currentColor and are hidden from assistive tech.
const common = { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true } as const

export function LockIcon({ open = false }: { open?: boolean }) {
  return <svg {...common}><rect x="3.5" y="7" width="9" height="6.5" rx="1.5" /><path d={open ? 'M5.5 7V5a2.5 2.5 0 0 1 4.8-1' : 'M5.5 7V5a2.5 2.5 0 0 1 5 0v2'} /></svg>
}

export function PinIcon() {
  return <svg {...common}><path d="M6 2.5h4M7 2.5v3.8L4.8 8.8h6.4L9 6.3V2.5M8 8.8v4.7" /></svg>
}

export function MoreIcon() {
  return <svg {...common} fill="currentColor" stroke="none"><circle cx="3.5" cy="8" r="1.2" /><circle cx="8" cy="8" r="1.2" /><circle cx="12.5" cy="8" r="1.2" /></svg>
}

export function WarnIcon() {
  return <svg {...common}><path d="M8 2.5 14 13H2Z" /><path d="M8 6.5v3M8 11.3v.1" /></svg>
}

export function NoIcon() {
  return <svg {...common}><circle cx="8" cy="8" r="5.5" /><path d="m4.2 11.8 7.6-7.6" /></svg>
}

export function LinkIcon() {
  return <svg {...common}><path d="M6.8 9.2a2.6 2.6 0 0 0 3.7 0l2-2a2.6 2.6 0 0 0-3.7-3.7l-.6.6M9.2 6.8a2.6 2.6 0 0 0-3.7 0l-2 2a2.6 2.6 0 0 0 3.7 3.7l.6-.6" /></svg>
}

export function AgentIcon() {
  return <svg {...common}><rect x="3" y="4.5" width="10" height="8.5" rx="2" /><path d="M8 1.8v2.7M6.2 8v1.2M9.8 8v1.2" /></svg>
}

export function GearIcon() {
  return <svg {...common}><circle cx="8" cy="8" r="2.2" /><path d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M3.6 12.4l1.1-1.1M11.3 4.7l1.1-1.1" /></svg>
}

export function ChevronIcon() {
  return <svg {...common}><path d="m4 6 4 4 4-4" /></svg>
}
