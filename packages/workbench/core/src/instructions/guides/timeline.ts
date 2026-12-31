export const timeline = `
# Timeline editing and export

For assembling shots, music, voice-over, sound effects, captions, transitions, logo or sticker overlays and picture-in-picture, prefer delivering a native kind: 'timeline' node with canvas_apply node.create (usually with content.timelineFrom in shot order) or editing an existing timeline, then export from it when a finished file is needed. A timeline lets the author understand the current edit—its shots, timing, pacing and tracks—at a glance and make direct adjustments without re-running the whole pipeline. When a cut includes bespoke motion graphics or effects outside timeline capabilities, render those segments as clips (for example via the code-render guide) and place them on the timeline so the full edit stays inspectable and editable on the canvas. Editing uses local processing and does not submit generation jobs. For a single crop, trim, speed change or audio extraction, use the media guide instead.

Read the main slot's { type: 'timeline', doc } with canvas_get. Use canvas_apply with timeline.patch for incremental edits or timeline.set for a whole document. Both require slotId and expectedRevision. On revision_conflict, reread and rebuild the change.

Before writing, call timeline_validate (vis timeline validate) with { slotId, expectedRevision, ops } or { doc }. Set returnDoc to true to inspect the result. Check writable for write errors and valid for known export blockers too, including missing files or fonts. Warnings do not block either operation. This check never saves or renders. To commit a patch, send the same slotId, expectedRevision, ops and optional linkCaptions in one canvas_apply operation with op: 'timeline.patch'. The server applies 1–100 edits in order and writes one revision. A failed edit or invalid result aborts the whole batch. Check the error's zero-based opIndex and field path when available.

## Verify and review

Read the timeline and note its revision, then run timeline_validate with the same candidate and inspect it with timeline_inspect before committing. If writable, use canvas_apply. If the result has reviewRequired, submit the same doc or ops with timeline_propose and baseRevision equal to the revision. Do not poll or re-propose unchanged work. The author decides whether to accept it.

The author can leave timed review comments on a timeline. When asked to address feedback, read them with timeline_comment_list and pass the threadId of each one you handled as commentThreadIds in timeline_propose. You cannot resolve a comment; the author does.

## Verify a cut

Validate with returnDoc, then call timeline_inspect on the candidate doc before writing. Compare it with the saved { nodeId, slotId, revision } or a snapshotId. After an authorized edit, inspect the revision returned by canvas_apply at the same times. Inspection uses the export graph and creates no nodes.

Use mode: 'frames' with atMs (1–16 sequence times) to check cuts and captions, or 'sheet' with count (2–24) and optional range for an overview. Open the returned paths with your image tool. Use frameStartMs for the actual frame time. On pending, wait retryAfterMs and repeat with a positive waitMs (default 20000), pinning source.revision for a saved cut.

Mode 'audio' measures the final mix before encoding. Use the windows and silences to locate changes. fullScaleSamples counts samples at the limiter ceiling. It cannot tell you whether the input clipped. A truePeakDbtp above zero means the encoded file may clip. Treat these as measurements and ask the author about targets. For source beats and speech, see the media guide.

## Patch ops

Each op has a kind. For example, split a shot and reduce the volume of its second half with [{ kind: 'clip.split', clipId: 'shot', offsetMs: 1000, newClipId: 'tail' }, { kind: 'clip.update', clipId: 'tail', fields: { volume: 0.5 } }]. Use actual clip IDs. Give new tracks and clips your own id when later ops refer to them. Preview-generated IDs are temporary.

- clip.insert takes source { nodeId, assetVersionId? }, optional trackId and clip fields. Omitting assetVersionId pins the current main version at write time. Omit inMs and outMs for the whole source or 3000 ms for images. Use index on the main video track and startMs elsewhere.
- clip.split takes atMs on the timeline or offsetMs from the clip start. clip.trim takes inMs and outMs in source time or durationMs in timeline time. clip.update can change fades, volume, speed, crop, overlay, color, transform, opacity or the pinned assetVersionId of the same node. null clears speed, crop, color, transform or opacity. Objects replace the entire field.
- clip.move takes index on the main video track or trackId and/or startMs on overlay and audio tracks of the same kind. clip.delete removes a clip.
- transition.set takes clipId and transition or null. Main video start times update automatically. A clip that becomes first loses its transition. Other transitions must still fit after editing.
- track.add takes trackKind (video, overlay, audio or text) and an optional index within the group. track.update takes trackId and fields. track.delete removes the track and all its clips.
- text.add takes startMs, durationMs, text and optional trackId and style. It creates a text track when needed. text.update takes clipId and fields. text.delete takes clipId.
- output.set takes output and/or loudnessTargetLufs. Use null to clear a setting.

## Assembly and sources

timelineFrom image items may be { nodeId, durationMs } for a display length of 500–30000 milliseconds. Assemble a script in shot order using each shot's newest video result (largest nodeId, because ULIDs sort chronologically), otherwise its first frame with durationSec converted to milliseconds; skip shots with neither result.

The version: 1 document supports 1 video track, 2 overlay tracks, 4 audio tracks, 200 clips per track (50 per overlay track) and 30 minutes total. Order tracks as the video track, then overlay tracks bottom to top, then audio tracks. Tracks have id, kind, muted, volume, clips and an optional name. Name audio tracks by purpose, such as Music, Effects or Voice-over. Video tracks accept video and images; audio tracks accept audio or a video's audio. Copy source: { nodeId, assetVersionId } from the source node's current main slot to pin that version: regeneration then leaves existing edits unchanged.

Clips have unique IDs and startMs, inMs, outMs, volume, fadeInMs and fadeOutMs. Times are integer milliseconds; volume is 0–2. Each fade is at most 10 seconds and both fades fit within the clip. Image clips have inMs: 0 and display for 0.5–30 seconds. Video clips run continuously from zero, with overlap only for transitionIn. Audio clips are sorted by startMs and do not overlap within a track.

## Speed and transitions

speed is 0.25–4 with up to two decimal places, defaulting to 1, for video or audio sources. Omit speed for images, including speed: 1. inMs/outMs stay in source time; timeline length is round((outMs - inMs) / speed). Audio preserves pitch. Fades use timeline milliseconds and fit within the adjusted length.

From the second video clip onward, transitionIn can be { kind: 'crossfade' | 'dip' | 'slideleft' | 'slideright' | 'wipeleft' | 'wiperight' | 'wipeup' | 'wipedown' | 'fadewhite', durationMs: 200–2000 }. Set startMs to the preceding rounded end minus the transition duration. Each transition fits both adjacent clips; a clip's incoming and outgoing transitions together fit its length. First video clips and audio clips have no transitions. Original sound crossfades automatically during overlap; clip fades serve a different purpose. Recalculate subsequent video startMs values after speed or transition edits (timeline.patch does this for you); independent audio stays in place and remains non-overlapping.

## Overlays (logos, stickers and picture-in-picture)

Overlay tracks ({ id, kind: 'overlay', muted, volume, clips, optional hidden }) draw images or videos above the video track and below text. Overlay clips are sorted by startMs and do not overlap within a track; gaps are allowed and they never take transitionIn. An overlay image may last from 500 milliseconds up to the whole timeline (inMs: 0, outMs is the display length); the 30-second limit applies only to images on the video track. An overlay video is picture-in-picture: inMs, outMs and speed follow the video-track rules, and its sound plays at clip volume × track volume. hidden hides only the picture; to silence a picture-in-picture, set the overlay track's muted to true or the clip volume to 0. Example, shot 3 in the bottom right during shot 1: an overlay track with shot 3 at shot 1's startMs, outMs no longer than shot 1, overlay: { x: 0.8, y: 0.8, width: 0.33, opacity: 1 }. The editor preview plays one overlay video at a time; export renders every overlay.

Transparent WebM from the render provider keeps alpha on overlay tracks in preview and export. Read the code-render guide and pass transparent: true for motion graphics; use the provider instead of launching Chrome inside the sandbox. Transparent main-track clips composite over black.

Every overlay clip needs overlay: { x, y, width, opacity }. x and y are the overlay's centre as fractions of the output width and height (0–1, three decimals); width is the overlay width as a fraction of the output width (0.02–1); height follows the cropped source aspect ratio; opacity is 0–1 with two decimals. Example, a logo in the top right for the whole film: overlay: { x: 0.9, y: 0.1, width: 0.12, opacity: 1 } with startMs: 0 and outMs equal to the timeline length. On overlay clips fadeInMs and fadeOutMs fade the picture and, for videos, the sound. Overlays stay at absolute times: unlike captions, do not move them when shots move unless the user asks. Other clips must not have an overlay field.

## Picture adjustments

clip.insert and clip.update accept static color: { exposure?, contrast?, saturation?, warmth? } on main and overlay pictures. Each channel ranges from -1 to 1, neutral 0. Positive values brighten, increase contrast, boost saturation and warm respectively. Only main pictures accept transform: { scale?, x?, y? } and opacity (0–1, default 1). After crop and fit, scale about the centre (0.1–2, default 1), then offset by x and y in output widths and heights (-1 to 1, default 0, positive right and down). Uncovered and transparent areas show black. All these values allow up to three decimals. For example, fields: { color: { warmth: 0.2 }, transform: { scale: 0.8, x: 0.1 }, opacity: 0.9 }.

## Crop and transform keys

Main-track and overlay video/image clips may have crop: Animated<CropRect>. Audio clips cannot have crop. A CropRect is { x, y, width, height }, fractions of the source frame after rotation, with at most three decimals. x/y are 0–1, width/height are 0.05–1, and x + width and y + height must not exceed 1. Omitted crop means the full source frame. The main track fits the cropped rectangle to the output, preserving aspect and adding bars when the aspects differ. Overlay height follows the cropped aspect.

Animated<T> is either a plain static T or { keys: [{ t, value, ease }, ...] }. crop animates the entire rectangle; overlay x, y, width and opacity animate independently with the same shape and their existing numeric bounds. Write static values plain, never as one key. Each animated property requires 2–32 keys with strictly increasing integer t values. t is a source time in milliseconds, not timeline time: sourceMs = inMs + (timelineMs - startMs) * (speed ?? 1). Images use source times from 0 to outMs. Moving, trimming or changing speed preserves key times; keys outside the current trim are retained and still shape the curve. Values hold before the first key and after the last key.

ease is 'linear', 'easeInOut' (smoothstep) or 'hold'; the earlier key shapes the segment to the next key. All keys of one crop must keep one aspect ratio in source pixels, within 0.5% tolerance; invalid writes report 'crop keys must keep one aspect ratio'. Cropping with a shrinking rectangle expresses an animated push-in. The 32-key limit applies per property, including keys outside the trim. Invalid writes return the specific validation message and point to this timeline guide; reread the document before correcting a rejected write.

Example: a vertical reframe that pans on a 1920×1080 video. Set doc.output to { width: 720, height: 1280, fps: 30 }. A main-track clip with startMs: 0, inMs: 1000, outMs: 5000 and speed: 2 has this crop (its source keys span two timeline seconds):
{ keys: [
  { t: 1000, value: { x: 0.1, y: 0.1, width: 0.243, height: 0.768 }, ease: 'linear' },
  { t: 5000, value: { x: 0.6, y: 0.1, width: 0.243, height: 0.768 }, ease: 'linear' }
] }

Example: a slow push-in on a still. A main-track image clip with inMs: 0 and outMs: 10000 (omit speed) has this crop; its aspect stays equal to the source:
{ keys: [
  { t: 0, value: { x: 0, y: 0, width: 1, height: 1 }, ease: 'easeInOut' },
  { t: 10000, value: { x: 0.1, y: 0.1, width: 0.8, height: 0.8 }, ease: 'linear' }
] }
These are field examples, not moves applied to new clips. The author's request or author-written skill determines whether to animate and which values to write.

## Text and fonts

doc.textTracks is separate from media tracks, supports 2 tracks and draws above the image; hidden tracks are omitted. A text track is { id, hidden: false, clips } with no kind field, for example:
{ id: 'subs', hidden: false, clips: [{ id: 'c1', startMs: 0, durationMs: 800, text: 'Shot one', style: { preset: 'subtitle' }, fadeInMs: 100, fadeOutMs: 100 }] } Text clips use absolute timeline milliseconds, sorted without overlap within a track. Each has id, startMs, durationMs (at least 200), text, style, fadeInMs and fadeOutMs. Text is 1–200 characters, at most 3 lines; actual newline characters create lines and there is no automatic wrapping. style.preset is subtitle, variety, cinema or title; overrides include font, sizePct (2–20% of output height), color (#RRGGBB) and position (bottom, middle or top).

Use font_list (font.list) to discover the four built-in fonts and the project's latest font asset versions. Reference a font with { builtin: id } or { assetVersionId }, rather than a file path or node ID. Import user TTF/OTF files with asset_import_file; fonts are assets without canvas nodes, and the user is responsible for licensing. If built-in fonts are missing, ask the maintainer to run pnpm fonts:fetch.

Pass linkCaptions: true to both validation and timeline.patch to apply the editor's caption linkage after each edit. With timeline.set, when moving, trimming, changing speed or changing transitions, shift text whose start lies in the affected video clip by the same displacement so captions follow the original shot, unless the user asks otherwise. Transition overlap belongs to the later clip. Delete linked text when deleting a clip. Independent audio stays put.

## Sound: detach, silences, ducking and loudness

To give a shot's sound its own timing (J or L cuts), add an audio clip with the same source, startMs, inMs, outMs and speed on an audio track that is not muted or ducked, keep clip volume × track volume as before, and set the video clip's volume to 0; no extraction is needed. media_analyze (media.analyze audio.silence) also reads a video's soundtrack; pass assetVersionId to analyze a clip's pinned version, and use intervals ({ startMs, endMs } in source milliseconds) to find pauses. When removing pauses, keep about 120 ms at each word edge and recalculate later video startMs values.

An audio track may have ducking: { enabled, amountDb 3–24 } (default 12): export lowers it by that amount while any un-ducked sound plays (video sound and audio tracks without ducking) and leaves it unchanged when nothing else sounds. doc.loudnessTargetLufs (-30 to -5, for example -14 for streaming or -16 for mobile and podcasts) normalizes the exported mix; omit it to keep the mix level. These are the author's choices: set them when asked, or offer them as options with reasons, rather than applying them by default.

## Markers

doc.markers is optional, at most 500 entries of { id, timeMs, kind: 'cue' | 'beat', label?, color? }: timeMs is integer timeline milliseconds, label is one line of at most 80 characters, color is #RRGGBB. Markers are the author's navigation and snapping aids; export ignores them. Copy existing markers unchanged into every document you write, because a timeline.set without them deletes them. Add or change markers only when asked, for example cue points for planned cuts; beat markers come from the editor's beat detection, so leave them to the author.

## Export and capability boundaries

Export with media_process (media.process), operation: 'timeline.export', params: {}, the timeline nodeId, main slotId and current expectedRevision. To export only part of the cut, pass params: { range: { startMs, endMs } } in integer timeline milliseconds within the duration; the result starts at 0, and its exportOf.range marks it as an excerpt rather than the export of the revision. Add audioOnly: true only when the user wants the mixed sound as an audio node, or quality: 'draft' or 'high' when they ask for a faster preview or a larger master; both combine with range, and otherwise keep params: {}. Wait with media_get (media.get) or vis media wait. The result's exportOf links the source timeline and revision. Keep source shots, timeline and exported film in the same Frame when useful. Text-only exports have a black background with output settings or the default 1920×1080 at 30 fps.

Rotation, skew, flips, masks and keyframed text or audio are unsupported; explain this limit rather than inventing fields. Captions and transitions are authored in the timeline document and rendered by timeline.export, rather than other media.process operations. Describe a result as complete only after processing and inspecting it. If export fails because of the local environment, such as media.captions_unavailable (FFmpeg without the ASS filter), report the error to the user; do not build a substitute export yourself or attach your own file to the export node.
`.trim()
