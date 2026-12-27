const PROPERTIES = ["OPACITY", "TRANSLATION_X", "TRANSLATION_Y", "ROTATION", "SCALE_X", "SCALE_Y"] as const;
const EASINGS = ["LINEAR", "EASE_IN", "EASE_OUT", "EASE_IN_AND_OUT", "HOLD"] as const;

type MotionProperty = (typeof PROPERTIES)[number];
type KeyframeEasing = (typeof EASINGS)[number];

interface MotionTrackOptions {
  property: MotionProperty;
  keyframes: readonly { timeMs: number; value: number; easing?: KeyframeEasing }[];
  replaceExisting?: boolean;
}

interface MotionSequenceOptions {
  preset: "fade-in" | "rise-in" | "scale-in";
  durationMs?: number;
  delayMs?: number;
  staggerMs?: number;
  distancePx?: number;
  reducedMotion?: boolean;
  replaceExisting?: boolean;
}

function near(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));
}

function prepareTrack(node: SceneNode, options: MotionTrackOptions) {
  if (!node || node.removed || !node.parent || node.parent.type === "PAGE") {
    throw new Error("Motion needs an existing layer inside a top-level frame.");
  }
  const { property, keyframes, replaceExisting } = options;
  if (!PROPERTIES.includes(property) || !Array.isArray(keyframes) || keyframes.length < 2 || keyframes.length > 100) {
    throw new Error("Motion needs a supported property and 2 to 100 keyframes.");
  }
  let previousTime = -1;
  const frames: ManualKeyframeInput[] = keyframes.map(({ timeMs, value, easing = "LINEAR" }) => {
    if (!Number.isFinite(timeMs) || timeMs < 0 || timeMs <= previousTime || !Number.isFinite(value) || !EASINGS.includes(easing)) {
      throw new Error("Use increasing, nonnegative times in milliseconds, finite values and a supported easing.");
    }
    if ((property === "OPACITY" && (value < 0 || value > 1)) ||
        ((property === "SCALE_X" || property === "SCALE_Y") && value <= 0)) {
      throw new Error("Opacity must be between 0 and 1. Scale must be positive.");
    }
    previousTime = timeMs;
    return { timelinePosition: timeMs / 1000, value: { type: "FLOAT", value }, easing: { type: easing } };
  });

  if (typeof node.applyManualKeyframeTrack !== "function" || !node.manualKeyframeTracks) {
    throw new Error("Motion is not a supported API in this Figma session.");
  }
  const existing = node.manualKeyframeTracks[property];
  const matches = (track: ManualKeyframeBinding | undefined): boolean =>
    track?.keyframes.length === frames.length && track.keyframes.every((keyframe, index) => {
      const expected = frames[index];
      return expected !== undefined && near(keyframe.timelinePosition, expected.timelinePosition) &&
        keyframe.value.type === "FLOAT" && expected.value.type === "FLOAT" &&
        near(keyframe.value.value, expected.value.value) && keyframe.easing.type === expected.easing?.type;
    });

  const duration = previousTime / 1000;
  // Check timeline access before a batch makes its first change.
  if (!Array.isArray(node.timelines)) throw new Error("Figma did not provide a Motion timeline.");
  const needsTrack = !matches(existing);
  if (needsTrack && existing && replaceExisting !== true) {
    throw new Error(`Layer '${node.name}' already has a ${property} track. Pass replaceExisting: true to edit it.`);
  }
  return (noteMutation: () => void) => {
    const extendTimeline = (): boolean => {
      const timeline = node.timelines[0];
      if (!timeline || timeline.duration >= duration || near(timeline.duration, duration)) return false;
      node.setTimelineDuration(timeline.id, duration);
      noteMutation();
      return true;
    };
    const extendedBeforeWrite = extendTimeline();
    if (needsTrack) {
      const editedFrames = frames.map((frame) => {
        const prior = existing?.keyframes.find((key) => near(key.timelinePosition, frame.timelinePosition));
        return prior ? { ...frame, id: prior.id } : frame;
      });
      node.applyManualKeyframeTrack(
        { type: "PROPERTY", name: property },
        { ...(existing ? { id: existing.id, baseValue: existing.baseValue } : {}), keyframes: editedFrames },
      );
      noteMutation();
    }
    // A first track can create the timeline, which can only be extended after writing.
    const timelineExtended = extendedBeforeWrite || extendTimeline();
    const track = node.manualKeyframeTracks[property];
    const timelineDuration = node.timelines[0]?.duration;
    if (!matches(track) || timelineDuration === undefined ||
        (timelineDuration < duration && !near(timelineDuration, duration))) {
      throw new Error(`Figma did not confirm the ${property} keyframes and timeline duration.`);
    }
    return {
      nodeId: node.id,
      property,
      keyframeCount: frames.length,
      timelineDurationMs: Math.round(timelineDuration * 1000),
      mutatedNodeIds: needsTrack || timelineExtended ? [node.id] : [],
    };
  };
}

function withMotionAccess<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof Error && error.message.includes("not a supported API")) {
      throw new Error("Figma Motion is unavailable in this session. Open the file in Figma Design with Motion access.");
    }
    throw error;
  }
}

export function animateNode(node: SceneNode, options: MotionTrackOptions, noteMutation: () => void) {
  return withMotionAccess(() => prepareTrack(node, options)(noteMutation));
}

function containingFrame(node: SceneNode): SceneNode | null {
  let ancestor = node?.parent;
  while (ancestor && ancestor.type !== "DOCUMENT" && ancestor.type !== "PAGE") {
    if (ancestor.type === "FRAME" && ancestor.parent?.type === "PAGE") return ancestor;
    ancestor = ancestor.parent;
  }
  return null;
}

export function animateSequence(nodes: readonly SceneNode[], options: MotionSequenceOptions, noteMutation: () => void) {
  const { preset, delayMs = 0, durationMs = 280, staggerMs = 45, distancePx = 16, reducedMotion, replaceExisting } = options;
  if (!["fade-in", "rise-in", "scale-in"].includes(preset) ||
      !Number.isFinite(durationMs) || durationMs <= 0 ||
      ![delayMs, staggerMs, distancePx].every((value) => Number.isFinite(value) && value >= 0)) {
    throw new Error("Choose a supported entrance preset and valid durations, offsets, and distances.");
  }
  const [first] = nodes;
  const root = first ? containingFrame(first) : null;
  if (!root || nodes.length > 50 || nodes.some((node) => containingFrame(node)?.id !== root.id) ||
      new Set(nodes.map((node) => node.id)).size !== nodes.length) {
    throw new Error("Choose 1 to 50 distinct layers inside the same top-level frame.");
  }
  return withMotionAccess(() => {
    const plans = nodes.flatMap((node, index) => {
      const start = delayMs + (reducedMotion ? 0 : staggerMs * index);
      const end = start + (reducedMotion ? Math.min(durationMs, 120) : durationMs);
      const track = (property: MotionProperty, from: number, to: number) => prepareTrack(node, {
        property, ...(replaceExisting === undefined ? {} : { replaceExisting }),
        keyframes: [{ timeMs: start, value: from }, { timeMs: end, value: to, easing: "EASE_OUT" }],
      });
      const fade = track("OPACITY", 0, "opacity" in node ? node.opacity : 1);
      if (reducedMotion || preset === "fade-in") return [fade];
      if (preset === "rise-in") return [fade, track("TRANSLATION_Y", distancePx, 0)];
      return [fade, track("SCALE_X", 0.96, 1), track("SCALE_Y", 0.96, 1)];
    });
    const tracks = plans.map((apply) => apply(noteMutation));
    return {
      frameId: root.id,
      preset,
      reducedMotion: reducedMotion === true,
      trackCount: tracks.length,
      timelineDurationMs: Math.max(...tracks.map((track) => track.timelineDurationMs)),
      mutatedNodeIds: [...new Set(tracks.flatMap((track) => track.mutatedNodeIds))],
    };
  });
}
