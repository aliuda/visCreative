# Generation lessons

## Composite frame numbers can collapse or overshoot

The composite uses a microsecond time base. Assigning consecutive timestamps there can round several JPEG names to zero. Restore the frame-rate time base before assigning indices. A short final segment can also end before its nominal frame. Cache the last emitted index only when the render proves that shortfall, and verify the JPEG on every hit. See [picture inspection](../../services/studiod/src/inspect-picture.ts) and [RFC 0058](../rfc/0058-timeline-editor-roadmap.md#render-reuse-and-export-authority).

## A mix meter needs its own sink

Sending the meter and PCM branches to the same raw muxer fails because it accepts one stream. End the meter branch in a null sink, read its metadata from stderr and count stereo sample frames on stdout for progress. A text progress reader would corrupt the float samples. See [the mix runner](../../packages/assets/src/timeline-inspect-mix.ts).

## Truncated inspection metadata can prevent its own repair

The rejection handler passed as the second argument to `then` catches a failed read but misses a parse error thrown by the first callback. Catch after parsing so both failures take the existing cache-miss and replacement path. See [the regression test](../../services/studiod/src/inspect-cache.test.ts).

## A failed download after synchronous submission can repeat a charge

A synchronous API can return a link to the completed output. Throwing a transient provider error during that download clears the submission intent in [stageSyncOutput](../../packages/generation/src/providers/sync.ts), allowing another paid POST. Once the API confirms completion, record a failed output if retrieval or validation fails. Keep an interrupted submission unknown. Test by submitting the same key again after a restart and counting the POSTs, as in [MiniMax music](../../packages/generation/src/providers/minimax/music.test.ts).

## An encoder cache lookup must use the runner that performed the trial

A trim, mock or render can select x264 successfully and still report `media.encoder_missing` in its cache test. Each encoder runner owns its cache. Omitting the injected runner from the lookup starts another probe through the test's file-writing child-process mock, which returns an empty encoder list. Repeat the lookup with the original runner and assert that only the list and the first trial ran. See [the encoder tests](../../packages/generation/src/providers/lgpl-encoding.test.ts).

## A new optional field in a strict response breaks older strict decoders

- **Symptom:** after known models gained an optional `notice`, a client decoding `providers.list` with the previous protocol rejects the whole catalog with `unrecognized_keys`.
- **Cause:** protocol results are `z.strictObject`. Marking the field optional in the new schema does nothing for a decoder that has never heard of the key.
- **Instead:** let callers opt in to the new field with a request flag (`includeNotices`), and keep the default response in its earlier shape. Test the default response against a copy of the previous schema, built with `.omit` from the current one so it stays strict.
- **Found in:** [RFC 0028 model catalog batch 1](../rfc/0028-agent-and-provider-registries.md#model-catalog-batch-1-2026-12-01), `services/studiod/src/providers.ts`, 2026-12-01.

## A new request flag breaks a newer client on an older daemon

- **Symptom:** a web build that sent `includeNotices: true` to a running `d16548bc` daemon got `invalid_params`. Settings no longer opened and Generate stayed disabled.
- **Cause:** params are strict as well. Both builds speak protocol version 1, so the launcher reuses the running older daemon, and that daemon refuses a key it does not know.
- **Instead:** negotiate the flag per socket. On an `invalid_params` whose detail names the flag, send the old call and keep using it for that socket. Ask again after a reconnect, which may reach a restarted daemon. Pass any other `invalid_params` on unchanged.
- **Found in:** [RFC 0028 model catalog batch 1](../rfc/0028-agent-and-provider-registries.md#model-catalog-batch-1-2026-12-01), `apps/web/src/client/provider-catalog.ts`, 2026-12-01.

## A boolean parameter without a default shows as off in the composer

- **Symptom:** a fresh Qwen-Image composer showed Thinking switched off, although the service turns it on by default.
- **Cause:** the composer fills parameters only from JSON Schema defaults and renders a switch as `aria-checked={value === true}`, so an unset boolean reads as off. Once a default exists, the composer stores it explicitly, and the adapter can no longer tell it from a choice.
- **Instead:** give the boolean the service default with `.default()`. Resolve fields that depend on each other in the adapter's request body (thinking is sent off when prompt extension is off), not with a refinement that would refuse the stored default.
- **Found in:** [RFC 0028 model catalog batch 1](../rfc/0028-agent-and-provider-registries.md#model-catalog-batch-1-2026-12-01), `packages/generation/src/providers/dashscope/models.ts`, 2026-12-01.

## Loading undici's entry point replaces Node's fetch dispatcher

- **Symptom:** after adding `undici` for a `ProxyAgent`, every other `fetch` in studiod stops honouring `NODE_USE_ENV_PROXY=1`, and `ProxyAgent` tunnels fail with `this[kClient].connect is not a function` once the entry point is avoided.
- **Cause:** `require('undici')` installs its own global dispatcher under `Symbol.for('undici.globalDispatcher.1')`/`.2` (non-configurable), replacing the one Node set up from the environment. The same entry point is also where `connect`/`request` are attached to `Dispatcher.prototype`, which `ProxyAgent` needs for CONNECT.
- **Instead:** import `undici/lib/dispatcher/{dispatcher,agent,proxy-agent}.js` by path and `Object.assign(Dispatcher.prototype, require('undici/lib/api'))` on that copy only; pass the dispatcher per request to the built-in `fetch`. Read Node's environment dispatcher from the global symbol when a request should inherit it.
- **Found in:** [RFC 0056 undici dependency](../rfc/0056-outbound-http-proxy.md#undici-dependency), `services/studiod/src/outbound-http.ts`, 2026-12-01.

## A request waiting for its proxy tunnel cannot be destroyed into an error

- **Symptom:** a TOS upload through a proxy that never answers `CONNECT` hangs past its stall limit.
- **Cause:** with `https.Agent({ proxyEnv })` Node builds the tunnel before it gives the request a socket, so `request.setTimeout` never arms, and `request.destroy(error)` on a socket-less request emits neither `error` nor `close`.
- **Instead:** keep a plain timer for the connect phase and settle the upload promise directly when it fires; destroying the request body also settles it on abort. Test with a silent fake proxy.
- **Found in:** [RFC 0056 runtime](../rfc/0056-outbound-http-proxy.md#runtime), `services/studiod/src/tos-upload.ts`, 2026-12-01.

## Destroying an https.Agent leaves its pending proxy tunnel open

- **Symptom:** after a cancelled or stalled proxied upload, or at shutdown, the proxy still holds an open `CONNECT` connection, and an upload waiting for that tunnel never settles at shutdown.
- **Cause:** with `proxyEnv`, `https.Agent` lists a socket in `agent.sockets` only once the tunnel is up, so `agent.destroy()` cannot reach the proxy socket of a tunnel still being built. Destroying that socket without an error emits only `close`, and Node's tunnel setup waits for `error`.
- **Instead:** subclass the agent, keep the socket `createConnection` returns until it closes, and destroy it with an error (plus a no-op `error` listener, since a socket whose tunnel is already up may have none left). Give every upload its own agent and destroy it when the upload settles. A fake proxy sees the hang-up as `end` first: a `CONNECT` socket is half-open on the server.
- **Found in:** [RFC 0056 runtime](../rfc/0056-outbound-http-proxy.md#runtime), `services/studiod/src/outbound-http.ts`, 2026-12-01.

## An empty upload cannot be cancelled through its body

- **Symptom:** a cancelled zero-byte TOS upload behind a proxy stays pending, its `CONNECT` open, until the stall timer fires (60 seconds in production), while larger uploads settle at once.
- **Cause:** cancellation relied on destroying the body stream to reject the upload. An empty `Readable` has already ended by then, so destroying it emits nothing, and a request still waiting for its tunnel emits nothing when destroyed either.
- **Instead:** the abort listener rejects the upload's promise itself, then the upload destroys its own agent, which closes the pending tunnel. Test with an empty file as well as a non-empty one.
- **Found in:** [RFC 0056 runtime](../rfc/0056-outbound-http-proxy.md#runtime), `services/studiod/src/tos-upload.ts`, 2026-12-01.

## undici cannot destroy a pool once close() has started

- **Symptom:** a request still running on a proxy pool that a settings change superseded survives studiod shutdown, even though shutdown destroys every pool it knows.
- **Cause:** `Agent.close()` clears its client map before the clients finish, so a later `destroy()` on the same pool has nothing left to abort.
- **Instead:** never `close()` a pool that may still be used. Count each request on its pool until its handler ends it, keep a superseded pool draining, and `destroy()` it once the count reaches zero or at shutdown. An abort signal alone is not enough: a `CONNECT` still waiting for the proxy's answer does not see the request's signal, so after `close()` the tunnel stays open past shutdown. Every routed `fetch` still carries one manager-wide `AbortSignal` (combined with the caller's through `AbortSignal.any`) that shutdown aborts. A test that awaits shutdown should attach its rejection handler first, because destroying a busy pool takes an I/O turn.
- **Found in:** [RFC 0056 runtime](../rfc/0056-outbound-http-proxy.md#runtime), `services/studiod/src/outbound-http.ts`, 2026-12-01.

## Node's own debug output prints proxy logins and credential store output

- **Symptom:** with `NODE_DEBUG=http,https`, stderr shows the parsed proxy settings with the Basic token and the full `CONNECT` request with `Proxy-Authorization`. With `NODE_DEBUG=stream`, it shows every buffer the Keychain or Credential Manager command returns through its stdout pipe, and with `child_process`, every child's command line and environment.
- **Cause:** Node's debug logging dumps data verbatim, outside any redaction studiod applies, and more sections do so than the obvious network ones. A list of known-bad sections kept missing one.
- **Instead:** allow, do not deny. The launchers pass on only `esm`, `module`, `module_hooks`, `source_map`, `timer` and `worker`, compared literally, and a daemon started directly checks the same list (`services/studiod/src/native-debug.ts`). While anything else is set, the system credential stores do not run their command, and the proxy manager neither reads the store nor uses an authenticated route. Test with real child processes and a control run that shows the leak.
- **Found in:** [RFC 0056 storage and credentials](../rfc/0056-outbound-http-proxy.md#storage-and-credentials), `runtime/studiod-env.ts`, 2026-12-01.

## A transport diagnosis does not settle a synchronous generation call

- **Symptom:** an image submission ends with an unknown result and no indication of a DNS, proxy, TLS or service error.
- **Cause:** Node wraps transport failures under `fetch` errors, and forwarding those exceptions could expose URLs and credentials. The staged intent only proves that a call may have started.
- **Instead:** map known causes and verified HTTP statuses to safe details before crossing the adapter boundary. Keep ambiguous submissions unknown and retain the staged intent so the runner avoids a repeat charge. Test the structured job error and the single request count with a fake provider.
- **Found in:** [RFC 0028 connection diagnostics](../rfc/0028-agent-and-provider-registries.md#connection-and-submission-diagnostics), `packages/generation/src/providers/transport.test.ts` and `services/studiod/src/providers.test.ts`.

## A working encoder can reject the export's frame size

- **Symptom:** a two-second phone export never shows Exported, even though other timeline exports finish promptly.
- **Cause:** NVENC passes the generic 256×256 trial but rejects the resolved 108×192 output below its device minimum in about 265 ms. Waiting for success hides this terminal failure as a 30-second browser timeout.
- **Instead:** after probing rotation and planning the output, trial the selected device at the actual dimensions and frame rate, with the driver enforcing its minimum/maximum limits. Cache by output shape as well as executable and priority. Fall back to software for incompatible frames, and retry a later hardware failure once in software with the same document, output and cancellation signal. Rebuild the encoder-specific graph/options, await process closure before replacing partial output, preserve monotonic progress, and log the encoder used. Never retry cancellation or a software failure.
- **Found in:** [RFC 0050 Windows export correction](../rfc/0050-clip-transforms.md#windows-export-and-label-acceptance-2026-11-25), `encoders.test.ts` and `timeline-render-execution.test.ts`.

## Independent crop origin and size rounding can cross the frame edge

- **Symptom:** a half-frame crop at 0.5 on a 1001-pixel source compiles to origin 501 and width 501.
- **Cause:** rounding the normalized origin and width separately can add a pixel beyond the source boundary.
- **Instead:** round and clamp both edges, then subtract the rounded left/top from right/bottom. Regress the odd-sized source and a partial crop whose far edge rounds up.
- **Found in:** [RFC 0050 review corrections](../rfc/0050-clip-transforms.md#step-a-review-corrections-2026-11-15), `timeline-render.test.ts`, 2026-11-15.

## Animated FFmpeg dimensions do not reconfigure every downstream expression

- **Symptom:** a slow crop drifts over 13 px after a dynamic scaler, or an animated overlay moves but keeps its first width.
- **Cause:** `crop` caches expression `iw`/`ih` when configured; `geq` also retains its configured output dimensions. Upstream `scale=eval=frame` does not update those assumptions.
- **Instead:** use fractional `geq` sampling for animated crop windows, and apply overlay alpha before its animated scaler. If a fixed crop follows an animated scaler, calculate coordinates from explicit animated dimensions rather than cached `iw`/`ih`. Check position, size and alpha together at the endpoints and midpoint with real FFmpeg frames.
- **Found in:** [RFC 0050 S1 export spike](../rfc/0050-clip-transforms.md#s1-decision-maintainer-approved-2026-11-15), 2026-11-15.

## Timestamp rounding can delay a hold key by one frame

- **Symptom:** after a speed change, an exported hold key changes one frame later than the shared evaluator.
- **Cause:** `AVTB` timestamps have microsecond precision; a frame at one-third of a second can reach an expression as 0.333333, before the exact key boundary. Dividing source milliseconds by speed can also differ from the frame clock by one floating-point ULP.
- **Instead:** sample transforms on the output frame index divided by fps (including the overlay's first-frame offset), and use a nanosecond tolerance only for segment-boundary comparisons. Keep interpolation on the exact frame clock. Regress hold boundaries at both 3× and 0.3×, including held source frames after a very short trim.
- **Found in:** [RFC 0050 step a](../rfc/0050-clip-transforms.md#step-a-implementation-measurements-2026-11-15), `timeline-render.test.ts`, 2026-11-15.

## Sampler constants must match pixel depth and range

- **Symptom:** fitted bars acquire a colour cast when an animated crop reads a high-depth RGB image.
- **Cause:** `geq` can preserve negotiated high-depth YUV planes, while black/neutral/opaque values 16/128/255 describe eight-bit limited-range pixels.
- **Instead:** normalize the animated sampler input to eight-bit limited range, retaining alpha where present. Regress a 16-bit RGB source and inspect the fitted bars after encoding.
- **Found in:** [RFC 0050 step a](../rfc/0050-clip-transforms.md#step-a-implementation-measurements-2026-11-15), `timeline-render.test.ts`, 2026-11-15.

## Encoder pipe failure does not prove process closure

- **Symptom:** cancelling a render stuck in `seek` fails with EBUSY on its partial MP4, leaves a locked temporary directory, and rejects the serial render queue on Windows.
- **Cause:** killing ffmpeg can reject the encoding promise through stdin's error event before the child closes. Awaiting that rejected promise therefore does not wait for the output handle to be released; Chrome's abort close was also started without awaiting it before cleanup.
- **Instead:** track encoder `close` independently of encoding errors and share an awaited Chrome close promise. Remove partial output only after both close, with bounded Windows EBUSY/EPERM retries; catch a permanent cleanup failure so the cancelled job cannot strand subsequent jobs. Regress stdin error and process exit before close, delayed Chrome closure, and a cleanup failure, while retaining the real stuck-seek queue test.
- **Found in:** [render cancellation regression](../../packages/generation/src/providers/render/render-cancellation.test.ts), [RFC 0022 render teardown](../rfc/0022-windows.md#7-render-provider), 2026-11-13.

## A sidechain compressor alone gives no fixed ducking depth

- **Symptom:** auto-ducking lowered music by a different amount for every shot, and by almost nothing under quiet dialogue.
- **Cause:** `sidechaincompress` reduces gain by (key level − threshold) × (1 − 1/ratio), so its depth follows the speaker's loudness rather than the author's chosen amount. It has no range parameter.
- **Instead:** gate the key at the noise floor, raise it and cap it (`agate`, `volume=30dB`, `asoftclip=type=hard`) so quiet and loud speech drive the compressor alike; an uncapped boost keeps loud keys above threshold long after speech stops. Then compress a copy hard (ratio 20, threshold −60 dBFS) and blend it with the dry signal at `1 − g` and `g`, where g = 10^(−depth/20). Under speech the copy is nearly silent and the mix sits at g; with a silent key the copy equals the dry signal and the blend is unity. Pad the music bus to the export length so the compressor never runs out of input, and skip the sidechain entirely when nothing can key it. Measure the music band with band-pass filters on a real render.
- **Found in:** [RFC 0024 Pack C](../rfc/0024-timeline-editing.md#pack-c-audio-polish-2026-12-15), `timeline-audio-polish.ts` and `timeline-audio-polish.test.ts`, 2026-12-15.

## loudnorm changes the sample rate

- **Symptom:** a loudness-normalized export carries 192 kHz audio into the AAC encoder and padding filters.
- **Cause:** single-pass `loudnorm` upsamples to 192 kHz internally for true-peak detection and outputs at that rate.
- **Instead:** follow `loudnorm` with `aresample=48000` before `apad`/`atrim` and the encoder. It also measures 100 ms blocks over a 3 s window: shorter input produces NaN (the AAC encoder then refuses it) and a partial final block is dropped. Pad the input with `apad=whole_dur` to at least 3 s and a whole block, then `atrim` back to the exact length. Check integrated loudness with `ebur128` on the real output, and test a 2 s silent AAC clip and a length that is not a whole block.
- **Found in:** [RFC 0024 Pack C](../rfc/0024-timeline-editing.md#pack-c-audio-polish-2026-12-15), `timeline-audio-polish.test.ts`, 2026-12-15.

## Analysis of a timeline clip must read its pinned version

- **Symptom:** silence removal could cut a clip at pauses found in a newer version of its source node.
- **Cause:** `media.analyze` resolved the node's current main slot, while timeline clips pin an earlier `assetVersionId`.
- **Instead:** pass the clip's `assetVersionId`; the service accepts it only when that slot has held the version (a `slot_revisions` row) and refuses others with `not_found`.
- **Found in:** [RFC 0024 Pack C](../rfc/0024-timeline-editing.md#pack-c-audio-polish-2026-12-15), `media-tasks.ts` and `gateway.test.ts`, 2026-12-15.

## Per-clip frame rounding drifts the picture across many cuts

- **Symptom:** after removing 50 pauses, the picture ran 14.7 frames (about half a second) behind its sound by the end of the clip.
- **Cause:** each main-track clip was trimmed to its own duration after `fps`, which keeps every frame that starts before the end and so rounds every clip up; concatenation added the excess per cut, while audio used exact `adelay` positions.
- **Instead:** count each clip's frames from absolute timeline boundaries (`round(end·fps) − round(start·fps)`, `trim=end_frame`) and put `xfade` offsets and durations on the same frame grid. The error then telescopes to at most half a frame however many cuts there are. Two more conditions: pad each clip with `tpad=stop_mode=clone:stop=-1` before `trim=end_frame` (a fixed pad runs out when a low-rate source's last frame comes early), and give concat output fresh timestamps with `setpts=round(N/(fps*TB))` (concat treats a one-frame input as zero-length; unrounded microsecond timestamps at 24 fps put overlays one frame off). Test with alternating solid-colour clips whose lengths are not frame multiples and compare every colour change with its ideal frame.
- **Found in:** [RFC 0024 Pack C review corrections](../rfc/0024-timeline-editing.md#review-corrections-2026-12-15), `timeline-render.ts` and `timeline-audio-polish.test.ts`, 2026-12-15.

## Closing the Baku client leaves a separate daemon group

- **Symptom:** cancellation ends the CLI but a Blender daemon stays alive and a subsequent cleanup can start another daemon.
- **Cause:** Baku 0.6.1 starts its own session leader. A normal CLI invocation can auto-start a daemon when none answers.
- **Instead:** use a short private runtime root, identify the session group by its socket, pass `--no-start` after the ping and attempt shutdown with its own deadline even after abort. Reap surviving groups before removing the root. For WebM checks use the alpha tag and libvpx decoding since native VP9 probing can report yuv420p.
- **Found in:** [Baku session tests](../../packages/generation/src/providers/baku/baku.test.ts), [RFC 0028](../rfc/0028-agent-and-provider-registries.md#optional-local-baku-phase-1).

## A steady tone reads as rhythm to an energy-flux onset detector

- **Symptom:** beat detection on a plain 440 Hz tone answered 120 BPM with a full beat grid at 0.94 confidence.
- **Cause:** a 10 ms hop at 8 kHz holds 4.4 cycles of 440 Hz, so per-frame energy ripples by a fraction of a decibel in a fixed pattern. Normalizing the onset envelope by its standard deviation blew that ripple up into perfectly periodic "onsets".
- **Instead:** subtract an absolute margin (1 dB) from the log-energy flux before rectifying and normalizing, so only real attacks survive, and keep a steady-tone case beside the silence and short-clip cases in the tests.
- **Found in:** [RFC 0024 markers, beats and library audio](../rfc/0024-timeline-editing.md#markers-beats-and-library-audio-issues-2729-2026-12-15), `assets/src/beats.ts` and `beats.test.ts`, 2026-12-15.

## White fades use asymmetric picture weights

A symmetric preview left a red cast halfway through a red-to-blue white fade. FFmpeg counts progress down and uses different smoothstep thresholds for each shot. The outgoing picture reaches zero at 20% elapsed. At halfway the mix is about 34.2% incoming and 65.8% white. Check both colors at several times, decoding on a consistent scale because FFmpeg uses luma 255 for white even on limited-range video. See [RFC 0024, picture adjustments](../rfc/0024-timeline-editing.md#picture-adjustments-and-transitions-issue-46) and [the export tests](../../packages/assets/src/timeline-render.test.ts).

## All-intra proxies need encoder-specific GOP flags and the demux time base

- **Symptom:** an all-intra NVENC trial with the export profile plus `-g 1` failed, and a passthrough encode moved frame starts by up to 8.33 ms, so proxy frames no longer mapped one to one onto source frames.
- **Cause:** NVENC expresses intra-only as `-g 0`, not `-g 1`. `-fps_mode passthrough` keeps every frame but still rescales timestamps into the encoder's default time base unless it is told to keep the demuxer's.
- **Instead:** use `intraArgs()` (`-g 0 -bf 0` for NVENC, `-g 1 -bf 0` otherwise) and always pair passthrough with `-enc_time_base:v demux`; then check the output, not the command: every packet a keyframe, the frame count of the range, and each mapped frame start within 0.5 ms (`checkScrubProxy`).
- **Found in:** [RFC 0024 scrub proxies](../rfc/0024-timeline-editing.md#amendment-scrub-proxies-edit-perf-phase-2-2026-12-19), `packages/assets/src/scrub-proxy.ts` and `encoders.ts`, 2026-12-19.

## Compare keyframe gaps in whole microseconds

- **Symptom:** a source with keys exactly 1.10 s apart classified as slow, past a cut that is meant to include 1.10 s.
- **Cause:** ffprobe prints `pts_time` in seconds with microsecond precision; parsed as doubles, `4.4 - 3.3` is `1.1000000000000005`.
- **Instead:** round each timestamp to whole microseconds before subtracting, and compare against the threshold in the same units (`classifyScrub`).
- **Found in:** [RFC 0024 scrub proxies](../rfc/0024-timeline-editing.md#amendment-scrub-proxies-edit-perf-phase-2-2026-12-19), `packages/assets/src/scrub-proxy.ts` and `scrub-proxy.test.ts`, 2026-12-19.

## Interchange frames must replay the render's fold, not its rounding alone

- **Symptom:** an OTIO cut lands a frame away from the rendered cut, or an overlay starts one frame early, even though each boundary is rounded to the nearest frame.
- **Cause:** the renderer does not round every boundary the same way. Main-track clips advance by whole frame spans and a transition re-anchors at the next clip's rounded start, overlays start at `ceil`, and the program length is `ceil`. A source that runs out inside a transition handle is held on its last frame.
- **Instead:** take every frame from the shared helpers in `packages/assets/src/frame-grid.ts` and replay the same fold in the mapping. Compare the mapping with `planTimelineRender` output (xfade offsets, overlay first frames) at the NTSC rates, and report a held tail instead of shortening the clip.
- **Found in:** [RFC 0058 Phase 1.4](../rfc/0058-timeline-editor-roadmap.md#phase-14-implementation), `packages/assets/src/interchange/ir.ts` and `interchange.test.ts`.

## A caption's font size is not its em size

- **Symptom (avoided):** estimating caption width as font size times glyph advance came out 13 to 23% too wide in four fonts, which would report overflows that do not exist.
- **Cause:** libass scales a font so that `usWinAscent + usWinDescent` from its OS/2 table equals the ASS font size. The em is smaller than that.
- **Instead:** multiply advances by `unitsPerEm / (usWinAscent + usWinDescent)`, and check against a real render. Without readable metrics, say so; do not guess.
- **Found in:** [RFC 0058 2.3](../rfc/0058-timeline-editor-roadmap.md), `packages/assets/src/font-metrics.ts` and `timeline-qc-captions.test.ts`.

## freezedetect never closes a freeze that runs to the end

- **Symptom (avoided):** a still picture at the end of an export would be missing from its frozen spans.
- **Cause:** FFmpeg logs `freeze_start` but no `freeze_end` when the file ends first. `blackdetect` does log its last span.
- **Instead:** close an open freeze at the file's duration.
- **Found in:** [RFC 0058 2.3](../rfc/0058-timeline-editor-roadmap.md), `packages/assets/src/timeline-qc-log.ts`.

## Chrome can start once without WebGL on a machine that has it

- **Symptom:** one scene render failed on `macos-15` with `A WebGL context could not be created. Reason: OES_packed_depth_stencil support is required`, 15 seconds after its start. The other scene and blockout renders of the same run passed.
- **Cause:** not established. Every render starts its own Chrome, and only that one had no usable context, so the runner does have WebGL.
- **Instead:** the render provider starts Chrome again, three starts in all, but only until the page has defined `window.vis`. A context that is missing or lost later, such as in `seek`, fails the render. It does so only when every error of the page is three.js reporting the missing context; any other error is kept and fails at once. Check for a cancelled job before each start. Do not skip such tests or probe first: a probe passes and the next start can still fail. `--disable-3d-apis` reproduces it.
- **Found in:** `packages/generation/src/providers/render/index.ts`, 2026-12-29.
