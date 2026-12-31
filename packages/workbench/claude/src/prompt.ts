import { agentInstructions, turnPrompt, type DispatchInput } from '@vis/workbench-core'

// The shared text and the guides use bare tool and method names; only Claude needs to be told how they map to its own
const TOOLS = 'The vis tools named here and in the guides are registered with an `mcp__vis__` prefix, e.g. `mcp__vis__canvas_get`. A dotted name such as work.agentOptions is a vis method; pass it to `mcp__vis__vis_call` as `method` when you see no tool for it.'

/** Appended to the Claude Code preset system prompt: the shared agent instructions, then only what differs in this runtime */
export function systemAppend(work?: DispatchInput['workContext'], expanded = false, isolated = false, handedOver = false): string {
  const shared = agentInstructions({
    environment: { access: handedOver ? 'full' : expanded ? 'expanded' : 'readOnly', isolation: isolated ? 'sandbox' : 'none' }, work,
  })
  // A hand-over answers approvals itself, so neither limit applies to it
  const native = handedOver ? ''
    : !expanded ? ' Only Read, Glob, Grep and the vis tools are available.'
    : isolated ? ''
    : " Every Bash command, and every read outside the workspace or project, waits for the author's approval here; prefer Read, Glob and Grep inside them."
  return `${shared}\n\n${TOOLS}${native} ${handedOver ? '' : 'Ask questions in your reply; '}AskUserQuestion is unavailable.`
}

export const buildPrompt = (input: DispatchInput): string => turnPrompt(input)
