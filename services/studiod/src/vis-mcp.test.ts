import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { agyMcpMode } from '@vis/agent-agy'
import { claudeMcpMode } from '@vis/agent-claude'
import { codexMcpMode } from '@vis/agent-codex'
import { deepseekMcpMode } from '@vis/agent-deepseek'
import { DEFAULT_AGENT_MCP_MODE, MCP_MODE_ERROR } from '@vis/protocol'
import { visMcpCommand } from './vis-mcp'

describe('visMcpCommand', () => {
  it('uses each adapter default and falls back to c2 for unprobed Agents', () => {
    expect(DEFAULT_AGENT_MCP_MODE).toBe('c2')
    expect(visMcpCommand('/cli', { defaultMode: codexMcpMode, execPath: '/node' })).toEqual({
      command: '/node', args: [join('/cli', 'vis.mjs'), 'mcp', '--mode=wide'],
    })
    expect(visMcpCommand('/cli', { defaultMode: claudeMcpMode, execPath: '/node' }).args).toEqual([join('/cli', 'vis.mjs'), 'mcp', '--mode=wide'])
    expect(visMcpCommand('/cli', { defaultMode: deepseekMcpMode, execPath: '/node' }).args).toEqual([join('/cli', 'vis.mjs'), 'mcp', '--mode=c2'])
    expect(visMcpCommand('/cli', { defaultMode: agyMcpMode, execPath: '/node' }).args).toEqual([join('/cli', 'vis.mjs'), 'mcp', '--mode=c2'])
    expect(visMcpCommand('/cli', { execPath: '/node' }).args).toEqual([join('/cli', 'vis.mjs'), 'mcp', '--mode=c2'])
  })

  it('lets VIS_MCP_MODE override every adapter default and rejects unknown values', () => {
    expect(visMcpCommand('/cli', { defaultMode: 'wide', envMode: 'flat', execPath: '/node' }).args).toEqual([join('/cli', 'vis.mjs'), 'mcp', '--mode=flat'])
    expect(visMcpCommand('/cli', { defaultMode: 'c2', envMode: 'c1', execPath: '/node' }).args).toEqual([join('/cli', 'vis.mjs'), 'mcp', '--mode=progressive'])
    expect(visMcpCommand('/cli', { defaultMode: 'wide', envMode: '', execPath: '/node' }).args).toEqual([join('/cli', 'vis.mjs'), 'mcp', '--mode=wide'])
    expect(() => visMcpCommand('/cli', { defaultMode: 'wide', envMode: 'bogus', execPath: '/node' })).toThrow(MCP_MODE_ERROR)
  })
})
