export const generation = `
# Generation jobs and references

Read providers_list before generating to discover available providers, model IDs, media types, parameter descriptions and defaults. gen_submit normally omits provider and model to use the configured defaults; when specifying them, use discovered IDs. Retain the user's selected node generation model and parameters unless asked to change them; canvas_apply node.setGeneration stores those preferences. For exact charts, typography and motion graphics, read the code-render guide.

## Resolve the target before drafting

Whenever the target or settings change, reread the primary output node (outputIndex 0) with canvas_get and call providers_list with { includeNotices: true, includeNoticeGuidance: true }. Resolve provider and model separately. For each, take the explicit request first, then node.generation, then defaults[kind]. Use the default model only for its own provider. Explicit params win, and saved params apply only to generate. Check the operation and schema.

Only if still unresolved (including a missing or unavailable default in unavailableDefaults or a non-default provider without a model), explain the gap and ask or give a generic media-kind draft. The catalog omits adapter.defaultModels. Never guess one, infer syntax from a family name or discard a resolved target because an unrelated default is unavailable.

Match the provider ID, type, kind and model ID in providers. Join providerTypes[].knownModels by type, kind and model ID together. Explain notices, capability gaps and configured replacements without switching models or parameters. Check referenceInputs.image as an integer and video/audio count, duration, hosting and total limits.

## Model documentation

A model in providers_list may list docs: links to the vendor's official pages, with kind prompt_guide or api_reference. Before writing the first prompt for a model in a session (once per provider type, kind and model ID), open its prompt guide, or its API reference when no guide is listed, and follow the current page over what you remember about that model; vendors revise these pages often. Docs on a model outside the service's known list are the service's general pages for that media kind and may not match it exactly. Read a page with your web tool or with \`curl -sL <url>\` from the shell, and try the other when one fails; vendor pages may show a JavaScript notice and still carry the full text in their HTML. If no link is listed, say so and use general craft for the medium. Call a page unavailable only after trying, and name the URL and what failed (HTTP status, timeout, or no guide text in the response); if the session has no network access, say that instead. Then continue with general craft instead of guessing model-specific syntax. Vendor advice is craft, not taste: the author's direction and their own skills outrank it. Apply what fits in your own words; do not paste vendor text into nodes or replies.

## Keeping shots consistent

Before submitting an image or video of something the project already has:

1. Read entity.list for the characters, scenes, props and style it shows, with their reference images, and look at the images themselves.
2. For a sequence, look at the neighbouring shots the author has kept. Pass one as an input when this image must continue it.
3. Shot-linked targets receive the shot's setting and style images from the server. For any other target, pass them yourself. Do not pass images the author has set aside.
4. When references compete for the model's limit, keep what the author asked for first, then the picture that fixes the layout, then what this shot must continue, then characters, scene and props, and style samples last. Say in the prompt what each image is for, such as identity, setting, layout or style.

If an established character or scene has no reference image, say so in one sentence and offer to make one. Go on when the author has already told you to; a missing reference is a warning, not a stop. Never generate reference images nobody asked for.

The receipt and gen_get return references: used lists what was really sent, in order and with prompt numbers, the setting each image came from, and automatic for those the server added; dropped lists setting images left out at the model limit; missing lists the shot's settings without an image. Tell the author about dropped or missing ones that matter to the result.

## Generating again

A node's current version names its job in slots[].source.jobId. For another take with nothing changed, call gen_regenerate with that jobId: it keeps the model, parameters, prompt and exact reference versions. It is a new paid job. To change something, read references.used from gen_get and the prompt and parameters from slot_history, change only what the author asked for, and submit with each used input in the same order, first and last frames in frames. Leave a reference out only when the author wants that or it conflicts with the change. A job whose result is unknown cannot be regenerated by you: the author decides, because it may already have been charged.

## References and operations

Reference a node's media in a prompt as {{ref:<nodeId>}}. Include that node's media slot in generation.submit.inputs. The server resolves markers for this submission, with numbering separate for each media type in input order, matching the UI chips. Prefer markers to handwritten vendor identifiers so reordering stays correct. Check that the selected model supports each reference media type, including video and audio.

Read the selected model's referenceInputs from providers.list for image counts, timed video/audio limits (max, minMs, maxMs, totalMs) and any combined total count. A model accepts video references only when referenceInputs.video is present; never infer support or reuse another model's limits. Read each pinned asset's duration and metadata before submitting, and check count, each clip's duration and their sum against those discovered limits. Do not hard-code limits from a guide.

For models whose referenceInputs.video.requiresHosting is true, videoReferences: hosting_required means the author must configure Media hosting and its secret in Generation services settings first. Tell them before submitting; agents cannot read or change hosting settings. Models without requiresHosting, such as local reference-capable models, do not need hosting even when videoReferences is hosting_required. With hosting configured, a reference clip leaves the machine for the author's bucket and the vendor receives a temporary readable link. Reference video duration adds to billed tokens; do not quote an unverified price.

For known Seedance 2.0 models, the server resolves markers to the vendor identifiers \`视频1\` / \`图片1\` / \`音频1\`, numbered separately per media type in content order (video 1 and image 1 may both exist). For known Seedance 2.5 and 2.6 models it resolves them to \`@视频1\` / \`@图片1\` / \`@音频1\`. Keep input content order aligned with any handwritten identifiers; author-written reference names are not rewritten. Custom endpoint IDs keep the legacy marker format because the server cannot infer their model family. Reference images, videos and audio are exclusive with first-frame and first-and-last-frame modes: use auto or reference mode when attaching references. On Seedance 2.5 and 2.6, first-frame and first-and-last-frame jobs accept only the adaptive ratio, so leave ratio empty or adaptive there. Ark refuses uploaded reference images and videos showing real faces on these models; explain a moderation refusal instead of retrying it unchanged.

For generation operations such as upscale, inspect the model's operations through providers.list first. The first input is the subject node's main asset; the result is created beside that subject by default. Generation inputs are slot references: include prompt-source, storyboard and code-text slots as well as media references. Canvas node provenance inputs instead contain node IDs (see the canvas guide). An input may also be { assetVersionId }, a pinned asset version of this project such as a setting's reference image; for shot-linked targets the server appends the shot's setting and style references itself (see the library guide).

## Waiting and recovery

Image, video and audio generation is asynchronous. A result without a target gets its own empty node on the canvas as soon as gen_submit returns; the receipt names that node and its main slot, so you can title, connect or frame it right away. After gen_submit, use gen_get with waitMs; it returns on each status change until succeeded, failed, unknown or cancelled. Successful output fills that node automatically. To retry a failed job, target the empty node's main slot instead of creating another node, and leave empty nodes from failed jobs to the author unless asked to remove them; cancelling removes them. succeeded with missingOutputIndexes means some requested outputs were not produced; tell the user which are missing.

The core cost guardrails apply throughout. quota_exceeded is a stop: the user can raise the Agent daily limit in settings. unknown can mean the external service accepted a job; report uncertainty and stop automatic submission. When recheckable is true, generation.recheck queries that original job. For a timeout or disconnect, retry with the same returned requestId to retrieve the first receipt. For rejected parameters, use the error to correct them instead of repeated probing.

Cancel with gen_cancel. Cancellation does not imply a refund: providerCancelled: false means the external service may still charge. For script batches, read the script guide for plan/start, approval and per-session cancellation rules.
`.trim()
