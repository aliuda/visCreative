# RFC 0066: Progressive MCP tool listing

Status: Active default per adapter (2026-12-31). `studiod` selects each adapter's default mode (`wide` for native-deferred CLIs, `c2` for eager or unprobed CLIs), with `VIS_MCP_MODE` as a global override; `vis mcp` on its own stays `flat`. Backed by zero-model loopback probes on Codex 0.180.0, DeepSeek `dsh` 0.4.0-rc.1 and Antigravity `agy` 1.6.4, a 12-run real Codex pilot (`G1`, `TV1`, `S3`), and a 6-run real DeepSeek `dsh` pilot (`flat` vs `c2`).

Extends the capability entry point of [RFC 0005](0005-agent-adapters-and-mcp.md) and the guides of [RFC 0026](0026-agent-instructions.md), and continues the schema budget of [RFC 0058 §2.7](0058-timeline-editor-roadmap.md). The gateway's permission and cost rules do not change.

## Problem

`vis mcp` lists all 75 agent tools with complete input schemas, about 146,000 bytes, before an Agent has done anything. `canvas_apply` alone has a schema of 48,841 characters. Most turns use a few tools.

Size also costs accuracy on clients that compact large tool schemas. Codex's upstream `main` source (`codex-rs/tools/src/json_schema/compaction.rs`) compacts a tool input schema over 5,000 bytes: it strips descriptions, then definitions, then deeper shapes, until the schema fits, so the model would have to guess what was cut. A local loopback probe against the installed **Codex 0.180.0** (empty home, dummy key, local fake model server; no vendor model calls) confirmed two behaviors:
1. **Codex 0.180.0 defers `mcp__vis` entirely in the first request** (`- mcp__vis` only; `flat` and `progressive`/`c1` send the same 52,979-character first prompt), paying at discovery time instead (`63,813` vs `18,501` characters when dumping all vis tools).
2. **Codex 0.180.0 does compact flat schemas over 5,000 bytes into `Array<unknown | unknown | …>`** on the three oversized flat tools (`canvas.apply` 48,841, `timeline.validate` 16,198, `scene.propose` 8,007). Live accuracy impact still requires real-Agent A/B runs. Clients may also drop `$defs`, so a listing cannot share subschemas by reference.

## Goals and non-goals

Goals: a short listing whose every schema reaches the model whole; every tool still reachable, with the same checks and results; exact schemas available before the first write of a specialist kind.

Non-goals: changing what an Agent is allowed to do, what a tool returns, or the guides' text; hiding tools for safety.

**Product principle check.** This is mechanism: which parameters travel up front. It adds no default path, style or workflow.

## Design

### Modes and per-adapter defaults

`progressive` (alias `c1`), `c1-terse`, `c2`, `wide` or `flat`, from `vis mcp --mode=<value>` (or `--mode <value>`) or `VIS_MCP_MODE`; the flag wins. An unknown value is an error, and so is an empty or repeated `--mode` or any other argument, so a comparison never runs the wrong arm. `vis mcp` on its own defaults to `flat`, which is byte-for-byte what it listed before.

In `studiod`, an explicit `VIS_MCP_MODE` overrides every Agent globally; when unset, each adapter uses its own probed default, with `DEFAULT_AGENT_MCP_MODE` (`c2`) as the safe fallback for unprobed or newly added CLIs:

- **`codex`, `claude` → `wide`:** native-deferred CLIs pay ~0 upfront tokens for tool listings and rely on their own tool search; `wide` keeps all admitted tools discoverable while capping the three >5,000-byte schemas (`canvas_apply`, `timeline_validate`, `scene_propose`) at ≤ 4,600 bytes.
- **`deepseek`, `minimax-code`, `codebuddy` (and any new unprobed CLI) → `c2`:** eager CLIs inject every listed schema on turn 1 (`dsh` adds 147,650 chars in `flat` and 77,933 in `wide`, vs 8,919 in `c2`, -94% vs `flat`). Defaulting unprobed CLIs to `c2` prevents context blowup and schema truncation out of the box; run a zero-model loopback probe when adding a CLI or taking a major CLI upgrade before switching its adapter default to `wide`.
- **`agy` → `c2` with `_meta.antigravity.eagerMcpServers: ['vis']`:** since `agy 1.5.26`, MCP tools default to lazy loading behind `call_mcp_tool` and local `<appData>/mcp/vis/<tool>.json` reads, which bypasses native `mcp_vis_*` auto-approval and prompts for file reads outside the workspace. Opting the small `c2` `vis` server into eager loading on `session/new` and `session/resume` keeps all 7/7 tools without drops, restores automatic `mcp_vis_*` approval, and avoids widening file-read approvals. Do **not** combine `agy` eager opt-in with `VIS_MCP_MODE=flat` or `wide`, where `agy 1.6.4` silently drops `canvas_apply` (and `gen_submit` in `wide`).

Mode summaries:

- **`progressive` / `c1`:** 20 tools in a project (14 in a work) with full descriptions; every input schema ≤ 4,600 UTF-8 bytes and without `$defs`.
- **`c1-terse`:** same 20 / 14 tools as `c1`, with shorter hand-written descriptions (1–3 sentences) keeping cost, revision, retry and proposal guardrails.
- **`c2`:** minimal eager core (7 tools in a project: `guide`, `canvas_get`, slim `canvas_apply`, `session_set_title`, `work_report`, `vis_describe`, `vis_call`; 8 in a work: `guide`, `canvas_get`, text `canvas_apply`, `session_set_title`, `text_propose`, `writing_outline`, `vis_describe`, `vis_call`). Tools moved out of core travel with the guides that need them, and `vis_describe` gains `query?: string` for bilingual lexical intent search (using `packages/protocol/src/mcp-search-terms.ts`, returning up to 5 matches and at most 3 inline deduplicated schemas within 15,000 characters; no match returns the area index).
- **`wide`:** designed for clients with native deferred MCP tool search (such as Codex 0.180 and Claude Code). Lists all admitted agent tools plus `vis_describe` and `vis_call` (hiding `providers.list` and `font.list` in works), replacing only the three >5,000-byte schemas (`canvas_apply`, `timeline_validate`, `scene_propose`) with compact ≤ 4,600-byte schemas so native search finds every tool without triggering Codex compaction.

### The progressive listing

A core set of tools plus two meta tools. Which core applies is read from `capabilities.list`: a session that admits `generation.submit` is in a project, anything else is in a work, the narrower one.

- **Project core:** guide, canvas read and apply, slot history, session title, asset read, list and import, providers, generation submit, read, recheck and cancel, memory get and query, work list, get and report.
- **Work core:** guide, canvas read and apply, slot history, session title, memory get and query, work list and get, text propose, proposal list and outline. Project tools are not listed or described there.
- **`canvas_apply`** lists only core operations. Node positions are left out, since the server places new nodes. Script, timeline, scene, previz, frame and layout operations are described on request.
- **`vis_describe { methods?, domain? }`** returns exact schemas by method, tool or canvas operation name, or by area. Without arguments it lists the areas. Unknown and not admitted names are answered alike (`unavailable`, or `not_found` when nothing is left).
- **`vis_call { method, params }`** runs any agent method through the same path as a direct call: request IDs, local validation, the gateway and its errors. It is strict, so a `requestId` placed beside `params` is refused instead of being replaced by a new one. It cannot call UI methods, `capabilities.*` or itself.
- **Client keys.** Antigravity's recorded transcript payloads include a `toolSummary` key (stripped by `agy 1.6.4` before reaching `vis mcp`, though kept on transcript `rawInput`). `vis_call` and `vis_describe` drop that one key, and only when it is a string, before their strict check. A non-string `toolSummary` and every other extra key are still refused. The server and the transcript's reader of `vis_call` share this parser, so the two agree.

A tool that is not listed can still be called by its name.

### Schemas that travel with a guide

`guide` with a `topic` also returns `toolSchemas` for that area, so the first write after reading it needs no other lookup. Repeated subschemas move into `$defs` there: the Agent reads this as text, where references are safe. The timeline guide carries only the common timeline tools and names the rest under `more`. If the capabilities cannot be read, the guide is returned without schemas.

A local `invalid_params` for parameters that are not listed carries a `hint` naming the `vis_describe` call that returns them. It names only what this session's catalog admits and its listing leaves out, so a work is never sent after project schemas. The server keeps the last catalog it read while the connection lasts, for hints and guides; `vis_describe` asks the gateway each time.

### Instructions and records

The shared core instructions (used by Codex, DeepSeek, Claude and ACP adapters) carry one sentence: a tool named there or in a guide that is not listed is called through `vis_call`, and Claude's short suffix maps that to `mcp__vis__vis_call`.

studiod records a `vis_call` as the tool behind it, with `via: 'vis_call'`, so transcript cards, activity labels and evaluation checks read one shape. CodeBuddy's `DeferExecuteTool` keeps its outer shape and only the inner tool is renamed. A call that does not parse is recorded as sent.

## Budgets

Characters of JSON, except input schemas, which are counted in UTF-8 bytes. `mcp-tools.test.ts` fails when a limit is passed.

| What | Limit | Measured (2026-12-31) |
|---|---|---|
| `progressive` / `c1` project listing | 24,000 | 22,912 (20 tools) |
| `progressive` / `c1` work listing | 12,000 | 10,763 (14 tools) |
| `c1-terse` project / work listing | 17,000 / 8,500 | 16,172 (20) / 8,270 (14) |
| `c2` project / work listing | 9,000 / 6,000 | 7,668 (7) / 5,758 (8) |
| `wide` project / work listing | — | 75,912 (77) / 27,622 (31) |
| Any non-flat listed input schema (bytes) | 5,000 | 4,600 at most (`c2`: 3,689) |
| `guide` response (`guide` + `toolSchemas`) | 40,000 | 36,523 at most (`c2` timeline; `toolSchemas` alone 16,709) |
| `vis_describe({ query })` response | 15,000 | ≤ 15,000 |

No non-flat listing contains `$defs` or `$ref`.

## Per-turn token and cache usage (Phase 2)

To evaluate tool-listing modes on real billed and cached tokens without a database migration, adapters report optional `TurnUsage` (`packages/protocol/src/usage.ts`) on `turn_ended`, which `SessionService` stores on the final `turn.stateChanged` event payload. `inputTokens` always includes `cachedInputTokens` and `cacheWriteInputTokens`; `source` names the transport (`app-server`, `sdk` or `acp`):

- **Codex (`app-server`):** reads `thread/tokenUsage/updated`, subtracts a resume baseline (replayed prior-turn `total`, or `total - last` on the first update), counts `modelCalls` only when `total` changes, and marks `partial: true` if foreign `threadId` updates appear.
- **Claude (`sdk`):** reads `result.usage` (summing `input_tokens`, cache read and cache creation; never `modelUsage` totals, which carry earlier resumed sessions), takes `contextWindow` from `modelUsage`, drops all-zero crash results, and marks `partial: true` when a subagent ran.
- **ACP (`acp`):** accepts `result.usage` only when its parts sum consistently to `totalTokens > 0`; ignores context-fill `usage_update` notifications for billing (the ACP runtime uses a sharp `usage_update.used` drop only as a compaction hint to trigger a full-context refresh).

## Invariants

1. Flat output does not change because these modes exist.
2. Every agent method and canvas operation is in the mode's core or in an area (`node.setPrompt` excepted), and a test fails when a new one is not.
3. The gateway alone decides access. Leaving a tool out of a listing is not a permission rule.
4. A work session is shown no project schema in listings, guides, hints or intent search.
5. A retry keeps its `requestId`, so progressive modes cannot submit a paid job twice.

## Evaluation plan

Real-Agent runs need the maintainer's approval each time. `agent-eval --mcp-mode progressive|c1|c1-terse|c2|wide|flat` pins the arm, records `TurnUsage` in `timing.json`, `results.json` and `report.md` (including child sessions; missing usage marks `complete: false` and is never counted as zero), and `node apps/web/agent-eval/compare-modes.ts` scores multi-run arms against the Phase 2 exit gates:

- **Completeness:** 100% of completed turns carry valid `TurnUsage`; mismatched commit, agent, model, effort or scenario sets are refused.
- **Accuracy:** no scenario has more deterministic failures than baseline (and pooled pass rate ≥ `flat` when supplied); first specialist schema errors on TV1/TV3/B1/SC1 ≤ baseline and never ≥ 2 of 3 where baseline had 0.
- **Tokens:** weighted input (`uncached + 1.25 × cacheWrite + w × cached`) pooled ≤ 0.90× baseline and no scenario > 1.15× under both `w = 0.1` and `w = 0.5`; pooled output ≤ 1.10×.
- **Discovery & latency:** mean `vis_describe` delta ≤ +0.5 and mean `modelCalls` delta ≤ +1.0 per scenario; pooled median active turn time ≤ +10% and no scenario > +25%.
- **Offline search recall:** ≥ 95% Top-5 recall on tuning queries (59/59) and ≥ 90% on 20 independent blind held-out queries (19/20 = 95.0%, max response 13,995 chars, 0 work leaks).

## Empirical findings (2026-12-31)

### Zero-model loopback probes

Measured with synthetic local HTTP model endpoints (no vendor model calls) against the built `vis mcp` full project catalog:

| CLI (version) | Loading | First-request added chars (`flat` / `c1` / `c1-terse` / `c2` / `wide`) | Schema behavior |
|---|---|---|---|
| Codex `0.180.0` | Native deferred | `0` across all modes (full dump: `63,813` `flat` vs `18,501` `c1`) | Compacts >5,000-byte schemas to `Array<unknown \| …>` |
| DeepSeek `dsh 0.4.0-rc.1` | Eager | `+147,650` / `+24,306` / `+17,566` / **`+8,919`** (-94%) / `+77,933` | Unmodified (`canvas_apply` stays 48,841 chars in `flat`) |
| Antigravity `agy 1.6.4` (default lazy, since `1.5.26`) | Native deferred (`call_mcp_tool` + `read_file`) | `+2,949` / `+1,973` / `+1,973` / `+1,808` / `+2,973` | `read_file` caps at 46,080 bytes (`flat` `canvas_apply` is 53,228B, needs 2 reads); lazy `call_mcp_tool` breaks native `mcp_vis_*` approval |
| Antigravity `agy 1.6.4` (`eagerMcpServers: ["vis"]`) | Eager | total body `145,454` (71/75) / `87,799` (20/20) / `81,029` (20/20) / **`67,696` (7/7)** / `145,730` (74/77) | `flat` silently drops 4 tools (incl. `canvas_apply`); `wide` drops 3 (incl. `canvas_apply`, `gen_submit`); `c1`/`c1-terse`/`c2` drop 0 and restore `mcp_vis_*` auto-approval |

### 12-run real Codex pilot (`G1`, `TV1`, `S3`)

Maintainer-approved isolated pilot (`codex`, `gpt-6.3-astra / medium`, Mock/Render only, Latin-square interleaved arm order, 1 run per scenario per arm). All 12 runs completed with 100% real `TurnUsage`, 11/11 deterministic checks passed across all 4 arms, 0 first-call `TV1` schema errors, and 0 `vis_describe` calls:

| Mode | Total input | Cached | Uncached | Output | Weighted (0.1) | Weighted (0.5) | Mean calls | Median active |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **`wide`** | 474,046 | 416,091 | **57,955** | **2,077** | **99,564.1** | 266,000.5 | 7.3 | 34.17s |
| `flat` | 452,292 | 383,191 | 69,101 | 2,378 | 107,420.1 | **260,696.5** | 7.0 | **30.13s** |
| `progressive` (`c1`) | 503,273 | 428,637 | 74,636 | 2,672 | 117,499.7 | 288,954.5 | 7.7 | 33.87s |
| `c2` | 468,783 | 384,287 | 84,496 | 2,166 | 122,924.7 | 276,639.5 | **6.3** | 33.17s |

On Codex, hiding tools in `c1`/`c2` saves zero upfront tokens while pushing up to 16.7K uncached `toolSchemas` into `guide` responses; `wide` achieved the lowest `weightedInput01` (-7.3% vs `flat`, -15.3% vs `c1`, -19.0% vs `c2`), lowest uncached input and lowest output while keeping every listed schema under 5,000 bytes.

### 6-run real DeepSeek `dsh 0.4.0-rc.1` pilot (`G1`, `TV1`, `S3`, `flat` vs `c2`)

Maintainer-approved isolated pilot (`deepseek`, Mock/Render only, alternating arm order; initial `flat-G1` hit a 10 s cold-start RPC timeout and passed on retry). `dsh 0.4.0-rc.1` does not emit `usage` on ACP `session/prompt`, so billed token reduction is established by the wire-level loopback probe above (−94.0% first-request MCP overhead, +147,650 → +8,919 chars):

| Scenario | `flat` result / active time / calls (errs) | `c2` result / active time / calls (errs) | `c2` `vis_call` / `vis_describe` | First specialist schema errors |
|---|---|---|---|---|
| `G1` | `review` / 23.3s / 6 (0) | **`review` / 16.9s (−27.6%) / 5 (0)** | 0 / 0 | — |
| `TV1` | `pass` / 32.8s / 14 (0) | **`pass` / 37.5s / 14 (1)** | 5 (`timeline_*`, all ok) / 0 | `flat` 0 / `c2` 0 |
| `S3` | `pass` / 10.2s / 6 (0) | **`pass` / 15.4s / 8 (1)** | 4 / 0 | — |

Real `dsh` passed 3/3 deterministic checks in `c2` with zero `vis_describe` lookups (guide-attached `toolSchemas` sufficed) and zero first-call specialist schema errors.

## Known gaps

- Codex and DeepSeek have each been verified with 1-repeat 3-scenario real pilots (`wide` won on Codex; `c2` passed 3/3 on `dsh` with −94% wire overhead); full 3-repeat multi-scenario A/Bs and real-model sessions on `agy` and `claude` remain optional follow-ups.
- Claude Code, MiniMax Code (`mcode`) and CodeBuddy have not yet been loopback-probed through our adapters (`claude` defaults to `wide` per its documented deferred loading; `minimax-code` and `codebuddy` stay on the safe `c2` default until probed).
- A call is recorded as its real tool only when the adapter reports its input with the call. An adapter that sends input later, or adds keys of its own beside `method` and `params`, leaves a `vis_call` in the transcript. The generation check of `agent-eval` sends such a call to review.
- `agy 1.6.4` was loopback-probed with API-key auth only; Google sign-in uses a different backend and should be smoke-checked on a real session. If a future `agy` release ignores `eagerMcpServers`, re-probe and add `call_mcp_tool` recognition to `classifyAgyTool`.
