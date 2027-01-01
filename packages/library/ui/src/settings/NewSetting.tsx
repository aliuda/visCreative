import { useState } from 'react'
import type { EntityView } from '@vis/protocol'
import { useMessages } from '@vis/ui-kit'
import type { SettingsLibraryHost } from './host'
import { SettingEditor } from './SettingEditor'
import { settingsMessages } from './messages'

/** The settings tab's button beside the search, with the editor it opens. A taken name can lead on to the setting that has it. */
export function NewSetting({ host, onOpen }: { host: SettingsLibraryHost; onOpen(): void }) {
  const m = useMessages(settingsMessages)
  const [editing, setEditing] = useState<EntityView | 'new' | null>(null)
  return <>
    <button type="button" onClick={() => { onOpen(); setEditing('new') }}>{m.create}</button>
    {editing ? <SettingEditor key={editing === 'new' ? 'new' : editing.id} host={host} {...(editing === 'new' ? {} : { entity: editing })}
      onClose={() => setEditing(null)} onSaved={() => {}}
      onOpenExisting={async id => setEditing(await host.call('entity.get', { entityId: id }))} /> : null}
  </>
}
