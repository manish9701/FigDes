---
name: figdes-motion
description: Author and verify editable FigDes product demo animations, multi-beat Figma Motion timelines, and motion preview exports.
---

# FigDes Motion

Use the FigDes plugin and its `figdes_use_figma` builder when a request calls for editable motion in the open design file. Read [figdes-use](../figdes-use/SKILL.md) for targeting and transaction behavior. Use `animateSequence` for a simple staggered entrance. Use `animateTimeline` for walkthroughs, product demos, and scenes with several timed changes.

## Plan the story before writing tracks

- Identify the single action or result a viewer should understand. Give each beat one job. A short demo often establishes the screen, directs attention to an action, reveals its result, then holds long enough to read it.
- Inspect the actual frame and target layer IDs. Resolve them together and confirm that they belong to the same top-level frame. For an existing screen, animate a duplicate when the request calls for a new demo variant.
- Keep UI structure editable with Auto Layout. Animate a nested wrapper for a pan or zoom so its children keep their layout and text stays editable. Pair X and Y scale tracks for uniform zoom.
- Keep important text still through reading holds. Reserve large movement for a change of focus. For reduced-motion delivery, author a separate opacity-based variant with the same information and reading time.

## Write and verify

Call `figdes.animateTimeline({durationMs, beats, tracks})` inside one mutating `figdes_use_figma` transaction. Each beat is `{timeMs, label}` and names a review moment. Each track is `{node, property, keyframes, replaceExisting?}` and owns one property on one layer. Keyframes contain `{timeMs, value, easing?}`. Opacity values are between 0 and 1. Translation in pixels and rotation in degrees are offsets from the resting layout. Scale values are positive multipliers.

A 5.5-second reveal can give a result layer opacity keyframes at 0 ms (0), 2100 ms (0), 2500 ms (1, `EASE_OUT`), and 5500 ms (1). Mark the setup, reveal, and reading hold in `beats`. Without a later movement request, extending the timeline holds the final value. Use repeated values for stable intervals and `HOLD` for intentional jumps at the endpoint. For custom pacing use `{type:"CUSTOM_CUBIC_BEZIER", easingFunctionCubicBezier:{x1:0.25,y1:0.8,x2:0.5,y2:1}}`.

The builder preflights conflicts before writing. Pass `replaceExisting: true` only for tracks the user intended to replace. The requested duration is a minimum for an existing timeline. Review beats are metadata in the result. If the builder reports Motion unavailable, stop the native write and report the blocker.

Check the returned duration, track count, and changed layers. A static export only shows one state. For a visual check, export a low-resolution GIF from the top-level frame with its native `exportAsync` API and inspect the frames at the marked beats. Use MP4 for the final shareable video when requested. Inspect that the action and result are visible, text stays readable, and the final hold has enough time. Report which checks used rendered frames and which used keyframe readback.
