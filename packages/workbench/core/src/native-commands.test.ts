import { describe, expect, it } from 'vitest'
import { acpCommandsFromUpdate, filterAgentCommands, formatNativeCommand, parseNativeCommand } from './native-commands'

describe('native commands', () => {
  it('filters blocked and terminal-only commands while preserving valid harness commands', () => {
    const filtered = filterAgentCommands([
      { name: 'compact', description: 'Compact context', argumentHint: '<optional instructions>' },
      { name: '/model', description: 'Switch model' },
      { name: 'permissions', description: 'Change permissions' },
      { name: 'clear', description: 'Clear history' },
      { name: 'review', description: 'Review changes', argumentHint: '[instructions]' },
      { name: 'cost', description: 'Show token cost' },
      { name: 'statusline', description: 'Terminal status' },
      { name: 'my-terminal-only', description: 'TUI only' },
      { name: 'bad name', description: 'Invalid whitespace' },
      { name: 'REVIEW', description: 'Duplicate case' },
    ], { terminalOnly: ['my-terminal-only'], compactSupported: true })

    expect(filtered).toEqual([
      { name: 'compact', description: 'Compact context', execution: 'compact' },
      { name: 'review', description: 'Review changes', argumentHint: '[instructions]', execution: 'prompt' },
      { name: 'cost', description: 'Show token cost', execution: 'prompt' },
    ])
  })

  it('keeps ACP-advertised compact as a prompt command when structured compact is unsupported', () => {
    const filtered = filterAgentCommands([
      { name: 'compact', description: 'Compact context' },
      { name: 'plan', description: 'Create plan' },
    ], { compactSupported: false })

    expect(filtered).toEqual([
      { name: 'compact', description: 'Compact context', execution: 'prompt' },
      { name: 'plan', description: 'Create plan', execution: 'prompt' },
    ])
  })

  it('parses only allowed prompt-executed commands and ignores blocked or non-command text', () => {
    const commands = filterAgentCommands([
      { name: 'review', description: 'Review changes', argumentHint: '[instructions]' },
      { name: 'cost', description: 'Show cost' },
    ], { compactSupported: true })

    expect(parseNativeCommand('/review focus on security', commands)).toEqual({
      command: { name: 'review', description: 'Review changes', argumentHint: '[instructions]', execution: 'prompt' },
      args: 'focus on security',
    })
    expect(parseNativeCommand('/COST', commands)).toEqual({
      command: { name: 'cost', description: 'Show cost', execution: 'prompt' },
      args: '',
    })
    expect(parseNativeCommand('/compact', commands)).toBeNull()
    expect(parseNativeCommand('/model gpt-5', commands)).toBeNull()
    expect(parseNativeCommand('/path/to/file.png', commands)).toBeNull()
    expect(parseNativeCommand('hello /review', commands)).toBeNull()
  })

  it('formats native commands cleanly with or without arguments', () => {
    expect(formatNativeCommand({ name: 'review', args: '' })).toBe('/review')
    expect(formatNativeCommand({ name: 'review', args: 'check diffs' })).toBe('/review check diffs')
  })

  it('extracts commands from ACP available_commands_update notifications', () => {
    expect(acpCommandsFromUpdate({ sessionUpdate: 'agent_message_chunk' })).toBeNull()
    expect(acpCommandsFromUpdate({
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: 'review', description: 'Review code', input: { hint: '[scope]' } },
        { name: 'compact', description: 'Compact memory' },
      ],
    })).toEqual([
      { name: 'review', description: 'Review code', argumentHint: '[scope]' },
      { name: 'compact', description: 'Compact memory' },
    ])
  })
})
