import { z } from 'zod'
import { AgentKind } from './session'

const LocalizedAgentText = z.object({ zh: z.string(), en: z.string() })

export const AgentDescriptor = z.object({
  kind: AgentKind,
  label: z.string().min(1),
  icon: z.array(z.string()),
  homepage: z.string(),
  install: z.object({
    hint: LocalizedAgentText,
    command: z.string().optional(),
  }),
  usageHint: z.object({ summary: LocalizedAgentText, setup: LocalizedAgentText }).optional(),
  envPassthrough: z.array(z.string()),
  forbiddenPaths: z.array(z.string()),
  capabilities: z.object({
    resume: z.boolean(),
    interrupt: z.boolean(),
    models: z.boolean(),
    effort: z.boolean(),
    approvals: z.boolean(),
    // The adapter can compact a conversation on request; absent means it cannot
    compact: z.boolean().optional(),
  }),
})
export type AgentDescriptor = z.infer<typeof AgentDescriptor>
export const AgentView = AgentDescriptor.extend({ available: z.boolean(), reason: z.string().optional() })
export type AgentView = z.infer<typeof AgentView>

export const agents = {
  list: { params: z.object({}), result: z.object({ agents: z.array(AgentView) }) },
} as const
