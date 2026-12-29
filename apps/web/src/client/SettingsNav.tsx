import { useMessages } from '@vis/ui-kit'
import { type ComponentType, useEffect, useRef } from 'react'
import { mySkillsMessages, proxyMessages, settingsMessages, telemetryMessages, workingHabitsMessages } from './messages'
import { GeneralIcon, HabitsIcon, HostingIcon, LimitsIcon, NetworkIcon, ServicesIcon, SkillsIcon, TrashIcon, UsageIcon } from './settings-icons'

export type SettingsSection = 'general' | 'mySkills' | 'workingHabits' | 'telemetry' | 'providers' | 'defaults' | 'hosting' | 'network' | 'recentlyDeleted'

export function SettingsNav({ section, telemetry, disabled, inert, onSelect }: { section: SettingsSection; telemetry: boolean; disabled: boolean; inert: boolean; onSelect(section: SettingsSection): void }) {
  const m = useMessages(settingsMessages)
  const skills = useMessages(mySkillsMessages)
  const habits = useMessages(workingHabitsMessages)
  const usage = useMessages(telemetryMessages)
  const network = useMessages(proxyMessages)
  const nav = useRef<HTMLElement>(null)
  // The narrow layout is one scrolling row, where a deep link could open a page whose entry is out of view,
  // and where a window made narrow keeps the row at its start.
  useEffect(() => {
    const element = nav.current
    if (!element) return
    const reveal = () => element.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest', inline: 'center' })
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(element)
    return () => observer.disconnect()
  }, [section])
  const groups: { title: string; items: [SettingsSection, string, ComponentType][] }[] = [
    { title: m.settingsGroupGeneral, items: [['general', m.settingsGeneral, GeneralIcon], ['mySkills', skills.title, SkillsIcon], ['workingHabits', habits.title, HabitsIcon], ...(telemetry ? [['telemetry', usage.title, UsageIcon] as [SettingsSection, string, ComponentType]] : [])] },
    { title: m.settingsGroupGeneration, items: [['providers', m.settingsProviders, ServicesIcon], ['defaults', m.settingsDefaultsLimits, LimitsIcon], ['hosting', m.hostingTitle, HostingIcon], ['network', network.navTitle, NetworkIcon]] },
    { title: m.settingsData, items: [['recentlyDeleted', m.recentlyDeleted, TrashIcon]] },
  ]
  return <nav ref={nav} className="provider-settings-list" aria-label={m.settingsSections} inert={inert}>
    {groups.map(group => <div className="settings-nav-group" key={group.title}>
      <h2>{group.title}</h2>
      {group.items.map(([id, label, Icon]) => <button type="button" key={id} aria-current={section === id ? 'page' : undefined} className={section === id ? 'is-active' : ''} disabled={disabled} onClick={() => onSelect(id)}><Icon />{label}</button>)}
    </div>)}
  </nav>
}
