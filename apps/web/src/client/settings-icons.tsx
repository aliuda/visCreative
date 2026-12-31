import type { ReactNode } from 'react'

const icon = (content: ReactNode) => function SettingsIcon() {
  return <svg className="settings-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{content}</svg>
}

export const GeneralIcon = icon(<><path d="M4 7h10M18 7h2M4 17h2M10 17h10" /><circle cx="16" cy="7" r="2" /><circle cx="8" cy="17" r="2" /></>)
export const SkillsIcon = icon(<><path d="M6 4h9l3 3v13H6z" /><path d="M9 11h6M9 15h4" /></>)
export const HabitsIcon = icon(<><path d="M4 6h16v11H9l-5 3z" /><path d="M8 11h8" /></>)
export const PluginsIcon = icon(<path d="M8 3v5m8-5v5M5 8h14v3a7 7 0 0 1-14 0zM12 18v3" />)
export const UsageIcon = icon(<path d="M5 20v-7M12 20V5M19 20v-10" />)
export const ServicesIcon = icon(<><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z" /><path d="M4 7.5l8 4.5 8-4.5M12 12v9" /></>)
export const LimitsIcon = icon(<><path d="M5 18a8 8 0 1 1 14 0" /><path d="M12 14l3.5-4" /></>)
export const HostingIcon = icon(<path d="M7 18a4 4 0 0 1-.5-8A5.5 5.5 0 0 1 17 9a4.5 4.5 0 0 1 0 9z" />)
export const NetworkIcon = icon(<><circle cx="12" cy="12" r="8" /><path d="M4 12h16M12 4c2.5 2.2 3.5 5 3.5 8s-1 5.8-3.5 8c-2.5-2.2-3.5-5-3.5-8s1-5.8 3.5-8z" /></>)
export const TrashIcon = icon(<path d="M5 7h14M9 7V4h6v3M7 7l1 13h8l1-13M10 11v5M14 11v5" />)
export const BackIcon = icon(<path d="M15 6l-6 6 6 6" />)
export const ReadyIcon = icon(<path d="M5 12.5l4.5 4.5L19 7.5" />)
export const KeyIcon = icon(<><circle cx="8" cy="15" r="4" /><path d="M11 12l8-8M16 7l3 3" /></>)
export const BlockedIcon = icon(<><circle cx="12" cy="12" r="8" /><path d="M6.5 6.5l11 11" /></>)
export const RefreshIcon = icon(<><path d="M19 12a7 7 0 1 1-2-5" /><path d="M19 4v4h-4" /></>)
export const NoticeIcon = icon(<><circle cx="12" cy="12" r="8" /><path d="M12 11v5M12 8v.01" /></>)
