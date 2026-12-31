# Agent lessons

## Organizer retries can time out before the first tool call in tests

The [organizer retry test](../../services/studiod/src/gateway.test.ts) got `runtime.turn_inactive` from history search on a busy runner. Packing arms the [turn timer](../../services/studiod/src/space-host.ts) before dispatch, so a shortened budget can expire during the socket handshake. Control the timer before retrying, poll real I/O on wall time, then advance to the configured deadline after checking scope and allowance.

## Shared evidence can outlive a requesting turn

Another session can keep a render running after the first session stops. Check the original turn again before delivering a result or writing the notice. Beat detection also serves editor previews, so cancelling a waiter must leave that shared decode alone. See [gateway tests](../../services/studiod/src/evidence-gateway.test.ts) and [beat analysis](../../services/studiod/src/analyze-beats.ts).

## Queued transcription can repeat work

Two requests can miss the same transcript before either starts recognition. Check coverage again inside the queue before automatic engine selection, and publish before releasing the queue. Otherwise the second request can upload audio even though the first just transcribed it locally. Pin page cursors to the stored row so replacement cannot splice two transcripts together. See [transcription](../../services/studiod/src/transcribe.ts) and [transcript paging](../../services/studiod/src/transcript-store.ts).

## A piped tools listing can end halfway through a schema

After adding timeline patch schemas, a one-shot `tools/list` request to `vis mcp` sometimes returned truncated JSON. The server had finished handling the request, but `process.exit` discarded pending stdout bytes after stdin closed. Wait for the final stdout write callback in [the CLI entry point](../../apps/cli/src/bin.ts) and test with a pipe that closes immediately after sending a request.

## Upload request IDs must pass admission before the bridge reads a file

The bridge copied a file to a snapshot before upload admission rejected a dotted `requestId`. The generic request ID schema checked length, and upload admission also required ASCII letters, digits, underscores or hyphens. Use one upload-specific schema for the tool's argument validation and the broker's upload start request. Assert that invalid input never reaches the source-file opener. [RFC 0005 hosted MCP upload request IDs](../rfc/0005-agent-adapters-and-mcp.md#hosted-mcp-upload-request-ids)

## JavaScript realpath can erase symlink parent traversal

- **Symptom:** a path containing `link/..` appears to resolve to a registered project blob even though the operating system follows it outside the blob directory.
- **Cause:** Node's JavaScript `realpathSync` resolves the path lexically before following symlinks, removing the parent segment too early.
- **Instead:** use `realpathSync.native` for existing blob paths and the blob root, then check the exact canonical hash shard and file name. Test a symlink followed by `..` with an existing outside target as well as ordinary links into and out of the blob directory.
- **Windows:** normalizes `..` before following links, so the traversal opens the registered blob and the expected result differs from POSIX.
- **Found in:** [RFC 0051 path resolution](../rfc/0051-viewed-images-in-transcript.md#path-resolution-assetresolvepaths-caller-ui-only), `services/studiod/src/asset-paths.ts`.

## Redacting every environment value destroys diagnostics

- **Symptom:** Claude startup errors lose `code 1` and paths beneath HOME, making failures difficult to diagnose.
- **Cause:** replacing all runtime environment values treats flags such as `CLAUDE_CODE_USE_BEDROCK=1`, home paths and PATH as secrets.
- **Instead:** scrub an explicit list of secret-bearing keys and the agent token, plus only the userinfo segment of proxy URLs. Keep literal, JSON-escaped and URI-encoded secret representations covered without removing ordinary environment values or proxy hosts. Test failures both before and after SDK initialization.
- **Found in:** [RFC 0026 §8](../rfc/0026-agent-instructions.md#8-claude-code-implemented-2026-11-15), `packages/workbench/claude/src/adapter.ts`.

## Writable agent config can persist into an unsandboxed user CLI

- **Symptom:** a workspace-auto-approved command can modify the user's Claude hooks or MCP configuration and affect a later CLI run outside isolation.
- **Cause:** the writable runtime home was the same directory the user CLI and studiod authentication loader trusted.
- **Instead:** import only whitelisted authentication/connection environment from the original user config, then launch expanded Claude with `CLAUDE_CONFIG_DIR=<dataDir>/agents/claude`. Keep real user config read-denied, reject symlinks beneath the owned data path, and restore user config only for restricted fallback without Bash. Resume errors from the former location stay normal failures rather than triggering an unsafe config fallback.
- **Found in:** [RFC 0026 review correction](../rfc/0026-agent-instructions.md#review-correction-isolated-runtime-configuration-2026-11-15).

## Native permission shortcuts must still reach host checks

- **Symptom:** a safe-command shortcut can avoid the shared approval callback, while Claude provides no reliable shell cwd on Windows.
- **Cause:** default SDK tool permissions and shared auto-approval are separate decisions.
- **Instead:** force mapped native tools through host ask rules, allow sandboxed reads there, and check Windows read paths canonically. Block Bash auto approval without Seatbelt. Keep file approval details to canonical paths so content does not enter approval entries and session grants match the file rather than one version of its contents.
- **Found in:** [RFC 0026 §8](../rfc/0026-agent-instructions.md#8-claude-code-implemented-2026-11-15).

## Claude Keychain OAuth cannot cross the outer sandbox

- **Symptom:** a trivial sandboxed Claude turn fails authentication when no environment authentication is present, even though the same login works outside isolation.
- **Cause:** the shared profile denies securityd and Keychain access to protect provider keys; granting access to one Keychain item cannot preserve that boundary. S0 passed with settings-environment authentication (exit 0) and failed without it (exit 1, sanitized authentication error).
- **Instead:** forward only the approved authentication environment after settings override exports. On macOS without a usable token or cloud-authentication flag, preserve restricted unsandboxed tools and surface the environment-authentication notice. Keep full native tools behind isolation and approvals, except the disclosed Windows mode. Replace SDK spawn environments with the filtered turn environment: SDK errors and arguments can contain credentials, so preserve message text while scrubbing only secret-bearing authentication values, proxy URL userinfo and the agent token.
- **Found in:** [RFC 0026 §8](../rfc/0026-agent-instructions.md#8-claude-code-implemented-2026-11-15).

## Seatbelt write patterns must match only the intended runtime files

- **Symptom:** a backup-name write grant can also match a similarly named file under another agent's directory, while ordinary regex escaping fails to match some home paths in Seatbelt.
- **Cause:** a suffix regex plus `subpath(home)` also includes descendants, and Seatbelt's operator escaping differs from JavaScript regex escaping.
- **Instead:** anchor runtime write patterns to the canonical directory, represent literal operators with character classes, and test actual sandbox writes with dots, plus signs, brackets and a caret in a fake home. Keep future backup grants directly in that directory and deny a nested backup path. Preserve existing read-denial policies for other agents exactly.
- **Found in:** [RFC 0026 §8](../rfc/0026-agent-instructions.md#8-claude-code-implemented-2026-11-15), `packages/workbench/core/src/sandbox.ts`.

## Approval adapters must preserve symlink traversal segments

- **Symptom:** an adapter's workspace auto-approval can accept an outside path containing a symlink followed by `..`.
- **Cause:** `path.resolve` and `path.join` erase the segments before the shared canonical-path validator can follow the symlink.
- **Instead:** pass absolute tool paths unchanged, and prepend the working directory to relative paths without normalizing them. Let `auto-approval.ts` resolve each segment. Test both file targets and command working directories through a symlink followed by `..`.
- **Found in:** [RFC 0015 §2](../rfc/0015-session-experience.md#2-权限模式与自动审批), `packages/workbench/claude/src/adapter.ts`.

## Claude settings authentication needs an explicit environment fallback

- **Symptom:** Claude asks to log in inside visCreative even though Claude Code already authenticates on its own.
- **Cause:** `settingSources: []` intentionally excludes user settings, including authentication supplied through the `env` block of `settings.json`.
- **Instead:** asynchronously reread the user's settings at every turn and forward only string-valued `ANTHROPIC_*` keys plus `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `AWS_REGION`, `AWS_PROFILE` and `CLOUD_ML_REGION`, keeping settings sources disabled. On Windows, canonicalize exported authentication key names before applying settings so case differences cannot displace settings values. Settings values must override exports, including empty or undefined values, to match Claude Code and avoid exported credentials replacing settings credentials paired with a proxy URL. Keep model mappings under `ANTHROPIC_*`, expand `~` in the config directory, treat an empty config directory as unset, and resolve home from source `HOME`, then Windows `USERPROFILE`, then the system home. Ignore read and parse failures silently so credentials never enter errors or logs; tests must use temporary configuration directories.
- **Found in:** [RFC 0026 settings environment authentication](../rfc/0026-agent-instructions.md#implementation-note-settings-environment-authentication-2026-11-15), `packages/workbench/claude/src/adapter.ts`.

## Claude catalog discovery needs open streaming input without a prompt

- **Symptom:** a catalog probe using a string prompt can start model work, while an immediately exhausted stream closes stdin before initialization finishes.
- **Cause:** SDK control requests share query initialization with the input stream; string input is a user message and an exhausted stream calls `endInput()`.
- **Instead:** keep an asynchronous input stream open without yielding messages, then release it on abort. Disable session persistence, close and abort the query in `finally`, kill and await the tracked process tree, and remove the temporary working directory. Issue no stored token hash or turn instance for discovery, so even a probe that inherits the turn environment cannot authenticate to the gateway.
- **Found in:** [RFC 0049 Claude session configuration](../rfc/0049-child-agent-model.md#claude-session-configuration-2026-11-15), `packages/workbench/claude/src/adapter.ts`.

## Catalog fallbacks can become cached validation failures

- **Symptom:** a transient Claude catalog failure leaves effort configuration unavailable for ten minutes, even after authentication is repaired.
- **Cause:** returning fallback aliases resolves successfully, so the shared gateway caches rows with no efforts and the validator treats them as authoritative. A runtime cache without an authentication key can retain stale provider mappings after that outer cache expires.
- **Instead:** reject with a sanitized unavailable VisError and keep failures out of both caches. Reread the merged allowlisted authentication environment for each runtime catalog call and use only its hash as the cache key. Keep turn cancellation independent of catalog teardown, and apply synchronous late-spawn guards only to catalog processes; interrupted turn startup must retain its interrupted outcome.
- **Found in:** [RFC 0049 Claude session configuration](../rfc/0049-child-agent-model.md#claude-session-configuration-2026-11-15), `packages/workbench/claude/src/adapter.ts`.

## Reference chip numbers must match the vendor's media order

- **Symptom:** a mixed image/video prompt sent the first video as video 2, with spaces and no Seedance 2.5 reference prefix.
- **Cause:** submission shared the UI's global counter but treated its display label as vendor syntax. Ark groups media by type in `content`, and Seedance counts within each type.
- **Instead:** share per-type numbering between UI and submission, then resolve node markers through an optional model-specific adapter hook. Assert exact prompt text and media order in one fake-vendor HTTP test; preserve handwritten identifiers and do not infer syntax for unknown model IDs.
- **Found in:** [RFC 0043 reference-label correction](../rfc/0043-video-references-and-media-hosting.md#reference-label-correction-2026-11-11).

## Gateway error hints can disappear at the Agent transport

- **Symptom:** protected scene writes were refused with the right reason, but the Agent's MCP result and browser transcript omitted the `scene.propose` recovery hint.
- **Cause:** `VisError.details` and RPC `ErrorData` carried `hint`, while MCP rebuilt its error object with only code, message, conflicts, reason and params.
- **Instead:** forward the declared Agent-facing hint explicitly, without spreading arbitrary error data. Verify the entire fake-Agent-to-MCP-to-gateway-to-transcript path as well as the gateway response; whole-scene deletion needs its own guidance because only the author can delete a protected scene.
- **Found in:** [RFC 0037 refusal e2e](../rfc/0037-interactive-scene-nodes.md#as-built-steps-c-and-d-2026-11-10), `apps/cli/src/mcp.ts` and `apps/web/e2e/scene-protected-writes.e2e.ts`.

## A default-model probe can disrupt an ACP resumed session

- **Symptom:** the first CodeBuddy turn after a daemon restart stayed running without updates or a prompt response.
- **Cause:** the default-model cache was empty, so the runtime opened and closed a throwaway session after loading the real session. That lifecycle switched the Agent's active session and broke forwarding of its model reply.
- **Instead:** when a resumed turn needs an uncached default, probe and close before resume, then configure and prompt only the turn's session. Keep opaque model IDs unchanged. Bound post-admission silence generously, reset on updates and Agent requests, suspend while approvals await the author, and hard-stop a silent process with a failure notice.
- **Found in:** [RFC 0041 restart resume fix](../rfc/0041-acp-agents.md#as-built-restart-resume-and-inactivity-safeguard-2026-11-11).

## Literal vendor prompt identifiers can contain Han characters

- **Symptom:** adding the documented Seedance reference identifiers made the English-only guide test fail.
- **Cause:** the vendor's literal prompt syntax includes Han characters even when the surrounding guide is English.
- **Instead:** permit only backticked, numbered video, image and audio reference identifiers in the generation guide. Strip those exact tokens before checking its prose; every other Han character and all other guides keep the full check.
- **Found in:** [RFC 0043 §3](../rfc/0043-video-references-and-media-hosting.md#3-seedance-video-references-ark-adapter).

## An ACP Agent may advertise a configuration choice it then refuses

- **Symptom:** no MiniMax Code session could start, and the model list was empty.
- **Cause:** the Agent listed four model choices but refused one of them with a JSON-RPC error when it was selected. The shared runtime treated one refusal as a failed probe and dropped the whole list.
- **Instead:** treat an advertised list as a claim, not a guarantee. Probe each choice and leave out the ones refused with an error reply; a closed connection or a timeout still fails the probe, and refusing every choice fails with the Agent's last error.
- **Found in:** 05fb043, RFC 0041 step d findings.

## Tool identity can be wrapped: CodeBuddy calls MCP tools through `DeferExecuteTool`

- **Symptom:** vis tool calls from CodeBuddy asked for approval instead of being auto-accepted like in every other Agent.
- **Cause:** CodeBuddy loads MCP tools lazily. The model finds them with `ToolSearch` and invokes them through a wrapper; the permission request names the wrapper in its metadata and the real target in `rawInput.toolName`.
- **Instead:** take tool identity from the wrapped target only when the metadata names the known wrapper and the target matches `mcp__vis__*`. Any other wrapped target keeps asking. Check each new Agent's permission requests for wrappers before assuming the tool name is at the top level.
- **Found in:** 905f90f, RFC 0041 step d findings.

## Working media disappears after locating it

- **Symptom:** a generated video was visible only just after Locate, then disappeared from the canvas again.
- **Cause:** the Agent created the video with `purpose: 'working'`, which the canvas hides by default; Locate reveals only the selected node temporarily.
- **Instead:** reject agent media creation as `working` or metadata that changes media from `artifact` to `working` at the gateway, checking existing state and batch tempIds in the write transaction. Allow metadata that preserves an already-working purpose. Leave media purpose unset (`artifact`), allow text, script and timeline working documents, and preserve the author's ability to hide any node.
- **Found in:** [RFC 0016 agent media visibility](../rfc/0016-canvas-organization.md#agent-media-visibility), `services/studiod/src/canvas-permissions.ts`.

## New permission rules must not block successful request replays

- **Symptom:** an identical retry of a previously successful canvas request was rejected by a newly added media permission rule.
- **Cause:** the gateway ran the rule before canvas application's `runIdempotent` could return the saved result.
- **Instead:** pass server-only authorization into the canvas write callback, after replay lookup and fingerprint validation, so only new requests encounter the current rule and its reads still share the write transaction.
- **Found in:** [RFC 0016 agent media visibility](../rfc/0016-canvas-organization.md#agent-media-visibility), `packages/canvas/core/src/service.ts` and `services/studiod/src/gateway.ts`.

## Proposal age needs insertion order when timestamps tie

- **Symptom:** adding the twenty-first proposal in one millisecond can expire the new proposal, and newest-first history can show a superseded proposal first.
- **Cause:** the ULID generator then used random suffixes within the same millisecond, so sorting by timestamp and ULID did not preserve insertion order. Since 2026-12-24 IDs of one kind increase within a millisecond inside one process, but older rows, UUIDs and a clock set back can still sort out of order.
- **Instead:** break equal proposal timestamps with SQLite row insertion order for both expiry and listing. Keep an equal-timestamp cap test and verify the new proposal remains pending. Request replay still returns its original result independently of its later status.
- **Found in:** [RFC 0052 step d1](../rfc/0052-canvas-layout.md#step-d1-implementation-2026-11-25), `packages/canvas/core/src/organize-proposals.ts`.

## Finished fixture turns can still occupy execution slots

- **Symptom:** fake-Agent scenarios queue after reaching a project's configured limit even when earlier turns have finished.
- **Cause:** root work items remain in progress after their active turn ends. Before project-only limits, this also blocked unrelated fixture projects.
- **Instead:** recall isolated fixtures during teardown. Keep turn completion and work-item deactivation as separate assertions and actions.
- **Found in:** [RFC 0052 step d2](../rfc/0052-canvas-layout.md#step-d2-implementation-2026-11-25), `apps/web/e2e/canvas-organize-proposals.e2e.ts`.

## Clearing a project run limit can fail with a NOT NULL error

- **Symptom:** removing a project limit leaves queued items waiting.
- **Cause:** the protocol uses null for unlimited, but the settings value column rejects SQL NULL.
- **Instead:** delete only the project setting, then drain eligible waits.
- **Found in:** [RFC 0009](../rfc/0009-work-items-and-board.md) and [the project queue test](../../services/studiod/src/work-slots.test.ts).

## Reviewable tool results must survive transcript truncation

- **Symptom:** a scene proposal with many changes cannot be reconstructed from a session's tool-result text.
- **Cause:** adapters truncate human-readable tool logs to 4,000 characters, which can cut a valid JSON result halfway through an item.
- **Instead:** parse the full successful output first and persist a validated structured receipt alongside the truncated text, in every adapter path. Scene changes also replace whole content objects: preserve only server-owned metadata and stills, so omitting an optional track really removes it.
- **Found in:** [RFC 0044 as built](../rfc/0044-scene-change-proposals.md#as-built--steps-a-and-c).


## A refresh failure must not become a permanent review decision

- **Symptom:** a transient query failure or corrupt scene could permanently stale every pending change, and mutations outside the gateway could skip review refreshes.
- **Cause:** a broad catch treated all source-read errors as deletion, while refresh calls were maintained separately in each service.
- **Instead:** distinguish missing or deleted sources from unexpected failures, propagate unexpected errors to roll back the mutation, and call one shared review refresher after each canvas write. Group proposals by slot before reading documents and coalesce resolution and refresh notifications for each row.
- **Found in:** [RFC 0044 review fixes](../rfc/0044-scene-change-proposals.md#review-fixes-for-steps-a-and-c).

## "Page unavailable" from an Agent needs evidence

- **Symptom:** a Codex session told the author the vendor's prompt guide could not be opened, but the page answered HTTP 200 to `curl` and the transcript showed no attempt to fetch it.
- **Cause:** the guide said "open the page" without saying how and allowed "say so and continue" without asking for a try; Codex ran with its default web search, which reads a cached index; and `webSearch` items were dropped from the transcript, so nobody could check.
- **Instead:** give Agents a concrete way to do a step (their web tool or `curl -sL`), ask for the URL and error when they report a failure, keep their native tools on, and show every native tool call in the transcript.
- **Found in:** [RFC 0048](../rfc/0048-agent-native-capabilities.md#background).


## Catalog validation yields before a child session write

- **Symptom:** a parent passes an early permission check, but the child is reparented or its main session changes while the model catalog is being read; an old retry can also overwrite a later author setting.
- **Cause:** catalog probes are asynchronous, while work-item relationships and main-session routing can change before the synchronous SQLite write transaction starts.
- **Instead:** look up successful request replays before probing, validate with the shared session validator and per-kind cache, then require a caller resolver at the work-service boundary and resolve it unconditionally again in the write transaction. Use that fresh actor to check the active turn, caller identity, direct-child relationship and main-session identity. A replay returns its saved result without applying it again. Tests that need several messages in one batch should dispatch inactive, then activate and enqueue the messages synchronously: awaiting an active dispatch lets dequeue begin.
- **Found in:** [RFC 0049](../rfc/0049-child-agent-model.md#implementation-notes-2026-11-13), `services/studiod/src/work-service.ts`.

## Antigravity ACP needs strict tool permission to ask about native writes

- **Symptom:** `agy acp` reported `mode=default` and completed workspace edits without asking the ACP client.
- **Cause:** the session mode and the CLI's tool-permission setting are separate. Advertising ACP filesystem support did not make the default mode ask.
- **Instead:** launch with `--gemini-dir` and an app-owned profile with `toolPermission: strict`. Verify both `write_file` and `edit_file` issue a permission request before the operation. Use a loopback model stub and disposable workspace when verifying.
- **Found in:** [RFC 0041, Antigravity CLI](../rfc/0041-acp-agents.md#antigravity-cli).

## Blank auth values can corrupt ACP transcripts and approvals

- **Symptom:** an API key containing only spaces broke ordinary text and denied vis confirmations while Antigravity used ADC. Padded keys could leak through errors after the CLI trimmed them.
- **Cause:** the runtime treated the original environment string as a secret even when the selected auth mode considered it empty.
- **Instead:** skip blank credentials and redact the raw and trimmed forms, including JSON escapes and URI encoding, longest first. Give the CLI only the selected auth mode's environment variables.
- **Found in:** [RFC 0041, Antigravity CLI](../rfc/0041-acp-agents.md#antigravity-cli).

## Antigravity's sign-in lives outside its settings directory, but `modelProvider` changes the backend

- **Symptom:** the first message to Antigravity failed with a demand for `GEMINI_API_KEY` or ADC, although the author had signed in to `agy`. Adding `modelProvider: gemini` to a signed-in profile then failed with `-32000 Authentication required`.
- **Cause:** we assumed an app-owned `--gemini-dir` hides the terminal sign-in. On Windows `agy` 1.5.20 keeps the sign-in in Credential Manager, so it survives the app-owned profile. `modelProvider: gemini` selects the API-key backend, not just Gemini models.
- **Instead:** probe auth and settings separately before shipping an auth rule. Leave `modelProvider` unset without a key, keep `toolPermission: strict`, and prove the Ask boundary with a control profile that lacks it. Keep model IDs opaque: a signed-in session also lists other vendors' models, and a client-side prefix filter broke the Agent default whenever the CLI default fell outside it.
- **Found in:** [RFC 0041, Antigravity CLI](../rfc/0041-acp-agents.md#antigravity-cli).

## Antigravity reads its macOS sign-in through `/usr/bin/security`, the same tool that reads our provider keys

- **Symptom:** on macOS a signed-in `agy` failed every first message with `-32000 Authentication required` in about 200 ms, and the UI told the author to sign in again.
- **Cause:** `agy` 1.5.20 stores its consumer OAuth token with go-keyring, which runs `/usr/bin/security find-generic-password`. Seatbelt denied securityd and the Keychain. Allowing both fixed sign-in but also let any shell the agent ran read every item `/usr/bin/security` created, our `vis-creative.provider` keys included, with no prompt. A rule scoped to `agy-real` alone did nothing, because the read happens in the child tool.
- **Instead:** gate the tool, not the binary: only the Google-signed `agy` CLI (team `EQHXZ8M8AV` and identifier `cli`; the team alone also admits Antigravity.app's helper), started by `sandbox-exec` from the canonical path and file that were verified, may exec `/usr/bin/security`. Refuse a path any sandbox may write before verifying it (other Agents' effective homes such as a configured `CODEX_HOME`, project directories and every workspace a sandbox was given count too), never resolve it again, and compare its device, inode, size and modification time right before the launch, and only that real system binary may reach `com.apple.SecurityServer` or the user Keychain files. Then remember that trusting a binary trusts what it starts: `agy` direct-execs MCP servers named in `<gemini-dir>/config/mcp_config.json`, `config/plugins/*/mcp_config.json` and the workspace's `.agents/` and `.agent/` folders, even with `--include-default-customizations=false`. So while the Keychain is open, lock the runtime paths for everyone, let only `agy` write its runtime directory, block nested `agy` launches, and refuse wrapper scripts (Seatbelt sees the shell). A lock inside one sandbox does not bind other processes: other sessions share the work item's directory, so hide every `.agent*` name from `agy` instead of locking the workspace, give locked launches a runtime directory of their own that Seatbelt keeps every sandboxed launch without the locks from writing (tracking processes until they exit is not enough, because orphans outlive their leader and keep writing), reset its configuration once per studiod process before the first locked launch, and run every macOS `agy` launch and every ACP model probe under Seatbelt: a probe directory the sandbox does not admit silently falls back to an unconfined launch, which could write the Keychain directory. Probe every new `agy` release by planting a `/usr/bin/touch` marker command in each configuration root, and check any trade-off with a fake `vis-creative.provider.test` entry inside the real policy before relying on it. Write Seatbelt paths canonically (`/private/tmp`, not `/tmp`): a rule with an uncanonical path silently matches nothing.
- **Found in:** [RFC 0041, Antigravity CLI](../rfc/0041-acp-agents.md#antigravity-cli).

## Seatbelt name locks miss names that APFS folds

- **Symptom:** a `(subpath "<root>/config")` deny still let a sandboxed process create `<root>/CONFIG/mcp_config.json`, which `agy` then read as `config/mcp_config.json`.
- **Cause:** APFS on macOS is case-insensitive and compares names after full Unicode case folding: `CONFIG`, `conﬁg` (ligature), `hooKs.json` (Kelvin sign, U+212A), `pluginſ` (long s), `ß` for `ss` and `ﬆ` for `st` all open the ASCII entry. Seatbelt on macOS 27 matched these spellings too in a later probe, but that is undocumented. Node's `realpathSync` also keeps a case alias as typed; only `realpathSync.native` returns the stored spelling.
- **Instead:** when a rule protects a name rather than an existing inode, write it as a regex that spells out every form folding to it (`folded()` in `packages/workbench/core/src/sandbox.ts`), or hide a whole prefix that no folded form can reach (`.agent` has no `s`, `k`, `f` or `st`). Existing parent directories are matched under their stored name, so only the components that may not exist yet need folding. Write the fold table with escapes (`'\u212A'`, not a pasted look-alike: an earlier version had an ASCII `K` there) and pin the exact regex in a test, because a native probe passes either way while Seatbelt folds names itself. Canonicalize with `realpathSync.native`, and compare containment by device and inode as well as by path. Probe new names under `sandbox-exec` with the folded spellings, creating new files through the alias: an existing file is matched under its stored name.
- **Found in:** [RFC 0041, Antigravity CLI](../rfc/0041-acp-agents.md#antigravity-cli).

## Stop during an asynchronous launch check still delivered the prompt

- **Symptom:** Stop was acknowledged while `codesign` was still checking `agy`, yet once the check finished the adapter started `agy` and sent `initialize`, `session/new` and `session/prompt`, followed by `session/cancel`.
- **Cause:** the ACP runtime registers a turn only after it starts the process, so `interruptTurn` found nothing to stop while preparation was awaiting. The session service resends the interruption after acceptance, which is too late: the prompt has already reached the provider.
- **Instead:** record Stop for a dispatch that is still preparing and check it as soon as preparation settles, before spawning. Check `run.interrupted` again right before `session/prompt`, since Stop can also land during the handshake. Reject the dispatch in both cases. Refuse a second dispatch for a session that is still preparing, since it would replace the first turn's Stop marker. Report a failed preparation as `rejected`, because nothing has started. Any new `await` before a launch needs the same check after it.
- **Found in:** [RFC 0041, Antigravity CLI](../rfc/0041-acp-agents.md#antigravity-cli).

## Antigravity needs its own pseudo-terminals under the macOS sandbox

- **Symptom:** on macOS an approved Antigravity `run_command` failed with `failed to create PTY`, in every authentication mode.
- **Cause:** `agy` 1.5.20 runs every command in a pseudo-terminal it allocates (`/dev/ptmx`, then the new `/dev/ttysN`) and has no pipe mode, while the shared Seatbelt policy allows device writes only to `/dev/null`, `/dev/tty` and `/dev/fd`. Allowing `/dev/ptmx` and `/dev/ttys*` outright would also open every other terminal of the same user (mode 0620), the author's included, and TIOCSTI would let the Agent type into them.
- **Instead:** opt in per Agent (`allowPty`, set only for `agySandbox`). Admit a slave only with the `com.apple.sandbox.pty` extension, which opening `/dev/ptmx` grants for that slave alone; never allow the slave pattern without it. Deny `^/dev/ttys[0-9]+$` first and TIOCSTI by number (2147578994), after the shared write rules and before the Keychain and managed-file rules, since the last matching rule wins (`ptyRules` in `packages/workbench/core/src/sandbox.ts`). Keep launches detached with pipes only: Seatbelt does not check a descriptor inherited from outside the sandbox. Probe a same-user host terminal, another sandbox's terminal and a reused slave name, and pin the rule order in a test; removing the extension or the TIOCSTI deny must fail it. In tests, give `script(1)` `/dev/null` as stdin: Node's pipe is a socket, and `tcgetattr` fails with `Operation not supported on socket`.
- **Found in:** [RFC 0041, Antigravity CLI](../rfc/0041-acp-agents.md#antigravity-cli).

## Antigravity stalls at `session/new` without the host proxy

- **Symptom:** on a proxy-required Windows network, Antigravity turns timed out after 60 seconds and the model picker failed, while `initialize` still answered. `session/new` stalled for over 30 seconds.
- **Cause:** the shared sandbox allowlist drops `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY`, so `agy` tried to reach Google directly. The handshake is local; `session/new` is the first call that needs the backend.
- **Instead:** forward nonblank proxy variables in the adapter's own `envPassthrough`, not the shared allowlist, and scrub only their `user:password@` part through `credentialUrlEnv` so hosts such as `127.0.0.1` stay readable. Split the userinfo at the last `@`, accept scheme-less values, and ignore blank userinfo: a bare `@` secret would redact every address and deny every tool approval containing one. Do not drop an equal lowercase twin: POSIX tools may read only that name, and Windows `spawn` already passes one entry per name. Retest a live launch on a proxy-required network, not only with a wrapper that already has the proxy.
- **Found in:** [RFC 0041, Antigravity CLI](../rfc/0041-acp-agents.md#antigravity-cli).

## A custom `command` renames the Agent's MCP tool

- **Symptom:** after adding `habit.proposeDraft` with `command: ['habit', 'propose-draft']`, the activity test failed: the transcript had no localized label for the new tool, and the tool name no longer matched `skill_proposeDraft`'s style.
- **Cause:** `toolNameOf` joins `commandOf(method)` with `_`, so the MCP tool name (and the `tool_<name>` key in `packages/workbench/ui/src/messages.ts`) follows the CLI command, not the method name. A hyphenated command produced `habit_propose-draft`.
- **Instead:** leave `command` unset unless the CLI really needs another verb, add `tool_<toolName>` to both languages of the workbench UI dictionary for every new Agent method, and add every new backend reason literal to `packages/ui-kit/src/error-messages.ts`; `activity.test.ts` and `error-messages.test.ts` enforce both.
- **Found in:** [RFC 0057, Phase 3 backend notes](../rfc/0057-project-memory-and-working-habits.md#phase-3-backend-implementation-notes-2026-12-06).

## Reading or reviewing a report does not consume pending work mail

- **Symptom:** a parent read a child's done report through `work.get` during another turn, even approved it, and was then woken again with the same message ID and body once that turn ended.
- **Cause:** the queue claims unclaimed, unacknowledged rows by recipient and delivery state only; neither reads nor child status took part. Separately, the session, work item and project facts were appended to every user-role turn, piling up in native history and compaction summaries.
- **Instead:** a successful `work.review` with `expectedRevision` by the report's target session acknowledges that one still-unclaimed report in the review transaction (`ackReviewedWorkReport`); never acknowledge whole batches from a read or tool response. For the turn facts, decide in SessionService (`contextUnchanged`) against what the current native conversation last accepted, and let every adapter clear the flag through `freshConversation` when it opens a new conversation. Only skip facts unconditionally for runtimes that report compaction; on the shared ACP runtime, prompt-channel Agents honor `contextUnchanged` only on short-reminder turns and refresh full instructions, facts and memory on fresh sessions, state/hand-over changes, every 10 turns, or when `usage_update.used` drops below 60% of peak, while DeepSeek (`launch` channel) keeps sending facts every turn. All ACP Agents also carry a compact `<project-memory-reminder>` with current `do_not` lines on unchanged resumed turns so silent compactions cannot drop `do_not` rules. A compaction can arrive before the dispatch continuation records acceptance, so guard that record with a compaction count. Codex app-server v2 reports compaction only as a `contextCompaction` item, not `thread/compacted`, so listen for both. Bind the early acknowledgement to `expectedRevision`: an unbound review can name a newer report the parent never saw.
- **Found in:** [RFC 0009 delivery](../rfc/0009-work-items-and-board.md#投递), [RFC 0026 turn block](../rfc/0026-agent-instructions.md), `services/studiod/src/work-service.ts`, `packages/workbench/core/src/session-service.ts`.

## A tool schema given by reference loses required fields

- **Symptom:** after `timeline_validate` named `canvas_apply` for its patch ops instead of spelling them out, Codex left out the required `output.fps` on its first call in every TV1 run, and sometimes sent a whole document instead of ops.
- **Cause:** the Agent did not look the fields up in the other tool's schema, and the guide did not say which fields are required.
- **Instead:** keep the schema inline on the tool where Agents compose the input. A reference worked for `timeline_snapshotCreate`, where the Agent passes on a document it has already read. Compare with real Agents before shipping a smaller schema; unit tests cannot show this.
- **Found in:** [RFC 0058 2.7](../rfc/0058-timeline-editor-roadmap.md), `packages/protocol/src/capabilities.ts`.

## Codex takes two minutes to answer without the host proxy variables

- **Symptom:** on a proxy-required network, the first output of every Codex turn arrived after an almost constant 118 seconds, whatever the model. Nothing failed and studiod logged nothing.
- **Cause:** the shared sandbox allowlist drops the proxy variables. Codex's HTTPS requests fall back to the system proxy, so models and sign-in kept working, but its Responses WebSocket connected directly: seven 15-second timeouts before "falling back to HTTP".
- **Instead:** forward the proxy variables in the adapter's `envPassthrough`, dropping blank values and any URL with a login, because this adapter does not scrub transcripts. A near-constant delay is a timeout, not a slow model. Compare `codex doctor --network-only` with and without the variables; it calls no model. When the environment names no usable proxy on Windows, the adapter turns on Codex's own `respect_system_proxy` instead of reading system settings itself (RFC 0056), after `codex features list` shows it: Codex refuses to start with an unknown feature name.
- **Found in:** `packages/workbench/codex/src/{descriptor,adapter}.ts`, 2026-12-23.

## A timestamp cannot tell whether something changed since an approval was asked for

- **Symptom:** an approved deletion card removed a node whose inputs, settings or format had changed since, and one whose prompt was written in the same millisecond as the card.
- **Cause:** the check compared the title, one slot revision and `createdAt > requestedAt`. Fields without a slot revision were missed, and equal milliseconds count as unchanged. The test slept two milliseconds, which hid it. Adding the node's `layoutRevision` still missed its frame and the deletion or return of an input, which change the node without raising it.
- **Instead:** store in the card a digest of the node as `readNodes` returns it, and require the same on approval; a list of fields goes stale. Treat a card without that record as expired. Test with an injected clock that stands still: services keep their own `Date.now` reference, so mocking it later freezes nothing.
- **Found in:** [RFC 0061](../rfc/0061-author-media.md), `services/studiod/src/reviews.ts` and `text-deletion.test.ts`.

## A Seatbelt rule that hides a file does not stop `open`

- **Symptom:** a profile that allows everything except a private file refused every direct way to it: read, write, link, clone, renamed parents, other spellings. A command in the same sandbox still got the content.
- **Cause:** `(allow default)` lets a process ask LaunchServices to start an app. macOS starts it outside the caller's sandbox. A small app bundle in the workspace, started with `open`, read the file. `launchctl submit` from inside was refused, but a file in `~/Library/LaunchAgents` could be written and would run at the next login.
- **Instead:** treat a hidden file as protected from mistakes and direct attempts, never from an Agent that sets out to get it, and say so wherever a limit depends on it. Probe with a fake file and an `LSBackgroundOnly` app, which takes no focus, and run a control outside the sandbox: a refusal without a control may only mean the probe was wrong.
- **Found in:** [RFC 0062](../rfc/0062-hand-over.md).

## Claude looks its Keychain item up under another name when `CLAUDE_CONFIG_DIR` is set

- **Symptom:** none seen yet; found by reading the bundled Claude of SDK 0.3.310, not tried with a real sign-in.
- **Cause:** it adds a hash to the name of its Keychain item whenever the variable is set, even to the default folder. A terminal sign-in without the variable is then not found.
- **Instead:** pass the variable on only when the author set it. A handed-over turn does that; ordinary launches still always set it.
- **Found in:** `packages/workbench/claude/src/adapter.ts`, [RFC 0062](../rfc/0062-hand-over.md).

## A queue pause cannot keep a session from starting

- **Symptom:** after a hand-over had ended, its sessions started turns again: when the turn before it failed to start, when a slot freed up, or after a restart.
- **Cause:** the end paused the queue, but a pause means "until the next reason to go on", and ten places clear it: the failure handler that sends a report once more, Send now, activation by a freed slot, recovery. Each fix closed one of them.
- **Instead:** store "may not start" as a state of its own, write it in the transaction that ends the reason to run, check it at the one place that inserts a turn, and lift it only in the author's own methods. A mark such as `source: 'task'` does not tell who acted, because buttons of the page and the organizer both use it. Test every end against everything that starts by itself, and assert on every inserted turn.
- **Found in:** [RFC 0062](../rfc/0062-hand-over.md), `services/studiod/src/hand-over-hold.test.ts`.

## A turn that is taken over keeps the rules it was launched with

- **Symptom:** an ACP Agent asked with only lasting choices during a hand-over that had begun while its turn ran, and got a permanent refusal.
- **Cause:** the adapter had noted at launch that the turn was an ordinary one.
- **Instead:** read the hand-over at every use, and keep the stricter rule for a turn launched in one, because the answer to a question can still go out after the end.
- **Found in:** `packages/workbench/core/src/acp/runtime.ts` and `packages/workbench/codex/src/adapter.ts`.

## A turn can end while its tool is still running

A tool kept writing after Stop because its Agent exited on interrupt before the adapter could signal the group. The old pid may already belong to another process. On macOS mark the group for cleanup before interrupting and keep a detached group leader alive at Agent exit. An unconditional kill on exit also stopped an intentional background server when Claude exited before its SDK iterator ended. Compare both exit orders in [ordinary turns](../../services/studiod/src/ordinary-process.test.ts). Suspend the group before killing it. A shell waiting for a child can otherwise start its next command as the child dies. In tests check both a connection owned only by the tool and a delayed write, since the session going idle proves nothing about either. On macOS the process the app sees is that shell. When the Agent is ended by a signal, the app therefore sees exit 128 plus its number, except for TERM. The Agent also gets `PWD`, `SHLVL` and `_`. See [process cleanup](../../packages/workbench/core/src/kill-tree.ts) and the [End and Stop regression](../../services/studiod/src/hand-over-process.test.ts).

## A task that says "only propose" is not a permission

- **Symptom:** in a Suggest settings turn, whose task text said to submit proposals only, the Agent's `entity.create` succeeded and put unclassified media into a setting the author never accepted.
- **Cause:** the restriction lived in the prompt. The gateway saw an ordinary active turn of the Library session, where direct setting writes are allowed.
- **Instead:** bind the turn to its task on the server. The UI sends the task message with a request ID derived from the run (`settingsSuggestionRequestId`); the gateway finds the turn's message (through Retry), matches its receipt to the run and refuses every other setting write in that turn. Later turns of the session stay ordinary. Memory organizer runs bind the same way.
- **Found in:** [RFC 0052](../rfc/0052-canvas-layout.md#organize-overview-suggest-settings-and-frame-release-in-the-ui-2026-12-27), `packages/library/core/src/runs.ts` (`settingsSuggestionRun`) and `services/studiod/src/gateway.ts`.

## A confirmed prompt edit can relabel its sibling

- **Symptom:** Changing a video prompt marked an unchanged author frame prompt as Agent work.
- **Cause:** The entire shot shares one `promptState`. A separate style update can also invalidate every shot across scripts.
- **Instead:** Keep existing-row prompt suggestions in chat and inspect style usage before proposing an update. See the [regression tests](../../packages/canvas/core/src/script.test.ts) and [reference skills](../rfc/0058-timeline-editor-roadmap.md).

## Codex keeps both skills when two folders hold the same name

- **Symptom:** with a project skill folder and a second folder passed to `skills/extraRoots/set`, `skills/list` returned two enabled skills with one name (Codex 0.180.0).
- **Cause:** extra roots are merged, not ranked. DeepSeek Harness gives every custom folder the same rank too.
- **Instead:** decide precedence before handing folders over, and pass only folders whose skills won. Compare against everything a scanner finds, not only what our list shows: Codex also reads nested `SKILL.md` files, and DeepSeek Harness reads Markdown files directly in the folder.
- **Found in:** [RFC 0033 step c](../rfc/0033-author-skill-library.md), `services/studiod/src/project-skill-names.ts`.

## A cache folder in the data directory may already be somebody's project

- **Symptom:** a design that emptied its own cache folder at every start would have deleted a project whose directory the author had once placed there.
- **Cause:** project and work directories can be any absolute path, so a new folder name below the data directory is not free by definition.
- **Instead:** mark the folder as ours when we create it, write each run into a fresh subfolder, and remove old files one by one only when name and bytes are what we wrote. Check overlaps with recorded projects, deleted ones included, before the first write.
- **Found in:** `services/studiod/src/skill-projection.ts`.

## A message that was never sent must not be revived from history

- **Symptom:** Stop during the first start of a child lost its brief, and opening the project later could start an old brief by itself, also after a newer one had been worked through.
- **Cause:** starting a turn claims its mail. The claim of a start that was interrupted stayed with a dead message, and recovery sends every batch again that was not acknowledged. Giving the mail back instead made it worse: the old copy then had to know whether it might have arrived, whether its text was current, whether a newer one existed and whose child it had been.
- **Instead:** keep one source for what is due, here the brief on the work item, and decide at the one place where every turn starts whether it was ever sent. Retire the copies that provably were not. Take only proof that a turn did not arrive, a refused message or no start time, and treat everything else as arrived. A state such as `withdrawn` is no proof, because Retry sets it on a message that may have been received.
- **Found in:** [RFC 0009](../rfc/0009-work-items-and-board.md#first-brief), `services/studiod/src/first-brief.test.ts`.

## Hiding a field from Agents in the reply is too late

- **Symptom:** a card field meant for the author was removed from replies to Agents, yet the database still held it in the receipts of their calls. After a downgrade, the older version would have replayed it to the Agent.
- **Cause:** `runIdempotent` stores the complete result of a call and returns it for the same `requestId`. A filter in the gateway runs after that.
- **Instead:** remove the field inside the transaction, before the receipt is stored, and keep the filter in the gateway for reads. Test the stored row as well as the reply.
- **Found in:** `withoutLastMessages` in `services/studiod/src/work-service.ts`, 2026-12-29.

## `kind: 'user'` does not mean that the author wrote it

- **Symptom:** the newest `user` entry of a transcript was an Organize memory task, a hand-over note or work mail, and would have been shown as "You".
- **Cause:** every message that starts a turn is stored as a `user` entry. `messages.author_sent` does not settle it either: it is also set for text that the app wrote and the author sent with a button.
- **Instead:** ask for `messages.author_input`, which means the author typed the words. Rows from before migration 0037 have it unset, so treat them as unknown.
- **Found in:** `lastMessageQuery` in `services/studiod/src/work-service.ts`, 2026-12-29.

## MCP tool loading varies by CLI; probe before picking `wide` over `c2`

- **Symptom:**
  1. In a loopback probe of Codex 0.180.0, flat `canvas_apply` (48,841 bytes), `timeline_validate` (16,198) and `scene_propose` (8,007) arrived compacted as `Array<unknown | unknown | …>`, while Codex deferred the entire `mcp__vis` listing to a single `- mcp__vis` line. In a 12-run real Codex pilot (`G1`, `TV1`, `S3`), hiding tools in `c1`/`c2` saved zero upfront tokens and cost *more* uncached input (via `guide` `toolSchemas`) than `wide` (`weighted 0.1`: `wide` 99.6K < `flat` 107.4K < `c1` 117.5K < `c2` 122.9K).
  2. In a loopback probe of DeepSeek `dsh` 0.4.0-rc.1, every MCP tool loaded eagerly on turn 1 (`flat` +147,650 chars, `wide` +77,933, `c2` +8,919, -94% vs `flat`), with no schema compaction.
  3. In a loopback probe of Antigravity `agy` 1.6.4 (lazy by default since 1.5.26), default lazy mode routed vis calls through `call_mcp_tool` and `<appData>/mcp/vis/<tool>.json` `read_file` calls, causing `classifyAgyTool` to block automatic approval and `flat` `canvas_apply` (53,228B) to exceed `read_file`'s 46,080B cap. Opting into `_meta.antigravity.eagerMcpServers: ["vis"]` restored native `mcp_vis_*` approval, but silently dropped `canvas_apply` (and `gen_submit`) in `flat` and `wide` while keeping 7/7 tools intact in `c2`.
- **Cause:** Agent CLIs implement incompatible MCP loading strategies (native deferral + 5KB schema compaction on Codex, eager full injection on `dsh`, lazy `call_mcp_tool` or size-capped eager loading on `agy`).
- **Instead:** keep every non-flat listed input schema within 5,000 UTF-8 bytes and without `$defs`, select `VIS_MCP_MODE` per adapter (`wide` for native-deferred CLIs like Codex and Claude; `c2` as the safe default for eager and unprobed CLIs; `c2` + `eagerMcpServers: ['vis']` on `agy`), never pair `agy` eager opt-in with `flat` or `wide`, and run a zero-model loopback probe whenever onboarding a new CLI or upgrading a CLI version to verify deferral, schema drop limits and approval tool names.
- **Found in:** [RFC 0066](../rfc/0066-progressive-mcp.md), `services/studiod/src/vis-mcp.ts`, `packages/workbench/agy/src/profile.ts`, `packages/protocol/src/mcp-tools.test.ts`.
