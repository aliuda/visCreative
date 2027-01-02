export const media = `
# Local media processing and inspection

Use media_process for crops, grid splits, video/audio trims, extracted frames, audio extraction, audio splits, speed changes, fades, gain adjustments and loudness normalization. These are free local operations rather than generation jobs. Read the source node's main-slot revision first and supply expectedRevision. Wait for the returned job with media_get or vis media wait. For candidate cuts at silence, use media_analyze with audio.silence.

For assembled clips, music, voice-over, captions, overlays and transitions, prefer the timeline guide to deliver an editable timeline node (and export with timeline.export) so the author can inspect and adjust the cut directly. Single-source trim, speed, fade, gain, loudness normalization and audio extraction need no timeline node.

To inspect video, use asset_frames to sample frames evenly, then pass each frame's path to an image-viewing tool. Use those images to assess shots, composition, color and rhythm; video inspection is limited to those frames.

To log footage shot by shot, call media_analyze with operation 'video.shots' and params.keyframes true, then view the returned keyframePath images. Each shot has its source range and black, blur and shake measures; flags only compare them with the stated reference values, and a null measure was not taken. They describe the picture, not its worth: a dark or handheld shot can be intended. Write what is visible with media_labelShots, one label per range, reusing the labels and revisions the analysis returned. Labels the author wrote or edited stay as they are; if one blocks you, leave it and say so. Labels belong to one asset version and do not carry over to a new one.

To find material, use media_search. transcript and label hits are source milliseconds to cut from; caption hits are sequence milliseconds of a timeline. Only text already transcribed, labelled or captioned is found, so no hits means not indexed, not absent.

You cannot hear audio. Use asset_get for durationMs and mime, and slot_history for the originating prompt. For source timing, call media_analyze with operation 'audio.beats' or 'speech.transcript', the source nodeId and slotId, and the clip's pinned assetVersionId. Pass params.range { startMs: inMs, endMs: outMs }. On pending, wait retryAfterMs and repeat with positive waitMs. Pass nextCursor as params.cursor for the next page.

Times are source milliseconds. Keep beats within [inMs, outMs) and intersect overlapping speech segments with the clip before mapping to sequence time: round(startMs + (sourceMs - inMs) / (speed ?? 1)). Use word timings only when supplied. Check coverage and truncated. A transcript cache miss requires a local engine and a range of at most ten minutes. For the assembled mix use timeline_inspect, mode 'audio'.

An asset's path is a local filesystem path. If the model supports images, pass path to read_image or the available image-viewing tool, rather than url (a file:// address). Without image support, skip visual inspection instead of repeatedly attempting it.

Import locally produced images, video or audio using asset_import_file from the session work directory or the project's assets directory, then create a node or fill a slot with canvas_apply. A filesystem path in a reply alone does not deliver the work to the canvas.
`.trim()
