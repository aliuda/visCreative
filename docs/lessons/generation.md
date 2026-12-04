# Generation lessons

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
