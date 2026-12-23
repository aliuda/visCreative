import { useMessages } from '@vis/ui-kit'
import { editMessages } from './edit-messages'
import type { EditCommand, TrimTool } from './model/shortcuts'

const TOOLS = [
  { tool: 'select', key: 'V', icon: 'm4 2 8 7-4 .5L6 13Z' },
  { tool: 'roll', key: 'N', icon: 'M8 2v12M5 5 2 8l3 3m6-6 3 3-3 3' },
  { tool: 'slip', key: 'Y', icon: 'M3 3v10M13 3v10M7 6 5 8l2 2m2-4 2 2-2 2' },
  { tool: 'slide', key: 'U', icon: 'M5 4h6v8H5zM3 6 1 8l2 2m10-4 2 2-2 2' },
] as const satisfies readonly { tool: TrimTool; key: string; icon: string }[]

const COMMANDS = [
  { command: 'insert', key: 'W', icon: 'M8 2v7M5 6l3 3 3-3M2 13h4m4 0h4' },
  { command: 'overwrite', key: 'D', icon: 'M8 2v6M5 5l3 3 3-3M2 11h12v3H2z' },
  { command: 'lift', key: ';', icon: 'M8 9V2M5 5l3-3 3 3M2 13h3m6 0h3' },
  { command: 'extract', key: "'", icon: 'M8 8V2M5 5l3-3 3 3M2 13h4m4 0h4M4 11l2 2-2 2m8-4-2 2 2 2' },
] as const satisfies readonly { command: EditCommand; key: string; icon: string }[]

const Icon = ({ path }: { path: string }) => <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d={path} /></svg>

/** RFC 0058 2.1: trim tools and three-point commands in the timeline toolbar */
export function EditTools({ tool, disabled, onTool, onCommand }: { tool: TrimTool; disabled: boolean; onTool(tool: TrimTool): void; onCommand(command: EditCommand): void }) {
  const m = useMessages(editMessages)
  return <>
    <div className="vis-tl-edit-tools" role="group" aria-label={m.tools}>
      {TOOLS.map(item => <button key={item.tool} aria-label={m[item.tool]} title={m[`${item.tool}Title`]} aria-keyshortcuts={item.key} aria-pressed={tool === item.tool} disabled={disabled} onClick={() => onTool(item.tool)}><Icon path={item.icon} /></button>)}
    </div>
    <div className="vis-tl-edit-tools" role="group" aria-label={m.commands}>
      {COMMANDS.map(item => <button key={item.command} aria-label={m[item.command]} title={m[`${item.command}Title`]} aria-keyshortcuts={item.key} disabled={disabled} onClick={() => onCommand(item.command)}><Icon path={item.icon} /></button>)}
    </div>
  </>
}

/** Session aid like solo and lock, so it stays available during a save conflict; aria-pressed carries the state */
export function TargetButton({ audio, pressed, onToggle }: { audio: boolean; pressed: boolean; onToggle(): void }) {
  const m = useMessages(editMessages)
  return <button className="vis-tl-track-mute vis-tl-track-target" aria-label={m.target} title={audio ? m.soundTargetTitle : m.pictureTargetTitle} aria-pressed={pressed} onClick={onToggle}>
    <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><circle cx="8" cy="8" r="5.5" /><circle cx="8" cy="8" r="2" fill={pressed ? 'currentColor' : 'none'} /></svg>
  </button>
}
