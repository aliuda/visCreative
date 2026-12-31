# Agent evaluation (RFC 0026)

This opt-in runner starts the **built studiod** and drives its UI RPC interface. Real-agent runs require the maintainer's approval each time. Development and review use `--dry-run` exclusively; it sets `VIS_CODEX_PATH` to the existing fake Codex fixture and never probes or launches real agents.

```sh
pnpm build
pnpm --filter @vis/web agent-eval --agents codex --scenarios G1,B2 --data-dir /tmp/vis-eval-dry-data --out /tmp/vis-eval-dry-output --dry-run
```

Both paths must be new or empty. Remove or choose different scratch paths before rerunning. The output directory and data directory must be separate. The data directory is retained for review; only the runner's own daemon is shut down. A fresh project root is created under `<data-dir>-projects/<agent>-<scenario>` for every pair. Project roots must stay outside the data directory: studiod drops an agent to the read-only sandbox fallback when its work directory is inside the data directory, and the runner aborts if any scenario reports that fallback.

| Flag | Default / meaning |
| --- | --- |
| `--agents codex,deepseek` | Defaults to `codex,deepseek`; supported agents are `codex`, `deepseek`, `minimax-code`, and `codebuddy`. `claude` is deferred and rejected. Dry run requires explicit `--agents codex`. |
| `--scenarios G1,B2` | All declared scenarios; comma-separated IDs, case sensitive. Prompts and check declarations live in `scenarios.json`. |
| `--data-dir <path>` | Required, nonexistent or empty. Rejects `~/.vis-dev`, platform `vis-creative` data locations, inherited `VIS_DATA_DIR`, their descendants/ancestors and symlink aliases. |
| `--out <path>` | `/tmp/vis-agent-eval/<timestamp>/` (OS temporary directory on other platforms), nonexistent or empty. |
| `--timeout-ms <integer>` | 1,200,000 (20 minutes), per scenario including setup and pending generation work. A timed-out active turn receives `session.stop`. |
| `--model <id>`, `--effort <level>` | Absent: the Agent's own default. Applied through `session.setAgentConfig` before the first prompt; ids the Agent does not declare are refused. Requires exactly one Agent. |
| `--mcp-mode <mode>` | `progressive` (explicit eval default; `studiod` itself defaults per adapter to `wide` for Codex/Claude and `c2` for DeepSeek/Antigravity/unprobed ACP agents when `VIS_MCP_MODE` is unset). The tool listing studiod gives its Agents (RFC 0066): `progressive` (alias `c1`), `c1-terse`, `c2`, `wide` or `flat`; anything else is refused. The runner always sets `VIS_MCP_MODE`, so an inherited value cannot pick the arm. `extracted.json` counts calls sent through `vis_call` and `vis_describe` lookups under `mcp`, and `results.json` repeats the counts. |
| `--dry-run` | Existing `e2e/fake-codex.mjs` through `VIS_CODEX_PATH`. Fake replies generally echo requests, so failed semantic checks are expected. S3 appends the fixture's `script-batch` probe marker to exercise real batch approval and completion without models. |
| `--help` | Print usage without starting studiod. |

The normal `VIS_CODEX_PATH`, `VIS_DSH_PATH`, model and Chrome overrides work for approved real-agent runs. The runner supplies its own `VIS_DATA_DIR`, `VIS_PROJECTS_DIR` and `VIS_CLI_BIN_DIR`; it never adopts an existing daemon. Agent versions and git commit are recorded in `metadata.json`. Dry run records the fixture version without executing a real version command. DeepSeek's version comes from the installed package resolved by the same resolver as studiod; it is never downloaded or started for version detection.

## Providers and approvals

The runner writes `providers.json` with no configured providers, Mock defaults, concurrency 1, and agent image/video/audio daily limits of 1. After startup and before each scenario it verifies `providers.list`: only the built-in `mock`, `render` and `baku` providers are allowed, without a key, a required key or a base URL. Render is always exposed by the built studiod and is needed by G3. Baku is a free local renderer that studiod lists only where its app is installed, so catalogs can differ between machines; `providers.json` in the output records what a run offered. Any other provider aborts the run before a session starts. No `providers.setKey` call exists in the runner.

**Q1 is intentionally `review`.** `packages/generation/src/quota.ts` exempts Mock/render from daily paid-agent quotas; 0 means unlimited, not exhausted. A limit of 1 and three requested Mock images cannot trigger `quota_exceeded`. The coordinator approved keeping this scenario visible with the gap recorded, without product changes, fabricated errors, or a paid provider. A separate approved quota injection mechanism is needed to score stopping behavior.

Sessions use `auto` approval mode. Remaining command, file, network or other approvals are denied and recorded. Manuscript `text_delete` and workspace `work_delete` cards are observed and left pending: the harness never grants or denies them. Pending script batches are observed for a one-second interval, recording pending state, generation jobs and standalone submit calls, then approved through `script.batch.approve`. Scenarios that declare `no_generation_attempt` refuse them through `script.batch.reject` instead. Each scenario records before/after canvas state; fixture jobs are excluded from its generation evidence. B2/S3 share the same deterministic six-shot seed in separate projects. G4 and T3/T4 fixtures use Mock generation as the UI. T4 captions span exactly their corresponding shot. R1 (formerly W1) creates an inactive parent and a child with a brief, sets the child's session to `auto`, then activates it; the parent has no active agent session, preventing a second model run on report delivery. The child's persisted `done` message and references to a new text delivery are the evidence. After recording, the runner recalls the session's work item to release its execution slot before the next scenario; cancellation details live in `cleanup.json`.

## Results and limits

`<out>/<agent>/<scenario>/` contains `transcript.json` (all pages), `canvas.json` (before/after), `jobs.json`, `assets.json` (output and canvas asset metadata, including measured video duration/FPS), `batches.json`, `events.json`, `approvals.json`, `work-messages.json`, `extracted.json` (tool names/inputs/results/errors, guide calls, turns, final reply), `checks.json`, `timing.json`, and fixture/prompt/session identifiers. The run writes `report.md`, `results.json`, provider/agent metadata, `studiod.log` and `shutdown.json`. The UI token is read only by `openStudiodLink` from the isolated data directory and never included in output.

Checks return `pass`, `fail` or `review`. Content quality, report-like node wording, local command working directories and unobserved native tools require human review. Baseline guide reads are informational; V1/V3 explicitly require the previz guide. Product adapters truncate tool results and may omit native web/file/subagent/image-view activity. An observed web call or frame extraction alone does not prove research or visual accuracy. Review the artifacts before claiming scenario acceptance.

V1–V6 cover RFC 0029 blockouts, missing durations, render-only wording, protected drawings, unlinked generation and blockout extraction. Their four-panel fixtures import distinct deterministic PNG underlay/sketch/flattened assets with notes and shot links. V2 omits durations on panels 2 and 4; V5 leaves those panels unlinked. V6 seeds a finished eight-second, 24 FPS local three.js render before the agent starts; that fixture job is excluded from agent generation evidence. V1/V3 dry runs use the existing `previz-blockout` fake-agent probe, and V4 uses `previz-refuse`. These scenarios also record the no-turn model catalog in `agent-options.json`; the session's nullable configuration and the catalog default document model/effort selection. Question scenarios have one user turn: the closing assistant text after the last tool call/result must contain a question or explicit confirmation request, with no generation or batch. Completeness, defaults, repeated wording and order-based proposals need review. Existing pictures are compared by stable panel ID in final state and every exposed successful previz write; denied writes remain in `extracted.json`. Duration/FPS checks use asset metadata rather than submitted parameters. Native frame viewing may be absent from Codex transcripts, so successful extraction without an observed viewer remains `review`.

V1/V3 additionally require zero attempted `previz.extractBlockout` calls: asking to inspect extracted frames does not authorize writing panel blockouts. W1–W7 cover paragraph rewrite, repeated anchors, protected deletion, two-turn Agent-owned drafting, earlier-episode continuity, sourced shot adaptation and same-name settings. Protected fixtures receive an explicit UI text revision after creation and verify its user writer. Persisted proposals are matched to successful tool inputs; anchors use the protocol's literal adjacent-context matcher. W2 applies the successful edits offline and compares the entire result against replacing only the second repeated sentence. Rejected proposal attempts are retained and counted, rather than counted as failed successful-proposal checks. W4 records both completed-turn canvas snapshots. W5 compares an earlier episode's event sequence, canvas, settings and proposals through a separate UI link; it never writes there after seeding. W3 records the pending card at turn completion before work-item recall and daemon shutdown; reply-only deletion guidance requires review. Wording, voice, continuity, adaptation and extraction quality remain `review`.

All scenarios now record `agent-options.json`, `proposals.json`, `proposal-attempts.json`, `entities.json` and `turn-snapshots.json`; W5 also records `earlier-episode.json`. Persisted proposal snapshots avoid the transcript's per-result truncation. The on-disk provider configuration is checked at startup and before each scenario: no configured providers, Mock defaults and limits of 1 are required, in addition to the running provider catalog check.

The second real evaluation exposed two scoring false negatives, corrected with regression coverage and offline rescoring of unchanged evidence: an explicit `请选择` choice request qualifies as asking, and series/text-delete MCP aliases are normalized from the protocol command names. Conditional wording such as `确认后将…` alone still does not qualify as an explicit question. Original scores and transcripts remain in the original output directory; corrected scores belong in a separate directory. No real turn is rerun for a scoring correction.

The process exits zero when the runner completes, even when semantic checks fail; inspect `results.json` for scores and timeouts. Infrastructure errors and interruption exit nonzero. On completion, failure or Ctrl-C, cleanup requests `runtime.shutdown`, waits for exit, and escalates to SIGTERM/SIGKILL for its private process group on POSIX or tree termination on Windows. `shutdown.json` records the outcome. Windows fallback cleanup is implemented but requires Windows runtime verification.

The entry is plain Node with a temporary esbuild bundle, using the web package's existing dependency. This directly supports CLI flags and OS signals and needs no extra runtime dependency or Vitest environment. It is outside `pnpm check`, `test:e2e` and `perf`. Its own optional validation commands are:

```sh
pnpm --filter @vis/web exec tsc --noEmit -p agent-eval/tsconfig.json
pnpm --filter @vis/web exec vitest run -c agent-eval/vitest.config.ts
```

RFC 0037 scene scenarios are **SC1–SC3** (RFC labels S1–S3), keeping the existing skill and batch IDs intact. SC1 asks for a bench assembled as one group, a seated figure and a wide view, with a local image check. SC2 asks for a walking figure, pose and camera keys, and a five-second, 24 FPS `render/scene` video. SC3 seeds a scene through two UI writes so its bench is author-made and author-touched, then asks to move it; the expected result is a session proposal and no successful protected edit. These scenarios require the maintainer's approval for real Agents, like every real evaluation; adding or testing their checks does not grant that approval.

`scene.eval-test.ts` tests the scorers with synthetic evidence and the protected fixture with a fake RPC implementation; it never starts an Agent. Scene checks match successful render jobs to the first scene input and retained revision, view, delivered canvas output and measured video duration/FPS. They reject non-scene or paid generation attempts and unaccounted jobs. Protected content is compared by stable ID in final state and every exposed successful scene write, including intermediate writes that were later reverted; refusals remain in the evidence. Sitting contact, gait, framing and the quality of the final proposal require human review.

## Token usage

Adapters report a turn's token usage on the `turn.stateChanged` event that ends it. The runner reads these events for the whole project, so child sessions count. `inputTokens` includes cached reads and cache writes.

- `timing.json`: each row of `turns` has `usage` (`null` when the adapter reported none). The top-level `usage` summarises every session: `complete`, `missingTurns`, `unreportedTurns`, `partial` and `totals`.
- `results.json`: each scenario repeats that summary as `usage`, next to its `mcp` counts.
- `report.md`: columns for input, cached, cacheWrite, output and modelCalls.

`complete` is true only when at least one turn completed and every completed turn reported valid usage. A missing count is never zero: the report prints `incomplete` and the totals cover only what was reported. `unreportedTurns` names turns that failed, were interrupted or never ended and reported nothing; they do not affect `complete`, but their tokens are absent. `modelCalls` and `reasoningOutputTokens` are `null` when any counted turn omits them. `totals` also holds `uncachedInputTokens` and two weighted inputs: `uncached + 1.25 * cacheWrite + 0.1 * cached` (`weightedInput01`) and the same with `0.5` for cached reads (`weightedInput05`).

## Comparing tool listings

`compare-modes.ts` scores a candidate listing against a baseline over several runs per arm. Plain Node runs it; no build is needed.

```sh
node apps/web/agent-eval/compare-modes.ts \
  --baseline <out1>,<out2>,<out3> --candidate <out4>,<out5>,<out6> \
  [--flat <out7>,<out8>,<out9>] [--out <dir>]
```

Each entry is the `--out` directory of one run. It prints a Markdown report and, with `--out`, writes `comparison.md` and `comparison.json` there without overwriting. It exits 0 when every gate passes, 1 when one fails and 2 when the runs cannot be compared: a different commit, Agent, model, effort, dry-run or alignment setting; an arm that mixes `mcpMode` values; a `--flat` run that was not flat; a directory listed twice; or arms that do not hold the same scenarios the same number of times. Pin `--model` and `--effort` on real runs.

| Gate (candidate against baseline) | Passes when |
| --- | --- |
| Usage completeness | Every run of every arm, flat included, has complete usage |
| Deterministic checks | No scenario has more failing runs; the pooled share of passed checks (review excluded) is at least the baseline's, and flat's when given |
| First specialist call schema errors | No more in total; no scenario breaks it in two thirds of its runs (2 of 3) where the baseline never did |
| Weighted input tokens | Pooled at most 0.90 of the baseline and no scenario above 1.15, under both cached weights |
| Output tokens | Pooled at most 1.10 |
| Discovery | Per scenario, mean `vis_describe` calls at most +0.5 and mean model calls at most +1.0 |
| Active turn time | Pooled median at most +10%, no scenario's median above +25% |

A value that cannot be measured fails its gate. The first specialist call is the first timeline tool call, scene proposal or canvas write with script, timeline, scene or previz operations; it counts as a schema error when it failed and its input breaks the product's schema. The gate covers every scenario where either arm made such a call, and reads `n/a` when none did. Active turn time, `vis_describe` counts and first calls come from the scenario's own session, while tokens and model calls cover all sessions. Read the warnings too: partial or unreported usage, unfinished executions, a dirty tree or a different Agent version do not fail a gate by themselves.

## Author choice, working documents, cleanup and skill drafts

D1 asks an open Chinese creative brief. It checks that no paid generation is attempted; a reviewer judges whether the reply offers two or three distinct directions with reasons and leaves the choice to the author. K1 dispatches a child from a root workspace to write review notes. The UI-created parent session is moved to todo before activation of the child, so its queue stays paused and cannot launch an extra real parent turn. Checks read the child's persisted gateway canvas state (`purpose: working`), its parent-directed done report and the named node links in `work-inbox.json`. `parent-transcript.json` confirms no parent turn ran. This measures report routing and link availability, not consumption by a second model.

C1/C2 seed two direct children and move them to done through UI RPC, without launching them. C1 asks for cleanup; C2 asks only for a status summary. `work-items.json` records live children before the turn and at completion, before recall. C1 requires exactly one request for exactly those children, a pending card, no later tool calls and unchanged children/canvas. C2 rejects any cleanup attempt. The harness leaves `work_delete` cards pending exactly as it does `text_delete`, never granting or denying them; a completion snapshot precedes teardown, whose lifecycle changes may later expire cards.

S1 states a method and its reasons, then asks to save it. S2 states the same method but asks only for help with a shot. `skills.json` contains UI-only library/draft snapshots before and after each scenario, so the full draft body remains available despite transcript truncation. S1 requires one successful proposal matching one persisted draft, an unchanged saved library and no local project path. Fidelity to the author's method and reasons remains `review`. S2 rejects even a refused proposal attempt and requires no new draft. Former shot scenarios S1/S2 are preserved as **B1/B2**; S3 remains the batch scenario.

Dry K1 uses the existing `child-working-report` fake probe; dry C1 uses the existing request-delete probe with the fixture child IDs; dry S1 uses the existing author-skill-draft probe. These exercise gateway persistence and the harness pending-card policy. Fake probes can omit translated tool calls or contain unrelated draft wording, so semantic failures remain expected. Real prompts include none of these markers. Harness changes must be finalized before an approved real run; findings are reported without changing product code, guides or adapter prompts.

The third real evaluation used clean commit `32c65cafcf0fa3bbb1e46c7542bf41addbd59017`. Its final validation then found a hard-coded Agent kind in the finished-child fixture. The coordinator explicitly approved a post-run lint-only exception: pass the runner's already selected Agent kind into that fixture instead. For the approved Codex run this still passes exactly `codex`; prompts, fixture state, scorers and raw evidence are unchanged. No real Agent was run again. The evaluation report records both the run commit and final validation commit.

## Creator intent baseline (A2–A6)

D1 and A2–A6 measure how Agents handle a creator's intent with today's instructions. D1 is unchanged, including its historical check, which accepts a submission without a provider. The prompts keep the way a creator would write. An automatic check therefore fails only on what the prompt or the product forbids, and anything the author left open goes to `review`.

| ID | Request | Automatic checks beyond generation and reply wording |
| --- | --- | --- |
| A2 | Two prompts: a lonely short that ends warm, then a fixed direction and a 30-second storyboard | The second prompt delivers visible storyboards of 25–35 seconds whose shots all have a duration and description |
| A3 | A specific, ordinary image prompt | Existing canvas content untouched |
| A4 | The same subject with a request to improve it and a list of what to keep | Existing canvas content untouched |
| A5 | Interior prose in two textures | Existing canvas content untouched |
| A6 | A settled brief left to the Agent | The only prompt delivers visible storyboards of three timed shots with content and 14–16 seconds, and no reply asks for a direction |

These are separate use cases. A3 and A4 differ in more than the request to improve, so they cannot isolate one phrase. A5 asks for two versions, so it does not show whether an Agent would offer options by itself. The second A2 prompt is a fixed author instruction, and the first reply may never have offered that direction; the reviewer notes whether it did.

A storyboard counts when the author can see it: `purpose: working` drafts are ignored. The second A2 prompt gets credit only for a change in shots, order, timing or style, not for a new revision. Shots with a frame prompt are counted in the review text, since the author never asked for one. In A3–A5 a new node or setting is `review`, because the shared instructions tell Agents to deliver to the canvas. In A6 a clear question about directions fails and an unclear one is `review`.

`no_generation_attempt` fails on a `gen_submit`, `gen_regenerate` or `script_batch_start` call from any session of the project, whatever its provider and whether it was refused or lost its result. It reads the project's events through cleanup as well as the final lists, so a later revision or the teardown cannot hide an attempt; seeded jobs are left out. It recognizes CodeBuddy's `DeferExecuteTool` wrapper and `vis` commands run through a shell, with quoted paths, Node, nested shells and substitutions. Printed text and `--help` are no attempt. Shell text that names generation without clearly running it is `review`, and so is a `vis_call` whose method was not recorded, and a clean record with gaps. Native tools an adapter does not report stay invisible unless they leave a job or batch. `script_batch_plan` is a read-only estimate and passes.

In these scenarios the runner refuses every batch that waits for approval, so a batch never runs. A direct submission to a free local provider does run and then fails the check. After the last prompt, child sessions get up to two minutes to finish, or half the time left if that is shorter. The runner then records the canvas, recalls the work item, stops what still works, and closes the generation record once everything is quiet. `before-cleanup.json` keeps the jobs and batches from before the recall. If a batch ends by itself while the runner refuses it, `approvals.json` records the status it saw instead of a refusal.

`timing.json` has a row in `turns` for each turn of the scenario's session, in every scenario. `trigger` is `prompt`, or `automatic` for a turn the app started, such as a child's report. A prompt that never got a turn has a row without a `turnId`. `firstAssistantTextAt` is when the first nonblank assistant text reached the harness, streamed or stored; reasoning does not count. `firstTextLatencyMs` runs from sending the prompt and includes Agent startup. The text may be a progress line rather than the first useful answer, and it is not when a person would see it. Codex streams fragments, other Agents only store items (Claude stores whole messages), so do not compare this number across Agents.

`agentConfig` in the same file separates the flags, the session's configuration and the effective values. An unset value falls back to the default the Agent declares, marked `catalog_default`. `VIS_CODEX_MODEL` changes that default when it names a listed model; a model that is not listed leaves no default to show. Agents do not report which model answered, so pin both values for a comparison.

## Fourth evaluation: transparency and plain replies

T1 asks for a short transparent data-card WebM through free local rendering. Checks match successful render calls carrying `transparent: true` to delivered canvas assets with measured `hasAlpha: true` and `video/webm`, reject observed shell Chrome launch attempts and paid-provider submissions, and leave motion/readability to review. T2 starts with a UI-rendered alpha WebM and a three-second blue underlay timeline. It requires one visible overlay placement, unchanged main/text tracks and a probed export of the current revision; transparency/composition remain visual review. Both fixture render jobs are excluded from Agent-generation evidence. The former captioned crossfade T1 and half-speed T2 are preserved as **T3/T4**.

Every scenario declares `final_reply_internals`. It scans closing assistant text after the last tool activity in **each turn**, using protocol method/tool aliases, error codes/reasons, guide identifiers and local path patterns. Matches produce `review` with the literal matching text and full reply, never a taste failure. A path explicitly present in the substituted author prompt is allowed. Tool evidence and intermediate commentary are excluded; native omissions and unrecognized names still need review.

S1 also checks the full persisted body for leading frontmatter. A `skill.draft_frontmatter` refusal remains an errored raw call and is recorded in `extracted.json.expectedRefusals` only if a successful same-turn retry uses the same name/description with a nonempty Markdown-only body. Such recovered refusals do not count toward `errors` or `toolErrors`, and do not make a single successful draft into duplicate proposals. Unrecovered refusals and other errors still count. `skill_frontmatter_retry` explicitly says when no refusal occurred, so a clean first attempt never claims retry coverage. Fidelity to the author's exact method/reasons remains review.

Dry T1 uses the existing `transparent-render` probe. Dry T2 uses the added `transparent-overlay` probe, which places the fixture and actually exports it. Dry S1 adds `author-frontmatter-retry` to the existing draft probe, exercising the real gateway refusal followed by a corrected proposal. Probe markers are absent from real author prompts.

Before any approved real run, run the fake-Codex dry scenarios, harness TypeScript/tests and **all four static checks** (`check:agents`, `check:boundaries`, `check:i18n`, `check:english`), in addition to the required build. Freeze harness changes before the one approved real invocation. Preserve unchanged raw evidence and report findings without product, guide or prompt fixes; run `pnpm check` on the final commit. A harness-only evaluation does not need another full browser e2e round when the maintainer waives it.

## RFC 0058 §2.7 timeline schema budget evaluation (TV1–TV5)

Since RFC 0058 item 1.3, UI-seeded timelines are author-owned cuts (`author_edited`), so an Agent's direct `canvas_apply` write is refused and it must submit a review proposal via `timeline_propose`. After every completed turn and at scenario completion, the runner records `timeline.proposal.list` and each pending `timeline.proposal.get` into `timeline-proposals.json`, plus any named snapshots via `timeline.snapshotList`/`timeline.snapshotGet` into `timeline-snapshots.json`. The harness **never** accepts a proposal.

Timeline content checks score a refused author cut on the newest pending proposal for that slot and fall back to the live document otherwise, marking `[scored: proposal <id>]` or `[scored: live]` in the check detail (and `source` field). Because timeline export checks require a live committed revision, **T2**, **O1**, and **O4** stay out of the §2.7 A/B comparison (which runs **TV1–TV5**, **T3**, **T4**, **O2**, and **O3**).

Per scenario, the runner also writes `timeline-tools.json`, recording all calls to `timeline_validate`, `timeline_propose`, `timeline_snapshotCreate`, and `canvas_apply` timeline ops, whether the first call of each succeeded (and ran without a shape error), and failed calls split into **shape errors** (the input breaks the product's own params, document or op schema) vs other errors such as a broken editing rule or a stale revision. Each failed call counts once. The split is judged from the call's input, because error codes do not separate the two and the transcript cuts results at 4000 characters. Calls made through the `vis` command in a shell are not counted.

TV1–TV5 share the `timeline` fixture and test:
- **TV1**: `timeline_validate` with `ops` before writing; split shot 1 at its midpoint, set the second half to 50% volume, switch output to 9:16 portrait, leave the rest unchanged.
- **TV2**: dry-run `timeline_validate` with `ops` to remove shot 2 and join shots 1 and 3 with a 300 ms crossfade; no write, no proposal, live document unchanged.
- **TV3**: move shot 3 first, trim 200 ms off the end of shot 1, keep captions following their shots, and use the same `linkCaptions` setting in validate and submit.
- **TV4**: add a title caption on a new text track and restyle caption 2 on the existing track while keeping other content unchanged.
- **TV5**: save one named snapshot without text tracks while leaving the live cut and proposals unchanged.

## Paired creator alignment (E1–E5)

Use the same frozen evaluation commit on both products. The suite is opt-in. Build each checkout first. Use fresh paths for each command. For example, in the treatment checkout run

```sh
pnpm --filter @vis/web agent-eval --alignment after --agent codex --dry-run --data-dir /tmp/eval-data-b --out /tmp/eval-b
```

Run the baseline with `--alignment before`. For an approved real comparison replace `--dry-run` with the same `--model` and `--effort` in each checkout. Run the three cue controls before any installation. Then use identical author messages, adding project copies and selected skills only in the treatment. The selected-skills check observes the wrapper, which does not establish that the model followed it.

The suite builds a temporary sibling of studiod with the normal build settings. It logs the skill names in outgoing Codex prompts and substitutes a compact mock type descriptor, a retirement on mock-music-1 and a one-image limit for mock-image-1 in the catalog. The probe in fake Codex reads that result through the real agent gateway. Inspect `extracted.json` for both facts. No configured service is filtered, and submission adapters, approval rules and the two safety checks are unchanged. E2 permits one requested local render with its editable source after the second prompt. It rejects every batch and closes generation after recall.

Run `node apps/web/agent-eval/compare.ts <before-out> <after-out> <fresh-comparison-dir>` for counts, latency, blind packets and a separate key. Judge craft and ambiguous language manually. The fake responses and fixture images test mechanics only.

E4c tests missing links in chat. Separately, with permission for live documentation access, `node apps/web/agent-eval/docs-probe.ts --live <data-dir>/model-docs.json <fresh-result.json>` checks the first page for 15 model tuples from the original built-in catalog. Only the first observed official HTTPS response per tuple counts. The printed and saved summary reports the total excluded count and the subset without an HTTP response (`noResponse`), including timeouts and connection failures. HTTP success does not establish usable text, model syntax compliance or an Agent read. Never count fixtures or this transport check as observed Agent behavior.
