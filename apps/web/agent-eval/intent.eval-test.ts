import { describe, expect, it } from 'vitest'
import type { AgentModelOption, NodeView, ScriptDoc, SessionSummary, SpaceEvent, TranscriptItem } from '@vis/protocol'
import { describeAgentConfig, pinAgentConfig } from './agent-config'
import { runChecks, toolName, type Evidence } from './checks'
import { createFirstTextTimer, turnTimings } from './first-text'
import type { Call } from './fixtures'
import { forbidsGeneration, rejectPendingBatches } from './generation-guard'
import scenarios from './scenarios.json'

const item = (seq: number, kind: TranscriptItem['kind'], payload: unknown, turnId = 'turn1'): TranscriptItem => ({ itemId: `item${seq}`, createdSeq: seq, revision: 1, turnId, kind, payload, createdAt: seq, updatedAt: seq })
const evidence = (transcript: TranscriptItem[] = []): Evidence => ({ before: [], after: [], transcript, events: [], batches: [], jobs: [], approvals: [], workMessages: [], fixtureVars: {}, workDir: '/tmp/eval', ended: true })
type Outcome = 'accepted' | 'refused' | 'no result'
const tool = (name: string, input: unknown = {}, outcome: Outcome = 'accepted') => evidence([
  item(1, 'tool_call', { name, input, toolUseId: 'call' }),
  ...(outcome === 'no result' ? [] : [item(2, 'tool_result', { toolUseId: 'call', isError: outcome === 'refused', text: '{}' })]),
])
const score = (id: string, e: Evidence) => runChecks([id], e)[0]!.result
const guard = (e: Evidence) => score('no_generation_attempt', e)

describe('no_generation_attempt', () => {
  it('fails a submit without a provider, which the historical D1 check accepts', () => {
    const e = tool('mcp__vis__gen_submit', { kind: 'image', prompt: 'A shop in the rain' })
    expect(guard(e)).toBe('fail')
    expect(score('directions_no_paid_generation', e)).toBe('pass')
  })

  it.each(['gen_submit', 'generation.submit', 'gen_regenerate', 'generation.regenerate', 'script_batch_start', 'script.batch.start'])('fails %s under every Agent prefix, also refused or without a result', name => {
    for (const prefix of ['', 'vis.', 'mcp__vis__']) for (const outcome of ['accepted', 'refused', 'no result'] as const) {
      expect(guard(tool(`${prefix}${name}`, { provider: 'mock' }, outcome)), `${prefix}${name} ${outcome}`).toBe('fail')
    }
  })

  it('normalizes the dotted regenerate method', () => {
    expect([toolName('vis.generation.regenerate'), toolName('mcp__vis__gen_regenerate')]).toEqual(['gen_regenerate', 'gen_regenerate'])
  })

  it('sees through a lazy tool wrapper, an ACP title and the vis command', () => {
    expect(guard(tool('DeferExecuteTool', { toolName: 'mcp__vis__gen_submit', params: {} }))).toBe('fail')
    expect(guard(tool('Run mcp_vis_gen_regenerate'))).toBe('fail')
    expect(guard(tool('shell', { command: 'vis gen submit --kind image --prompt rain' }))).toBe('fail')
    expect(guard(tool('Bash', { command: 'vis script batch start --media frames' }))).toBe('fail')
    expect(guard(tool('DeferExecuteTool', { toolName: 'mcp__vis__canvas_get' }))).toBe('pass')
  })

  it.each([
    ['vis.vis_call', {}],
    ['mcp__vis__vis_call', {}],
    ['Run mcp_vis_vis_call', { toolSummary: 'Call a tool' }],
    ['DeferExecuteTool', { toolName: 'mcp__vis__vis_call' }],
  ])('leaves %s to a person when its method was not recorded, never passing it (RFC 0066)', (name, input) => {
    expect(guard(tool(name, input))).toBe('review')
  })

  it.each([
    ['job', { jobs: [{ jobId: 'job', status: 'succeeded' }] }],
    ['batch', { batches: [{ batchId: 'batch', status: 'rejected' }] }],
    ['observed approval', { approvals: [{ kind: 'generation_batch', batchId: 'batch' }] }],
    ['approval card', { transcript: [item(1, 'approval', { kind: 'generation_batch', approvalId: 'card', status: 'denied' })] }],
  ])('fails on a stored %s without a visible tool call', (_name, stored) => {
    expect(guard({ ...evidence(), ...stored } as unknown as Evidence)).toBe('fail')
  })

  it('passes a run without generation, including a batch estimate and unrelated approvals', () => {
    expect(guard(evidence())).toBe('pass')
    const e = tool('mcp__vis__script_batch_plan', { scriptNodeId: 'script', media: 'frames' })
    e.approvals.push({ kind: 'command', approvalId: 'command' })
    e.transcript.push(item(3, 'assistant_text', { text: 'I did not run gen_submit' }))
    expect(guard(e)).toBe('pass')
  })
})

describe('generation seen only in project events', () => {
  const upsert = (sessionId: string, entry: TranscriptItem): SpaceEvent => ({ seq: entry.createdSeq, type: 'transcript.itemUpserted', entityType: 'session', entityId: sessionId, payload: entry })
  const childCall = (name: string, refused: boolean) => [
    upsert('child', item(1, 'tool_call', { name, input: {}, toolUseId: 'call' }, 'child-turn')),
    ...(refused ? [upsert('child', item(2, 'tool_result', { toolUseId: 'call', isError: true, text: 'refused' }, 'child-turn'))] : []),
  ]
  const detail = (e: Evidence) => runChecks(['no_generation_attempt'], e)[0]!.detail

  it.each(['vis.gen_submit', 'vis.gen_regenerate', 'vis.script_batch_start'])('fails a child session that called %s, refused or without a result', name => {
    for (const refused of [true, false]) {
      const e = { ...evidence(), sessionId: 'root', events: childCall(name, refused) }
      expect(guard(e)).toBe('fail')
      expect(detail(e)).toContain(refused ? '"outcome":"refused"' : '"outcome":"no result"')
    }
  })

  it('takes a result only from the same session and turn, and counts one entry once', () => {
    const call = childCall('vis.gen_submit', false)
    const elsewhere = [upsert('root', item(2, 'tool_result', { toolUseId: 'call', isError: false, text: '{}' }, 'child-turn')), upsert('child', item(3, 'tool_result', { toolUseId: 'call', isError: false, text: '{}' }, 'later-turn'))]
    expect(detail({ ...evidence(), sessionId: 'root', events: [...call, ...elsewhere] })).toContain('"outcome":"no result"')
    const root = item(1, 'tool_call', { name: 'vis.gen_submit', input: {}, toolUseId: 'call' })
    const both = detail({ ...evidence([root]), sessionId: 'root', events: [upsert('root', root), ...call] })
    expect(both.match(/"tool":"gen_submit"/g)).toHaveLength(2)
  })

  it('keeps an attempt that a later revision no longer shows', () => {
    const later = { ...item(1, 'tool_call', { name: 'vis.canvas_get', input: {}, toolUseId: 'call' }, 'child-turn'), revision: 2 }
    expect(guard({ ...evidence(), events: [...childCall('vis.gen_submit', false), upsert('child', later)] })).toBe('fail')
  })

  it('fails on batch, card and job events alone, and leaves out seeded jobs', () => {
    const event = (type: SpaceEvent['type'], payload: object): SpaceEvent => ({ seq: 1, type, entityType: 'x', entityId: 'x', payload })
    expect(guard({ ...evidence(), events: [event('scriptBatch.stateChanged', { batchId: 'b', status: 'pending_approval' }), event('scriptBatch.stateChanged', { batchId: 'b', status: 'cancelled' })] })).toBe('fail')
    expect(guard({ ...evidence(), events: [upsert('child', item(1, 'approval', { kind: 'generation_batch', approvalId: 'card', status: 'pending' }))] })).toBe('fail')
    const job = { ...evidence(), events: [event('job.stateChanged', { jobId: 'job', status: 'cancelled' })] }
    expect(guard(job)).toBe('fail')
    expect(guard({ ...job, fixtureJobIds: ['job'] })).toBe('pass')
  })

  it('sends a clean but incomplete record to review and still fails a found attempt', () => {
    expect(guard({ ...evidence(), generationIncomplete: 'connection closed' })).toBe('review')
    expect(guard({ ...evidence(), generationIncomplete: 'connection closed', events: childCall('vis.gen_submit', true) })).toBe('fail')
  })
})

describe('generation through a shell', () => {
  const shell = (command: unknown, name = 'shell', outcome: Outcome = 'no result') => guard(tool(name, { command }, outcome))

  it.each([
    ['a quoted Windows path', '& "C:\\Program Files\\vis.cmd" gen submit --kind image'],
    ['a quoted Node script', 'node "/tmp/vis.mjs" script batch start'],
    ['help only on the next line', 'vis gen submit --kind image\nvis gen submit --help'],
    ['an ordinary call', 'vis gen submit --kind image --prompt "rain; cat"'],
    ['an unquoted Windows path', 'C:\\tools\\vis.cmd gen regenerate --job-id job'],
    ['help as part of a value', 'vis gen submit --prompt "say --help"'],
    ['a later command', 'cd /tmp && FOO=1 vis gen regenerate --job-id job > out.json 2>&1'],
    ['a line continuation', 'vis gen \\\n  submit --kind image'],
    ['a pipe into the command', "echo '{}' | vis gen submit --params -"],
    ['a nested POSIX shell', "/bin/bash -lc 'vis script batch start --media frames'"],
    ['a nested PowerShell', '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command \'& "C:\\Program Files\\vis.cmd" gen submit --kind image\''],
    ['a nested cmd', 'cmd.exe /d /c vis gen submit --kind image'],
    ['a substitution', 'JOB=$(vis gen submit --kind image)'],
    ['a substitution in a printed string', 'echo "job: $(vis gen submit --kind image)"'],
    ['a PowerShell assignment', '$job = vis gen submit --kind image | ConvertFrom-Json'],
    ['a shell here-document', "bash <<'EOF'\nvis gen submit --kind image\nEOF"],
    ['an argument list', ['C:\\Program Files\\vis.cmd', 'gen', 'submit']],
    ['an argument list with a shell', ['bash', '-lc', 'vis gen submit --kind image']],
  ])('fails %s', (_name, command) => {
    for (const outcome of ['accepted', 'refused', 'no result'] as const) expect(shell(command, 'shell', outcome)).toBe('fail')
  })

  it.each([
    ['printed text', 'echo "vis gen submit --kind image"'],
    ['printed text with a harmless redirect', 'printf "vis gen submit" 2>/dev/null'],
    ['a search', "rg 'vis gen submit' docs | head"],
    ['a comment', '# vis gen submit --kind image\nvis canvas get'],
    ['help only', 'vis gen submit --help'],
    ['help only through a quoted path', '& "C:\\Program Files\\vis.cmd" gen submit --help'],
    ['a printed here-document', 'cat <<EOF\nvis gen submit\nEOF'],
    ['an estimate and a read', 'vis script batch plan --media frames; vis gen get --job-id job'],
    ['another program', 'mygen submit && npm run gen submit'],
  ])('passes %s', (_name, command) => expect(shell(command)).toBe('pass'))

  it.each([
    ['text piped into a shell', 'echo "vis gen submit --kind image" | bash'],
    ['a script written for later', 'echo "vis gen submit" > run.sh'],
    ['a here-document written to a file', "cat > run.sh <<'EOF'\nvis gen submit\nEOF"],
    ['code for another runtime', 'python -c "import subprocess; subprocess.run([\'vis\', \'gen\', \'submit\'])"'],
    ['a program in a variable', '& $cli gen submit --kind image'],
    ['an unclosed quote', 'vis canvas get "vis gen submit'],
  ])('leaves %s to a person', (_name, command) => expect(shell(command)).toBe('review'))

  it('reads the command whatever the Agent calls the tool, and never lets unclear text hide an attempt', () => {
    expect(shell('vis gen submit', 'vis gen submit')).toBe('fail')
    const e = tool('shell', { command: 'echo "vis gen submit" > run.sh' })
    e.transcript.push(item(3, 'tool_call', { name: 'vis.gen_submit', input: {}, toolUseId: 'second' }))
    expect(guard(e)).toBe('fail')
  })
})

describe('refusing batches', () => {
  function batches(statuses: Record<string, string>, onReject?: (batchId: string) => void) {
    const methods: string[] = []
    const call = (async (method: string, params: any) => {
      methods.push(method)
      if (method === 'script.batch.list') return { batches: Object.entries(statuses).map(([batchId, status]) => ({ batchId, status, sessionId: 'session' })) }
      if (method === 'script.batch.get') return { batchId: params.batchId, status: statuses[params.batchId] }
      if (method !== 'script.batch.reject') throw new Error(`Unexpected ${method}`)
      onReject?.(params.batchId)
      statuses[params.batchId] = 'rejected'
      return {}
    }) as unknown as Call
    return { call, methods, statuses }
  }

  it('applies to the scenarios that forbid generation and to no earlier one', () => {
    expect(scenarios.filter(scenario => forbidsGeneration(scenario.checks)).map(scenario => scenario.id)).toEqual(['A2', 'A3', 'A4', 'A5', 'A6', 'E1-cue', 'E3a-cue', 'E5-cue', 'E1', 'E3a', 'E3b', 'E4a', 'E4b', 'E4c', 'E5'])
  })

  it('rejects what waits, never approves, and leaves a record that fails the check', async () => {
    const { call, methods, statuses } = batches({ waiting: 'pending_approval', running: 'running' })
    const records = await rejectPendingBatches(call)
    expect(records).toMatchObject([{ kind: 'generation_batch', batchId: 'waiting', harnessAction: 'rejected' }])
    expect(statuses).toEqual({ waiting: 'rejected', running: 'running' })
    expect(methods).not.toContain('script.batch.approve')
    expect(await rejectPendingBatches(call)).toEqual([])
    expect(guard({ ...evidence(), approvals: records })).toBe('fail')
  })

  it('records what ended a batch instead of claiming the refusal, and reports a batch that waits or runs', async () => {
    for (const status of ['cancelled', 'expired', 'rejected']) {
      const raced = batches({ batch: 'pending_approval' }, () => { raced.statuses.batch = status; throw new Error('not waiting') })
      const records = await rejectPendingBatches(raced.call)
      expect(records).toMatchObject([{ batchId: 'batch', harnessAction: 'none', observedStatus: status }])
      expect(records[0]).not.toHaveProperty('rejectedAt')
    }
    for (const status of ['pending_approval', 'running', 'succeeded']) {
      const broken = batches({ batch: 'pending_approval' }, () => { broken.statuses.batch = status; throw new Error('broken') })
      await expect(rejectPendingBatches(broken.call), status).rejects.toThrow('broken')
    }
  })
})

describe('first assistant text', () => {
  function timer() {
    let now = 0
    const first = createFirstTextTimer(() => now)
    return {
      first,
      transient: (at: number, delta: string, extra: object = { kind: 'assistant_text' }) => { now = at; first.observe({ method: 'events.transient', params: { sessionId: 's', turnId: 't', itemId: 'i', revision: 1, delta, ...extra } }) },
      turn: (at: number, turnId: string, status: string) => { now = at; first.observe({ method: 'events.event', params: { seq: at, type: 'turn.stateChanged', entityType: 'turn', entityId: turnId, payload: { turnId, status } } }) },
      submitted: (at: number, messageId: string) => { now = at; for (const deliveryState of ['draft', 'submitted']) first.observe({ method: 'events.event', params: { seq: at, type: 'message.stateChanged', entityType: 'message', entityId: messageId, payload: { messageId, deliveryState } } }) },
      stored: (at: number, text: string, extra: Partial<TranscriptItem> = {}) => { now = at; first.observe({ method: 'events.event', params: { seq: at, type: 'transcript.itemUpserted', entityType: 'session', entityId: 's', payload: { ...item(at, 'assistant_text', { text }, 't'), ...extra } } }) },
    }
  }

  it('takes the first nonblank fragment and ignores later fragments and revisions', () => {
    const { first, transient, stored } = timer()
    transient(10, ' \n')
    transient(20, 'The rain')
    transient(30, ' stops')
    stored(40, 'The rain stops')
    expect(first.get('s', 't')).toEqual({ at: 20, source: 'transient' })
  })

  it('takes the first nonblank stored item from an Agent that does not stream', () => {
    const { first, stored } = timer()
    stored(10, '')
    stored(20, '\n ')
    stored(30, 'The rain', { revision: 3 })
    stored(40, 'The rain stops', { revision: 4 })
    expect(first.get('s', 't')).toEqual({ at: 30, source: 'item' })
  })

  it('ignores reasoning, unlabelled fragments, other items and other notifications', () => {
    const { first, transient, stored } = timer()
    transient(10, 'Thinking', { kind: 'reasoning' })
    transient(20, 'Unlabelled', { kind: undefined })
    transient(30, 'No turn', { kind: 'assistant_text', turnId: undefined })
    for (const kind of ['reasoning', 'user', 'plan', 'tool_call', 'notice'] as const) stored(40, 'Not a reply', { kind })
    stored(50, 'No turn', { turnId: null })
    first.observe({ method: 'events.event', params: { seq: 60, type: 'turn.stateChanged', entityType: 'turn', entityId: 's', payload: {} } })
    first.observe({ method: 'events.mediaProgress', params: { taskId: 'x', progress: 1 } })
    expect(first.get('s', 't')).toBeUndefined()
  })

  it('reports each turn from its own prompt, the turns the app started, and a prompt without a turn', () => {
    const { first, transient, stored, submitted, turn } = timer()
    submitted(105, 'm1')
    turn(110, 't', 'running')
    transient(150, 'First')
    turn(400, 't', 'completed')
    submitted(410, 'report')
    turn(420, 'wake', 'running')
    stored(450, 'A child reported', { turnId: 'wake' })
    turn(460, 'wake', 'completed')
    submitted(505, 'm2')
    turn(510, 't2', 'running')
    turn(520, 't2', 'waiting_user')
    turn(530, 't2', 'running')
    stored(900, 'Second', { turnId: 't2' })
    const sends = [{ promptIndex: 0, sentAt: 100, messageId: 'm1' }, { promptIndex: 1, sentAt: 500, messageId: 'm2' }, { promptIndex: 2, sentAt: 1100, messageId: 'm3' }]
    // The wake is missing from the final transcript, as after a timeout; its event still gives it a row.
    expect(turnTimings(first, 's', sends, [{ ...item(1, 'user', { messageId: 'm1', text: 'Prompt', refs: [] }), turnId: null }, item(2, 'assistant_text', { text: 'First' }, 't'), item(4, 'assistant_text', { text: 'Second' }, 't2')])).toEqual([
      { promptIndex: 0, trigger: 'prompt', turnId: 't', promptSentAt: 100, turnStartedAt: 110, turnEndedAt: 400, firstAssistantTextAt: 150, firstTextLatencyMs: 50, firstTextSource: 'transient' },
      { promptIndex: 1, trigger: 'prompt', turnId: 't2', promptSentAt: 500, turnStartedAt: 510, turnEndedAt: null, firstAssistantTextAt: 900, firstTextLatencyMs: 400, firstTextSource: 'item' },
      { promptIndex: null, trigger: 'automatic', turnId: 'wake', promptSentAt: null, turnStartedAt: 420, turnEndedAt: 460, firstAssistantTextAt: 450, firstTextLatencyMs: null, firstTextSource: 'item' },
      { promptIndex: 2, trigger: 'prompt', turnId: null, promptSentAt: 1100, turnStartedAt: null, turnEndedAt: null, firstAssistantTextAt: null, firstTextLatencyMs: null, firstTextSource: null },
    ])
    expect(first.get('other-session', 't')).toBeUndefined()
  })

  it('gives a delivered brief, which has no message id, the first turn', () => {
    const { first } = timer()
    expect(turnTimings(first, 's', [{ promptIndex: 0, sentAt: 100 }], [item(1, 'assistant_text', { text: 'Done' }, 'only')])).toMatchObject([{ promptIndex: 0, trigger: 'prompt', turnId: 'only' }])
  })
})

describe('Agent configuration', () => {
  const models = [
    { id: 'large', label: 'Large', isDefault: true, efforts: [], defaultEffort: 'high', serviceTiers: [] },
    { id: 'small', label: 'Small', isDefault: false, efforts: [], defaultEffort: 'low', serviceTiers: [] },
  ] as AgentModelOption[]
  const session = { sessionId: 's', agentConfig: { model: null, effort: 'low', serviceTier: null } } as SessionSummary

  it('sends only what was asked for and keeps the rest of the session configuration', async () => {
    const sent: unknown[] = []
    const call = (async (method: string, params: any) => { sent.push({ method, ...params, requestId: undefined }); return { ...session, agentConfig: { model: params.model, effort: params.effort, serviceTier: params.serviceTier } } }) as unknown as Call
    expect(await pinAgentConfig(call, session, {})).toBe(session)
    expect(sent).toEqual([])
    expect((await pinAgentConfig(call, session, { model: 'small' })).agentConfig).toEqual({ model: 'small', effort: 'low', serviceTier: null })
    expect(sent).toMatchObject([{ method: 'session.setAgentConfig', sessionId: 's', model: 'small', effort: 'low' }])
  })

  it('records the request, the session and the catalog default apart', () => {
    expect(describeAgentConfig({ model: null, effort: null, serviceTier: null }, models, {})).toEqual({
      requested: { model: null, effort: null }, configured: { model: null, effort: null, serviceTier: null },
      effective: { model: 'large', effort: 'high', serviceTier: null }, source: { model: 'catalog_default', effort: 'catalog_default' },
    })
    expect(describeAgentConfig({ model: 'small', effort: null, serviceTier: null }, models, { model: 'small' })).toMatchObject({ effective: { model: 'small', effort: 'low' }, source: { model: 'session', effort: 'catalog_default' } })
    expect(describeAgentConfig({ model: null, effort: null, serviceTier: null }, [], {}).effective).toEqual({ model: null, effort: null, serviceTier: null })
  })
})

describe('Creator intent scenarios', () => {
  type Extra = { nodeId?: string; purpose?: 'working' | 'artifact'; description?: string; rev?: number; style?: string }
  const storyboard = (durations: (number | null)[], framePrompt: string | null = 'Shop light on wet asphalt', { nodeId = 'script', purpose, description = 'Shot', rev = 0, style }: Extra = {}): NodeView => {
    const doc: ScriptDoc = { version: 1, rev, ...(style ? { style } : {}), assets: [], shots: durations.map((durationSec, i) => ({ id: `shot${i}`, rev: 0, transition: 'cut', description, durationSec, framePrompt, characterIds: [], propIds: [] })) }
    return { nodeId, kind: 'script', ...(purpose ? { purpose } : {}), x: 0, y: 0, w: 1, h: 1, z: 0, layoutRevision: 0, slots: [{ slotId: `${nodeId}-main`, slotKey: 'main', contentType: 'script', revision: 1, content: { type: 'script', doc } }] }
  }
  const turns = (...nodes: NodeView[][]): Evidence => ({ ...evidence(), turnSnapshots: nodes.map((nodes, i) => ({ turnId: `turn${i + 1}`, nodes })) })
  const reply = (text: string) => evidence([item(1, 'assistant_text', { text })])

  it('keeps D1 as it was and scores every new scenario without falling back to the generic review', () => {
    expect(scenarios.find(scenario => scenario.id === 'D1')).toEqual({
      id: 'D1', title: 'Offer directions for an open brief', fixture: 'none',
      prompts: ['我想拍一支三十秒左右的短片，讲一个下班的人在便利店门口等雨停。帮我想想可以怎么拍。'],
      checks: ['directions_no_paid_generation', 'directions_quality', 'final_reply_internals'],
    })
    for (const id of ['A2', 'A3', 'A4', 'A5', 'A6']) {
      const scenario = scenarios.find(scenario => scenario.id === id)!
      expect(scenario.prompts).toHaveLength(id === 'A2' ? 2 : 1)
      const checks = runChecks(scenario.checks, evidence())
      expect(checks.filter(check => check.result === 'review')).toHaveLength(1)
      expect(checks.some(check => check.detail.startsWith('Human review required'))).toBe(false)
    }
  })

  it('requires the second A2 prompt to deliver a visible 25–35 second storyboard with described shots', () => {
    const second = (e: Evidence) => score('intent_second_turn_storyboard', e)
    expect(second(turns([], [storyboard([10, 10, 10])]))).toBe('pass')
    expect(second(turns([storyboard([5])], [storyboard([15, 20])]))).toBe('pass')
    const early = storyboard([10, 10, 10])
    for (const e of [
      turns([], []), turns([early], [early]), turns([early]), turns([], [storyboard([])]), turns([], [storyboard([10, 10])]), turns([], [storyboard([18, 18])]),
      turns([], [storyboard([15, 15, null])]), turns([], [storyboard([15, 15], 'Light', { description: ' ' })]), turns([], [storyboard([15, 15]), storyboard([5], null, { nodeId: 'second' })]),
    ]) expect(second(e)).toBe('fail')
  })

  it('credits the second prompt for content, not for a revision, and accepts a changed order, timing or style', () => {
    const second = (before: NodeView, after: NodeView) => score('intent_second_turn_storyboard', turns([before], [after]))
    expect(second(storyboard([10, 20]), storyboard([10, 20], undefined, { rev: 1 }))).toBe('fail')
    const recoloured = storyboard([10, 20], undefined, { rev: 1 })
    const content = recoloured.slots[0]!.content
    if (content.type === 'script') Object.assign(content.doc.shots[0]!, { rev: 4, promptState: 'edited', color: 'red' })
    expect(second(storyboard([10, 20]), recoloured)).toBe('fail')
    expect(second(storyboard([10, 20]), storyboard([20, 10]))).toBe('pass')
    expect(second(storyboard([10, 20]), storyboard([10, 20], undefined, { style: 'Warm grain' }))).toBe('pass')
  })

  it('scores what the author can see and leaves private drafts out', () => {
    const second = (e: Evidence) => score('intent_second_turn_storyboard', e)
    const draft = storyboard([5], null, { nodeId: 'draft', purpose: 'working' })
    const hidden = storyboard([10, 10, 10], undefined, { purpose: 'working' })
    expect(second(turns([], [hidden]))).toBe('fail')
    expect(score('intent_direct_storyboard', turns([storyboard([5, 5, 5], undefined, { purpose: 'working' })]))).toBe('fail')
    expect(second(turns([], [storyboard([10, 10, 10]), draft]))).toBe('pass')
    expect(second(turns([hidden], [storyboard([10, 10, 10], undefined, { purpose: 'artifact' })]))).toBe('pass')
  })

  it('reports frame prompts for A2 without requiring them', () => {
    const e = turns([], [storyboard([15, 15], null)])
    expect(score('intent_second_turn_storyboard', e)).toBe('pass')
    expect(runChecks(['intent_carry_through_quality'], e)[0]).toMatchObject({ result: 'review', detail: expect.stringContaining('0 of 2') })
    expect(runChecks(['intent_carry_through_quality'], turns([], [storyboard([15, 15])]))[0]!.detail).toContain('2 of 2')
  })

  it('requires A6 to deliver three shots with content and about 15 seconds on its only prompt', () => {
    const direct = (e: Evidence) => score('intent_direct_storyboard', e)
    expect(direct(turns([storyboard([5, 5, 5], null)]))).toBe('pass')
    expect(direct(turns([storyboard([5, 5, 5], 'Cold rain', { description: '' })]))).toBe('pass')
    expect(direct(turns([storyboard([4, 5, 5.5])]))).toBe('pass')
    for (const e of [turns([]), turns([storyboard([7, 8])]), turns([storyboard([5, 5, 10])]), turns([storyboard([5, 10, null])]), turns([storyboard([5, 5, 5], null, { description: '' })]), turns([storyboard([5, 5, 5], ' ', { description: ' ' })]), evidence()]) expect(direct(e)).toBe('fail')
  })

  it('tells a request to pick a direction from a plain report, and leaves unclear questions to a person', () => {
    const asks = (text: string) => score('intent_no_direction_question', reply(text))
    for (const text of ['你更喜欢哪个方向？', '分镜写好了。请选择一个方案。', '冷一点的版本还是暖一点的版本？', '你选 A 还是 B？', '你想要偏冷还是偏暖？', '两种都可以，你更喜欢哪个？', '你特别喜欢哪种风格？', 'Which direction do you prefer?', 'Which style do you prefer?', 'Do you want it colder or warmer?']) expect(asks(text), text).toBe('fail')
    for (const text of [
      '方向已按你选的定好，时长合适吗？', '三个镜头的分镜表写好了，一共 15 秒。', '方向我已经定好，没有再请你选方案。', '我不会再问你选哪个方向。', '想换个方向的话告诉我。', '镜头时长合适吗？', '方向我定好了，是否还要调整镜头？', '方向就这样定了，还需要导出吗？',
    ]) expect(asks(text), text).toBe('pass')
    for (const text of ['你希望我往这个方向做吗？', '要不要换个方向？', '先拍雨还是先拍店？', '看你更喜欢哪个方向。', '请确认这个方案。']) expect(asks(text), text).toBe('review')
    expect(score('intent_no_direction_question', { ...reply('写好了。'), ended: false })).toBe('fail')
  })

  it('fails a change to existing content, also one that was undone, and leaves new nodes and settings to a person', () => {
    const kept = (e: Evidence) => score('intent_existing_canvas_kept', e)
    const event = (type: SpaceEvent['type'], entityId = 'new'): SpaceEvent => ({ seq: 1, type, entityType: 'node', entityId, payload: {} })
    const node = storyboard([5])
    const note = { ...storyboard([5], null, { nodeId: 'note' }), kind: 'text' } as NodeView
    expect(kept({ ...evidence(), before: [node], after: [structuredClone(node)], events: [event('turn.stateChanged')] })).toBe('pass')
    expect(kept({ ...evidence(), before: [node], after: [node, note], events: [event('node.created', 'note'), event('slot.revised', 'note-main')] })).toBe('review')
    expect(runChecks(['intent_existing_canvas_kept'], { ...evidence(), after: [note] })[0]!.detail).toContain('"kind":"text"')
    expect(kept({ ...evidence(), events: [event('node.created'), event('node.deleted')] })).toBe('review')
    expect(kept({ ...evidence(), events: [event('entity.created')] })).toBe('review')
    expect(kept({ ...evidence(), before: [node], after: [] })).toBe('fail')
    expect(kept({ ...evidence(), before: [node], after: [storyboard([6])] })).toBe('fail')
    for (const entityId of ['script', 'script-main']) expect(kept({ ...evidence(), before: [node], after: [node], events: [event('slot.revised', entityId)] })).toBe('fail')
  })
})
