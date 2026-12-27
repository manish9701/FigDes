/**
 * Stage 5 — build the program (issue #16, §Stage 5).
 *
 * ## What the program is
 *
 * A declarative program for `design_runtime`: regions with their layout
 * contract, and content slots with the primitive that will carry them. No
 * coordinates. The layout engine computes the geometry, which is what keeps the
 * plan and the build in agreement.
 *
 * Three rules shape what goes in:
 *
 * 1. **Nothing is invented.** A metric without a real value never renders a
 *    confident number — and per issue #25 Phase B, an *illustrative* slot
 *    with no value emits no empty instrument at all (a readout with no
 *    reading is noise): it is omitted, or carried as a label-only variant
 *    when the information is required or the emptiness is itself the state.
 *    The disclosure policy (`disclosure.ts`, issue #23 §4) still states the
 *    values' illustrative nature once, on the record.
 * 2. **Related content is related in the file too.** A region whose content is
 *    a column of fixed-extent components is built as a native auto-layout
 *    container, so a designer can re-lay it out in Figma instead of editing
 *    coordinates.
 * 3. **Text is sized, not hoped for.** Every text primitive gets an explicit
 *    wrapping width taken from the region it lives in, so a long model id or an
 *    error message wraps instead of pushing the layout apart.
 *
 * The honest number is stated once, not stamped on every value: the
 * disclosure policy (`disclosure.ts`, issue #23 §4) decides whether the screen
 * carries ONE concise caption marking the values illustrative — or none, when
 * the caller asked for a clean concept and the report carries the truth.
 */
import type { CompositionPlan, ContentSlot, NormalizedBrief, RegionSpec } from "./contracts";
import { isPlaceholderCopy, isScreenNameAlone, normalizeCopyText } from "./contracts";
import { decideDisclosure } from "./disclosure";
import { deriveCompositionContract, type CompositionContract } from "../runtime/handoff";
import type { VisualIntent } from "../../../shared/ir";

/**
 * The file's design system, as discovered by `design_pipeline` from
 * `extract_design_system` (scope "page") before the program is built.
 *
 * Only fields actually discovered are carried — an absent field is "the file
 * gave no evidence", never a guess. The runtime compiler consumes this
 * top-level program field; the pipeline also threads the families onto the
 * text primitives it creates directly (see `familyForRole`).
 */
export interface DiscoveredDesignSystem {
  /** The most frequent text family in the file. */
  bodyFamily?: string;
  /** The serif/display family if the file has one, else the body family. */
  displayFamily?: string;
  /** The dominant dark/action fill (named primary/action variable or dominant dark fill). */
  primaryColor?: string;
  /** The dominant text colour, when a text/foreground/ink variable names it. */
  textColor?: string;
}

/** The family a text role should carry when the file's system was discovered. Code keeps its mono face. */
function familyForRole(role: string, designSystem: DiscoveredDesignSystem | undefined): string | undefined {
  if (designSystem === undefined || role === "code") return undefined;
  if (role === "title" || role === "subtitle") return designSystem.displayFamily ?? designSystem.bodyFamily;
  return designSystem.bodyFamily ?? designSystem.displayFamily;
}

/** The brief's headline copy, with a task-based fallback. */
function briefHeadline(brief: NormalizedBrief): string {
  if (brief.headline !== undefined) return brief.headline;
  const purpose = brief.purpose?.trim() ?? "";
  if (purpose.length > 0) return purpose;
  return brief.primaryDecision?.trim() ?? "";
}

/** A runtime program call. */
export interface ProgramCall {
  fn: string;
  id?: string;
  parent?: string;
  args: Record<string, unknown>;
}

export interface BuiltProgram {
  program: {
    canvas: { name: string; width: number; height: number; grid: number };
    regions: ProgramCall[];
    content: ProgramCall[];
    /**
     * The plan's composition model, frozen (issue #28).
     *
     * Carried into the build so the resolved geometry is measured against the
     * plan that produced it.
     */
    compositionContract?: CompositionContract | null;
    visualIntent: Record<string, unknown>;
    /**
     * The drawn relationships as named links (issue #25 gauntlet leg).
     *
     * Interactions used to become connector *content* only, so the graph
     * algorithms (tree/cluster for a topology region) never saw an edge and
     * stacked every node in one column — the column then forced each connector
     * through the body of the node between its endpoints. The links give the
     * layout the same edges the connectors draw, so nodes arrange as a graph
     * and the routes stay clear.
     */
    links?: Array<{ from: string; to: string; label?: string }>;
    /**
     * The file's discovered design system (families/colours only, and only
     * the fields actually discovered). Carried top-level so the runtime
     * compiler can bind button fills and component type to the file's own
     * system instead of its defaults.
     */
    designSystem?: DiscoveredDesignSystem;
  };
  /** What the builder decided, and why. */
  notes: string[];
}

/** The region primitive for a role. Mirrors the planner's own mapping. */
function regionPrimitive(role: string): string {
  switch (role) {
    case "navigation":
      return "navigation";
    case "header":
      return "header";
    case "hero":
    case "primary-visual":
      return "hero";
    case "inspector":
      return "inspector";
    default:
      return "frame";
  }
}

/** The type-scale role a heading slot uses. */
function textRole(slot: ContentSlot): "eyebrow" | "title" | "subtitle" | "body" | "label" | "code" {
  if (slot.id.endsWith("eyebrow")) return "eyebrow";
  if (slot.id.endsWith("title")) return "title";
  if (slot.id.endsWith("description")) return "subtitle";
  if (slot.kind === "heading") return "title";
  return "body";
}

/**
 * Whether a string can wrap at all.
 *
 * A model identifier, a path, a hash or an error code has no break
 * opportunities, so wrapping it does nothing: the run is wider than the box
 * and the text runs past it. Such a string is truncated deliberately instead,
 * which keeps the layout where it was and says that the value on screen is
 * shorter than the value in the data.
 */
function isUnbreakable(text: string): boolean {
  const longest = text.split(/\s+/).reduce((max, run) => (run.length > max.length ? run : max), "");
  // A single word longer than this cannot fit a reasonable column, and no
  // amount of wrapping will help it.
  return longest.length > 28 && text.length <= longest.length + 2;
}

/** The value a metric shows when the brief supplied none. */
const NO_VALUE = "—";

/**
 * The status tone a value names, in the emitter's own vocabulary.
 *
 * Mirrors the compiler's product-language state mapping (`stateTone` in
 * compile.ts, shared by statusPill, deviceNode and modelRow) onto tone NAMES —
 * never hex, because the emitter owns the palette and the pipeline only names
 * which entry of that vocabulary applies. Same precedence as the emitter
 * (exact tone names, then readiness words, then failure words, then warning
 * words, then live words, then neutral), so a pipeline-derived tone and a
 * hand-written tone resolve to the same colours.
 */
function toneFromValue(value: string): string {
  const s = value.toLowerCase();
  if (/^(success|healthy|info|neutral|warning|degraded|error|offline)$/.test(s)) return s;
  if (/\bfits?\b|\bready\b|\bok\b|success|healthy|connected|available/.test(s)) return "success";
  if (/fail|error|insufficient|exceed|offline|denied|unavailable|rejected/.test(s)) return "error";
  if (/warn|degraded|stale|partial|pending|loading|progress|attention|pressure/.test(s)) return "warning";
  if (/info|running|live|sync|refresh/.test(s)) return "info";
  return "neutral";
}

/**
 * Whether a value-less instrument's emptiness is itself the state.
 *
 * A validation-gates readout with no value yet genuinely says "the gates have
 * not run" — the emptiness is the reading. Such a slot keeps a label-only
 * variant instead of being dropped outright (and instead of a dash that reads
 * as a value that does not exist).
 */
const EMPTINESS_IS_STATE = /\bgates?\b|validation|checklist|pending|awaiting|not yet|no value|not run|in progress/i;

/**
 * Whether a slot carries the brief's required information.
 *
 * The plan records it in the slot's reason ("Required for the decision: …"),
 * which is the one honest place the requirement survives classification.
 */
function isRequiredSlot(slot: ContentSlot): boolean {
  return slot.because.startsWith("Required for the decision");
}

/**
 * The honest call for an instrument slot whose value is null and illustrative
 * (issue #25 Phase B, defect 2).
 *
 * A readout with no reading is noise: a metric that renders "—" looks like a
 * value that does not exist, and a stack of them is what the Phase B pass saw
 * in the stress frame's support band. So the default is to OMIT the
 * instrument and note the decision. Two exceptions keep a label-only variant
 * instead, and the note says which:
 *
 * - the slot carries REQUIRED information — the label itself must stay
 *   findable on the screen (dropping it would fail the required-information
 *   verification), it just must not read as a fabricated value;
 * - the emptiness itself is the state (a validation-gates slot with no value
 *   says "the gates have not run").
 */
function valuelessInstrument(
  slot: ContentSlot,
  parent: string,
  notes: string[],
  designSystem?: DiscoveredDesignSystem,
): ProgramCall | null {
  const required = isRequiredSlot(slot);
  const emptinessIsState = EMPTINESS_IS_STATE.test(`${slot.label} ${slot.because}`);
  if (required || emptinessIsState) {
    notes.push(
      required
        ? `'${slot.id}' (${slot.label}) is required information with no value in the brief: the empty instrument was not emitted, and the information stays as a label-only text so the screen still names where the answer lands.`
        : `'${slot.id}' (${slot.label}) has no value and the emptiness itself is the state, so a label-only variant was emitted instead of the instrument — no dash reading as a value that does not exist.`,
    );
    const family = familyForRole("body", designSystem);
    return { fn: "text", id: slot.id, parent, args: { text: slot.label, role: "body", ...(family !== undefined ? { family } : {}) } };
  }
  notes.push(
    `'${slot.id}' (${slot.label}) is illustrative with no value: the empty instrument was omitted — a readout with no reading is noise. Supply a value in the brief to give it one.`,
  );
  return null;
}

/**
 * Sets every text primitive's wrapping width from the layout that was actually
 * resolved.
 *
 * ## Why this needs a second pass
 *
 * A text node's width has to be a promise: "this text wraps here". Guessing it
 * from the region's width is a guess — the region is not the column the text
 * lands in, and a header that packs three items across three columns gives the
 * title a third of the band, not all of it. Guessing wrong is not a cosmetic
 * problem either: the compiler compares the width it emitted against the box it
 * resolved, and a mismatch fails the whole build.
 *
 * So the pipeline compiles once, reads the width each text actually landed at,
 * and compiles again with those widths. The second pass resolves to the same
 * geometry (the column width does not depend on the text's content), so the
 * widths are stable rather than oscillating.
 */
export function applyMeasuredWidths(
  program: BuiltProgram["program"],
  boxes: Map<string, { id: string; x: number; y: number; w: number; h: number }>,
): { program: BuiltProgram["program"]; measured: number } {
  let measured = 0;
  const content = program.content.map((call) => {
    if (call.fn !== "text") return call;
    const box = boxes.get(call.id ?? "");
    if (box === undefined || !Number.isFinite(box.w) || box.w <= 0) return call;
    measured++;
    return { ...call, args: { ...call.args, maxWidth: Math.max(40, Math.round(box.w)) } };
  });
  return { program: { ...program, content }, measured };
}

export function buildProgram(
  brief: NormalizedBrief,
  plan: CompositionPlan,
  intelligence?: { intent: VisualIntent; notes: string[]; designSystem?: DiscoveredDesignSystem },
  designSystem?: DiscoveredDesignSystem,
): BuiltProgram {
  // The discovered design system: an explicit argument wins, then one carried
  // on the intelligence bundle. Absent (offline callers, an unreadable file)
  // the program simply carries no `designSystem` field.
  const discoveredDesignSystem: DiscoveredDesignSystem | undefined =
    designSystem ?? intelligence?.designSystem;
  const hasDesignSystem =
    discoveredDesignSystem !== undefined &&
    (discoveredDesignSystem.bodyFamily !== undefined ||
      discoveredDesignSystem.displayFamily !== undefined ||
      discoveredDesignSystem.primaryColor !== undefined ||
      discoveredDesignSystem.textColor !== undefined);
  const notes: string[] = [];
  const slotsByRegion = new Map<string, ContentSlot[]>();
  for (const slot of plan.content) {
    const list = slotsByRegion.get(slot.regionId) ?? [];
    list.push(slot);
    slotsByRegion.set(slot.regionId, list);
  }

  const regions: ProgramCall[] = [];
  const content: ProgramCall[] = [];

  for (const region of plan.regions) {
    const slots = (slotsByRegion.get(region.id) ?? []).sort((a, b) => a.order - b.order);

    // A native auto-layout container needs children whose extent is known.
    // Component stacks can use it immediately. Single-column text flows can
    // switch to it after the runtime measures their text.
    const allComponents = slots.length > 0 && slots.every((s) => s.primitive !== "text");
    const autoLayout = region.layoutMode === "flow-vertical" && allComponents;
    region.autoLayout = autoLayout;
    if (autoLayout) {
      notes.push(
        `Region '${region.id}' is built as a native auto-layout container: its ${slots.length} child item(s) have known extents, so Figma can re-lay them out.`,
      );
    } else if (allComponents && region.layoutMode !== "flow-vertical") {
      notes.push(
        `Region '${region.id}' holds components but keeps absolute placement: its composition is a ${region.layoutMode}, which is a grid rather than a stack.`,
      );
    }

    const inner = Math.max(40, region.bounds.w - region.padding.left - region.padding.right);

    // A stacked region whose declared width is narrower than the content column
    // leaves the rest of its row empty — the last band's right side went to
    // waste (a 360px inspector under an 1150px table left 790px of dead canvas).
    // The last content band takes the full width; the panels inside it re-flow
    // into columns.
    //
    // An INSPECTOR is exempt: it is not a stacked band leaving dead space, it
    // is the detail pane planned BESIDE the content, and its declared width
    // (360px) is what lets the layout band it beside the fill-width content.
    // Widening it to "fill" made it a second flexible member, banding broke,
    // and the inspector rendered as a full-width strip under the content —
    // widening the very region the banding exists to place beside.
    const lastContentIdx = (() => {
      for (let i = plan.regions.length - 1; i >= 0; i--) {
        if (plan.regions[i]!.role !== "navigation") return i;
      }
      return -1;
    })();
    const isLastBand = plan.regions.indexOf(region) === lastContentIdx && region.role !== "inspector";

    regions.push({
      fn: regionPrimitive(region.role),
      id: region.id,
      args: {
        // The role travels with the region: the primitive says what shape it
        // is, the role says what it IS. Without it a content column arrived
        // as a generic frame, and the runtime's composition inference read a
        // different screen from the plan that produced it.
        role: region.role,
        width: isLastBand && typeof region.sizing.width === "number" ? "fill" : region.sizing.width,
        height: region.sizing.height,
        ...(region.grow > 0 ? { grow: region.grow } : {}),
        gap: region.gap,
        padding: region.padding.top,
        // The composition is not decoration: it is what tells the layout
        // engine that this region holds an instrument strip rather than a
        // paragraph, and dropping it turns a band into a single column.
        composition: region.composition,
        // Whether this region's content may leave it. The compiler refuses a
        // build whose content escapes a region that does not allow it, so the
        // plan has to say which regions may.
        overflow: region.constraints.overflow,
        ...(region.layoutMode === "grid" ? { layout: "grid" } : {}),
        // The column count was worked out from the region's height and the
        // number of items it holds, so the content fits instead of running
        // past the bottom of the canvas.
        ...(region.columns !== undefined && (region.columns > 1 || region.layoutMode === "flow-vertical")
          ? { columns: region.columns }
          : {}),
        ...(autoLayout ? { autoLayout: "vertical", layout: "flow" } : {}),
      },
    });

    // Comparison attributes group into ONE side-by-side `comparison` call
    // instead of repeated metric tiles (which trip the guard's metric
    // limit). Computed once per region, before iterating its slots.
    const comparisonGroup = comparisonGroupForRegion(brief, plan, slots);
    for (const slot of slots) {
      if (comparisonGroup !== null && comparisonGroup.slotIds.has(slot.id)) {
        if (slot.id === comparisonGroup.firstSlotId) {
          content.push(comparisonGroup.call);
          const groupedRows = comparisonGroup.call.args["rows"];
          const groupedOptions = comparisonGroup.call.args["options"];
          notes.push(
            `Region '${region.id}': ${Array.isArray(groupedRows) ? groupedRows.length : 0} comparison attribute(s) built as one side-by-side comparison (${Array.isArray(groupedOptions) ? groupedOptions.length : 0} options) instead of repeated metric tiles.`,
          );
        }
        continue;
      }
      const call = slotCall(slot, region, inner, brief, notes, discoveredDesignSystem);
      if (call !== null) content.push(call);
    }
  }

  /* --- relationships that are drawn, not just stated ---------------------- */

  // A relationship the user asked for has to be *drawn* as a relationship, and
  // it has to name the nodes it connects. A line between two guessed
  // coordinates is decoration; a connector between two named nodes is a
  // relationship, and the compiler routes it against the geometry those nodes
  // actually resolved to.
  const byLabel = new Map<string, string>();
  for (const slot of plan.content) byLabel.set(slot.label.toLowerCase(), slot.id);
  for (const slot of plan.content) byLabel.set(slot.id.toLowerCase(), slot.id);

  /** The drawn edges, mirrored into program.links for the graph layout. */
  let drawnLinks: BuiltProgram["program"]["links"];

  for (const [i, interaction] of brief.interactions.entries()) {
    const from = byLabel.get(interaction.from.toLowerCase());
    const to = byLabel.get(interaction.to.toLowerCase());
    if (from === undefined || to === undefined) {
      notes.push(
        `The interaction '${interaction.from}' → '${interaction.to}' was not drawn: it does not name two pieces of content on this screen. It is recorded in the brief and left for the composition to earn.`,
      );
      continue;
    }
    const parent = plan.content.find((s) => s.id === from)?.regionId ?? plan.regions[0]?.id;
    if (parent === undefined) continue;
    content.push({
      fn: "connector",
      id: `connector-${i + 1}`,
      parent,
      args: {
        from,
        to,
        label: interaction.kind,
        routing: "orthogonal",
      },
    });
    // The same edge joins the program's links, so the region's graph layout
    // (tree/cluster for a topology composition) arranges the nodes as a graph
    // instead of stacking them in one column — which is what forced each
    // connector through the body of the node between its endpoints.
    (drawnLinks ??= []).push({ from, to, label: interaction.kind });
    notes.push(`The relationship '${interaction.from}' → '${interaction.to}' is drawn as a connector between the two named nodes.`);
  }

  /* --- visual intent ------------------------------------------------------ */

  const weights: Record<string, number> = {};
  for (const h of plan.hierarchy) {
    const region = plan.regions.find((r) => r.id === h.id);
    const chrome = region?.role === "navigation" || region?.role === "header" || region?.role === "footer" || region?.role === "status-rail";
    weights[h.id] = chrome ? 0.15 : h.rank === 1 ? 0.9 : h.rank === 2 ? 0.6 : 0.35;
  }

  /**
   * Visual intent merge order (issue #22):
   * 1. the planner's own focal and per-region weights (composer of record);
   * 2. the skill layer's compiled intent — but only its density/manner fields
   *    that the runtime consumes (`shared/ir.ts` VisualIntentSchema). Style
   *    tokens (compiled, validated) replace the free-worded direction string
   *    when they exist: a resolved manner outranks the words it was derived
   *    from. When the compiled intent has no style, the brief's words ride
   *    along exactly as they did before this layer existed.
   * 3. focal/weights from the compiled intent never override the planner's —
   *    the compiler notes a discrepancy instead (see intelligence notes).
   */
  const compiled = intelligence?.intent;
  const visualIntent: Record<string, unknown> = {
    ...(plan.focal !== null ? { focal: plan.focal.id } : {}),
    visualWeight: weights,
    ...((compiled !== undefined && Object.keys(compiled).length > 0)
      ? { style: compiled.style ?? brief.visualDirection ?? undefined, density: compiled.density, rhythm: compiled.rhythm, alignment: compiled.alignment, depth: compiled.depth, contrast: compiled.contrast }
      : { ...(brief.visualDirection !== null ? { style: brief.visualDirection } : {}) }),
  };
  // Drop keys the compiled intent legitimately left unset, so the record never
  // carries explicit undefined values (strict intent parsing rejects those).
  for (const key of Object.keys(visualIntent)) {
    if ((visualIntent as Record<string, unknown>)[key] === undefined) delete (visualIntent as Record<string, unknown>)[key];
  }

  /* --- the one disclosure (issue #23 §4) ----------------------------------- */

  // The note below used to imply the screen itself was "marked illustrative".
  // Nothing was: no text node ever carried the caveat, and the gap between
  // that sentence and the screen is what pushed reviewers to demand labels on
  // every value — a caveat storm that trains the reader to skip the one
  // sentence that matters. The disclosure policy decides it exactly once, and
  // production screens stay clean by default: no caption is painted unless
  // the caller explicitly passed onScreenDisclosure:true (cleanConcept and
  // content that already discloses suppress it too). The note records the
  // decision either way, so the report stays truthful without the screen
  // repeating itself.
  const disclosure = decideDisclosure(brief, plan);
  if (disclosure.call !== null) {
    const captionFamily = familyForRole("caption", discoveredDesignSystem);
    content.push({
      fn: "text",
      id: disclosure.call.id,
      parent: disclosure.call.parent,
      args: { text: disclosure.call.text, role: "caption", ...(captionFamily !== undefined ? { family: captionFamily } : {}) },
    });
  }
  if (disclosure.note !== null) notes.push(disclosure.note);

  /* --- placeholder copy is replaced with brief-derived copy ----------------- */

  // A generic label ("Section", "Label", "Title"…) or the screen name standing
  // alone where a headline belongs is placeholder behaviour: the slot carries
  // no information the brief gave. Replace it with the brief's own copy — the
  // primary action for a button, the purpose/primary decision elsewhere —
  // and say so in the notes. What cannot be replaced (a brief with no task
  // copy at all) is left for the verifier's placeholder gate to refuse.
  const headline = briefHeadline(brief);
  for (const call of content) {
    if (call.fn === "connector") continue;
    for (const key of ["text", "label", "title"] as const) {
      const copy = call.args[key];
      if (typeof copy !== "string" || copy.trim().length === 0) continue;
      if (!isPlaceholderCopy(copy) && !isScreenNameAlone(copy, brief)) continue;
      const replacement =
        call.fn === "button"
          ? brief.primaryAction ?? headline
          : call.args["role"] === "title"
            ? headline
            : brief.purpose?.trim() || brief.primaryDecision?.trim() || headline;
      if (replacement.length === 0 || replacement === copy) continue;
      call.args[key] = replacement;
      notes.push(
        `Placeholder copy '${copy}' on '${call.id ?? call.fn}' was replaced with brief-derived copy ('${replacement}'): a planned slot never ships carrying template filler.`,
      );
    }
  }

  /* --- no region ships empty ---------------------------------------------- */

  // The plan assigns content by kind, but a region can still end up with
  // nothing: no item preferred it, everything it held was moved for room, or
  // every slot it carried was omitted by the valueless-instrument policy. An
  // empty frame is an unfinished screen, so each region that emitted nothing
  // is filled here with structural content derived from the brief, in a form
  // appropriate to its role: the header carries the purpose/primary decision
  // (or the primary action), a footer carries the primary action as a button,
  // supporting regions carry states, values and information the first pass
  // did not place. The verifier's empty-region gate remains the backstop for
  // a program that still reaches it empty.
  //
  // **Drop over duplicate (program layer).** The plan already drops a
  // chrome/supporting region (navigation, inspector, status-rail,
  // secondary/support, footer) that has no brief-derived substantive content,
  // rather than repeating the purpose/headline sentence into it. This
  // backstop obeys the same rule: a synthesized call for one of those roles
  // may use only states, unused optional/required information, stated
  // values, product identity (navigation only) or an action (footer/header
  // only) — never a purpose/headline copy. A restricted region with nothing
  // substantive synthesizes nothing here and is left for the verifier's
  // empty-shell gate (and, at plan time, for the drop) instead of shipping
  // duplicated copy.
  const fillParented = new Map<string, number>();
  for (const call of content) {
    if (call.fn === "connector" || call.parent === undefined) continue;
    fillParented.set(call.parent, (fillParented.get(call.parent) ?? 0) + 1);
  }
  const emittedTexts = new Set<string>();
  for (const call of content) {
    for (const key of ["text", "label", "title", "detail"]) {
      const value = call.args[key];
      if (typeof value === "string" && value.trim().length > 0) emittedTexts.add(normalizeCopyText(value));
    }
  }
  const usedCallIds = new Set(content.map((c) => c.id).filter((id): id is string => typeof id === "string"));
  const nextFillId = (regionId: string, suffix: string): string => {
    const base = `slot-fill-${regionId.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "region"}-${suffix}`;
    let id = base;
    let n = 2;
    while (usedCallIds.has(id)) id = `${base}-${n++}`;
    usedCallIds.add(id);
    return id;
  };
  const pushFill = (call: ProgramCall): boolean => {
    content.push(call);
    for (const key of ["text", "label", "title", "detail"]) {
      const value = call.args[key];
      if (typeof value === "string" && value.trim().length > 0) emittedTexts.add(normalizeCopyText(value));
    }
    return true;
  };
  const fillTextCall = (region: RegionSpec, label: string, role: string, suffix: string): boolean => {
    const text = label.trim();
    if (text.length === 0) return false;
    const family = familyForRole(role, discoveredDesignSystem);
    return pushFill({ fn: "text", id: nextFillId(region.id, suffix), parent: region.id, args: { text, role, ...(family !== undefined ? { family } : {}) } });
  };
  const fillButtonCall = (region: RegionSpec, label: string | null | undefined, suffix: string): boolean => {
    const text = label?.trim() ?? "";
    if (text.length === 0) return false;
    return pushFill({
      fn: "button",
      id: nextFillId(region.id, suffix),
      parent: region.id,
      args: { label: text, variant: text === brief.primaryAction ? "primary" : "secondary" },
    });
  };
  const fillStatesCall = (region: RegionSpec): boolean => {
    if (brief.states.length === 0) return false;
    if (content.some((c) => Array.isArray(c.args["states"]))) return false;
    return pushFill({
      fn: "statusPill",
      id: nextFillId(region.id, "states"),
      parent: region.id,
      args: { label: `States — ${brief.states.join(" · ")}`, states: [...brief.states] },
    });
  };
  const fillUnusedInfoCall = (region: RegionSpec): boolean => {
    const pool = [...brief.optionalInformation, ...plan.notPlaced.map((n) => n.label), ...brief.requiredInformation];
    const item = pool.find((t) => !emittedTexts.has(normalizeCopyText(t)));
    if (item === undefined) return false;
    const value = brief.values[item] ?? null;
    return fillTextCall(region, value !== null ? `${item} — ${value}` : item, "body", "info");
  };
  const fillValuesCall = (region: RegionSpec): boolean => {
    const entry = Object.entries(brief.values).find(([key]) => !emittedTexts.has(normalizeCopyText(key)));
    if (entry === undefined) return false;
    return pushFill({ fn: "metric", id: nextFillId(region.id, "value"), parent: region.id, args: { label: entry[0], value: entry[1] } });
  };

  const purposeText = brief.purpose?.trim() || brief.primaryDecision?.trim() || "";
  /**
   * Roles that may never receive a synthesized purpose/headline copy (the
   * same restricted set the plan's structural fill uses). Mirrored here so
   * the backstop cannot reintroduce the duplication the plan removed.
   */
  const RESTRICTED_FILL_ROLES = new Set(["navigation", "inspector", "status-rail", "secondary", "footer"]);
  for (const region of plan.regions) {
    if ((fillParented.get(region.id) ?? 0) > 0) continue;
    let filled = false;
    let how = "";
    if (region.role === "header") {
      filled =
        fillTextCall(region, headline, "title", "headline") ||
        fillButtonCall(region, brief.primaryAction, "action") ||
        fillTextCall(region, purposeText, "subtitle", "purpose");
      how = "the purpose/primary-decision headline, or the primary action";
    } else if (region.role === "status-rail") {
      filled = fillStatesCall(region) || fillUnusedInfoCall(region) || fillValuesCall(region);
      how = "the declared states, unused information or a stated value";
    } else if (region.role === "footer") {
      filled =
        fillButtonCall(region, brief.primaryAction ?? brief.secondaryActions[0], "action") ||
        fillStatesCall(region) ||
        fillUnusedInfoCall(region) ||
        fillValuesCall(region);
      how = "the primary action as a button, or brief-derived supporting content";
    } else if (region.role === "navigation") {
      filled =
        fillTextCall(region, brief.product ?? "", "eyebrow", "product") ||
        fillUnusedInfoCall(region) ||
        fillValuesCall(region) ||
        fillStatesCall(region);
      how = "the product identity, or brief-derived supporting content";
    } else if (region.role === "inspector" || region.role === "secondary") {
      filled = fillStatesCall(region) || fillUnusedInfoCall(region) || fillValuesCall(region);
      how = "brief-derived supporting content (states, values and information)";
    } else {
      // Payload regions (content, primary-visual, hero, custom): the task
      // sentence is legitimate primary copy here, after every substantive
      // source. Product identity and actions stay out of this pool.
      filled =
        fillStatesCall(region) ||
        fillUnusedInfoCall(region) ||
        fillValuesCall(region) ||
        fillTextCall(region, purposeText, "body", "purpose") ||
        fillTextCall(region, headline, "body", "headline");
      how = "brief-derived supporting content (states, values and information)";
    }
    if (!filled && !RESTRICTED_FILL_ROLES.has(region.role)) {
      const combined =
        headline.length > 0 && normalizeCopyText(brief.screen) !== normalizeCopyText(headline)
          ? `${brief.screen} — ${headline}`
          : purposeText || headline || brief.screen;
      filled = fillTextCall(region, combined, "body", "summary");
      how = "the screen name with its purpose";
    }
    if (filled) {
      fillParented.set(region.id, 1);
      notes.push(`Region '${region.id}' would have been built empty, so it was filled with ${how} derived from the brief — a planned region never ships as an empty frame.`);
    } else if (RESTRICTED_FILL_ROLES.has(region.role)) {
      notes.push(
        `Region '${region.id}' (${region.role}) emitted nothing and has no brief-derived substantive content to synthesize (states, unused information, stated values${region.role === "navigation" ? ", product identity" : ""}${region.role === "footer" ? " or an action" : ""}); no purpose/headline copy was duplicated into it. It is left empty for the empty-shell gate rather than shipped carrying a repeated sentence — at plan time such a region is dropped instead.`,
      );
    }
  }

  if (hasDesignSystem) {
    notes.push(
      `The file's design system was discovered before building and carried on the program as 'designSystem' (${Object.keys(discoveredDesignSystem as DiscoveredDesignSystem).join(", ")}); text primitives created here carry the discovered families.`,
    );
  }

  if (intelligence !== undefined && Object.keys(intelligence.intent).length > 0) {
    const fields = Object.keys(intelligence.intent).filter((k) => k !== "visualWeight");
    if (fields.length > 0) {
      notes.push(
        `The skill layer's compiled visual intent carried the build: ${fields.join(", ")}. ${intelligence.notes.length} compile note(s) name how each field was decided.`,
      );
    }
  } else if (intelligence !== undefined && intelligence.notes.length > 0) {
    notes.push(`The skill layer ran but compiled no canonical intent fields; the build uses default taste or the planner's own derivation. First note: ${intelligence.notes[0]}`);
  }

  return {
    program: {
      canvas: {
        name: plan.canvas.name,
        width: plan.canvas.width,
        height: plan.canvas.height,
        grid: plan.canvas.grid,
      },
      regions,
      content,
      /**
       * The composition contract (issue #28).
       *
       * The plan's composition model, frozen and carried into the build: the
       * regions, the box each one was given, the relations between them, the
       * focal, and which region each content slot belongs to. The runtime
       * measures the resolved geometry against it, and refuses a build that
       * came out as a different composition.
       */
      compositionContract: deriveCompositionContract({
        canvas: plan.canvas,
        regions: plan.regions.map((r) => ({
          id: r.id,
          role: r.role,
          composition: r.composition,
          bounds: r.bounds,
        })),
        hierarchy: plan.hierarchy,
        focal: plan.focal,
        content: plan.content.map((s) => ({ id: s.id, regionId: s.regionId })),
        source: "design_pipeline",
      }),
      visualIntent,
      ...(drawnLinks !== undefined && drawnLinks.length > 0 ? { links: drawnLinks } : {}),
      ...(hasDesignSystem && discoveredDesignSystem !== undefined ? { designSystem: discoveredDesignSystem } : {}),
    },
    notes,
  };
}

/**
 * Parses a budget statement into the figures the memoryBudget primitive draws.
 *
 * Understands the shape the demo briefs state ("16 GB of 1.5 TB available") and
 * normalises the units to GB so the bar's fractions compare like with like.
 * Returns null for anything it cannot read — the caller falls back to a
 * labelled metric rather than inventing figures.
 */
function parseMemoryBudget(value: string | null): { used: number; total: number; remaining: number; unit: string } | null {
  if (value === null) return null;
  const match = value.match(/([\d.]+)\s*(B|KB|MB|GB|TB)\s+of\s+([\d.]+)\s*(B|KB|MB|GB|TB)/i);
  if (!match) return null;
  const toGB = (n: number, unit: string): number => {
    switch (unit.toUpperCase()) {
      case "TB": return n * 1024;
      case "GB": return n;
      case "MB": return n / 1024;
      case "KB": return n / (1024 * 1024);
      default: return n / (1024 * 1024 * 1024);
    }
  };
  const used = toGB(parseFloat(match[1]!), match[2]!);
  const total = toGB(parseFloat(match[3]!), match[4]!);
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return null;
  return { used, total, remaining: Math.max(0, total - used), unit: "GB" };
}

/**
 * Groups a region's comparison attributes into ONE `comparison` call.
 *
 * When a brief compares the same attributes across two or more options
 * (stated options, explicit `optionValues` arrays, or one joined
 * " · "-separated value per attribute), emitting each attribute as its own
 * metric tile repeats the metric furniture the product guard limits — a
 * side-by-side comparison is the honest shape for the same content. The
 * grouped slots are emitted once, at the first grouped slot's position,
 * under that slot's id.
 *
 * plan.ts's `emittedSpecFor` mirror deliberately stays per-slot
 * (estimates taller — the safe direction); grouping is a program-build
 * transform, so the plan's per-slot estimate never has to change.
 *
 * Returns null whenever the region is not a comparison or its attributes
 * do not line up on a common option count — and on any shape surprise,
 * never breaking `buildProgram`.
 */
function comparisonGroupForRegion(
  brief: NormalizedBrief,
  plan: CompositionPlan,
  slots: ContentSlot[],
): { call: ProgramCall; slotIds: Set<string>; firstSlotId: string } | null {
  try {
    if (!Array.isArray(slots) || slots.length === 0) return null;
    const explicitOptions = brief.options;
    const hasComparisonIntent =
      (explicitOptions !== undefined && explicitOptions.length >= 2) ||
      plan.composition === "comparison" ||
      plan.composition === "split-view" ||
      brief.desiredComposition === "comparison" ||
      /compar/i.test(`${brief.screen ?? ""} ${brief.purpose ?? ""} ${brief.primaryDecision ?? ""}`);
    if (!hasComparisonIntent) return null;

    const GROUPABLE_PRIMITIVES = new Set(["metric", "panel", "sectionHeader", "modelRow"]);
    const valuesFor = (slot: ContentSlot): string[] | null => {
      const stated = brief.optionValues?.[slot.label];
      if (Array.isArray(stated) && stated.length >= 2) return [...stated];
      if (typeof slot.value === "string") {
        const parts = slot.value.split("·").map((s) => s.trim()).filter(Boolean);
        if (parts.length >= 2) return parts;
      }
      return null;
    };
    const candidates = slots.filter(
      (slot) =>
        typeof slot.value === "string" &&
        slot.value.trim().length > 0 &&
        GROUPABLE_PRIMITIVES.has(slot.primitive) &&
        slot.kind !== "heading" &&
        slot.kind !== "action",
    );
    if (candidates.length < 2) return null;
    const valuesBySlotId = new Map<string, string[] | null>(candidates.map((slot) => [slot.id, valuesFor(slot)]));

    let optionCount: number;
    if (explicitOptions !== undefined && explicitOptions.length >= 2) {
      optionCount = explicitOptions.length;
    } else {
      // The modal values-length among candidates: most frequent, tie → the
      // larger count. Deterministic (counts only, no slot-order input).
      const frequencies = new Map<number, number>();
      for (const values of valuesBySlotId.values()) {
        if (values === null) continue;
        frequencies.set(values.length, (frequencies.get(values.length) ?? 0) + 1);
      }
      let bestLength: number | null = null;
      let bestFrequency = 0;
      for (const [length, frequency] of frequencies) {
        if (frequency > bestFrequency || (frequency === bestFrequency && (bestLength === null || length > bestLength))) {
          bestLength = length;
          bestFrequency = frequency;
        }
      }
      if (bestLength === null) return null;
      optionCount = bestLength;
    }
    if (optionCount < 2) return null;

    const grouped = candidates.filter((slot) => {
      const values = valuesBySlotId.get(slot.id);
      return values !== undefined && values !== null && values.length === optionCount;
    });
    if (grouped.length < 2) return null;

    const options =
      explicitOptions !== undefined && explicitOptions.length >= 2
        ? explicitOptions.map((option) => ({ name: option.name, ...(option.photo ? { photo: option.photo } : {}) }))
        : Array.from({ length: optionCount }, (_, i) => ({ name: `Option ${i + 1}` }));
    const rows = grouped.map((slot) => {
      const values = valuesBySlotId.get(slot.id) ?? [];
      return { label: slot.label, ...Object.fromEntries(values.map((v, j) => [`v${j}`, v])) };
    });
    const firstGroupedSlot = grouped[0]!;
    return {
      call: {
        fn: "comparison",
        id: firstGroupedSlot.id,
        parent: firstGroupedSlot.regionId,
        args: { options, rows },
      },
      slotIds: new Set(grouped.map((slot) => slot.id)),
      firstSlotId: firstGroupedSlot.id,
    };
  } catch {
    return null;
  }
}

/** Turns one content slot into a runtime call. `notes` records the builder's honest decisions. */
function slotCall(
  slot: ContentSlot,
  region: RegionSpec,
  inner: number,
  brief: NormalizedBrief,
  notes: string[],
  designSystem?: DiscoveredDesignSystem,
): ProgramCall | null {
  const id = slot.id;
  const parent = region.id;
  switch (slot.primitive) {
    case "text": {
      const role = textRole(slot);
      // A title slot carrying the screen name alone (or generic filler) is
      // placeholder behaviour: the headline carries the purpose or the
      // primary decision instead. The screen name still names the frame.
      const headlineFallback =
        (role === "title" && (isScreenNameAlone(slot.label, brief) || isPlaceholderCopy(slot.label))) || slot.label.trim().length === 0
          ? briefHeadline(brief)
          : "";
      const family = familyForRole(role, designSystem);
      return {
        fn: "text",
        id,
        parent,
        args: {
          // A text slot is the fallback primitive for long labels; when the
          // brief supplied a demo value for the information, dropping it would
          // ship the label with no answer under it — the "—" symptom. The
          // value rides on the same content, separated by an em dash.
          text: headlineFallback.length > 0 ? headlineFallback : slot.value !== null ? `${slot.label} — ${slot.value}` : slot.label,
          role,
          ...(family !== undefined ? { family } : {}),
          // The wrapping width is set from the resolved layout in a second
          // pass (see applyMeasuredWidths): the column a text lands in is not
          // the region's width, and guessing it makes the compiler's own
          // geometry check fail.
          ...(isUnbreakable(slot.label) ? { truncate: true } : {}),
        },
      };
    }
    case "button":
      return {
        fn: "button",
        id,
        parent,
        args: {
          label: slot.label,
          variant: slot.kind === "action" && slot.id.includes("primary") ? "primary" : "secondary",
        },
      };
    case "metric":
      if (slot.value === null && slot.illustrative) {
        return valuelessInstrument(slot, parent, notes, designSystem);
      }
      return {
        fn: "metric",
        id,
        parent,
        args: {
          label: slot.label,
          value: slot.value ?? NO_VALUE,
          ...(slot.value === null ? { valueStyle: "technical" } : {}),
        },
      };
    case "statusPill": {
      /**
       * A status pill's meaning is its label AND its tone (issue #25 Phase B,
       * defect 1). The brief's current value ("cluster health: Degraded")
       * must be the pill the screen reads as the thing's status — carrying
       * the value in the label, with the matching tone from the emitter's own
       * vocabulary. The declared states (ready/degraded/…) belong to the
       * state strip as state evidence, each with its own honest tone — so a
       * value-less state strip is labelled by its SET of states, never by its
       * first entry standing in for the current value.
       */
      if (slot.value !== null) {
        return {
          fn: "statusPill",
          id,
          parent,
          args: {
            label: `${slot.label} — ${slot.value}`,
            tone: toneFromValue(slot.value),
            ...(slot.states !== undefined ? { states: slot.states } : {}),
          },
        };
      }
      if (slot.states !== undefined) {
        notes.push(
          `The state strip '${slot.id}' carries the declared states (${slot.states.join(", ")}) for the runtime's per-state expansion. REMAINING CONCERN, runtime-side: the interaction-state expansion (interpreter.ts, outside the pipeline) defines only its own interaction vocabulary for statusPill, so declared states outside it warn-and-skip and the survivors carry the strip's base label — per-state honest tones for domain states like 'ready'/'degraded' are a fix for the runtime's state tables, not the pipeline. The value-vs-state distinction the brief needs is carried by the value pill instead.`,
        );
        return {
          fn: "statusPill",
          id,
          parent,
          args: { label: `States — ${slot.states.join(" · ")}`, states: slot.states },
        };
      }
      return { fn: "statusPill", id, parent, args: { label: slot.label } };
    }
    case "modelRow":
      return {
        fn: "modelRow",
        id,
        parent,
        args: { title: slot.label, ...(slot.value !== null ? { value: slot.value } : {}) },
      };
    case "fitGauge": {
      // A verdict from the brief's own demo value: "Fits · 1.48 TB headroom"
      // becomes fits:true, verdict "Fits", detail "1.48 TB headroom". No value
      // means no evidence for a verdict — the honest fallback is the metric
      // placeholder, never a fabricated fit.
      const value = slot.value ?? "";
      const parts = value.split("·").map((s) => s.trim()).filter(Boolean);
      const fits = /\bfits\b/i.test(value) && !/does not fit|doesn'?t fit|no fit/i.test(value);
      if (value === "") {
        if (slot.illustrative) return valuelessInstrument(slot, parent, notes, designSystem);
        return { fn: "metric", id, parent, args: { label: slot.label, value: NO_VALUE, valueStyle: "technical" } };
      }
      return {
        fn: "fitGauge",
        id,
        parent,
        // The information label rides on the detail line, so the required
        // information stays findable on the screen — the gauge answers it.
        args: { fits, verdict: parts[0] ?? "Fits", detail: `${slot.label} — ${parts.slice(1).join(" · ")}` },
      };
    }
    case "memoryBudget": {
      // "16 GB of 1.5 TB available" becomes a budget bar: required 16, available
      // 1536 GB, headroom 1520. The units normalise to GB so the bar's fractions
      // are honest. Anything unparseable falls back to the labelled metric.
      const budget = parseMemoryBudget(slot.value);
      if (budget === null) {
        if (slot.value === null && slot.illustrative) return valuelessInstrument(slot, parent, notes, designSystem);
        return { fn: "metric", id, parent, args: { label: slot.label, value: slot.value ?? NO_VALUE, ...(slot.value === null ? { valueStyle: "technical" } : {}) } };
      }
      return {
        fn: "memoryBudget",
        id,
        parent,
        // The readout states the figures, so the labels stay the figures too:
        // word labels ("Required / Available GB used") read as soup where the
        // numbers ("16 / 1536 GB used") read as a readout. The caption naming
        // the information is the title.
        args: { title: slot.label, ...budget },
      };
    }
    case "panel":
      // The panel primitive takes only a title, so a stated value used to be
      // dropped here: the screen showed "price" with no price while the
      // verifier (which checks label text) passed it. A valued item is a
      // readout, so it becomes a metric (label + value); a value-less one
      // stays a titled panel.
      if (slot.value !== null && String(slot.value).trim() !== "") {
        return { fn: "metric", id, parent, args: { label: slot.label, value: String(slot.value) } };
      }
      return { fn: "panel", id, parent, args: { title: slot.label } };
    case "sectionHeader":
      // Same rule as panel: a section header carries a title only, so a
      // valued relationship item would lose its reading. A valued item is a
      // readout (metric); a value-less one stays the field's header.
      if (slot.value !== null && String(slot.value).trim() !== "") {
        return { fn: "metric", id, parent, args: { label: slot.label, value: String(slot.value) } };
      }
      return { fn: "sectionHeader", id, parent, args: { title: slot.label } };
    case "timelineEvent":
      // A value-less event is instrumentation with no reading, same as a
      // value-less metric: the same policy applies (issue #25 Phase B).
      if (slot.value === null && slot.illustrative) {
        return valuelessInstrument(slot, parent, notes, designSystem);
      }
      return {
        fn: "timelineEvent",
        id,
        parent,
        // The event's when rides on the brief's demo value; a hardcoded dash
        // dropped it, so every timeline slot rendered the same dead "—".
        args: { title: slot.label, date: slot.value ?? "—" },
      };
    case "deviceNode":
      return { fn: "deviceNode", id, parent, args: { label: slot.label } };
    default:
      return null;
  }
}
