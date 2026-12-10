/**
 * Exposes the runtime and IR compiler as MCP tools.
 *
 * Deliberately not a `program` string. The model sends structured calls naming
 * built-in primitives; see `runtime/interpreter.ts` for why there is no eval
 * path anywhere in this system.
 */
import { z } from "zod";
import { createHash } from "node:crypto";
import { executeRuntime, PRIMITIVE_NAMES, RUNTIME_PRIMITIVES, type RuntimeResult } from "./interpreter";
import { PRIMITIVE_ARGUMENTS, PRIMITIVE_EXAMPLES } from "./primitive-schema";
import { compileIR } from "./compile";
import { measureProgramText } from "./measure";
import { placeRootFrame } from "./placement";
import { inferArtDirection, isAutoStyleEligible } from "./visual-presets";
import { DesignIRSchema, canvasSize } from "../../../shared/ir";
import type { PreflightResult } from "../../../shared/protocol";
import { guardMutation, resolveExistingResources } from "../plan/gate";
import { dispatchTransaction, type ScoreGuardEvidence } from "../transaction";
import { scoreDesign } from "../review/score";
import { preflightCheckTag, validateTransaction } from "../preflight";
import { effectiveRules, loadMemory, projectKey } from "../memory/store";
import { coreRules } from "../memory/rules-core";
import { runGuard, snapshotFromIR } from "../memory/guard";
import { resolveProfile } from "../memory/profiles";
import { assessIRIntelligence, assessRuntimeIntelligence, planlessScreenRefusal, programRegionCount } from "../design/intelligence-gate";
import { recordPlanlessScreenRefusal, recordProvenanceWaiver } from "../metrics";
import { contentRevision } from "../design/quality/revision";
import { resolvePlan } from "../plan/registry";
import { inferComposition } from "./layout";
import type { PreflightContext } from "../preflight-blocking";
import type { Session, SessionRegistry } from "../sessions";

/* -------------------------------------------------------------------------- */
/* Schemas                                                                    */
/* -------------------------------------------------------------------------- */

const RUNTIME_GUIDE = [
  "Declarative design program. This is JSON naming built-in primitives, NOT code.",
  "There is no eval path: nothing here is executed as JavaScript.",
  "",
  "Structure:",
  "  canvas   { name?, width?, height?, grid?, newPage?, fill?, deck? }",
  "           deck:true makes every region a 1920x1080 slide (Figma Slides). One program, one deck.",
  "  regions  [ { fn, id?, args } ]   top-level areas, in order (slides in deck mode)",
  "  content  [ { fn, id?, parent?, args } ]   anything inside a region",
  "  templates [ { name, parameters?, body: [content calls] } ]   reusable drawable patterns",
  "            Built in: page-header, field-row, action-row, section, empty-state, error-state.",
  "            A program template with the same name replaces the built-in silently.",
  "",
  "Visual intent - how the screen should be SEEN, not what it contains:",
  "  visualIntent { style?, composition?, density?: airy|calm|balanced|dense, focal?,",
  "                 visualWeight?: { region: 0-1 }, depth?, rhythm?, alignment?, contrast? }",
  "              density rescales the spacing system; visualWeight becomes growth;",
  "              the focal region absorbs slack first. Omit it freely: every field",
  "              has a neutral default and omission degrades to current behaviour.",
  "  style presets (one name or a comma list of directives):",
  "    calm-technical     generous whitespace, quiet labels, tabular numerals",
  "    technical-editorial  report-like: headline carries the decision",
  "    quiet-instrument   dense, strict grid, values first and mono",
  "    high-contrast-ops  bold emphasis for state that must be seen",
  "    gallery-warm       airy, centered, warm showcase surfaces",
  "    editorial-bold     oversized type, one message, warm air",
  "    dense-admin        tight rows, strict grid, quiet chrome",
  "    soft-modern        quiet surfaces; hierarchy from type, not borders",
  "    shorthands: compact, airy, minimal, editorial, instrument, warm.",
  "    Omitting style is fine — a curated direction is inferred from the",
  "    composition shape and reported as artDirection in the result.",
  "",
  "Reusable patterns:",
  "  define a template once in 'templates', then stamp it with",
  "  { fn: 'template', id?, parent?, args: { name, values? } }.",
  "  Bodies accept text, shape, vector, semantic components and connectors only;",
  "  no nested templates, regions, variables or styles. Use {{name}} placeholders.",
  "",
  "Region primitives:",
  "  navigation  a side or top rail. width: 240 gives a side rail; omit for a full-width band.",
  "  hero        the primary visual region. Set grow: 2 to make it absorb slack.",
  "  header      a band above the content.",
  "  inspector   a side detail panel.",
  "  frame       a generic region.",
  "",
  "Content primitives:",
  "  text         args: { text, role?, size?, weight?, fill?, maxWidth?, letterSpacing? }",
  "                role: eyebrow | title | subtitle | body | label | value | caption | code",
  "                letterSpacing spaces a wordmark out; tracked capitals are what make it a wordmark.",
  "  metric       args: { label, value, delta?, surface?, radius? }  expands to label+value+delta",
  "  statusPill   args: { label, surface?, color? }",
  "  deviceNode   args: { label, memory?, surface? }",
  "  navItem      args: { label, color?, surface? }",
  "  button       args: { label, variant?: primary|secondary|destructive|quiet|loading|disabled, states? }",
  "  panel        args: { title, surface?, radius? }",
  "  sectionHeader args: { title, action?, subtitle? }",
  "  divider      args: { color?, orientation?: horizontal|vertical, strokeWeight? }  vertical swaps the axes; the 1px rect is the horizontal hairline only",
  "  modelRow     args: { title }",
  "  shape        args: { shape: rect|ellipse|line|polygon|star, fill?, stroke?, radius? }  line is a horizontal rule (a vector with tight stroke-sized bounds, not a rectangle)",
  "                polygon/star take sides, innerRatio (star), rotation. Vertices are computed,",
  "                so a hexagon reads as a hexagon.",
  "  logoMark     args: { mark: ring|orbit|chevron|hex|bars|prism|wave|grid|shield|bolt|lens|arc, size?, color?, surface?, strokeWeight? }",
  "                A deterministic geometric mark on a shared optical grid. Pair it with a text",
  "                wordmark (caps + letterSpacing) for a complete logo. Never hand-write mark geometry.",
  "  logoGrid     args: { size?, divisions?, color? }   construction guides + bounding square (hairline, dashed)",
  "  logoLockup   args: { mark, wordmark, color?, size? }   mark plus tracked-out caps, optically aligned",
  "  vector       args: { path, stroke?, strokeWeight?, fill?, windingRule?, strokeCap?, strokeJoin?, dashPattern? }",
  "                absolute M/L/H/V/C/Q/S/T/A/Z (relative normalised); beziers preserved, arcs flattened",
  "  vectorPlan   args: { steps: [{op silhouette|path|cutout|mirror|translate|snap, ...}] }",
  "                silhouette{mark,cx,cy,r} path{path} cutout{path} mirror{axis,center} translate{dx,dy} snap{grid}",
  "                Composes operands; boolean subtraction itself runs in Figma via booleanGroup.",
  "  booleanGroup args: { operation: union|subtract|intersect|exclude, targets: [id, id, ...] }",
  "                Native Figma boolean of already-emitted siblings. First target is the base for subtract.",
  "  flowNode     args: { label|title, detail|body?, surface?, color? }",
  "  decisionDiamond args: { label|title, color?, surface? }",
  "  timelineEvent args: { date, title|label, body|detail? }",
  "  chartBar     args: { title|label, values: [n...], labels?: [...], accent?, caption? }",
  "  chartLine    args: { title|label, values: [n...], accent?, caption? }   ordered series scaffold",
  "  chartPie     args: { title|label, values: [n...] | shares: [{label,value}], labels?: [...], caption? }",
  "  callout      args: { text|body|label, detail? }   annotation: same, quieter surface",
  "  sectionDivider args: { title|label }   quoteBlock args: { quote|text|body, author|caption? }",
  "  imageFrame   args: { alt?, caption?, src? }   placeholder with crop + caption",
  "  slideMaster  args: { title|name, background?, footer? }   reusable 1920x1080 master as a component",
  "  deckOutline  args: { title?, acts: [s...] }   narrative arc rendered as an inspectable list",
  "  stat         args: { value|number, label?, color? }   bullets args: { title?, items: [s...] }",
  "  slide        a full-bleed slide region (deck mode: one region, one slide, varied compositions)",
  "  stage        the focal artifact inside a slide   column: one column of a multi-column composition",
  "  topologyMap  args: { title, nodes?: [{ id, label?, memory?, health?, compute?, shard?, status?: selected|healthy|degraded|offline|pressured|warning }],",
  "                edges?: [{ from, to, latency?, bandwidth?, label?, meaning?, weight?: critical|major|minor }], selectedId? }",
  "              Nodes say what they are (status draws the state stroke; pressured draws amber).",
  "              Edges say why they exist (meaning joins the label) and how much they matter",
  "              (critical draws 3px, major 2px, minor 1px dashed). Unlabeled edges warn: an",
  "              unexplained line is decoration. Edge labels join the layout links, so the",
  "              graph arranges around what is actually connected.",
  "  template     args: { name, values? }   stamps a user-defined template from 'templates'",
  "  connector    args: { from, to, routing?: straight|orthogonal|curved, label?, arrowEnd?, arrowStart?, curvature?, dashPattern? }",
  "              Connects two node ids. Geometry is solved from the placed boxes,",
  "              so the line lands on the nodes it names rather than at a guessed coordinate.",
  "  variable     args: { name, type?: color|number|string|boolean, color?|value?, values?, collection?, scopes? }",
  "              Creates a real Figma variable. values accepts { mode: value } for light/dark.",
  "              Prefer tokens over hex everywhere: write fill:'color/surface' instead of a literal",
  "              and the compiler binds the node to the variable automatically. Run seed_design_system",
  "              once per file so the canonical set exists before you reference it.",
  "  paintStyle   args: { name, color, opacity? }",
  "  textStyle    args: { name, size, weight?, family?, lineHeight?, letterSpacing?, fill? }",
  "",
  "Region args:",
  "  width/height  a number, 'fill' (share leftover space) or 'hug'",
  "  grow          0-10, weights how a 'fill' region absorbs slack",
  "  gridColumns/gridGutter  e.g. { gridColumns: 12, gridGutter: 24 } puts a hidden",
  "                12-column alignment grid on the region frame (report SetGrid)",
  "  layout        flow (default) | grid | tree | cluster | masonry | timeline | radial | force | topology",
  "                tree/masonry/timeline/cluster compute the geometry for you. 'topology'",
  "                picks tree when links exist and cluster otherwise. Omitting layout picks",
  "                the algorithm from the region's composition.",
  "  columns       column count for grid and masonry",
  "",
  "Relations - relationships instead of coordinates:",
  "  relations  [ { id, rightOf?, below?, alignTo?, width?, height?, gap?, top?, left?, right?, bottom?, inset? } ]",
  "              rightOf: 'inspector', gap: 24, width: 320 places a panel beside another.",
  "              alignTo: start|center|end|stretch|top|middle|bottom|baseline",
  "              width/height: 'fill' spans to the parent edge. Applied after layout, in",
  "              dependency order, so chains resolve regardless of the order you write them.",
  "",
  "Links - topology edges for tree/force layouts and for connectors:",
  "  links      [ { from, to, label? } ]",
  "",
  "Example - a topology map with connectors, a cluster and a design token:",
  JSON.stringify(
    {
      canvas: { name: "Compute Topology", width: 1440, height: 900, grid: 8 },
      regions: [{ fn: "hero", id: "map", args: { width: "fill", height: "fill", composition: "topology", layout: "topology" } }],
      links: [
        { from: "hub", to: "n1", label: "8us" },
        { from: "hub", to: "n2" },
        { from: "n1", to: "n3" },
      ],
      content: [
        { fn: "variable", id: "tok-surface", args: { name: "surface", color: "#FFFDF9" } },
        { fn: "deviceNode", id: "hub", parent: "map", args: { label: "hub-01", memory: "1.8 TB" } },
        { fn: "deviceNode", id: "n1", parent: "map", args: { label: "node-01" } },
        { fn: "deviceNode", id: "n2", parent: "map", args: { label: "node-02" } },
        { fn: "deviceNode", id: "n3", parent: "map", args: { label: "node-03" } },
        { fn: "connector", id: "c1", parent: "map", args: { from: "hub", to: "n1", label: "8us" } },
        { fn: "connector", id: "c2", parent: "map", args: { from: "hub", to: "n2" } },
        { fn: "connector", id: "c3", parent: "map", args: { from: "n1", to: "n3" } },
      ],
    },
    null,
    2,
  ),
].join("\n");

export const RuntimeArgs = z
  .object({
    sessionId: z.string().max(200).optional(),
    program: z.unknown().describe("The declarative program. See the tool description for the schema."),
    /** Validate and return the compiled operations without touching Figma. */
    dryRun: z.boolean().optional().describe("Compile and report, but create nothing. Use this first."),
    description: z.string().max(1000).optional(),
    /** Records that a human approved a change this tool previously refused. */
    approved: z.boolean().optional(),
    reason: z.string().max(400).optional(),
    transactionId: z.string().max(200).optional(),
    /**
     * Split a large build into sequential per-chunk transactions instead of one
     * giant one (FigDes §30). Each chunk commits separately with its own
     * rollback, temp ids remap across chunks, and a failure stops the build
     * with per-chunk results instead of losing everything. The tradeoff is real
     * and stated: chunked builds take one undo per chunk, not one undo total.
     */
    chunked: z.boolean().optional().describe("Build in sequential chunked transactions. For large programs."),
    /**
     * The product profile for this build (GitHub issue #27). Omitted =
     * resolved from the project's memory; none = no product rules apply.
     */
    profile: z.string().max(80).optional(),
  })
  .strict();

export const CompileArgs = z.object({ ir: DesignIRSchema, dryRun: z.boolean().optional(), profile: z.string().max(80).optional() }).strict();

/**
 * Compact MCP-advertised mirror of CompileArgs, used ONLY for tool
 * registration (tools/list): the full DesignIRSchema JSON is ~12KB and would
 * otherwise repeat verbatim in the listing. `compileIrTool` keeps parsing
 * args with the full CompileArgs above, so strict IR validation is
 * unchanged. `sessionId` is accepted (and ignored — compile_ir touches no
 * Figma session) for consistency with the other tools; the compile_ir
 * handler in tools.ts strips it before compileIrTool's strict parse.
 * Note CompileArgs itself has no sessionId field.
 */
export const CompactCompileArgs = z
  .object({
    sessionId: z.string().max(200).optional().describe("Ignored (compile_ir touches no Figma session); accepted for consistency with other tools."),
    ir: z.record(z.unknown()).describe("Design IR: canvas, regions, content"),
    dryRun: z.boolean().optional().describe("Compile and report, but create nothing. Defaults to true for this tool."),
    profile: z.string().max(80).optional().describe("Product profile name for the guard rules. Omitted = core rules only."),
  })
  .strict();

/**
 * Issue #29 — how many top-level regions make a program a SCREEN rather than
 * a component. Three is the smallest real screen shell (content + two
 * supports); a one- or two-region program is a card, a panel, a pair — and
 * the auto art-direction fallback keeps serving those without a plan.
 */
const PLANDLESS_SCREEN_MIN_REGIONS = 3;

/* -------------------------------------------------------------------------- */
/* Catalogue                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * The primitive catalogue, so the model can discover what exists.
 *
 * Names and descriptions were not enough: hard stress test #10 found a model
 * guessing `vectorPlan`, `logoGrid` and `logoLockup` arguments and having each
 * guess rejected with no way to discover the right one. The accepted argument
 * schemas, their types and a worked example now travel with the name, so
 * discovery *is* the schema rather than a pointer to one.
 */
export function runtimeCatalogue(options: { category?: string; kind?: string; names?: string[]; limit?: number; offset?: number }): {
  primitives: unknown[];
  total: number;
  next: { offset: number } | null;
  /** Shared argument definitions, emitted once and referenced by `args.ref`. */
  commonArgs?: Record<string, unknown[]>;
};
/** Bare call = the whole catalogue, in order (array form kept for pinned tests). */
export function runtimeCatalogue(): Array<Record<string, unknown>>;
export function runtimeCatalogue(
  options?: { category?: string; kind?: string; names?: string[]; limit?: number; offset?: number },
): unknown[] | { primitives: unknown[]; total: number; next: { offset: number } | null; commonArgs?: Record<string, unknown[]> } {
  const all = PRIMITIVE_NAMES.map((name) => {
    const spec = RUNTIME_PRIMITIVES[name];
    const args = PRIMITIVE_ARGUMENTS[name] ?? [];
    const example = PRIMITIVE_EXAMPLES[name];
    return {
      name,
      kind: spec.kind,
      description: spec.description,
      args: args.map((a) => ({
        name: a.name,
        type: a.type,
        description: a.description,
        ...(a.values !== undefined && a.values.length > 0 ? { values: [...a.values] } : {}),
        ...(a.example !== undefined ? { example: a.example } : {}),
      })),
      ...(example ? { example } : {}),
    };
  });
  // No pagination opts = the whole list, unchanged (the array shape the
  // schema-pinning tests and direct callers consume). With opts, the catalogue
  // pages and filters: the full list runs 35KB+ once every argument schema and
  // example rides along — enough to pressure the context of a client that
  // called it out of habit at the start of every turn. The response always
  // carries the total and the next offset, so nothing becomes unreachable.
  if (options === undefined) return all;
  const { category, kind, names, limit, offset } = options;
  if (category === undefined && kind === undefined && names === undefined && limit === undefined && offset === undefined) return all;
  // `category` predates `kind` and its own description advertised primitive
  // names, so it matches either the kind or the name; `kind` is exact.
  const kindFilter = kind ?? category;
  let filtered = all;
  if (kindFilter !== undefined && kindFilter.length > 0) {
    filtered = filtered.filter((e) => e.kind === kindFilter || e.name === kindFilter);
  }
  if (names !== undefined && names.length > 0) {
    const wanted = new Set(names);
    filtered = filtered.filter((e) => wanted.has(e.name));
  }
  const start = Math.max(0, Math.floor(offset ?? 0));
  const take = limit !== undefined ? Math.max(1, Math.min(80, Math.floor(limit))) : filtered.length;
  const page = filtered.slice(start, start + take);

  /**
   * Shared arguments, emitted once (E2).
   *
   * The nine region primitives repeat the same 13-argument block verbatim,
   * which is a third of all argument text. An argument list that appears more
   * than once on this page is hoisted into `commonArgs` and referenced as
   * `args: { ref, count }`. Entries whose args appear once keep the plain
   * array, so the common case is unchanged.
   */
  const keyOf = (entry: (typeof page)[number]): string => JSON.stringify(entry.args);
  const occurrences = new Map<string, number>();
  for (const entry of page) {
    const k = keyOf(entry);
    occurrences.set(k, (occurrences.get(k) ?? 0) + 1);
  }
  const commonArgs: Record<string, unknown[]> = {};
  const refByKey = new Map<string, string>();
  let shared = 0;
  const primitives = page.map((entry) => {
    const args = entry.args as unknown[];
    if (args.length === 0) return entry;
    const k = keyOf(entry);
    if ((occurrences.get(k) ?? 0) < 2) return entry;
    let ref = refByKey.get(k);
    if (ref === undefined) {
      ref = `args.${++shared}`;
      refByKey.set(k, ref);
      commonArgs[ref] = args;
    }
    return { ...entry, args: { ref, count: args.length } };
  });

  return {
    primitives,
    total: filtered.length,
    next: start + page.length < filtered.length ? { offset: start + page.length } : null,
    ...(shared > 0 ? { commonArgs } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Tools                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Auto art direction (general-use quality lift).
 *
 * Most models omit `visualIntent`, and an unstated taste defaults to the
 * flattest possible output. Rather than leaving quality to per-call
 * improvisation, the tool boundary infers a curated style preset from the
 * program's composition shape and applies it when (and only when) the program
 * states no style of its own.
 *
 * Safety contract, by construction:
 * - only geometry-neutral presets are eligible (balanced density → grid
 *   unchanged; neutral warmth → white root fill unchanged; relaxed align →
 *   default snapping unchanged), so layout math is bit-identical;
 * - a program with a `plan` is skipped (the planner already art-directs);
 * - an explicit `visualIntent.style` always wins;
 * - the choice is deterministic, so the same program rebuilds identically.
 */
/**
 * @param opts.fromPlan — the program's decisions come from a plan_screen plan
 *   (issue #30): already art-directed by the planner, so the generic fallback
 *   direction must not be bolted onto it. The old signature is preserved for
 *   callers that pass no options.
 */
export function applyAutoArtDirection(program: unknown, opts?: { fromPlan?: boolean }): { program: unknown; direction: ReturnType<typeof inferArtDirection> } {
  if (program === null || typeof program !== "object" || Array.isArray(program)) {
    return { program, direction: null };
  }
  if (opts?.fromPlan === true) return { program, direction: null };
  const p = program as Record<string, unknown>;
  // A plan already carries the planner's art direction; never double-direct.
  if (p["plan"] !== undefined) return { program, direction: null };
  const intent = p["visualIntent"];
  if (intent !== null && typeof intent === "object" && !Array.isArray(intent)) {
    const declared = intent as Record<string, unknown>;
    if (typeof declared["style"] === "string" && declared["style"].length > 0) {
      return { program, direction: null };
    }
  }
  const regions = Array.isArray(p["regions"]) ? (p["regions"] as Array<Record<string, unknown>>) : [];
  const canvas = (p["canvas"] ?? {}) as Record<string, unknown>;
  const direction = inferArtDirection({
    deck: canvas["deck"] === true,
    regionFns: regions.map((r) => String(r["fn"] ?? "")),
    regionCount: regions.length,
  });
  if (!direction || !isAutoStyleEligible(direction.style)) {
    return { program, direction: null };
  }
  const base = intent !== null && typeof intent === "object" && !Array.isArray(intent) ? (intent as Record<string, unknown>) : {};
  return {
    program: { ...p, visualIntent: { ...base, style: direction.style } },
    direction,
  };
}

/** Detects repeated identical-size frames so the payload can advise component reuse. */
export function reuseAdvisory(operations: Array<Record<string, unknown>>): Array<string> {
  const frames = operations.filter(
    (o) => (o.type === "createFrame" || o.type === "createRectangle") && typeof o.id === "string",
  );
  const groups = new Map<string, number>();
  for (const f of frames) {
    const key = `${Math.round(Number(f.width ?? 0) / 4)}x${Math.round(Number(f.height ?? 0) / 4)}`;
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  const advisories: Array<string> = [];
  for (const [key, count] of groups) {
    if (count >= 3) {
      advisories.push(
        `${count} identical ${key.replace("x", "x")} surfaces: this is a component, not ${count} rectangles. ` +
          `Call find_component first (try role words like "button", "badge", "input", "nav" — aliases are expanded automatically); ` +
          `if a match exists, place it with create_instance (pass the TEXT label via properties, variant via setVariant) instead of rebuilding it. ` +
          `Only when nothing matches should you draw it once and promote it with create_component so the next screen can instance it.`,
      );
      break;
    }
  }
  return advisories;
}

/**
 * Assembles the PreflightContext the runtime build path dispatches with.
 *
 * Issue #23: the blocking preflight classes only run when the context carries
 * the evidence they need, and this path used to thread only the geometry trio
 * (planBoxes / overflow / sizing) — so `checkTextOverflow` silently no-oped
 * with no `textMeasurements` and `checkConnectors` no-oped with no
 * `connectors`, even though both pieces of evidence were already in hand:
 * the measured text metrics from `measureProgramText` and the routed
 * connectors on the compile result. Both are threaded here.
 *
 * Two fields have no source on this path and are deliberately omitted:
 * `geometryReasons` (nothing on the runtime path validates a deliberate
 * geometry difference — the compile's trace check must pass cleanly) and
 * `briefBlockers` (a `design_runtime` call carries no brief; a product-guard
 * failure already refuses the plan upstream through `applicable: false`).
 *
 * Regions that declare `overflow: "allow"` get the declaration itself recorded
 * as their reason: the compiler treats the declaration as an advisory finding,
 * so the dispatch gate would otherwise fail closed on a permission the program
 * explicitly stated — with a string naming the declaration, the preflight's
 * "allowed AND justified" path matches what the compile already decided.
 */
export function runtimePreflightContext(
  compiled: RuntimeResult,
  measuredMetrics?: Map<string, { width: number; height: number }>,
): PreflightContext {
  const overflowReasons: Record<string, string> = {};
  for (const r of compiled.ir.regions) {
    if (r.overflow === "allow") {
      overflowReasons[r.id] = `the program declared overflow:"allow" on region '${r.id}' — the overflow is deliberate and was reported, not hidden`;
    }
  }
  return {
    planBoxes: Object.fromEntries([...compiled.boxes].map(([id, box]) => [id, box])),
    overflow: Object.fromEntries(compiled.ir.regions.map((r) => [r.id, (r.overflow ?? "forbid") as "allow" | "clip" | "forbid"])),
    sizing: Object.fromEntries(
      compiled.ir.regions.map((r) => [r.id, { width: r.width as number | "fill" | "hug", height: r.height as number | "fill" | "hug" }]),
    ),
    ...(measuredMetrics !== undefined && measuredMetrics.size > 0 ? { textMeasurements: Object.fromEntries(measuredMetrics) } : {}),
    ...(compiled.connectorRoutes !== undefined && compiled.connectorRoutes.length > 0 ? { connectors: compiled.connectorRoutes } : {}),
    ...(Object.keys(overflowReasons).length > 0 ? { overflowReasons } : {}),
  };
}

/**
 * Issue #30 (workflow contract) — plan handoff that carries the plan.
 *
 * A program that arrived with ONLY a planId used to prove just "a plan
 * exists": the registry kept a digest, so regions, style, constraints and the
 * composition contract all had to be re-stated by the caller — the exact
 * context loss the handoff was blamed for. The registry now retains the
 * issued payload, so:
 *
 * - a program with a resolvable planId but no own regions inherits the whole
 *   plan (hydrated) — the same channel an inline `program.plan` uses, so
 *   regions/visualIntent/compositionContract all flow from the plan without
 *   the caller re-stating anything;
 * - a program with its own regions and a resolvable planId gets the plan's
 *   visualIntent backfilled ONLY when it declares none (the caller's own
 *   intent always wins), so the plan's manner is kept. Its geometry IS
 *   enforced: when the issued plan is stored and the program carries its own
 *   regions (and no inline plan), the program's region calls are compared
 *   against the issued regions and every divergence (missing/added region,
 *   width/height/grow/role/composition mismatch) is returned in `diverged`
 *   — runRuntimeTool refuses the build on a non-empty list, so a planId can
 *   no longer badge a script that ignores the plan's layout. Digest-only
 *   registry entries (no stored plan) cannot be compared and are not
 *   enforced;
 * - a program carrying a planId the server never issued (and neither an
 *   inline plan nor regions) is left as-is — runRuntimeTool refuses it: an
 *   invented id is exactly what a model that skipped plan_screen mints, and
 *   provenance fails closed.
 */
export function hydratePlanFromRegistry(
  program: unknown,
  fileKey: string | null,
): { program: unknown; planId: string | null; resolved: boolean; planStored: boolean; hydrated: boolean; styleBackfilled: boolean; diverged: string[] } {
  const bare = (planId: string | null, resolved: boolean, planStored: boolean) => ({
    program,
    planId,
    resolved,
    planStored,
    hydrated: false,
    styleBackfilled: false,
    diverged: [] as string[],
  });
  if (program === null || typeof program !== "object" || Array.isArray(program)) return bare(null, false, false);
  const p = program as Record<string, unknown>;
  const inline = p["plan"];
  const planId =
    typeof p["planId"] === "string"
      ? (p["planId"] as string)
      : inline !== null && typeof inline === "object" && !Array.isArray(inline) && typeof (inline as Record<string, unknown>)["planId"] === "string"
        ? ((inline as Record<string, unknown>)["planId"] as string)
        : null;
  if (planId === null) return bare(null, false, false);
  const registered = resolvePlan(planId, fileKey);
  if (registered === null) return bare(planId, false, false);
  const issuedPlan = registered.plan !== null && typeof registered.plan === "object" && !Array.isArray(registered.plan) ? registered.plan : null;
  let next = program;
  let hydrated = false;
  let styleBackfilled = false;
  const hasOwnRegions = Array.isArray(p["regions"]) && (p["regions"] as unknown[]).length > 0;
  if (issuedPlan !== null && p["plan"] === undefined && !hasOwnRegions) {
    next = { ...p, plan: issuedPlan };
    hydrated = true;
  } else if (issuedPlan !== null && p["plan"] === undefined && hasOwnRegions) {
    const issuedProgram =
      registered.program !== null && typeof registered.program === "object" && !Array.isArray(registered.program)
        ? (registered.program as Record<string, unknown>)
        : null;
    const issuedIntent =
      issuedProgram !== null && issuedProgram["visualIntent"] !== null && typeof issuedProgram["visualIntent"] === "object" && !Array.isArray(issuedProgram["visualIntent"])
        ? (issuedProgram["visualIntent"] as Record<string, unknown>)
        : null;
    // Only fill what the caller did not state: a program's own intent wins.
    if (issuedIntent !== null && p["visualIntent"] === undefined) {
      next = { ...p, visualIntent: issuedIntent };
      styleBackfilled = true;
    }
  }
  /**
   * Plan-divergence enforcement (the planId safeguard). Only when the planId
   * resolved AND the issued plan is stored AND the program carries its own
   * regions AND no inline plan: a caller who embeds another plan inline is
   * building against that plan, not this registry entry. Digest-only
   * entries (issuedPlan === null) cannot be compared, so nothing is enforced.
   */
  const diverged: string[] = [];
  const issuedRegionsRaw: unknown =
    issuedPlan !== null ? (issuedPlan as Record<string, unknown>)["regions"] : undefined;
  if (issuedPlan !== null && p["plan"] === undefined && hasOwnRegions && Array.isArray(issuedRegionsRaw)) {
    const eqDimension = (a: unknown, b: unknown): boolean => {
      if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= 0.5;
      if (typeof a === "string" && typeof b === "string") {
        if (a.trim().toLowerCase() === b.trim().toLowerCase()) return true;
        const na = Number(a);
        const nb = Number(b);
        return a.trim() !== "" && b.trim() !== "" && Number.isFinite(na) && Number.isFinite(nb) && Math.abs(na - nb) <= 0.5;
      }
      // Number vs string ("fill"/"hug"/numeric): equal only when the string
      // parses to the same number; a keyword string never equals a number.
      const num = typeof a === "number" ? a : typeof b === "number" ? b : undefined;
      const str = typeof a === "string" ? a : typeof b === "string" ? b : undefined;
      if (num !== undefined && str !== undefined) {
        const parsed = Number(str);
        return str.trim() !== "" && Number.isFinite(parsed) && Math.abs(num - parsed) <= 0.5;
      }
      return String(a) === String(b);
    };
    const asRecord = (value: unknown): Record<string, unknown> | null =>
      value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
    const regionIdOf = (record: Record<string, unknown>): string | null =>
      typeof record["id"] === "string" || typeof record["id"] === "number" ? String(record["id"]) : null;
    const programById = new Map<string, Record<string, unknown>>();
    const programRegionRecords: Array<Record<string, unknown>> = [];
    for (const entry of p["regions"] as unknown[]) {
      const record = asRecord(entry);
      if (record === null) continue;
      programRegionRecords.push(record);
      const id = regionIdOf(record);
      if (id !== null && !programById.has(id)) programById.set(id, record);
    }
    const issuedIds = new Set<string>();
    for (const entry of issuedRegionsRaw as unknown[]) {
      const issued = asRecord(entry);
      if (issued === null) continue;
      const id = regionIdOf(issued);
      if (id === null) continue;
      issuedIds.add(id);
      const match = programById.get(id);
      if (match === undefined) {
        diverged.push(`missing region '${id}'`);
        continue;
      }
      const args = asRecord(match["args"]) ?? {};
      // Width/height are judged only where the issued region states them: a
      // stored payload carrying only id/role/grow has no geometry to impose.
      if (issued["width"] !== undefined && !eqDimension(args["width"], issued["width"])) {
        diverged.push(`region '${id}' width ${String(args["width"])} does not match planned width ${String(issued["width"])}`);
      }
      if (issued["height"] !== undefined && !eqDimension(args["height"], issued["height"])) {
        diverged.push(`region '${id}' height ${String(args["height"])} does not match planned height ${String(issued["height"])}`);
      }
      const argGrow = args["grow"] === undefined ? 0 : Number(args["grow"]);
      const issuedGrow =
        issued["grow"] === undefined || issued["grow"] === null ? 0 : Number(issued["grow"]);
      if (!(Number.isFinite(argGrow) && Number.isFinite(issuedGrow) && Math.abs(argGrow - issuedGrow) <= 0.5)) {
        diverged.push(`region '${id}' grow ${String(args["grow"] ?? 0)} does not match planned grow ${String(issued["grow"] ?? 0)}`);
      }
      if (
        args["role"] !== undefined &&
        issued["role"] !== undefined &&
        String(args["role"]).trim().toLowerCase() !== String(issued["role"]).trim().toLowerCase()
      ) {
        diverged.push(`region '${id}' role '${String(args["role"])}' does not match planned role '${String(issued["role"])}'`);
      }
      if (
        args["composition"] !== undefined &&
        issued["composition"] !== undefined &&
        String(args["composition"]).trim().toLowerCase() !== String(issued["composition"]).trim().toLowerCase()
      ) {
        diverged.push(
          `region '${id}' composition '${String(args["composition"])}' does not match planned composition '${String(issued["composition"])}'`,
        );
      }
    }
    for (const record of programRegionRecords) {
      const id = regionIdOf(record);
      if (id !== null && !issuedIds.has(id)) diverged.push(`added region '${id}' not in plan`);
    }
  }
  return { program: next, planId, resolved: true, planStored: issuedPlan !== null, hydrated, styleBackfilled, diverged: diverged.slice(0, 12) };
}

/** No capability-claim registry ships in this build; the stage reports NOT EVALUATED (see below). */
interface CapabilityTruthReport {
  verdict: "PASS" | "WARNING" | "FAIL" | "INDETERMINATE" | "NOT EVALUATED";
  findings: Array<{ id: string; severity: string; message: string; fix: string }>;
  source: "none";
  reason: string;
}

/** Issue #30: true when a capability-truth verdict refuses a live build. */
function capabilityTrustBlocks(capabilityTruth: CapabilityTruthReport | null): boolean {
  return capabilityTruth?.verdict === "FAIL";
}

/**
 * Issue #30 — the post-build worksheet. Build success used to close the
 * payload with nothing demanded: no render, no critique, no verification —
 * so a weak client stopped at the build, and the screen's only sighting of
 * Figma was the compile's own plan. The worksheet names the exact follow-ups
 * (with the created node id) and states the rule plainly: "built" is not
 * "verified" until the rendered output has been looked at and the
 * revision-bound final gate has passed.
 */
function verificationWorksheet(createdRoot: string | null): {
  verification: { status: string; requirement: string; because: string; next: string[]; rule: string };
} {
  const nodeRef = createdRoot !== null ? createdRoot : "the created screen frame";
  return {
    verification: {
      status: "built-not-verified",
      requirement: "render → critique → repair → verify",
      because:
        "The screen is committed to Figma, but nothing yet proves it is visible as designed: no render has been inspected, no critique has run, nothing was repaired, and no final gate has passed.",
      next: [
        `1. render_design { nodeId: "${nodeRef}", detail: "low" } — the render evidence. Judge hierarchy, spacing, alignment, typography, contrast, density and composition against the real image, not the compile's plan.`,
        `2. review_design { target: { nodeId: "${nodeRef}" } } — the free structural checks (overlap, clipping, bounds) before spending a render.`,
        `3. critique_visual on that render — visual findings tied to specific regions; apply targeted repairs (modify_design), or let refine_screen run the bounded repair loop server-side until the weaknesses clear.`,
        `4. final_qa { program: <this program>, nodeId: "${nodeRef}" } — the revision-bound final gate. Do not call the screen done without its PASS: the gate refuses verdicts whose render evidence is missing or stale.`,
      ],
      rule: "Report the real outcome and the remaining failures, not a passing claim: build success alone is not visual success, and a screen nobody has rendered has not been seen.",
    },
  };
}

/**
 * The dry-run trust recheck, at the tool boundary.
 *
 * The compiler already reports a blocking `overflow` violation for any
 * resolved box past the canvas (see `assertResolvedGeometry` in
 * compile.ts), and that normally settles `applicable`. This scan is the
 * belt to that brace: it re-measures the FINAL compiled boxes — the same
 * geometry the operations were patched to match — against the canvas, so
 * a dry run cannot report `completed`/`applicable` over geometry a live
 * build would draw past the page, whatever path produced the boxes. It
 * only ever fires when the compile still claims applicable; when the
 * compile already refused the plan its reasons stand as-is and nothing is
 * double-reported. Deck mode is skipped (slides are not canvas geometry;
 * the compiler asserts slide bounds itself).
 */
function canvasOverflowProblems(
  boxes: Iterable<{ id: string; x: number; y: number; w: number; h: number }>,
  canvasW: number,
  canvasH: number,
  excludeIds?: ReadonlySet<string>,
): string[] {
  const problems: string[] = [];
  for (const box of boxes) {
    // Declared bleeds (overflow: "allow") are advisory by contract and already
    // surfaced via boundsAdvisories; only undeclared escapes block here.
    if (excludeIds?.has(box.id)) continue;
    if (!Number.isFinite(box.x) || !Number.isFinite(box.y) || !Number.isFinite(box.w) || !Number.isFinite(box.h)) continue;
    if (box.w <= 0 || box.h <= 0) continue;
    const edges: Array<{ name: string; by: number }> = [];
    if (box.x < -1) edges.push({ name: "left", by: -box.x });
    if (box.y < -1) edges.push({ name: "top", by: -box.y });
    if (box.x + box.w > canvasW + 1) edges.push({ name: "right", by: box.x + box.w - canvasW });
    if (box.y + box.h > canvasH + 1) edges.push({ name: "bottom", by: box.y + box.h - canvasH });
    if (edges.length === 0) continue;
    const worst = Math.max(...edges.map((e) => e.by));
    problems.push(
      `'${box.id}' extends past the ${edges.map((e) => e.name).join(" and ")} edge of the ${canvasW}x${canvasH} canvas by up to ${Math.round(worst)}px: ` +
        `${Math.round(box.w)}x${Math.round(box.h)} at (${Math.round(box.x)}, ${Math.round(box.y)}).`,
    );
  }
  return problems;
}

/** Box ids the compiled result already surfaced as declared bleeds (advisory). */
function declaredBleedIdsOf(compiled: unknown): Set<string> {
  const out = new Set<string>();
  const advisories = (compiled as { boundsAdvisories?: { regions?: Array<{ children?: string[] }> } }).boundsAdvisories;
  for (const region of advisories?.regions ?? []) for (const id of region.children ?? []) out.add(id);
  return out;
}

/**
 * Auto-render of a just-built frame. design_runtime used to return the
 * created ids and leave the render to a separate call, so callers had to
 * remember it; a successful build now carries the low-detail render (or the
 * named render error) on its payload. This helper never throws: a render
 * failure is reported in `error` and must never fail the build it follows.
 */
export async function renderBuiltFrame(
  session: Session,
  nodeId: string,
): Promise<{ nodeId: string; data?: string; format?: string; width?: number; height?: number; estimatedTokens?: number; error?: string }> {
  try {
    const result = (await session.request("render_node", { nodeId, maxWidth: 768, detail: "low", format: "jpg" })) as {
      data?: unknown;
      format?: unknown;
      width?: unknown;
      height?: unknown;
      estimatedTokens?: unknown;
    } | null;
    if (typeof result?.data !== "string" || result.data.length === 0) {
      return { nodeId, error: "render returned no image data" };
    }
    return {
      nodeId,
      data: result.data,
      ...(typeof result.format === "string" ? { format: result.format } : {}),
      ...(typeof result.width === "number" ? { width: result.width } : {}),
      ...(typeof result.height === "number" ? { height: result.height } : {}),
      ...(typeof result.estimatedTokens === "number" ? { estimatedTokens: result.estimatedTokens } : {}),
    };
  } catch (err) {
    return { nodeId, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function runRuntimeTool(
  session: Session | null,
  args: unknown,
  registry?: SessionRegistry,
): Promise<unknown> {
  const parsed = RuntimeArgs.parse(args);
  const { dryRun, description, transactionId, approved, reason, chunked } = parsed;

  /**
   * Issue #30 — the plan travels WITH its build. Hydration runs before
   * anything reads the program: a planId-only build inherits the issued plan
   * here, so every downstream gate (intelligence, planless, compile, handoff)
   * sees the inherited program, not a bare id. The caller's own regions and
   * own visualIntent are never overwritten — backfill is for fields the
   * caller did not state.
   */
  const provenance = hydratePlanFromRegistry(parsed.program, session?.fileKey ?? null);
  const program = provenance.program;

  // A bare planId that resolves to nothing is a badge with no plan behind it —
  // exactly what a model that skipped plan_screen mints. Refuse before any
  // compile; fail closed, name the fix.
  const programRecord = program !== null && typeof program === "object" && !Array.isArray(program) ? (program as Record<string, unknown>) : null;
  const carriesOwnRegions = programRecord !== null && Array.isArray(programRecord["regions"]) && (programRecord["regions"] as unknown[]).length > 0;
  const carriesInlinePlan = programRecord !== null && programRecord["plan"] !== undefined;
  const bareUnresolvedPlan =
    provenance.planId !== null && (!provenance.resolved || !provenance.planStored) && !carriesOwnRegions && !carriesInlinePlan;
  if (bareUnresolvedPlan) {
    return {
      status: "refused",
      refusedBy: "plan-handoff",
      planRefused: true,
      problems: [
        provenance.resolved
          ? `The program carries planId '${provenance.planId}', and the registry holds only a digest for it — no issued payload was retained (registered by an older build).`
          : `The program carries planId '${provenance.planId}', which resolves to nothing this server issued (invented, evicted, or issued for another file).`,
      ],
      howToProceed:
        "A planId alone is provenance only when the registry can produce the plan it was attached to. " +
        "Re-run plan_screen for this screen and build from its result.program (which carries the planId AND regions, style and the composition contract), " +
        "or send the actual regions you intend to build.",
    };
  }

  // A resolved planId whose stored plan the program's own regions diverge
  // from is the same badge trick one step further on: the id is real, the
  // layout it vouches for is not the layout being built. Refuse before any
  // compile or dispatch — in dry runs too, exactly like the bare-planId
  // refusal above, because this is a provenance refusal, not a dispatch.
  if (provenance.diverged.length > 0) {
    return {
      status: "refused",
      refusedBy: "plan-divergence",
      planRefused: true,
      problems: provenance.diverged.map((entry) => `plan divergence: ${entry}`),
      howToProceed:
        `The program names planId '${provenance.planId}' but its regions diverge from the issued plan (${provenance.diverged.join("; ")}). ` +
        "Build the issued program (result.program from plan_screen) unchanged, re-plan with plan_screen for a different layout, or omit planId to build unplanned.",
    };
  }

  const { program: styledProgram, direction } = applyAutoArtDirection(program, {
    // A plan-issued build is already art-directed by the planner: the generic
    // auto fallback must never bolt a style preset onto it (issue #30).
    fromPlan: provenance.resolved,
  });

  // Issue #24 — the intelligence gate. A program that carries no plan_screen
  // plan and declares no visualIntent.style bypasses decision classification,
  // composition hints and the guard preview. That bypass used to be silent;
  // now it is a first-class verdict on the payload (`intelligence.applied`)
  // with a warning naming the fix. The build still proceeds on the auto
  // art-direction fallback — disclosure, not a block.
  const intelligence = assessRuntimeIntelligence(program, {
    ...(direction !== null ? { autoStyle: direction.style } : {}),
    fileKey: session?.fileKey ?? null,
  });

  // Issue #29 — the planless-screen gate. A planless build of a FULL SCREEN
  // (three or more regions) no longer proceeds on the fallback: that is the
  // exact path a weak client takes when it skips plan_screen, and it is how
  // generic, mediocre screens get made. Small builds (one region — a card, a
  // panel) keep the fallback, dry runs stay open, and an approved+reason
  // waiver still dispatches this one call — counted in the metrics.
  const regionCount = programRegionCount(program);
  if (!intelligence.applied && regionCount >= PLANDLESS_SCREEN_MIN_REGIONS && dryRun !== true) {
    if (approved === true && typeof reason === "string" && reason.trim().length > 0) {
      recordProvenanceWaiver();
    } else {
      recordPlanlessScreenRefusal();
      return planlessScreenRefusal(regionCount);
    }
  }

  // Measure the text before the layout is computed, so the screen is laid out
  // from the heights the renderer will really produce. The first compile
  // resolves the widths; the plugin measures at those widths; the second
  // compile uses the measurements. Without a plugin the estimates stand, and
  // the result says so.
  //
  // The second pass is also what unlocks native auto-layout for text: the
  // compiler only hands a text-holding region to Figma's own layout when every
  // text child carries a measurement (see compile.ts), so a measured recompile
  // that declines no container stands on the truth, not on the heuristic.
  // Checklist #14: a build is guarded against the merged rule set — the
  // active profile's truths plus every rule recorded for this project via
  // project_memory — so a recorded rule is enforced during generation, not
  // only at final review. The profile resolves from the brief's explicit
  // argument first, then the project memory; a project that resolves to
  // neither builds with no product rules active (issue #27).
  const { memory: projectMemory } = loadMemory(projectKey(session?.fileKey ?? undefined, session?.fileName ?? undefined));
  const rules = effectiveRules(projectMemory, parsed.profile);
  const firstPass = executeRuntime(styledProgram, { rules });
  let compiled = firstPass;
  let measuredCount = 0;
  // Hoisted so the dispatch-time preflight context can carry the measurements
  // even when the second pass did not run: no measurements means the check has
  // no evidence, which is different from measurements that say "fits".
  let measuredMetrics: Map<string, { width: number; height: number }> = new Map();
  if (session !== null) {
    const widths = new Map<string, number>();
    for (const [id, box] of firstPass.boxes) widths.set(id, box.w);
    // Issue #25 RC1: the first pass's operations are handed to the measurement
    // so text emitted by primitives (deviceNode labels, statusPills, connector
    // labels, metrics) is measured too — not just direct `fn:"text"` calls.
    const measured = await measureProgramText(session, styledProgram, widths, firstPass.operations as unknown[]);
    if (measured.metrics.size > 0) {
      measuredCount = measured.metrics.size;
      measuredMetrics = measured.metrics;
      compiled = executeRuntime(styledProgram, { textMetrics: measured.metrics, rules });
    }
  }

  // Surface anything that was dropped before it can be mistaken for success.
  if (compiled.warnings.length > 0) {
    console.log(`[runtime] ${compiled.warnings.length} warning(s): ${compiled.warnings.join("; ")}`);
  }

  /**
   * Issue #30 — the dry-run evidence ledger keys on the caller's program
   * fingerprint, so a later live call of the SAME program can be gated by what
   * its dry run actually reported instead of being re-derived blind.
   */
  const programFingerprint = contentRevision(parsed.program);

  const advisories = reuseAdvisory(compiled.operations as Array<Record<string, unknown>>);
  /**
   * What the applicability verdict stands on.
   *
   * When the plugin could not be asked (or answered empty) but the screen
   * carries text, the layout stands on character-count estimates — the SAME
   * program can compile to different geometry once real text heights arrive,
   * which is exactly how a dry run said "applicable" and the apply that
   * followed refused the same program for a spill the estimates could not see
   * (measured live on the issue-22 loop). Name the basis so a dry run never
   * reads as a guarantee it does not have.
   *
   * Issue #25: the requirement is counted from the FINAL compiled operations
   * (`createText` ops — including every primitive-emitted label), and the
   * basis says "measured" only when EVERY required text node was measured.
   * Previously one measured node out of N flipped the whole verdict to
   * "measured", and a component-only program (no raw text calls) was reported
   * "none-needed" while its labels laid out on estimates.
   */
  const requiredText = (compiled.operations as Array<Record<string, unknown>>).filter((op) => op["type"] === "createText").length;
  const measuredText = measuredCount;
  const applicabilityBasis = requiredText === 0 ? "none-needed" : measuredText >= requiredText ? "measured" : "estimates";
  const textUnmeasured = applicabilityBasis === "estimates";
  /**
   * Issue #25: the runtime's own composition verdict over the resolved
   * regions — computed once here and reused by the dispatch-edge scoring, so
   * the payload and the score can never disagree about what was built.
   */
  const appliedComposition = inferComposition(compiled.ir.regions);

  /**
   * Issue #30 — capability truth at build time. No capability-claim registry
   * is configured in this build, so the stage always reports NOT EVALUATED
   * with the reason — never silently skipped, and never borrowed from
   * another product's claims (the same stance as design_guard and the
   * pipeline's final guard). The FAIL-refusal path below is retained for
   * shape compatibility but cannot fire while no registry is configured.
   */
  const capabilityTruth: CapabilityTruthReport = {
    verdict: "NOT EVALUATED",
    findings: [],
    source: "none",
    reason:
      "No capability-claim registry is configured for this project, so claim integrity was not evaluated here. Record the project's own capability claims to enable this check.",
  };
  /**
   * Issue #28 — the composition handoff receipt.
   *
   * The plan resolved a composition model; the runtime resolved the geometry.
   * This is the comparison, carried on the payload so the caller can see
   * whether the composition held — and, when it did not, exactly which
   * relation broke and what to do about it.
   */
  const handoff = compiled.compositionHandoff;
  const handoffFailed = handoff !== undefined && handoff.status === "fail";
  // Issue #26 — blocking-mode marking. A program with no plan and no declared
  // style still builds (raw exploration must work), but the payload says so:
  // intelligence.applied:false plus a first-pass-ineligible flag, top-level
  // and inside stats where metrics consumption reads it.
  const firstPassIneligible = !intelligence.applied;
  /**
   * Dry-run trust: re-measure the final compiled boxes against the canvas
   * (see `canvasOverflowProblems`). Normally a no-op — the compiler's own
   * blocking `overflow` check has already refused such a plan — but when it
   * fires, the payload below reports not-applicable with the same semantics
   * in dry and live runs, so "dry run passed" guarantees the live geometry
   * fits the page.
   */
  const canvasOverflow =
    compiled.applicable && compiled.ir.canvas.deck !== true
      ? canvasOverflowProblems(
          compiled.boxes.values(),
          canvasSize(compiled.ir.canvas.width, 1440),
          canvasSize(compiled.ir.canvas.height, 900),
          declaredBleedIdsOf(compiled),
        )
      : [];
  const effectiveApplicable = compiled.applicable && canvasOverflow.length === 0;
  const effectiveViolations =
    canvasOverflow.length > 0
      ? [...compiled.violations, ...canvasOverflow.map((message) => ({ rule: "overflow", message }))]
      : compiled.violations;
  const effectiveInapplicableReasons =
    canvasOverflow.length > 0 ? [...compiled.inapplicableReasons, ...canvasOverflow] : compiled.inapplicableReasons;
  const payload = {
    // A plan whose geometry is not what was asked for is not "completed", and
    // it is emphatically not "applied". Three distinct states, because issue #11
    // found geometry landing off-canvas while the tool reported success.
    status: !effectiveApplicable ? "not-applicable" : effectiveViolations.length > 0 ? "completed-with-violations" : "completed",
    applicable: effectiveApplicable,
    applicabilityBasis,
    ...(textUnmeasured
      ? {
          applicabilityWarning:
            `Layout resolved from text ESTIMATES: only ${measuredText} of ${requiredText} text nodes were measured ` +
            `(the measure_text round trip answered empty or failed, or the plugin was not connected). The apply path measures ` +
            `against the live plugin and may resolve different geometry — re-run with a responsive plugin before trusting ` +
            `this verdict, and expect the refusal reasons to change.`,
        }
      : {}),
    ...(effectiveApplicable ? {} : { inapplicableReasons: effectiveInapplicableReasons }),
    dryRun: dryRun ?? false,
    stats: {
      ...compiled.stats,
      firstPassIneligible,
      /** Issue #25: how many text nodes the screen requires, from the compiled ops. */
      requiredTextNodes: requiredText,
      /** Issue #25: how many of those the plugin actually measured. */
      measuredTextNodes: measuredText,
    },
    regions: compiled.ir.regions.map((r) => ({ id: r.id, role: r.role, width: r.width, height: r.height, grow: r.grow, layout: r.layout })),
    /**
     * Which algorithm each region actually used, and how many boxes a relation
     * moved.
     *
     * Returned because "I asked for a tree layout" is not the same claim as "a
     * tree layout ran". If the shell layout claimed the region, the model should
     * see that rather than assume the program was understood.
     */
    algorithms: compiled.algorithms,
    constrained: compiled.constrained,
    reflowed: compiled.reflowed,
    /** What the visual intent changed, so taste is visible rather than silent. */
    intentNotes: compiled.intentNotes,
    /**
     * How many text nodes were measured by the plugin.
     *
     * The screen is laid out from the heights the renderer will really
     * produce, rather than from a character-count estimate. Zero means the
     * plugin could not be asked, and the layout used the estimate.
     */
    textMeasurements: measuredCount,
    /**
     * Issue #25 — the runtime's applied composition, exposed.
     *
     * This is what `inferComposition` resolves over the compiled regions — the
     * composition the runtime actually built, which may differ from what a
     * hint or a plan requested. Reported next to the hint receipt so
     * requested vs selected vs applied can be compared downstream.
     */
    appliedComposition,
    /**
     * Issue #28 — the composition handoff: the plan's composition model
     * measured against the geometry this build resolved.
     *
     * `status: "fail"` means the build is a different composition from the
     * one that was planned, and the build was refused. `status: "unchecked"`
     * means there was no composition model to check against — which is not a
     * pass, and says so.
     */
    ...(handoff !== undefined ? { compositionHandoff: handoff } : {}),
    /**
     * Issue #25 — the measurement receipt, fail-closed.
     *
     * `verdict: "BLOCKED"` marks a build whose required text was not measured:
     * the geometry stands on estimates, so downstream acceptance must not read
     * this run as a verified pass. `applicable`/`status` keep their
     * geometry-only semantics — this marker is additive and lives beside them.
     */
    measurement: {
      required: requiredText,
      measured: measuredText,
      verdict: textUnmeasured ? ("BLOCKED" as const) : ("ok" as const),
    },
    ...(textUnmeasured
      ? {
          acceptance: "BLOCKED" as const,
          acceptanceReasons: [
            `text measurement unavailable: ${measuredText} of ${requiredText} text nodes measured (applicabilityBasis: "estimates") — the geometry stands on estimates, so acceptance is BLOCKED until the plugin measures the text.`,
          ],
        }
      : {}),
    /** The curated art direction applied when the program stated none. */
    ...(direction !== null ? { artDirection: direction } : {}),
    /** Component-reuse advisories measured from the compiled operations. */
    ...(advisories.length > 0 ? { reuse: advisories } : {}),
    violations: effectiveViolations,
    warnings: [
      ...compiled.warnings,
      ...intelligence.warnings,
      // Issue #25: the fail-closed marker is also a warning, so a consumer
      // that reads only the warnings array still sees the block.
      ...(textUnmeasured
        ? [`text measurement unavailable: ${measuredText} of ${requiredText} text nodes measured; acceptance is BLOCKED (layout stands on estimates).`]
        : []),
    ],
    /**
     * Whether this build ran under design intelligence (issue #24).
     *
     * `applied: true` means the program carried a plan_screen plan or a
     * declared visualIntent.style. `false` means it ran on the auto
     * art-direction fallback (or none) — disclosed here and in `warnings`,
     * with the fix named. `applicabilityBasis` below says what the geometry
     * stands on; this says what the decisions stand on. A `false` here also
     * marks the build first-pass-ineligible (issue #26): raw exploration
     * still builds, but it never counts as a disciplined first pass.
     */
    intelligence,
    /** Issue #26: false exactly when the build ran without design intelligence. */
    firstPassIneligible,
    /**
     * What the product guard concluded about this build.
     *
     * Without it the gate is invisible on the way past: a build can come back
     * `applicable: true` having been checked against thirteen truths and found
     * two of them unevaluable, and the caller has no way to tell that from a
     * build that was fully checked. `verdict` here is INDETERMINATE whenever
     * anything was left to a human judgement, never PASS.
     */
    productGuard: compiled.productGuard,
    /**
     * Issue #30 — plan provenance, stated on the payload: which plan this
     * build inherited, whether it resolved, and whether the planner's intent
     * was backfilled because the caller stated none. Traceability without
     * relying on the caller's memory of the conversation.
     */
    ...(provenance.planId !== null
      ? {
          provenance: {
            planId: provenance.planId,
            resolved: provenance.resolved,
            hydrated: provenance.hydrated,
            ...(provenance.styleBackfilled ? { styleBackfilled: true } : {}),
          },
        }
      : {}),
    /**
     * Issue #30 — capability truth on the same payload as the guard: the
     * verdict is named here even on dry runs, and a FAIL verdict would
     * refuse the live build below.
     */
    ...(capabilityTruth !== null && capabilityTruth.verdict !== "PASS"
      ? {
          capabilityTruth: {
            verdict: capabilityTruth.verdict,
            findings: capabilityTruth.findings.map((f) => ({ id: f.id, severity: f.severity, message: f.message })),
          },
        }
      : {}),
    operations: compiled.operations,
  };

  // A dry run compiles and validates entirely inside the server, so it must not
  // require a live plugin connection. That makes it useful while designing a
  // screen with Figma closed.
  if (dryRun) {
    /**
     * Issue #30 — record what THIS dry run actually reported against the
     * program fingerprint. The live build of the same program is then gated by
     * this evidence: a not-applicable, completed-with-violations, handoff-
     * failed or capability-FAIL dry run cannot be patched over by simply
     * re-sending dryRun:false — the refusal state is remembered, and the
     * caller must fix and re-run the dry run (or send a changed program).
     */
    const blocked = !effectiveApplicable || handoffFailed || capabilityTrustBlocks(capabilityTruth);
    const dryProblems: string[] = [
      ...(!effectiveApplicable ? effectiveInapplicableReasons.slice(0, 6) : []),
      ...(handoffFailed ? (handoff?.findings.filter((f) => f.severity === "blocking").map((f) => f.summary) ?? []).slice(0, 4) : []),
      ...(!blocked && effectiveViolations.length > 0 ? effectiveViolations.slice(0, 4).map((v) => String(v)) : []),
      ...(capabilityTrustBlocks(capabilityTruth) ? capabilityTruth!.findings.filter((f) => f.severity === "fail").map((f) => `${f.message} Fix: ${f.fix}`) : []),
    ].slice(0, 8);
    const jobs = registry?.jobs as unknown as { recordDryRun?: (fp: string, record: unknown) => void } | undefined;
    if (typeof jobs?.recordDryRun === "function") {
      jobs.recordDryRun(programFingerprint, {
        status: blocked ? "not-applicable" : effectiveViolations.length > 0 ? "completed-with-violations" : "completed",
        applicable: !blocked,
        problems: dryProblems,
        at: Date.now(),
      });
    }
    return payload;
  }

  // A non-applicable plan is refused before it reaches Figma. Building it would
  // draw regions outside the canvas and connectors to nowhere while reporting
  // success — the exact failure issue #11 opened with. The operations are in the
  // dry-run payload above, so the plan stays inspectable and repairable.
  if (!effectiveApplicable) {
    return {
      ...payload,
      howToProceed: handoffFailed
        ? `This plan was not built: the resolved geometry is a different composition from the plan (${handoff?.findings.filter((f) => f.severity === "blocking").length ?? 0} blocking defect(s)). ` +
          `The plan's composition model is the contract — fix the named relation in the program, or change the plan and build against the changed plan. ` +
          `Re-run with dryRun:true to inspect the operations without committing.`
        : `This plan was not built: the resolved geometry is not what the program asked for (${effectiveInapplicableReasons.length} problem(s)). Fix the causes below, or re-run with dryRun:true to inspect the operations without committing.`,
      problems: effectiveInapplicableReasons,
      ...(handoffFailed
        ? {
            refusedBy: "composition-handoff",
            compositionDefects: (handoff?.findings ?? []).filter((f) => f.severity === "blocking"),
          }
        : {}),
    };
  }

  if (!session) {
    throw new Error(
      "A live Figma plugin is required to build. Open the Design Agent plugin in Figma, or pass dryRun=true to compile without connecting.",
    );
  }

  /**
   * Issue #30 — a capability-truth FAIL refuses the live build exactly like a
   * geometry failure: the screen would present something the product cannot
   * back, and no amount of visual polish repairs that. The findings name the
   * claim and the honest fix on the payload.
   */
  if (capabilityTrustBlocks(capabilityTruth)) {
    const fails = capabilityTruth!.findings.filter((f) => f.severity === "fail");
    return {
      ...payload,
      status: "refused",
      refusedBy: "capability-truth",
      howToProceed:
        "This plan was not built: the screen presents capability claims that cannot be backed (capability truth: FAIL). " +
        "Mark every named claim visibly as Proposed/Planned/Estimate beside an uncertainty marker the screen itself carries, or state only confirmed capabilities. " +
        "Re-run with dryRun:true to inspect the operations without committing.",
      problems: fails.map((f) => `${f.message} Fix: ${f.fix}`),
    };
  }

  // Auto-placement: the compiler puts every root frame at the origin, so
  // consecutive screens pile onto the same spot. Before committing, ask the
  // file where free canvas is and shift the root there. Only the compiler's
  // own root (id "root" at 0,0) moves — explicit coordinates stay explicit.
  // A failed lookup never fails the build; it just builds at the origin.
  const placement = await placeRootInFreeCanvas(session, compiled.operations as Array<Record<string, unknown>>, {
    width: canvasSize(compiled.ir.canvas.width, 1440),
    height: canvasSize(compiled.ir.canvas.height, 900),
  });

  // The same checkpoint gate as the low-level mutating tools, applied to the
  // compiled operations rather than to whatever the caller wrote. Going through
  // the runtime must not be a way around it.
  const existing = await resolveExistingResources(session, compiled.operations as Array<Record<string, unknown>>);
  const gate = guardMutation({
    operations: compiled.operations as Array<Record<string, unknown>>,
    approved,
    reason,
    dryRun: dryRun ?? false,
    ...(existing !== undefined ? { existing } : {}),
  });
  if (gate) return { ...payload, ...gate };

  // Issue #23: the program's deterministic evidence (resolved geometry,
  // per-region overflow, sizing intents) is assembled ONCE, above the chunk
  // branch, and threaded to both dispatch paths — the chunked one, which runs
  // the blocking preflight over the WHOLE list before its first chunk, and the
  // single-transaction dispatcher, which runs it at the transaction edge.
  const preflightContext = runtimePreflightContext(compiled, measuredMetrics);

  // Issue #26: score/guard evidence for the dispatch edge, collected via the
  // score_design (scoreDesign) and design_guard (productGuard, already run by
  // the interpreter at build time) internals — never a new tool. Plain
  // dimension-name weak spots are advisory and never block; a FAIL verdict
  // (or explicitly critical spots) refuses the apply at the transaction edge
  // unless this call waives it with approved:true plus a reason.
  const scoreEvidence = scoreDesign({
    boxes: compiled.boxes,
    operations: compiled.operations as never,
    regions: compiled.ir.regions.map((r) => ({ id: r.id, role: r.role })),
    composition: appliedComposition,
    canvasW: canvasSize(compiled.ir.canvas.width, 1440),
    canvasH: canvasSize(compiled.ir.canvas.height, 900),
    ...(compiled.ir.visualIntent?.focal !== undefined ? { focal: compiled.ir.visualIntent.focal } : {}),
  });
  const dispatchScoreGuard: ScoreGuardEvidence = {
    scoreWeakSpots: scoreEvidence.weakSpots,
    ...(compiled.productGuard !== undefined ? { guardVerdict: compiled.productGuard.verdict } : {}),
    ...(approved !== undefined ? { approved } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };

  /**
   * Issue #30 — the dry-run evidence gate. If THIS exact program already had a
   * dry run and it reported anything other than a clean completion
   * (not-applicable, completed-with-violations, capability FAIL), the live
   * build is refused: the caller fixes the named problems and re-runs the dry
   * run until it completes cleanly — or sends a changed program, which changes
   * the fingerprint. A previously-unresolved dry run can no longer be patched
   * over by re-sending dryRun:false.
   */
  const dryJobs = registry?.jobs as unknown as { lastDryRun?: (fp: string) => { status?: string; problems?: string[] } | undefined } | undefined;
  const dryEvidence = typeof dryJobs?.lastDryRun === "function" ? dryJobs.lastDryRun(programFingerprint) : undefined;
  if (dryEvidence !== undefined && dryEvidence.status !== undefined && dryEvidence.status !== "completed") {
    return {
      ...payload,
      ...(placement !== null ? { placement } : {}),
      status: "refused",
      refusedBy: "dry-run-evidence",
      problems: dryEvidence.problems ?? ["the recorded dry run did not complete cleanly"],
      howToProceed:
        `A dry run of THIS build already reported '${dryEvidence.status}', and a live build is not dispatched over failed or unresolved validation. ` +
        `Fix the named problems, re-run with dryRun:true until it completes cleanly, then apply. A changed program gets a fresh gate (the gate keys on the program fingerprint).`,
    };
  }

  if (chunked === true || (chunked !== false && compiled.operations.length > CHUNK_SIZE * 2)) {
    // Auto-chunk large programs: a single 300-op transaction holds the socket
    // silent for a minute+ and risks losing everything to one bad op. Chunked
    // builds commit progressively (visible in the canvas as they land) with
    // per-chunk rollback. Explicit chunked:false still forces one transaction.
    // Issue #14 parity: each chunk now dispatches through the tracked
    // transaction dispatcher under its own stable per-chunk transactionId.
    // Issue #26: a chunked build without a registry has no ledger to hold the
    // chunks, so it is refused before anything is sent rather than dispatched
    // blind. Re-invoke with a registry, or compile with dryRun:true.
    if (!registry) {
      return {
        ...payload,
        ...(placement !== null ? { placement } : {}),
        status: "refused",
        refusedBy: "ledger",
        howToProceed:
          "Refused: chunked design_runtime builds dispatch each chunk through the tracked transaction dispatcher (job ledger with same-id idempotency). No registry was threaded, so nothing was sent. Re-invoke with a connected registry/session to build, or use dryRun:true to compile without one.",
        chunks: [],
        completed: false,
      };
    }
    const built = await runChunked(session, registry, compiled.operations, description, preflightContext, dispatchScoreGuard, provenance.planId ?? undefined);
    // A blocking preflight verdict comes back as a structured refusal: nothing
    // built, no chunk sent, plan inspectable for repair.
    if (built.refusal !== undefined) {
      return { ...payload, ...built.refusal, ...(placement !== null ? { placement } : {}) };
    }
    // Auto-render a completed chunked build: the root is the first created
    // node carrying temporaryId "root" across the chunks (in order), else
    // the first created node. An incomplete build has no whole frame to show,
    // so it gets no render; a render failure never fails the build.
    let chunkedRender: Awaited<ReturnType<typeof renderBuiltFrame>> | undefined;
    if (built.completed) {
      let rootNodeId: string | undefined;
      let firstNodeId: string | undefined;
      for (const chunk of built.chunks) {
        for (const created of chunk.createdNodes as Array<{ temporaryId?: unknown; figmaNodeId?: unknown }>) {
          if (typeof created?.figmaNodeId !== "string" || created.figmaNodeId.length === 0) continue;
          if (firstNodeId === undefined) firstNodeId = created.figmaNodeId;
          if (rootNodeId === undefined && created.temporaryId === "root") rootNodeId = created.figmaNodeId;
        }
        if (rootNodeId !== undefined) break;
      }
      const renderNodeId = rootNodeId ?? firstNodeId;
      if (renderNodeId !== undefined) chunkedRender = await renderBuiltFrame(session, renderNodeId);
    }
    return {
      ...payload,
      ...(placement !== null ? { placement } : {}),
      chunked: true,
      autoChunked: chunked !== true,
      status: built.completed ? payload.status : "completed-with-failed-chunks",
      chunks: built.chunks,
      ...(chunkedRender !== undefined ? { render: chunkedRender } : {}),
      ...verificationWorksheet(null),
    };
  }

  // Issue #26: every mutating dispatch goes through the tracked dispatcher
  // with a registry, so the same-id idempotency and the ledger hold apply.
  // Without a registry there is no ledger to reconcile a retry against, so
  // the build is refused before anything is sent rather than dispatched
  // blind. Re-invoke with a connected registry/session, or dryRun to compile.
  if (!registry) {
    return {
      ...payload,
      ...(placement !== null ? { placement } : {}),
      status: "refused",
      refusedBy: "ledger",
      howToProceed:
        "Refused: design_runtime builds dispatch through the tracked transaction dispatcher (job ledger with same-id idempotency). No registry was threaded, so nothing was sent. Re-invoke with a connected registry/session to build, or use dryRun:true to compile without one.",
      problems: [],
    };
  }

  session.notify({ type: "notify", kind: "activity", text: `Building ${compiled.operations.length} ops…`, at: Date.now() });
  // The same tracked dispatcher the low-level tools use, so a retried runtime
  // build returns the prior result instead of drawing the screen twice, and a
  // timed-out one leaves a ledger record to reconcile against. Going straight
  // to the socket — which is what this did — meant neither was true.
  //
  // Issue #23: the dispatch carries the program's deterministic evidence
  // (resolved geometry, per-region overflow, sizing intents) so the blocking
  // preflight classes run with real data instead of silently skipping.
  //
  // Issue #26: the dispatch also carries the score/guard evidence collected
  // above, so a FAIL verdict (or critical weak spots) refuses the apply at
  // the transaction edge unless waived with approved:true plus a reason.
  //
  // Issue #30: the dispatch records the plan provenance on the ledger, so
  // the plan_screen planId → the transaction that built from it is a real
  // chain instead of living only in the caller's memory.
  const transaction = await dispatchTransaction(registry, session, "create_design", {
    description: description ?? "Design runtime execution",
    operations: compiled.operations,
    ...(transactionId !== undefined ? { transactionId } : {}),
    preflight: preflightContext,
    scoreGuard: dispatchScoreGuard,
    ...(provenance.planId !== null ? { planId: provenance.planId } : {}),
  });

  const createdRoot =
    transaction.status === "success" && transaction.createdNodes.length > 0 && typeof transaction.createdNodes[0]?.figmaNodeId === "string"
      ? transaction.createdNodes[0].figmaNodeId
      : null;

  // Auto-render the built frame (success only — createdRoot set). Dry runs
  // returned earlier and never reach here, so they never render. A render
  // failure rides on the payload as render.error; it never fails the build.
  const render = createdRoot !== null ? await renderBuiltFrame(session, createdRoot) : undefined;

  return {
    ...payload,
    ...(placement !== null ? { placement } : {}),
    transaction,
    ...(render !== undefined ? { render } : {}),
    ...verificationWorksheet(createdRoot),
  };
}

/**
 * Moves the compiled root frame into free canvas.
 *
 * The compiler puts every root frame at the origin, so consecutive screens
 * pile onto the same spot. Before committing, the file is asked where there is
 * room and the root is shifted there.
 *
 * The subtlety is the coordinates: region frames, connectors and their labels
 * are emitted in page-absolute coordinates parented to the root, which is
 * correct only while the root sits at the origin. Moving the root without
 * converting them would offset everything twice, so root-parented ops become
 * root-relative here. Region-parented content already is.
 *
 * A failed lookup never fails the build; it just builds at the origin.
 */
export async function placeRootInFreeCanvas(
  session: Session,
  operations: Array<Record<string, unknown>>,
  canvas: { width: number; height: number },
): Promise<{ x: number; y: number; reason: string } | null> {
  const rootOp = operations.find(
    (op) => typeof op === "object" && op !== null && op.type === "createFrame" && op.id === "root",
  ) as Record<string, unknown> | undefined;
  if (rootOp === undefined) return null;
  // The compiler emits the root frame with no coordinates at all, so "at the
  // origin" is the *absence* of x/y rather than a zero. Checking for a literal
  // zero here meant the placement never ran: every screen landed at (0,0) and
  // piled on top of the previous one. The live evidence is what found it.
  const rootX = typeof rootOp.x === "number" ? rootOp.x : 0;
  const rootY = typeof rootOp.y === "number" ? rootOp.y : 0;
  if (rootX !== 0 || rootY !== 0) return null;

  let placed: { x: number; y: number; reason: string };
  try {
    const file = (await session.request("inspect_file", {})) as {
      topLevelFrames?: Array<{ x?: unknown; y?: unknown; width?: unknown; height?: unknown }>;
    };
    const existing = (file.topLevelFrames ?? [])
      .filter(
        (f): f is { x: number; y: number; width: number; height: number } =>
          typeof f.x === "number" && typeof f.y === "number" && typeof f.width === "number" && typeof f.height === "number",
      )
      .map((f) => ({ x: f.x, y: f.y, w: f.width, h: f.height }));
    placed = placeRootFrame(existing, canvasSize(canvas.width, 1440), canvasSize(canvas.height, 900));
  } catch {
    return { x: 0, y: 0, reason: "File listing failed; building at the origin." };
  }

  const dx = placed.x;
  const dy = placed.y;
  /**
   * Children are NOT touched.
   *
   * This loop used to subtract dx/dy from every op parented to "root" —
   * correct only while the compiler emitted page-absolute child coordinates.
   * Since issue #18's B08 the compiler emits parent-local ops (its documented
   * contract, enforced by the blocking operation-trace check), so subtracting
   * the frame's new page position pushed every region 10153px above its own
   * frame: fresh live builds rendered as blank canvas surfaces with the
   * content parked off-screen above — and only the review's low-confidence
   * overflow finding to show for it. Under the parent-local contract the
   * frame's children follow the frame; placement moves the root op alone.
   */
  rootOp.x = placed.x;
  rootOp.y = placed.y;
  void dx;
  void dy;
  return placed;
}

/** Operations per chunk. Small enough to stay well under node caps, large enough to keep chunks few. */
export const CHUNK_SIZE = 60;

/** Operation fields that can hold node references needing cross-chunk remap. */
const REF_KEYS = new Set(["parent", "target", "child"]);

/** The slice of the create_design result a chunk's bookkeeping needs. */
interface ChunkResult {
  status?: string;
  createdNodes?: Array<{ temporaryId?: string; figmaNodeId?: string }>;
  error?: { message?: string };
}

/**
 * The structured refusal a blocking preflight verdict becomes: a returned
 * result rather than an error, mirroring the not-applicable path — nothing was
 * created, and the problems say why (issue #23).
 */
export interface PreflightRefusal {
  status: "refused";
  /** The blocking check that spoke first, so the ledger/readout names it. */
  refusedBy: string;
  howToProceed: string;
  problems: string[];
}

function preflightRefusal(verdict: PreflightResult): PreflightRefusal {
  const first = verdict.issues[0]!;
  const tag = preflightCheckTag(first);
  return {
    status: "refused",
    refusedBy: tag,
    howToProceed:
      `Preflight rejected the plan before anything was built (${verdict.issues.length} issue(s), first check: ${tag}). ` +
      `Fix the problems and rebuild — the refusal holds for chunked and single-transaction builds alike.`,
    problems: verdict.issues.map((i) => `#${i.index} (${i.opType}): ${i.message} Fix: ${i.fix}`),
  };
}

/** A chunk result: per-chunk status, or the whole-list refusal built nothing. */
export type ChunkedBuild = {
  chunks: Array<{ index: number; operations: number; status: string; createdNodes: unknown[]; error?: string }>;
  completed: boolean;
  /** Present exactly when the blocking preflight refused the whole list; chunks stays empty. */
  refusal?: PreflightRefusal;
};

/**
 * Builds a program chunk by chunk, remapping ids across chunk boundaries.
 *
 * Each chunk is its own transaction with its own rollback: a failure stops the
 * build and reports per-chunk results, so a 400-op deck does not lose 399 good
 * nodes to one bad operation. Temp ids are stable within a program run, which
 * makes retries idempotent in the only sense that matters here: re-running the
 * same program rebuilds the same structure rather than a different one.
 *
 * Issue #23 — before the first chunk is sent, the blocking preflight runs over
 * the WHOLE compiled list with the caller's `preflight` evidence. Cross-chunk
 * duplicate ids and multi-parent assignments only exist once the lists are
 * read together, and refusing after three chunks committed is a partial
 * rollback by another name. This is the one program-level pass; the
 * per-chunk validation re-checks chunk-local structure only (see below), so a
 * refusal surfaces as `{refusal}` with zero dispatches rather than a rollback.
 *
 * Issue #14 parity — chunks dispatch through the tracked transaction
 * dispatcher, not the bare socket, so each chunk lands in the ledger.
 * The per-chunk transactionId is derived from a fingerprint of the whole
 * compiled list plus the chunk's slice number (`txn_<fp>_c2of4`): the same
 * program retried mints the same ids (so a settled chunk returns its prior
 * result instead of re-creating it), and a different program hashes
 * differently, so it can never inherit another build's chunks.
 *
 * The per-chunk preflight carries only the evidence a chunk can re-check
 * offline: brief blockers. The plan-geometry classes are page-absolute while a
 * chunk slice replays parent-locally, so handing them per chunk would refuse
 * valid chunks for drift they did not commit — those classes, and every
 * cross-chunk structural fact, were validated ONCE over the whole list above.
 */
export async function runChunked(
  session: Session,
  registry: SessionRegistry | null,
  operations: unknown[],
  description: string | undefined,
  preflight?: PreflightContext,
  scoreGuard?: ScoreGuardEvidence,
  /** Issue #30: plan provenance recorded on every chunk's ledger entry. */
  planId?: string,
): Promise<ChunkedBuild> {
  const chunks: ChunkedBuild["chunks"] = [];

  // Issue #26: chunks dispatch through the tracked dispatcher, so a null
  // registry means no ledger to hold them. Refuse before anything is sent
  // rather than dispatching blind; the whole-list preflight below still runs
  // so the refusal names the geometric obstacle when there is one.
  if (!registry) {
    return {
      chunks,
      completed: false,
      refusal: {
        status: "refused",
        refusedBy: "ledger",
        howToProceed:
          "Refused: chunked builds dispatch each chunk through the tracked transaction dispatcher (job ledger with same-id idempotency). No registry was threaded, so nothing was sent. Re-invoke with a connected registry/session, or compile with dryRun:true.",
        problems: [],
      },
    };
  }

  const wholeList = validateTransaction(operations, preflight);
  if (!wholeList.ok) {
    return { chunks, completed: false, refusal: preflightRefusal(wholeList) };
  }

  const remap = new Map<string, string>();
  const runFingerprint = createHash("sha256").update(JSON.stringify(operations)).digest("hex").slice(0, 8);
  // Issue #30 — per-chunk context carries ONLY what a chunk can honestly
  // re-check offline: the brief blockers, which gate at the dispatch edge per
  // chunk exactly like a single transaction. Everything else — page-absolute
  // plan boxes, overflow permissions, measured text, connector routes — was
  // already validated ONCE over the whole list above, and threading it here
  // would run a CONTEXT-bearing set of geometry classes against a
  // chunk-local replay with maps it cannot re-derive: checkChildBounds fails
  // closed on absent permissions, so an overflow:"allow" region whose
  // children span a chunk boundary would be refused for overflow the plan
  // itself declared — the gate refusing testimony it already accepted.
  // `undefined` (never an empty shell object) keeps every non-brief class
  // honestly skipped for the slice.
  const chunkBriefBlockers = preflight?.briefBlockers;
  const chunkPreflight: PreflightContext | undefined =
    chunkBriefBlockers !== undefined && chunkBriefBlockers.length > 0 ? { briefBlockers: chunkBriefBlockers } : undefined;

  const rewrite = (value: unknown): unknown => {
    if (typeof value === "string" && remap.has(value)) return remap.get(value)!;
    if (Array.isArray(value)) return value.map(rewrite);
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        out[key] = REF_KEYS.has(key) ? rewrite(entry) : entry;
      }
      return out;
    }
    return value;
  };

  for (let i = 0; i < operations.length; i += CHUNK_SIZE) {
    const slice = (operations.slice(i, i + CHUNK_SIZE) as Array<Record<string, unknown>>).map(
      (op) => rewrite(op) as Record<string, unknown>,
    );
    const chunkNo = chunks.length + 1;
    const chunkTotal = Math.ceil(operations.length / CHUNK_SIZE);
    const transactionId = `txn_${runFingerprint}_c${chunkNo}of${chunkTotal}`;
    session.notify({ type: "notify", kind: "activity", text: `Building chunk ${chunkNo}/${chunkTotal} (${slice.length} ops)…`, at: Date.now() });

    let result: ChunkResult;
    try {
      // Issue #26: the per-chunk dispatch carries the same score/guard
      // evidence as the single-transaction path, so a FAIL verdict (or
      // critical weak spots) refuses every chunk, not just the first.
      result = await dispatchTransaction(registry, session, "create_design", {
        description: `${description ?? "Design runtime execution"} (chunk ${chunkNo})`,
        operations: slice,
        transactionId,
        preflight: chunkPreflight,
        ...(scoreGuard !== undefined ? { scoreGuard } : {}),
        ...(planId !== undefined ? { planId } : {}),
      });
    } catch (err) {
      // The dispatcher refuses failed chunks by throwing; the chunked contract
      // records them instead. The build stops, the failing chunk carries the
      // message (a Figma rejection names its document state; a client-side
      // refusal names the check), chunks before it stay committed.
      chunks.push({
        index: chunks.length,
        operations: slice.length,
        status: "failed",
        createdNodes: [],
        error: err instanceof Error ? err.message : String(err),
      });
      return { chunks, completed: false };
    }

    if (result.status === "success") {
      for (const created of result.createdNodes ?? []) {
        if (created.temporaryId && created.figmaNodeId) remap.set(created.temporaryId, created.figmaNodeId);
      }
      chunks.push({ index: chunks.length, operations: slice.length, status: "success", createdNodes: result.createdNodes ?? [] });
    } else {
      chunks.push({
        index: chunks.length,
        operations: slice.length,
        status: "failed",
        createdNodes: [],
        error: result.error?.message ?? "chunk failed",
      });
      return { chunks, completed: false };
    }
  }

  return { chunks, completed: true };
}

export function compileIrTool(args: unknown): unknown {
  const parsed = CompileArgs.parse(args);
  const compiled = compileIR(parsed.ir);

  // Issue #24 — the direct-compile bypass. `compile_ir` takes raw IR with no
  // plan channel, so a caller reaching it skips decision classification and
  // composition hints entirely. Two things are therefore unavoidable here
  // rather than opt-in: the intelligence verdict (disclosed, with the fix
  // named) and the product guard (run on every compile, reported on every
  // payload — the same truths the interpreter enforces at build time).
  const intelligence = assessIRIntelligence(parsed.ir);
  // The product guard resolves its rules from the project (issue #27): the
  // brief may name a profile explicitly; otherwise nothing product-specific
  // is assumed. The core set always runs (D6) - a general compile is guarded,
  // not silently unguarded.
  const rules = [...coreRules(), ...resolveProfile({ explicit: parsed.profile }).rules];
  const guard = runGuard(rules, snapshotFromIR(parsed.ir, { composition: inferComposition(parsed.ir.regions) }));

  // Same dry-run trust recheck as `design_runtime`: if the compile still
  // claims applicable but a final box escapes the canvas, this payload says
  // not-applicable instead of completed.
  const canvasOverflow =
    compiled.applicable && parsed.ir.canvas.deck !== true
      ? canvasOverflowProblems(
          compiled.boxes.values(),
          canvasSize(parsed.ir.canvas.width, 1440),
          canvasSize(parsed.ir.canvas.height, 900),
          declaredBleedIdsOf(compiled),
        )
      : [];
  const effectiveApplicable = compiled.applicable && canvasOverflow.length === 0;
  const effectiveViolations =
    canvasOverflow.length > 0
      ? [...compiled.violations, ...canvasOverflow.map((message) => ({ rule: "overflow", message }))]
      : compiled.violations;
  const effectiveProblems =
    canvasOverflow.length > 0 ? [...compiled.inapplicableReasons, ...canvasOverflow] : compiled.inapplicableReasons;

  return {
    status: !effectiveApplicable ? "not-applicable" : effectiveViolations.length > 0 ? "completed-with-violations" : "completed",
    applicable: effectiveApplicable,
    ...(effectiveApplicable ? {} : { problems: effectiveProblems }),
    dryRun: parsed.dryRun ?? true,
    stats: compiled.stats,
    regions: compiled.regions.map((r) => ({ id: r.id, x: r.x, y: r.y, w: r.w, h: r.h })),
    violations: effectiveViolations,
    operations: compiled.operations,
    /** The intelligence bypass verdict: raw IR carries no plan, disclosed here. */
    intelligence,
    warnings: intelligence.warnings,
    /** The product guard, run on every compile — never opt-in. */
    productGuard: {
      verdict: guard.verdict,
      rulesChecked: guard.stats.rulesChecked,
      failures: guard.stats.failures,
      warnings: guard.stats.warnings,
      manual: guard.stats.manual,
      ...(guard.stats.rulesChecked === 0 ? { note: "no product profile resolved for this compile; nothing product-specific was checked" } : {}),
    },
    howToProceed: effectiveApplicable
      ? undefined
      : "The resolved geometry is not what the IR asked for. Fix the problems above — an inspector off the canvas, a connector that cannot resolve, or an operation whose position disagrees with its resolved box — then compile again.",
  };
}

export { RUNTIME_GUIDE };