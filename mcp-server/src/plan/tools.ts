/**
 * `plan_screen` — the pre-draw planning tool (spec §30, §31, §32, §38).
 *
 * One call replaces "start drawing immediately". It returns:
 *
 * - the classified primary decision and the composition that follows from it
 * - a 2D composition model with real resolved geometry (§31)
 * - a region program ready to hand to `design_runtime`
 * - the five-pass build plan, each pass naming what it must *not* do yet (§32)
 * - a preview of which product rules the plan is likely to trip
 * - genuine composition alternatives, or none if there is no real trade (§38)
 *
 * It creates nothing. That is the point: the expensive, hard-to-reverse decision
 * happens in a call that costs one message, not an undo.
 */
import { z } from "zod";
import { classifyDecision, planDeckNarrative, planScreen, archetypeFor, isActionBearing, screenName, SCREEN_ARCHETYPES, ARTEFACT_TYPES, isArtefactType, type ExistingShell, type ScreenIntent } from "./planner";
import type { ExistingShellInference } from "../design/composition/derive";
import { notesForPrompt, loadMemory, projectKey } from "../memory/store";
import { resolveProfile, type ResolvedProfile } from "../memory/profiles";
import { bestPattern } from "../design/grammar/matcher";
import { buildCompositionPlan, compositionHolds } from "../design/composition/planner";
import { compositionHintFor, resolveCompositionHintSources } from "../design/skills/composition";
import { buildDesignContext, contextBrief } from "../design/context/design-context";
import { toKnowledge } from "../design/system/component-intelligence";
import { inferComposition, type Composition } from "../runtime/layout";
import { registerPlan } from "./registry";
import type { Session } from "../sessions";

export const PlanScreenArgs = z
  .object({
    sessionId: z.string().max(200).optional(),
    /**
     * The decision this screen exists to support.
     *
     * The only required field. Everything else sharpens the plan, but a screen
     * with no decision behind it is a page, and pages are what turn into
     * dashboards.
     */
    primaryDecision: z.string().min(2).max(200).optional().describe("What the user decides here. A short noun phrase: 'select a model'. May be omitted when archetype implies it."),

    goal: z.string().max(400).optional().describe("What the user is trying to accomplish, in their words."),
    audience: z.enum(["developer", "operator", "engineer", "leadership", "general"]).optional(),
    availableInformation: z.array(z.string().max(120)).max(30).optional().describe("Data you actually have. Named, not assumed."),
    existingPatterns: z.array(z.string().max(120)).max(20).optional().describe("Patterns the file already uses."),
    /**
     * Known components, from find_component.
     *
     * When supplied, regions resolve what they will instance instead of
     * assuming a rebuild: the plan names the component id per region. Omit
     * when nothing suitable was found; the plan still derives, but cannot
     * name its reuse.
     */
    components: z
      .array(
        z
          .object({
            id: z.string().min(1).max(200),
            name: z.string().min(1).max(200),
            description: z.string().max(500).optional(),
            width: z.number().positive().max(20000).optional(),
            height: z.number().positive().max(20000).optional(),
            instanceCount: z.number().int().min(0).optional(),
          })
          .strict(),
      )
      .max(40)
      .optional(),
    desiredComposition: z.enum(["editorial", "instrument", "canvas", "topology", "table", "timeline", "split-view", "spatial", "diagram", "sequence", "comparison"]).optional(),
    name: z.string().max(120).optional(),
    /**
     * Visual direction in words ("technical-editorial", "instrument"...).
     *
     * Recorded on the plan and carried into design_runtime as intent style,
     * where the runtime's presets turn it into spacing, rhythm, alignment and
     * contrast mechanics. A direction that never reaches geometry is decoration.
     */
    visualDirection: z.string().max(120).optional().describe("Visual manner in words. Travels with the plan into the build."),
    /**
     * A known screen archetype ("model-fit", "topology", "runtime"...).
     *
     * Inherits the archetype's objective, decision and template instead of
     * re-deriving them — including its anti-patterns, which is where the value
     * compounds. An explicit primaryDecision still wins; the archetype fills
     * what is missing.
     */
    archetype: z.string().max(120).optional().describe("Known screen archetype, e.g. 'model-fit'."),
    /**
     * `deck` plans a slide deck instead of a screen: the canvas becomes
     * 1920x1080 and every region is a slide. Passed through to design_runtime
     * as deck:true, so plan and build agree.
     */
    format: z.enum(["screen", "deck"]).optional(),
    canvas: z
      .object({
        width: z.number().positive().max(20000).optional(),
        height: z.number().positive().max(20000).optional(),
        grid: z.number().positive().max(200).optional(),
      })
      .optional(),

    /** Plan several decision kinds and compare the resulting compositions. */
    artDirection: z.object({
      visualCharacter: z.string().describe("Character of the design (e.g. premium, dense, airy)"),
      primaryFocalObject: z.string(),
      secondaryFocalObject: z.string().optional(),
      density: z.enum(["low", "medium", "high"]),
      gridStrategy: z.string(),
      spatialRhythm: z.string(),
      surfaceStrategy: z.string(),
      typographyHierarchy: z.string(),
      colorStrategy: z.string(),
      depthStrategy: z.string(),
      interactionEmphasis: z.string(),
      compositionType: z.string().describe("Describe relationships not templates. e.g. 'hero dominates 55%, secondary on vertical axis'"),
      rejectGenericDashboard: z.boolean().describe("If true, explicitly rejects conventional SaaS dashboard layouts if they lack strong product reason."),
    }).optional().describe("Explicit Art Director stage to determine visual relationships and style before layout generation."),

    alsoConsider: z.array(z.string().min(2).max(200)).max(3).optional().describe("Other plausible primary decisions, to compare compositions."),
    /**
     * Action intent: the primary action the screen exists to commit.
     *
     * When present and no planned region already carries an action, the plan
     * adds an action region rather than leaving the decision's commit step to
     * whatever chrome has room. Omitted by callers who leave the action to
     * their own downstream placement (the pipeline, which already places the
     * brief's primary action in the header band) — their behaviour is unchanged.
     */
    primaryAction: z.string().max(160).optional().describe("The one action this screen exists to commit, e.g. 'Launch deployment'."),
    /** Secondary actions, recorded with the intent; the pipeline places them in the header band. */
    secondaryActions: z.array(z.string().max(160)).max(8).optional(),
    /**
     * State intent: states this screen has to express ("selected",
     * "validating", "cluster degraded"...). Merged into the art direction's
     * interaction states, so a caller-declared state is never dropped.
     */
    states: z.array(z.string().max(40)).max(6).optional(),
    /** The primary object the screen is about, when the caller names one. Recorded with the intent. */
    primaryObject: z.string().max(160).optional(),
    /**
     * Return full structural variants alongside the recommendation (FigDes §6).
     *
     * Each variant is a real plan recomputed for that composition — regions with
     * reasons and resolved geometry — not a paragraph describing one. Build the
     * strongest, compare, then commit. Defaults on: a single composition should
     * never be considered final without seeing its siblings.
     */
    variants: z.boolean().optional().describe("Include 2-3 full structural variants to compare. Default true."),
    /**
     * How much of the plan to return (E4). Compact is the default: the
     * program, the planId and a short rationale. The full plan repeats box
     * geometry in four places and carries several KB of prose, which is what
     * made one plan cost 8,000 tokens.
     */
    detail: z.enum(["compact", "full"]).optional().default("compact").describe("'compact' (default) returns the program, planId, decision, template, execution and a three-line rationale; 'full' returns the whole composition model, passes and variants."),
    /**
     * The product profile to plan under (GitHub issue #27).
     *
     * Names a registered product profile. When omitted, the profile
     * resolves from the project's memory; a project that resolves to neither
     * plans under general, domain-neutral defaults with no product rules.
     * Product-specific composition, vocabulary and acceptance rules are
     * therefore always explicit or project-scoped — never global.
     */
    profile: z.string().max(80).optional().describe("Product profile id. Omitted = resolve from project memory; none = general defaults."),
    /**
     * The artefact type (issue #27 P0): "product-ui", "mobile", "landing",
     * "editorial", "dataviz", "diagram", "identity", "design-system",
     * "presentation". Artefacts that own a composition decide the plan's
     * regions; "product-ui" keeps the decision-led path.
     */
    artefact: z.string().max(40).optional(),
    /**
     * The navigation shell the file's existing screens share, stated
     * explicitly ("top" with its height and step-bar presence, "side", or
     * "none"). When omitted and a session is connected, plan_screen infers
     * it from the file's top-level frames before planning; an explicit
     * value always wins over the inference.
     */
    existingShell: z
      .object({
        nav: z.enum(["top", "side", "none"]),
        topNavHeight: z.number().positive().max(400).optional(),
        stepBar: z.boolean().optional(),
      })
      .strict()
      .optional()
      .describe("Shared shell of existing screens. Omitted = infer from the file (session required); inference never fails the plan."),
  })
  .strict();

/* -------------------------------------------------------------------------- */
/* Existing-shell inference from the file's top-level frames                   */
/* -------------------------------------------------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/** At least three segments of roughly one size (within a 0.6x–1.6x band of the median). */
function similarlySizedSegments(items: Array<{ w: number; h: number }>): boolean {
  const usable = items.filter((i) => i.w > 0 && i.h > 0);
  if (usable.length < 3) return false;
  const medW = median(usable.map((i) => i.w));
  const medH = median(usable.map((i) => i.h));
  if (!(medW !== undefined && medW > 0 && medH !== undefined && medH > 0)) return false;
  const count = usable.filter((i) => i.w >= medW * 0.6 && i.w <= medW * 1.6 && i.h >= medH * 0.6 && i.h <= medH * 1.6).length;
  return count >= 3;
}

interface NormalizedChild {
  node: Record<string, unknown>;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Pulls topLevelFrames out of an inspect_file payload, however it is wrapped. */
function framesFromInspectResult(input: unknown): unknown[] | undefined {
  if (Array.isArray(input)) return input;
  if (!isRecord(input)) return undefined;
  if (Array.isArray(input.topLevelFrames)) return input.topLevelFrames;
  if (Array.isArray(input.frames)) return input.frames;
  if (isRecord(input.data)) return framesFromInspectResult(input.data);
  if (isRecord(input.result)) return framesFromInspectResult(input.result);
  return undefined;
}

/**
 * Options for {@link inferExistingShell}: the name of the screen currently
 * being planned, used to skip frames this pipeline already generated for
 * that same screen (see the exclusion note on `inferExistingShell`).
 * All fields are optional and interchangeable spellings are accepted, so
 * existing one-argument callers are unchanged.
 */
export interface InferExistingShellOptions {
  /** The current screen/canvas name (intent.name, else the derived canvas name). */
  screenName?: string;
  /** Alias of `screenName`. */
  currentScreenName?: string;
  /** Alias of `screenName` (pipeline builds name the canvas after the brief's screen). */
  canvasName?: string;
  /** Alias of `screenName`. */
  intentName?: string;
  /** Additional current-screen names (e.g. both the stated name and the derived one). */
  currentScreenNames?: readonly string[];
  /** Alias of `currentScreenNames`. */
  screenNames?: readonly string[];
}

/** Inference result plus the post-exclusion frame accounting. */
export interface ExistingShellInferenceResult extends ExistingShellInference {
  /** Usable frames used as evidence (after self-generated frames are skipped). */
  framesUsed: number;
  /** Usable frames skipped because they carry the current screen's name. */
  framesSkippedSelfGenerated: number;
}

/** Normalises a frame/screen name for the conservative equality check below. */
function normalizedFrameName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase().replace(/\s+/g, " ");
  return normalized.length > 0 ? normalized : undefined;
}

/**
 * Collects the current screen's candidate names from the options argument
 * (an object, or a bare name string) and from an options-shaped wrapper
 * input (`{ screenName, topLevelFrames }` and friends). Returns normalised
 * names; an empty set means no exclusion.
 */
function currentScreenNamesFrom(input: unknown, options?: InferExistingShellOptions | string): Set<string> {
  const names = new Set<string>();
  const add = (value: unknown): void => {
    const normalized = normalizedFrameName(value);
    if (normalized !== undefined) names.add(normalized);
  };
  const addList = (value: unknown): void => {
    if (Array.isArray(value)) for (const item of value) add(item);
  };
  const fromRecord = (record: Record<string, unknown>): void => {
    add(record["screenName"]);
    add(record["currentScreenName"]);
    add(record["canvasName"]);
    add(record["intentName"]);
    addList(record["currentScreenNames"]);
    addList(record["screenNames"]);
  };
  if (typeof options === "string") add(options);
  else if (isRecord(options)) fromRecord(options as Record<string, unknown>);
  if (isRecord(input)) fromRecord(input);
  return names;
}

/**
 * Infers the shell the file's existing screens share from inspected
 * top-level frames (the session.request("inspect_file", …) result, a bare
 * frame array, or either wrapped). Pure and total: unusable input yields
 * `undefined` (no evidence), never a throw.
 *
 * Self-generated frames are skipped first: a frame whose name matches the
 * current screen's name (passed via `options`, e.g. `intent.name` / the
 * canvas name) is an earlier output of this same screen — pipeline builds
 * name their canvas after the brief's screen (`buildProgram`'s
 * `canvas.name = brief.screen`, carried verbatim onto the root frame), and
 * plan_screen builds name theirs `intent.name ?? screenName(intent)` — so
 * counting them as "existing screens" lets this server's own earlier
 * outputs vote for the shell. The match is deliberately conservative:
 * exact after trim/case/whitespace normalisation, and nothing else — in
 * particular position is NOT evidence (real user screens sit at x>=240 in
 * placement rows too), and no process-lifetime tracking is attempted. The
 * majority is then required over the remaining frames, and fewer than two
 * remaining frames yield no hint, exactly as before.
 *
 * Per frame, children are normalised to frame-local coordinates (the plugin
 * reports parent-local x/y, but absolute-style coordinates are tolerated by
 * picking whichever origin — the frame's own origin or 0 — the children's
 * minimum sits nearer):
 * - topNav: a child at the top (y within ~32px of the frame top), no taller
 *   than ~128px, at least 60% of the frame width;
 * - sideRail: a child at the left (x within ~32px), at most 320px wide and
 *   at least 60% of the frame height;
 * - stepBar: only under a top nav — a shallow wide band directly below it
 *   whose segments evidence a step row (≥3 similarly-sized children, a
 *   childCount ≥3 at depth-1 inspection, or a step/progress name), or a row
 *   of ≥3 similarly-sized direct siblings directly below the top nav.
 *
 * Majority wins over frames with usable geometry and children, and at least
 * two frames are required. A top nav is claimed only when it appears in at
 * least half the frames AND strictly more often than a side rail — with a
 * tied or more frequent rail the conservative answer keeps the rail shell.
 */
export function inferExistingShell(
  input: unknown,
  options?: InferExistingShellOptions | string,
): ExistingShellInferenceResult | undefined {
  const frames = framesFromInspectResult(input);
  if (frames === undefined) return undefined;

  const currentScreenNames = currentScreenNamesFrom(input, options);
  // `examinedTotal` counts every usable frame seen; `examined` (reported as
  // framesUsed) counts only those left after same-name self-generated
  // frames are skipped — the majority below is over `examined`.
  let examinedTotal = 0;
  let examined = 0;
  let skippedSelfGenerated = 0;
  let topFrames = 0;
  let sideFrames = 0;
  let stepFrames = 0;
  const topHeights: number[] = [];

  for (const rawFrame of frames) {
    if (!isRecord(rawFrame)) continue;
    const frameW = numOrUndefined(rawFrame.width) ?? numOrUndefined(rawFrame.w);
    const frameH = numOrUndefined(rawFrame.height) ?? numOrUndefined(rawFrame.h);
    const rawChildren = Array.isArray(rawFrame.children) ? rawFrame.children : [];
    if (!(frameW !== undefined && frameW > 0 && frameH !== undefined && frameH > 0) || rawChildren.length === 0) continue;

    examinedTotal += 1;
    // Skip frames this pipeline generated for the screen being planned:
    // same normalised name as the current screen (see above). Position is
    // deliberately not consulted — a real screen at x>=240 in a placement
    // row must still count.
    const frameName = normalizedFrameName(rawFrame.name);
    if (frameName !== undefined && currentScreenNames.has(frameName)) {
      skippedSelfGenerated += 1;
      continue;
    }

    const frameX = numOrUndefined(rawFrame.x) ?? 0;
    const frameY = numOrUndefined(rawFrame.y) ?? 0;
    const raw = rawChildren.filter(isRecord).map((node) => ({
      node,
      x: numOrUndefined(node.x),
      y: numOrUndefined(node.y),
      w: numOrUndefined(node.width) ?? numOrUndefined(node.w) ?? 0,
      h: numOrUndefined(node.height) ?? numOrUndefined(node.h) ?? 0,
    }));
    const xs = raw.filter((c) => c.x !== undefined).map((c) => c.x!);
    const ys = raw.filter((c) => c.y !== undefined).map((c) => c.y!);
    const minX = xs.length > 0 ? Math.min(...xs) : undefined;
    const minY = ys.length > 0 ? Math.min(...ys) : undefined;
    const originX = minX === undefined ? frameX : Math.abs(minX - frameX) <= Math.abs(minX) ? frameX : 0;
    const originY = minY === undefined ? frameY : Math.abs(minY - frameY) <= Math.abs(minY) ? frameY : 0;
    const children: NormalizedChild[] = raw.map((c) => ({
      node: c.node,
      x: (c.x ?? originX) - originX,
      y: (c.y ?? originY) - originY,
      w: c.w,
      h: c.h,
    }));

    examined += 1;

    const top = children
      .filter((c) => c.h > 0 && c.h <= 128 && c.w >= frameW * 0.6 && c.y >= -16 && c.y <= 32)
      .sort((a, b) => a.y - b.y || b.w - a.w)[0];
    const side = children
      .filter((c) => c.node !== top?.node && c.w > 0 && c.w <= 320 && c.h >= frameH * 0.6 && c.x >= -16 && c.x <= 32)
      .sort((a, b) => a.x - b.x || b.h - a.h)[0];

    if (top) {
      topFrames += 1;
      topHeights.push(top.h);
    }
    if (side) sideFrames += 1;

    if (top) {
      const topBottom = top.y + top.h;
      // A row of similarly-sized direct siblings directly below the top nav.
      const rowCandidates = children.filter(
        (c) => c.node !== top.node && c.h > 0 && c.h <= 128 && c.y >= topBottom - 8 && c.y < topBottom + 96,
      );
      let hasStep = false;
      for (const anchor of rowCandidates) {
        const group = rowCandidates.filter((c) => Math.abs(c.y - anchor.y) <= 12);
        if (group.length >= 3 && similarlySizedSegments(group)) {
          hasStep = true;
          break;
        }
      }
      // Or one shallow wide band directly below the top nav carrying segments.
      if (!hasStep) {
        const bands = children.filter(
          (c) =>
            c.node !== top.node &&
            c.w >= frameW * 0.6 &&
            c.h > 0 &&
            c.h <= 128 &&
            c.y >= topBottom - 8 &&
            c.y <= topBottom + 64 &&
            c.y + c.h <= topBottom + 192,
        );
        for (const band of bands) {
          const segmentChildren = Array.isArray(band.node.children) ? band.node.children.filter(isRecord) : [];
          const segments = segmentChildren.map((s) => ({
            w: numOrUndefined(s.width) ?? numOrUndefined(s.w) ?? 0,
            h: numOrUndefined(s.height) ?? numOrUndefined(s.h) ?? 0,
          }));
          const childCount = numOrUndefined(band.node.childCount);
          const bandName = `${typeof band.node.name === "string" ? band.node.name : ""} ${typeof band.node.id === "string" ? band.node.id : ""}`;
          if (
            (segments.length >= 3 && similarlySizedSegments(segments)) ||
            // Depth-1 inspection omits the band's children but still reports
            // how many there are: ≥3 segments under a shallow band is a step row.
            (childCount !== undefined && childCount >= 3) ||
            /step|progress/i.test(bandName)
          ) {
            hasStep = true;
            break;
          }
        }
      }
      if (hasStep) stepFrames += 1;
    }
  }

  // Majority evidence is required AFTER the self-generated exclusion:
  // fewer than two remaining frames is no evidence, whatever was skipped.
  if (examined < 2) return undefined;

  const threshold = Math.ceil(examined / 2);
  const topHeightMedian = median(topHeights);
  const topStrong = topFrames >= threshold && topFrames > sideFrames;
  const sideStrong = sideFrames >= threshold && sideFrames >= topFrames;
  const nav: ExistingShellInference["nav"] = topStrong ? "top" : sideStrong ? "side" : "none";
  const stepBar = nav === "top" && stepFrames >= threshold;
  const topNavHeight = nav === "top" && topHeightMedian !== undefined ? Math.round(topHeightMedian) : undefined;

  const skippedNote =
    skippedSelfGenerated > 0
      ? ` ${skippedSelfGenerated} frame(s) named like the screen being planned were skipped as earlier outputs of this same screen, not existing evidence.`
      : "";
  const because =
    nav === "top"
      ? `${topFrames} of ${examined} existing top-level frames share a top nav band${topNavHeight !== undefined ? ` (median ${topNavHeight}px)` : ""}${stepBar ? ` and ${stepFrames} share a step bar below it` : ""}; ${sideFrames} share a side rail — the top-nav majority is reused.${skippedNote}`
      : nav === "side"
        ? `${sideFrames} of ${examined} existing top-level frames share a side rail (${topFrames} share a top nav) — the side-rail majority is kept.${skippedNote}`
        : `${examined} existing top-level frames examined: ${topFrames} share a top nav band and ${sideFrames} share a side rail, neither in a majority over the other — no shared navigation shell is claimed.${skippedNote}`;

  return {
    nav,
    ...(topNavHeight !== undefined ? { topNavHeight } : {}),
    stepBar,
    framesExamined: examinedTotal,
    framesUsed: examined,
    framesSkippedSelfGenerated: skippedSelfGenerated,
    topNavFrames: topFrames,
    sideRailFrames: sideFrames,
    stepBarFrames: stepFrames,
    because,
  };
}

/** Alias kept for callers that think in terms of the returned shellReuse receipt. */
export const inferShellReuse = inferExistingShell;

/**
 * Best-effort session inspection for plan_screen: depth 1 (frame children
 * only), budget 120 nodes — enough breadth for a majority over recent
 * frames without flooding the plan call. Any failure (no session, no
 * request method, plugin error/timeout, unusable payload) yields no hint
 * and planning proceeds exactly as before.
 */
export async function inferExistingShellFromSession(
  session: Session | null,
  options?: InferExistingShellOptions | string,
): Promise<ExistingShellInferenceResult | undefined> {
  if (!session || typeof session.request !== "function") return undefined;
  try {
    // Depth 1 is explicit: inspect_file now defaults to summary-only
    // (depth 0) frames, and shell inference needs frame children.
    const file = await session.request("inspect_file", { depth: 1, budget: 120 });
    return inferExistingShell(file, options);
  } catch {
    return undefined;
  }
}

/**
 * Builds the tool result.
 *
 * Kept as a separate exported function so it can be tested without a session —
 * the planner is pure and should not require a live Figma connection to exercise.
 */
export function buildPlan(
  args: z.infer<typeof PlanScreenArgs>,
  opts: { screen?: string; notes?: string; profile?: ResolvedProfile; existingShell?: ExistingShell; shellInference?: ExistingShellInference } = {},
): unknown {
  // An archetype presets the decision; anything stated explicitly wins. The
  // archetype's anti-patterns join the warnings so they are seen, not buried.
  const archetype = args.archetype !== undefined ? archetypeFor(args.archetype) : undefined;
  if (args.archetype !== undefined && !archetype) {
    throw new Error(
      `Unknown archetype '${args.archetype}'. Known archetypes: ${SCREEN_ARCHETYPES.map((a) => a.name).join(", ")}.`,
    );
  }
  if (args.artefact !== undefined && !isArtefactType(args.artefact)) {
    throw new Error(
      `Unknown artefact type '${args.artefact}'. Known types: ${ARTEFACT_TYPES.join(", ")}.`,
    );
  }

  // Project design profile (GitHub issue #27): resolved once here, from the
  // explicit brief when given, else by the caller with project memory in
  // hand. The planner receives product + rules and stays product-agnostic —
  // no profile means a general, domain-neutral plan with no product rules.
  const profile = opts.profile ?? resolveProfile({ explicit: args.profile });

  const intent: ScreenIntent = {
    primaryDecision: args.primaryDecision ?? archetype?.decision ?? "",
    ...(args.goal !== undefined ? { goal: args.goal } : archetype?.objective !== undefined ? { goal: archetype.objective } : {}),
    ...(args.audience !== undefined ? { audience: args.audience } : {}),
    ...(args.availableInformation !== undefined ? { availableInformation: args.availableInformation } : {}),
    ...(args.existingPatterns !== undefined ? { existingPatterns: args.existingPatterns } : {}),
    ...(args.components !== undefined
      ? {
          components: args.components.map((c) =>
            toKnowledge({
              id: c.id,
              name: c.name,
              ...(c.description !== undefined ? { description: c.description } : {}),
              ...(c.width !== undefined ? { width: c.width } : {}),
              ...(c.height !== undefined ? { height: c.height } : {}),
              ...(c.instanceCount !== undefined ? { instanceCount: c.instanceCount } : {}),
            }),
          ),
        }
      : {}),
    ...(args.desiredComposition !== undefined ? { desiredComposition: args.desiredComposition } : {}),
    ...(args.name !== undefined ? { name: args.name } : {}),
    // Visual direction and density reach the planner itself now, not just the
    // program downstream: direction biases pattern matching, density sets gaps.
    ...(args.visualDirection !== undefined ? { visualDirection: args.visualDirection } : {}),
    ...(args.artDirection?.density !== undefined ? { densityPreference: args.artDirection.density } : {}),
    // Action/state intent travels into the planner: primaryAction earns an
    // action region when no shell region carries one, and states merge into
    // the art direction's interaction states.
    ...(args.primaryAction !== undefined ? { primaryAction: args.primaryAction } : {}),
    ...(args.secondaryActions !== undefined ? { secondaryActions: args.secondaryActions } : {}),
    ...(args.states !== undefined ? { states: args.states } : {}),
    ...(args.primaryObject !== undefined ? { primaryObject: args.primaryObject } : {}),
    // The archetype is resolved inside the planner too (priority compiles into
    // the plan's required information); an unknown name still fails here first
    // with the known list.
    ...(args.archetype !== undefined ? { archetype: args.archetype } : {}),
    // The resolved profile travels in: product gates product-specific
    // composition, vocabulary and archetype inference; rules gate rule
    // previews. With no profile, nothing product-specific can fire.
    ...(profile.product !== null ? { product: profile.product } : {}),
    ...(profile.rules.length > 0 ? { rules: profile.rules } : {}),
    ...(args.artefact !== undefined ? { artefact: args.artefact } : {}),
    // Existing-shell evidence: an explicit arg wins; the session-inferred
    // shell arrives via opts from planScreenTool (buildPlan stays pure and
    // session-free for its existing callers/tests).
    ...((args.existingShell ?? opts.existingShell) !== undefined ? { existingShell: args.existingShell ?? opts.existingShell } : {}),
    // Deck format overrides any canvas size: slides are fixed 1920x1080, and a
    // custom size here would promise geometry the build cannot produce.
    ...(args.format === "deck" ? { canvas: { width: 1920, height: 1080, grid: 8 } } : args.canvas !== undefined ? { canvas: args.canvas } : {}),
  };

  if (!intent.primaryDecision) {
    throw new Error("plan_screen needs a primaryDecision, or an archetype that implies one.");
  }

  const plan = planScreen(intent);

  // Session-inferred shell evidence (frame counts) enriches the planner's
  // shellReuse receipt so a caller can see the majority that chose the shell.
  if (plan.shellReuse !== undefined && opts.shellInference !== undefined) {
    const inference = opts.shellInference as ExistingShellInference & {
      framesUsed?: number;
      framesSkippedSelfGenerated?: number;
    };
    plan.shellReuse = {
      ...plan.shellReuse,
      framesExamined: opts.shellInference.framesExamined,
      // Frames actually used as evidence: the inference reports them after
      // skipping same-name self-generated frames; older inference shapes
      // without the field used every examined frame.
      framesUsed: inference.framesUsed ?? opts.shellInference.framesExamined,
      ...(inference.framesSkippedSelfGenerated !== undefined
        ? { framesSkippedSelfGenerated: inference.framesSkippedSelfGenerated }
        : {}),
      topNavFrames: opts.shellInference.topNavFrames,
      sideRailFrames: opts.shellInference.sideRailFrames,
      stepBarFrames: opts.shellInference.stepBarFrames,
    };
  }

  // The art director's explicit rejection of generic dashboards is a build
  // instruction, not decoration. The shell for `select` (nav + header +
  // table-content + inspector) IS the dashboard shape when executed
  // literally — so when rejection is requested, say so loudly and point at
  // the spatial sibling instead of silently returning the template.
  //
  // The metric-wall preview entry fires only when that product
  // rule is active for this project (issue #27): a general project's plan
  // cannot preview another product's rule. The always-on generic audit
  // (plan.* findings below) covers the shape itself either way.
  const rejectGeneric = args.artDirection?.rejectGenericDashboard === true;
  if (rejectGeneric && isGenericDashboardShape(plan)) {
    plan.warnings.push(
      "rejectGenericDashboard is set, but this plan still has the generic dashboard shape (navigation + header + table-content + inspector). " +
        "Do not execute it literally through design_runtime: build the native spatial shell instead (status strip + topology field + attention rail), " +
        "or confirm the spatial variant below.",
    );
    const metricWallRuleId = profile.spec?.metricWallRuleId ?? null;
    const metricWallRule = metricWallRuleId ? (intent.rules ?? []).find((r) => r.id === metricWallRuleId) : undefined;
    if (metricWallRule) {
      plan.guardPreview.push({
        rule: metricWallRule.id,
        therefore: "Avoid generic SaaS dashboard composition, especially repeated three-card metric rows. Build the spatial/instrument shell natively; reserve design_runtime for reusable content inside it.",
      });
    }
  }

  // Plan-time completeness signal (not a mutation gate): a deployment plan
  // must carry the automatic placement recommendation and a primary action.
  // Checked on the plan, before any content exists, where a gap is still one
  // cheap message to the caller instead of a missing screen later.
  for (const finding of deployCompleteness(plan)) {
    plan.warnings.push(finding);
  }

  // A requested spatial/topology composition with list-detail regions is a
  // mismatch the builder must resolve, not inherit silently.
  if (
    args.desiredComposition !== undefined &&
    ["spatial", "topology", "diagram"].includes(args.desiredComposition) &&
    plan.regions.some((r) => r.role === "header" && r.id === "header") &&
    plan.regions.some((r) => r.role === "navigation")
  ) {
    plan.warnings.push(
      `desiredComposition '${args.desiredComposition}' was honoured as the composition label, but the regions are still the list-detail shell (nav + header + content + inspector). ` +
        "Execute natively per execution.mode instead of forcing these regions through design_runtime.",
    );
  }

  // Issue #26 (GitHub) — always-on generic-plan audit. The shape checks used
  // to fire only when the caller opted in (rejectGenericDashboard) and only
  // produced a warning; a plan that merely prescribes heading / divider /
  // equal columns / cards without explaining why passed silently. Now every
  // plan is audited: even card grids, no focal entry point and uniform
  // sectioning are named as findings, each with the repair that earns the
  // pattern — and each lands in guardPreview, so the build-time guard
  // enforces it too, not just the plan's prose.
  for (const finding of auditPlanShape(plan)) {
    plan.warnings.push(`${finding.rule} (${finding.severity}): ${finding.summary} — ${finding.repair}`);
    plan.guardPreview.push({ rule: `plan.${finding.rule}`, therefore: finding.repair });
  }

  // The direction travels with the plan: the program it returns carries the
  // style into design_runtime, which applies its preset mechanics.
  if (args.visualDirection !== undefined) {
    (plan.program.visualIntent as Record<string, unknown>).style = args.visualDirection;
  }

  // Composition variants: the recommendation plus full structural siblings,
  // each recomputed rather than described. Comparing real geometry is what
  // makes the choice a decision instead of a preference.
  const wantVariants = args.variants !== false;
  const variants = wantVariants
    ? plan.compositionCandidates
        .filter((c) => !c.recommended)
        .slice(0, 2)
        .map((candidate) => {
          const sibling = planScreen({ ...intent, desiredComposition: candidate.composition });
          return {
            composition: sibling.composition,
            template: sibling.template.name,
            why: candidate.why,
            regions: sibling.regions.map((r) => ({ id: r.id, role: r.role, why: r.because })),
            boxes: sibling.boxes,
            focal: sibling.artDirection.focal,
          };
        })
    : [];

  // The program must carry deck:true so design_runtime builds slides. Without
  // it the plan would preview slides and the build would produce frames.
  // Deck mode also replaces the screen shells with the narrative arc: five
  // acts, each its own composition, so consecutive slides never repeat a
  // layout and the deck reads as a sequence with a beginning and an end.
  if (args.format === "deck") {
    (plan.program.canvas as Record<string, unknown>).deck = true;
    const narrative = planDeckNarrative(intent);
    plan.regions = narrative.regions as typeof plan.regions;
    plan.boxes = narrative.regions.map((r) => ({ name: r.id, x: 0, y: 0, w: 1920, h: 1080, why: r.because }));
    plan.composition = "editorial";
    (plan.program as Record<string, unknown>).regions = narrative.regions.map((r) => ({
      fn: "slide",
      id: r.id,
      args: { composition: r.composition, gap: r.gap, padding: r.padding },
    }));
    ((plan as unknown as Record<string, unknown>).deckOutline as unknown) = narrative.acts;
  }

  const alternatives = (args.alsoConsider ?? []).map((decision) => {
    const other = planScreen({ ...intent, primaryDecision: decision });
    return {
      primaryDecision: decision,
      decisionKind: classifyDecision(decision),
      composition: other.composition,
      regions: other.regions.map((r) => ({ id: r.id, why: r.because })),
      /** What this alternative gives up relative to the recommended plan. */
      trade: tradeAgainst(plan.composition, other.composition, plan.regions.length, other.regions.length),
    };
  });

  // Design intelligence (§11–§13): the pattern the decision needs, the
  // composition plan (focal → relationships → context → controls), and the
  // product context the next screen inherits. Additive: existing fields stay.
  const pattern = bestPattern(plan.intent.decisionKind, intent.goal ?? intent.primaryDecision);
  const designContext = buildDesignContext({
    ...(args.audience !== undefined ? { audience: [args.audience] } : {}),
    ...(args.visualDirection !== undefined ? { visualDirection: directionFor(args.visualDirection) } : {}),
    // The project context base is always the neutral general defaults
    // (issue #27): a project builds its context from its own recorded data.
    ...(profile.product !== null ? { product: profile.product } : {}),
  });
  // The composition descriptors the *stated* direction words name (issue #24,
  // item 3) and the composition the caller *requests* (desiredComposition
  // names a descriptor or one of its plain words: 'topology' asks for
  // topology-over-inspector) both compile into a plan-level hint applied to
  // the composition plan with named provenance. The requested composition has
  // priority over the direction's words — it is an explicit instruction where
  // a direction word is manner — and both whys are recorded when they
  // differ. The receipt stays honest: a negated word ('not asymmetric') never
  // applies, and a composition name outside the vocabulary ('dashboard')
  // produces no hint and no receipt.
  const hintSources = resolveCompositionHintSources({
    desiredComposition: args.desiredComposition ?? null,
    visualDirection: args.visualDirection ?? null,
  });
  const compositionHint =
    hintSources.applied.length > 0 ? compositionHintFor(hintSources.applied, hintSources.why).hint : undefined;

  const compositionPlan = buildCompositionPlan({
    pattern,
    focalId: plan.artDirection.focal?.id ?? null,
    ...(plan.artDirection.focal !== null ? { focalWhy: plan.artDirection.focal.why } : {}),
    hierarchy: plan.artDirection.hierarchy.map((h) => h.id),
    regions: plan.regions.map((r) => ({ id: r.id, role: r.role, why: r.because })),
    ...(args.visualDirection !== undefined ? { visualDirection: args.visualDirection } : {}),
    ...(compositionHint !== undefined ? { compositionHint } : {}),
  });
  const holds = compositionHolds(compositionPlan);

  return {
    status: plan.warnings.length > 0 || plan.guardPreview.length > 0 ? "planned-with-warnings" : "planned",

    /**
     * Design-intelligence provenance (issue #24): the mandatory gate's
     * receipt. `classifyDecision` ran (the decision kind below is its
     * verdict, not an echo of the input), and the composition hint compiled
     * from the requested composition or the stated direction — whichever
     * fired, priority to the request — was applied to the composition plan
     * with named provenance. A plan without this block predates the gate.
     */
    intelligence: {
      applied: true,
      basis: "plan-screen",
      decisionKind: plan.intent.decisionKind,
      ...(plan.surface !== undefined ? { surface: plan.surface.type, surfaceWhy: plan.surface.because } : {}),
      ...(plan.shellReuse !== undefined ? { shell: plan.shellReuse } : {}),
      compositionHintApplied: compositionHint !== undefined,
      ...(compositionHint !== undefined ? { compositionHintWhy: hintSources.why } : {}),
      patternId: pattern?.id ?? null,
    },

    /** The headline: what this screen is for. */
    decision: {
      primaryDecision: plan.intent.primaryDecision,
      kind: plan.intent.decisionKind,
      composition: plan.composition,
      ...(plan.intent.goal !== undefined ? { goal: plan.intent.goal } : {}),
      ...(plan.intent.audience !== undefined ? { audience: plan.intent.audience } : {}),
      ...(plan.intent.primaryAction !== undefined ? { primaryAction: plan.intent.primaryAction } : {}),
      ...(plan.intent.primaryObject !== undefined ? { primaryObject: plan.intent.primaryObject } : {}),
    },

    /**
     * The archetype the plan follows — stated explicitly or inferred from the
     * decision — with its priority items. Priority is plan material now: it is
     * also compiled into `requiredInformation` below.
     */
    ...(plan.archetype !== undefined
      ? {
          archetype: {
            name: plan.archetype.name,
            objective: plan.archetype.objective,
            priority: plan.archetype.priority,
            antiPatterns: plan.archetype.antiPatterns,
          },
        }
      : {}),

    /**
     * Every information item the plan is required to carry: what the caller
     * stated plus the resolved archetype's priority items, deduped.
     */
    requiredInformation: plan.requiredInformation,

    /**
     * The named screen template this plan follows.
     *
     * Selected by the primary decision, not the page name — which is the whole
     * point. The template names the promise (list-detail, telemetry, topology…)
     * and `program` below is its paste-ready skeleton for design_runtime.
     */
    template: {
      name: plan.template.name,
      why: plan.template.why,
    },

    /**
     * The artefact-led composition the plan follows, when the brief named an
     * artefact that owns one (issue #27). Absent for decision-led plans.
     */
    ...(plan.artefact !== undefined ? { artefact: plan.artefact } : {}),

    /**
     * The shared shell of the file's existing screens and whether this plan
     * reused it (top nav ± step bar vs the default side rail), with the
     * inference counts when a session supplied them. Absent with no evidence.
     */
    ...(plan.shellReuse !== undefined ? { shellReuse: plan.shellReuse } : {}),

    /**
     * The §31 composition model. Geometry only.
     *
     * Returned as a flat list with an explicit `why` per box, because "a 1440x900
     * frame with three regions" is not a plan — being able to say why each region
     * exists is what makes the plan reviewable before it is built.
     */
    composition: {
      canvas: plan.intent.canvas,
      boxes: plan.boxes,
      note: "Composition only: no content yet. Nothing here has been created in Figma.",
    },

    /**
     * The composition contract (issue #28).
     *
     * The plan's composition model, frozen: the regions, the box each one was
     * given, the relations between them, and the focal. It travels with
     * `program` into the build, where the resolved geometry is measured
     * against it — so a build that comes out as a *different* composition is
     * refused with the defect explained, rather than reported as complete.
     */
    compositionContract: plan.program.compositionContract ?? null,

    /**
     * Issue #25 — the composition receipt at plan time.
     *
     * `requestedComposition` echoes the caller's `desiredComposition` (null
     * when none was stated), `selectedComposition` is the plan's decision, and
     * `predictedAppliedComposition` is `inferComposition` over the plan's own
     * regions — explicitly labelled predicted, because no runtime compile has
     * run yet. Keeping all three apart is what lets a caller see "I asked for
     * topology and this plan is a list-detail shell" before anything is built.
     */
    requestedComposition: args.desiredComposition ?? null,
    selectedComposition: plan.composition,
    predictedAppliedComposition: inferComposition(
      plan.regions.map((r) => ({ role: r.role, composition: r.composition, width: r.width, grow: r.grow })),
    ),

    /** Ordered regions, each with its reason. */
    regions: plan.regions.map((r) => ({
      id: r.id,
      role: r.role,
      why: r.because,
      grow: r.grow,
      ...(r.gap !== undefined ? { gap: r.gap } : {}),
      ...(r.padding !== undefined ? { padding: r.padding } : {}),
      ...(r.reuse !== undefined ? { reuse: r.reuse } : {}),
    })),

    /**
     * How the regions were determined: task-derived from the actual
     * information (each `why` cites what it serves), or an explicit
     * shell-fallback when there was nothing classifiable to derive from.
     */
    derivation: plan.derivation,

    /**
     * The user context this plan was built from, echoed verbatim.
     *
     * Previously the raw inputs were classified and then lost: nothing
     * downstream could verify what the plan was actually built from. Now the
     * raw information, patterns, direction and audience travel with the plan
     * into the build, so a screen built from assumed data is detectable.
     */
    context: {
      ...(plan.intent.availableInformation !== undefined ? { availableInformation: plan.intent.availableInformation } : { availableInformation: [] }),
      ...(plan.intent.existingPatterns !== undefined ? { existingPatterns: plan.intent.existingPatterns } : { existingPatterns: [] }),
      ...(plan.intent.visualDirection !== undefined ? { visualDirection: plan.intent.visualDirection } : { visualDirection: null }),
      ...(plan.intent.audience !== undefined ? { audience: plan.intent.audience } : { audience: null }),
      ...(plan.intent.goal !== undefined ? { goal: plan.intent.goal } : {}),
      ...(plan.intent.states !== undefined ? { states: plan.intent.states } : {}),
      ...(plan.intent.secondaryActions !== undefined ? { secondaryActions: plan.intent.secondaryActions } : {}),
    },

    /** The art director's decisions: focal, hierarchy, strategies, states, risks. */
    artDirection: plan.artDirection,

    /** Execution guidance derived from the composition, not tool convenience. */
    execution: plan.execution,

    /** Compositions worth comparing, recommended first. */
    compositionCandidates: plan.compositionCandidates,

    /** The five-pass build order. Start at pass 1 and do not skip ahead. */
    passes: plan.passes,

    /** Design intelligence (§11–§13): pattern, composition plan, product context. */
    visualPattern: pattern ? { id: pattern.id, name: pattern.name, purpose: pattern.purpose, focalStrategy: pattern.focalStrategy } : null,
    compositionPlan,
    compositionHolds: holds,
    designContext: { product: designContext.productName, direction: designContext.visualDirection, brief: contextBrief(designContext) },

    /** What to hand to design_runtime for pass 1: frames and a headline only. */
    program: plan.program,

    /** Product rules this plan is likely to trip, and what to do instead. */
    guardPreview: plan.guardPreview,

    /**
     * §38 checkpoint: offer a real choice, or none.
     *
     * Emitted only when there is a genuine trade. Offering two options that are
     * both fine trains the user to click the first one without reading, which
     * makes the next genuine choice unread too.
     */
    ...(plan.alternatives.length > 0
      ? {
          needsDecision: {
            question: `Composition '${plan.composition}' was inferred. '${plan.alternatives[0]!.composition}' is a defensible alternative.`,
            recommended: plan.composition,
            alternatives: plan.alternatives,
            how: "Confirm the recommended composition, or pass desiredComposition to design_runtime.",
          },
        }
      : {}),

    ...(alternatives.length > 0 ? { alsoConsider: alternatives } : {}),

    ...(wantVariants ? { variants, variantsNote: "Build the strongest, compare renders, then commit. A single composition is never final without seeing its siblings." } : {}),

    ...((plan as unknown as Record<string, unknown>).deckOutline !== undefined
      ? { deckOutline: (plan as unknown as Record<string, unknown>).deckOutline }
      : {}),

    warnings: [...(plan.archetype !== undefined ? plan.archetype.antiPatterns.map((a) => `Archetype '${plan.archetype!.name}' forbids: ${a}.`) : []), ...plan.warnings],

    ...(opts.notes !== undefined && opts.notes.length > 0 ? { projectMemory: opts.notes } : {}),
    ...(opts.screen !== undefined ? { screen: opts.screen } : {}),
  };
}

/**
 * Maps a free-form visual-direction string onto the design-context enum.
 * Keyword-based and conservative: anything unrecognised is "custom", never
 * forced into a direction the user did not ask for.
 */
function directionFor(visualDirection: string): "spatial-field" | "editorial-focus" | "technical-instrument" | "custom" {
  const s = visualDirection.toLowerCase();
  if (/editorial|calm|premium|quiet|narrative/.test(s)) return "editorial-focus";
  if (/spatial|topology|canvas|field|diagram|map/.test(s)) return "spatial-field";
  if (/instrument|technical|dense|telemetry|operational/.test(s)) return "technical-instrument";
  return "custom";
}

/** The dashboard shape: chrome around a table, executed literally. */
function isGenericDashboardShape(plan: { regions: Array<{ id: string; role: string; composition: string }> }): boolean {
  const ids = new Set(plan.regions.map((r) => r.id));
  const hasChrome = ids.has("nav") && (ids.has("header") || ids.has("filters"));
  const hasTableContent = plan.regions.some((r) => (r.id === "content" || r.id === "results") && (r.composition === "table" || r.composition === "canvas"));
  const hasInspector = ids.has("inspector");
  return hasChrome && hasTableContent && hasInspector;
}

/** Chrome roles: they may share size because chrome is structural. */
const CHROME_ROLES = new Set(["navigation", "header", "footer", "status-rail"]);

/**
 * Always-on generic-plan audit (issue #26, GitHub): the shape checks the
 * pipeline's anti-generic skill runs at its plan stage, lifted to the shapes
 * `plan_screen` itself returns. Same honest boundary as the skill: no pattern
 * is banned outright — a finding asks the plan to EARN the pattern (a stated
 * rationale, a deliberate asymmetry) instead of falling into it. Plan time is
 * where a generic composition costs one message instead of an undo.
 */
interface PlanShapeFinding {
  rule: string;
  severity: "serious" | "minor";
  summary: string;
  repair: string;
}

export function auditPlanShape(plan: {
  regions: Array<{ id: string; role: string; width?: number | string; height?: number | string; grow?: number }>;
  artDirection: { focal: { id: string; why: string } | null };
}): PlanShapeFinding[] {
  const findings: PlanShapeFinding[] = [];
  const tolerance = 2;
  const content = plan.regions.filter((r) => !CHROME_ROLES.has(r.role));

  // Even card grid: three or more content regions sharing one numeric width
  // AND one numeric height (±2px) — the template's repeated tile.
  if (content.length >= 3) {
    const numeric = content.filter((r) => typeof r.width === "number");
    const equalWidth = numeric.filter((r) => Math.abs((r.width as number) - (numeric[0]!.width as number)) <= tolerance);
    const sameHeight = equalWidth.filter((r) => typeof r.height === "number" && Math.abs((r.height as number) - (equalWidth[0]!.height as number)) <= tolerance);
    if (equalWidth.length >= 3 && sameHeight.length >= 3) {
      findings.push({
        rule: "even-card-grid",
        severity: "serious",
        summary: `${sameHeight.length} content regions are one repeated equal tile (${sameHeight[0]!.width}x${sameHeight[0]!.height} ±${tolerance}px); the screen reads as a template's card grid instead of a composition.`,
        repair: "Break the even split deliberately: give the payload region double the width, or switch the largest one to list-detail — or state in the plan why the grid is genuinely right.",
      });
    }
  }

  // No focal entry point: hierarchy levels without a first thing the eye lands on.
  if (plan.regions.length >= 3 && plan.artDirection.focal === null) {
    findings.push({
      rule: "no-focal",
      severity: "serious",
      summary: `No region is named as the thing the eye lands on first; ${plan.regions.length} regions with hierarchy levels but no entry point.`,
      repair: "Name the highest-rank payload region as the focal, or state why no focal is right (a deck's equal slides, a settings list).",
    });
  }

  // Uniform sectioning: every content region absorbs leftover space evenly.
  if (content.length >= 4 && plan.artDirection.focal !== null) {
    const grows = new Set(content.map((r) => r.grow ?? 0));
    if (grows.size === 1 && content.every((r) => (r.grow ?? 0) > 0)) {
      findings.push({
        rule: "uniform-sectioning",
        severity: "minor",
        summary: `All ${content.length} content regions absorb leftover space evenly (grow=${[...grows][0]}); the screen sections uniformly.`,
        repair: "Give the payload region the larger grow so whitespace is intentional; even growth flattens hierarchy.",
      });
    }
  }

  return findings;
}

/**
 * Plan-time completeness for deployment decisions (a signal, not a gate).
 *
 * A deployment plan owes its reader two things beyond the generic shell: the
 * placement decision (an inspector carrying where it runs, the
 * requires-vs-available comparison and the fit verdict) and a primary action
 * — a region or slot the decision is committed through. When either is absent
 * the plan still stands, but it says so rather than letting the caller
 * discover the gap in a render.
 *
 * The wording follows the active product profile (issue #27): a profile
 * speaks in its own nouns, a general project's plan states the requirement
 * without claiming another product's vocabulary.
 */
function deployCompleteness(plan: {
  intent: { decisionKind: string };
  archetype?: { name: string };
  regions: Array<{ id: string; role: string; because: string }>;
}): string[] {
  const isDeploy =
    plan.intent.decisionKind === "deploy" || plan.archetype?.name === "model-fit" || plan.archetype?.name === "deployment";
  if (!isDeploy) return [];

  const findings: string[] = [];
  const hasPlacement = plan.regions.some(
    (r) => r.role === "inspector" && /placement|recommend|fit|requires vs available/i.test(r.because),
  );
  if (!hasPlacement) {
    findings.push(
      "plan-completeness:deploy: no region carries the placement decision — an inspector should state where it runs, what is required against what is available, and the fit verdict.",
    );
  }
  if (!plan.regions.some((r) => isActionBearing(r))) {
    findings.push(
      "plan-completeness:deploy: no primary action — pass primaryAction so the launch/commit step gets a region, or place it deliberately downstream.",
    );
  }
  return findings;
}

/** One sentence on what switching composition costs. */
function tradeAgainst(a: Composition, b: Composition, aRegions: number, bRegions: number): string {
  const delta = bRegions - aRegions;
  const shape = delta === 0 ? "the same number of regions" : delta < 0 ? `${Math.abs(delta)} fewer region(s)` : `${delta} more region(s)`;

  if (a === b) return `Same composition, ${shape}.`;

  const words: Record<string, string> = {
    editorial: "more whitespace, fewer readouts",
    instrument: "denser and more numeric",
    canvas: "one thing at a time, less scanning",
    topology: "the relationships are the content",
    table: "rows read across for comparison",
    timeline: "ordered along a single axis",
    "split-view": "two panes side by side",
    spatial: "positioned by a measure rather than listed",
    auto: "let the planner decide",
  };

  return `Reads as ${words[b] ?? b} instead of ${words[a] ?? a}, using ${shape}.`;
}

/* -------------------------------------------------------------------------- */

export async function planScreenTool(session: Session | null, rawArgs: unknown): Promise<unknown> {
  const args = PlanScreenArgs.parse(rawArgs);

  // Project memory is read here so the plan reflects what has already been
  // decided about this project. A plan that ignores recorded preferences is how
  // the same lesson gets relearned every screen.
  const key = projectKey(session?.fileKey, session?.fileName);
  const { memory } = loadMemory(key);
  const notes = notesForPrompt(memory, { limit: 6 });

  // The active project design profile (GitHub issue #27): the brief's explicit
  // profile wins, else what the project's memory records (or seeds). The same
  // resolution feeds plan previews and guard runs, so the two cannot disagree.
  const profile = resolveProfile({ memory, explicit: args.profile });

  // Existing-shell reuse: before planning, inspect the file's existing
  // top-level frames and infer the shell they share (top nav ± step bar vs
  // side rail), so the new screen reuses the file's shell instead of
  // defaulting to a 240px left rail. An explicit `existingShell` arg wins
  // and skips the inspection; inspection failure/unavailability yields no
  // hint and never fails planning.
  //
  // The current screen's name travels into the inference so frames this
  // pipeline already generated for THIS screen (named after the intent /
  // canvas — `args.name`, else the canvas name derived from the effective
  // decision, exactly as the planner names it) are skipped rather than
  // counted as existing-screen evidence.
  const effectiveDecision =
    args.primaryDecision ?? (args.archetype !== undefined ? archetypeFor(args.archetype)?.decision : undefined) ?? "";
  const derivedScreenName = effectiveDecision.trim().length > 0 ? screenName({ primaryDecision: effectiveDecision }) : undefined;
  const currentScreenNames = [args.name, derivedScreenName].filter(
    (n): n is string => typeof n === "string" && n.trim().length > 0,
  );
  const inferredShell =
    args.existingShell !== undefined
      ? undefined
      : await inferExistingShellFromSession(session, {
          screenName: args.name ?? derivedScreenName,
          currentScreenNames,
        });

  const result = buildPlan(args, {
    notes,
    profile,
    ...(inferredShell !== undefined ? { existingShell: inferredShell, shellInference: inferredShell } : {}),
  }) as Record<string, unknown>;
  result["profileSource"] = profile.source;

  // Issue #29 — register the issued plan and stamp its id where the build
  // will find it. Provenance used to be whatever the calling model asserted
  // about itself; now the server issues the id, remembers it, and the build
  // tools resolve it. The id is stamped on the payload (top-level) and into
  // the program skeleton, so a build that copies the program across stays
  // planned even when the model never mentions the id itself.
  const program = result["program"];
  const { planId } = registerPlan({
    ...(session?.fileKey !== undefined ? { fileKey: session.fileKey } : {}),
    ...(session?.fileName !== undefined ? { fileName: session.fileName } : {}),
    ...(args.primaryDecision !== undefined ? { primaryDecision: args.primaryDecision } : {}),
    ...(program !== undefined && program !== null ? { program } : {}),
    // Issue #30 (workflow contract) — the registration retains the issued
    // payload too, so a build that arrives carrying ONLY the planId can
    // inherit the plan (regions, style, constraints, composition contract)
    // instead of wearing the id as a badge with nothing behind it.
    plan: result,
  });
  result["planId"] = planId;
  if (program !== null && typeof program === "object" && !Array.isArray(program)) {
    (program as Record<string, unknown>)["planId"] = planId;
  }
  (result["nextStep"] as unknown) =
    "Build from result.program through design_runtime (it carries this planId), or pass planId to your build tool as provenance.";

  /**
   * Compact is the default (E4).
   *
   * The full plan repeats region geometry in `composition.boxes`, `regions`,
   * `program.regions` and `compositionContract`, and the contract is copied
   * unchanged into `program`. The compact answer keeps what a build needs
   * (program + planId), what a caller decides with (decision, template,
   * execution), and what can change a verdict (warnings, guardPreview) - and
   * states the rest in three lines. `detail:"full"` returns everything.
   */
  if (args.detail !== "full") {
    const focal = (result["artDirection"] as { focal?: { id: string; why?: string } } | undefined)?.focal;
    const intelligence = result["intelligence"] as { decisionKind?: string } | undefined;
    const execution = result["execution"] as { mode?: string; recommendedTool?: string } | undefined;
    const template = result["template"] as { name?: string; why?: string } | undefined;
    const regionCount = program !== null && typeof program === "object" && Array.isArray((program as { regions?: unknown }).regions)
      ? ((program as { regions: unknown[] }).regions.length)
      : 0;
    const passes = Array.isArray(result["passes"]) ? (result["passes"] as unknown[]).length : 0;
    return {
      status: result["status"],
      planId,
      decision: result["decision"],
      // The provenance receipt is small and is what proves classification ran.
      intelligence: result["intelligence"],
      ...(result["archetype"] !== undefined ? { archetype: result["archetype"] } : {}),
      ...(result["shellReuse"] !== undefined ? { shellReuse: result["shellReuse"] } : {}),
      ...(template !== undefined ? { template } : {}),
      ...(execution !== undefined ? { execution } : {}),
      rationale: [
        `Composition: ${String((result["decision"] as { composition?: unknown } | undefined)?.composition ?? "?")} for a ${intelligence?.decisionKind ?? "general"} decision${focal ? `; focal '${focal.id}'` : "; no single focal"}.`,
        `Template: ${template?.name ?? "?"}${template?.why ? ` - ${template.why}` : ""}.`,
        `Execution: ${execution?.mode ?? "?"} via ${execution?.recommendedTool ?? "?"}; ${regionCount} region(s)${passes > 0 ? ` in ${passes} pass(es)` : ""}.`,
      ],
      program,
      warnings: result["warnings"],
      guardPreview: result["guardPreview"],
      nextStep: result["nextStep"],
      compactNote: "Compact plan. Call plan_screen again with detail:'full' for the 2D composition model, every region's reason, the five-pass plan and structural variants.",
    };
  }

  return result;
}

export { PlanScreenArgs as planScreenArgs };