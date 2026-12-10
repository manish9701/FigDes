/**
 * Design IR — the intermediate representation between model intent and Figma
 * nodes (spec §41, §42, §43).
 *
 * ## Why this exists
 *
 * Measured: a modest dashboard needs ~28 primitive operations and ~1,050 tokens
 * of JSON for the model to emit, while the whole tool round-trip is ~21 ms.
 * Generation is roughly 840x the transport cost, so slowness is a *payload*
 * problem, not a plumbing problem.
 *
 * The fix is not a faster socket. It is giving the model fewer, fatter units to
 * emit. A screen written as regions plus semantic components costs a fraction of
 * the tokens, and the coordinates get computed here instead of guessed by the
 * model — which is also why the output is more likely to be correct.
 *
 * ## What this deliberately is not
 *
 * It is not a code string and it is never `eval`'d. The IR is plain JSON, parsed
 * by zod, then compiled. See `runtime/interpreter.ts` for the escape hatch.
 */
import { z } from "zod";

/* -------------------------------------------------------------------------- */
/* Tokens                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Design tokens. Values may come from the file's own variables (by name) or be
 * literal. Resolution happens at compile time, so the IR stays declarative.
 */
export const TokenRefSchema = z.union([
  z.string().describe('A literal like "#F7F5EF", "8", or a variable name like "color/surface".'),
  z.number(),
]);

/* -------------------------------------------------------------------------- */
/* Regions                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * A linear gradient fill.
 *
 * Stops are named by their two ends plus an angle, which is the vocabulary a
 * designer uses ("warm to cool, top to bottom") rather than Figma's raw
 * transform matrix. The runtime lowers it to a paint where the operation
 * vocabulary can carry one; where it cannot, it draws the first stop and says so
 * (see the `gradient` violation in compile.ts).
 */
export const GradientSchema = z
  .object({
    from: z.string().min(1).max(64).describe('Start colour, e.g. "#F7F5EF" or a variable name.'),
    to: z.string().min(1).max(64).describe('End colour, e.g. "#E8E6DF" or a variable name.'),
    /** Direction in degrees: 0 runs left→right, 90 top→bottom. */
    angle: z.number().min(-360).max(360).optional(),
  })
  .strict();

export type Gradient = z.infer<typeof GradientSchema>;

export const RegionSchema = z
  .object({
    id: z.string().min(1).max(64),
    /** Semantic role. Drives default sizing and is what composition modes key off. */
    role: z
      .enum([
        "navigation",
        "header",
        "hero",
        "primary-visual",
        "content",
        "secondary",
        "inspector",
        "status-rail",
        "footer",
        "slide",
        "stage",
        "column",
        "custom",
      ])
      .default("custom"),
    /** Composition hint. The layout engine uses it; it is never drawn. */
    composition: z
      .enum(["editorial", "instrument", "canvas", "topology", "table", "timeline", "split-view", "spatial", "diagram", "sequence", "comparison", "auto"])
      .default("auto"),
    /**
     * How this region's children are arranged (spec §17).
     *
     * `flow` is the default vertical stack. `grid` is a fixed-column row wrap.
     * The rest delegate to `algorithms.ts`; `topology` picks `tree` when links
     * are supplied and `cluster` when they are not.
     */
    layout: z.enum(["flow", "grid", "tree", "cluster", "masonry", "timeline", "radial", "force", "topology"]).default("flow"),
    /** Column count for `grid` / `masonry`. Derived from width when omitted. */
    columns: z.number().int().min(1).max(24).optional(),
    /** Flexible size hints. The engine resolves these against the canvas. */
    width: z.union([z.literal("fill"), z.literal("hug"), z.number().positive()]).default("hug"),
    height: z.union([z.literal("fill"), z.literal("hug"), z.number().positive()]).default("hug"),
    /** Weight when distributing leftover space along this axis. 0 means no growth. */
    grow: z.number().min(0).max(10).default(0),
    gap: z.number().min(0).max(400).optional(),
    padding: z.union([z.number().min(0), z.object({ top: z.number(), right: z.number(), bottom: z.number(), left: z.number() })]).optional(),
    fill: TokenRefSchema.optional(),
    radius: z.number().min(0).optional(),
    /**
     * Layout grid for the region (report §10: SetGrid).
     *
     * A columns grid gives children an alignment structure without the model
     * hand-placing gutters. Emitted as a hidden guide so renders stay clean.
     */
    gridColumns: z.number().int().min(1).max(24).optional(),
    gridGutter: z.number().min(0).max(400).optional(),
    /**
     * Make this region a native Figma auto-layout container.
     *
     * When set, the region's children are stacked by Figma itself rather than
     * by absolute coordinates, so a designer can re-lay the region out in the
     * file. "wrap" is a horizontal row that wraps into further rows; the column
     * count the flow placement uses is derived from the region width (or taken
     * from `columns` when the caller stated one), so the server-side packing and
     * Figma's own wrapping resolve the same arrangement.
     *
     * The compiler only honours it when every child has a known extent:
     * fixed or hugged components, instances with explicit extents, and text
     * measured at the width it will be drawn at. Text with only estimated
     * heights keeps absolute placement, because handing estimates to Figma's
     * own layout moves every sibling below them.
     */
    autoLayout: z.enum(["vertical", "horizontal", "wrap"]).optional(),
    /**
     * Whether this region's content is allowed to leave it.
     *
     * "forbid" is the default and the compiler treats a violation as blocking:
     * content that escapes its region is a structural defect, not a density
     * problem. A region that *allows* overflow says so — a topology field may
     * carry a diagram past its frame — and then the compiler reports the
     * overflow without refusing the build.
     */
    overflow: z.enum(["allow", "clip", "forbid"]).optional(),
    /**
     * Visual elevation 0-3. Renders as a soft drop shadow: depth you can see,
     * not a comment about depth. Layer concepts and layered intent set this;
     * everything else stays flat.
     */
    elevation: z.number().int().min(0).max(3).default(0),
    /** Linear gradient fill. Drawn as its first stop when the paint path cannot carry a gradient. */
    gradient: GradientSchema.optional(),
    /** Named drop-shadow depth: none | sm | md | lg. Overrides `elevation` when present. */
    shadow: z.enum(["none", "sm", "md", "lg"]).optional(),
    /** Layer blur radius in px. */
    blur: z.number().min(0).max(200).optional(),
    children: z.array(z.string().max(64)).default([]),
  })
  .strict();

export type Region = z.infer<typeof RegionSchema>;

/* -------------------------------------------------------------------------- */
/* Content                                                                     */
/* -------------------------------------------------------------------------- */

export const TextSpecSchema = z
  .object({
    id: z.string().min(1).max(64),
    kind: z.literal("text"),
    text: z.string().max(4000),
    role: z.enum(["eyebrow", "title", "subtitle", "body", "label", "value", "caption", "code"]).default("body"),
    size: z.number().positive().max(400).optional(),
    family: z.string().max(200).optional(),
    weight: z.number().int().min(100).max(900).optional(),
    fill: TokenRefSchema.optional(),
    maxWidth: z.number().positive().optional(),
    /**
     * Cut the text with an ellipsis instead of wrapping it.
     *
     * For a string with no break opportunities — a model identifier, a path, a
     * hash — wrapping does nothing: the run is wider than the box and the
     * text overflows. Truncating keeps the box the layout reserved and says
     * what is true.
     */
    truncate: z.boolean().optional(),
    /**
     * An existing text style to bind, by id.
     *
     * The file's own styles are the design system. A screen that draws its own
     * type instead of binding `core/title` drifts from the system the moment
     * the system changes.
     */
    textStyleId: z.string().max(200).optional(),
    /**
     * Letter-spacing in pixels. Positive values space a wordmark out; the
     * tracked-out capitals of a wordmark are what separate it from a label.
     */
    letterSpacing: z.number().min(-100).max(1000).optional(),
  })
  .strict();

export const ShapeSpecSchema = z
  .object({
    id: z.string().min(1).max(64),
    kind: z.literal("shape"),
    shape: z.enum(["rect", "ellipse", "line", "polygon", "star"]).default("rect"),
    fill: TokenRefSchema.optional(),
    stroke: TokenRefSchema.optional(),
    strokeWeight: z.number().min(0).max(64).optional(),
    /** Linear gradient fill. Drawn as its first stop when the paint path cannot carry a gradient. */
    gradient: GradientSchema.optional(),
    /** Named drop-shadow depth: none | sm | md | lg. */
    shadow: z.enum(["none", "sm", "md", "lg"]).optional(),
    /** Layer blur radius in px. */
    blur: z.number().min(0).max(200).optional(),
    radius: z.number().min(0).optional(),
    opacity: z.number().min(0).max(1).optional(),
    /**
     * Sides for `polygon` (3-24), points for `star`.
     *
     * Computed into path data by the compiler rather than drawn by hand, for the
     * same reason coordinates are computed: one vertex off and a hexagon reads
     * as a mistake.
     */
    sides: z.number().int().min(3).max(24).default(6),
    /** Inner radius ratio for `star`. 0.382 is the classical five-point star. */
    innerRatio: z.number().min(0.05).max(0.95).default(0.382),
    /** Rotation in degrees. -90 puts the first vertex at the top. */
    rotation: z.number().min(-360).max(360).default(-90),
  })
  .strict();

/**
 * A vector path.
 *
 * SVG path data is validated against a deliberately narrow grammar rather than
 * a general regex, and only the absolute commands the runtime implements are
 * accepted. This is data, not code — see `runtime/geometry.ts`.
 */
export const VectorSpecSchema = z
  .object({
    id: z.string().min(1).max(64),
    kind: z.literal("vector"),
    path: z.string().min(1).max(8000).describe("SVG path data: M, L, C, Q, S, T, A, Z. Absolute preferred; relative normalised."),
    fill: TokenRefSchema.optional(),
    stroke: TokenRefSchema.optional(),
    strokeWeight: z.number().min(0).max(64).default(1),
    windingRule: z.enum(["NONE", "NONZERO", "EVENODD"]).optional(),
    strokeCap: z.enum(["NONE", "ROUND", "SQUARE", "ARROW_LINES", "ARROW_EQUILATERAL"]).optional(),
    strokeJoin: z.enum(["MITER", "BEVEL", "ROUND"]).optional(),
    closed: z.boolean().optional(),
    dashPattern: z.array(z.number().min(0).max(64)).max(8).optional(),
  })
  .strict();

/**
 * A semantic component. These are the units that stop the model from
 * reassembling a card out of six rectangles every time (spec §6).
 */
export const ComponentSpecSchema = z
  .object({
    id: z.string().min(1).max(64),
    kind: z.literal("component"),
    type: z
      .enum([
        "metric",
        "statusPill",
        "deviceNode",
        "topologyMap",
        "modelRow",
        "sectionHeader",
        "navItem",
        "panel",
        "button",
        "divider",
        "logoMark",
        "logoGrid",
        "logoLockup",
        "vectorPlan",
        "booleanGroup",
        "placementMap",
        "shardBlock",
        "memoryBudget",
        "fitGauge",
        "compatibilityMatrix",
        "comparison",
        // Visualization + presentation engine: diagrams, charts, decks.
        "flowNode",
        "decisionDiamond",
        "timelineEvent",
        "chartBar",
        "chartLine",
        "chartPie",
        "callout",
        "annotation",
        "sectionDivider",
        "quoteBlock",
        "imageFrame",
        "slideMaster",
        "deckOutline",
        "stat",
        "bullets",
        // Component-generation v1 library (issue #24): reusable masters.
        "iconButton",
        "textInput",
        "select",
        "checkbox",
        "switch",
        "tabs",
        "badge",
        "tooltip",
        "menu",
        "dialog",
        "navigationItem",
        "tableRow",
        // General-UI vocabulary (D7): the everyday parts a settings page,
        // list or account screen is made of.
        "avatar",
        "chip",
        "progressBar",
        "listRow",
        "stepper",
        "toast",
        "bottomSheet",
        "accordion",
        "breadcrumb",
        "pagination",
        // Explicit state + data primitives (improvement brief §2, §3):
        // uncertainty and progress states are drawn, not described; machine
        // data gets a mono block or a copyable field instead of a label.
        "notice",
        "codeBlock",
        "copyField",
        "keyValueList",
        "emptyState",
        "loadingState",
        "successState",
        "errorState",
      ])
      .default("panel"),
    props: z
      .record(
        z.union([
          z.string(),
          z.number(),
          z.boolean(),
          z.array(z.union([z.string(), z.number()])),
          // Rows and other small structured values (e.g. compatibilityMatrix
          // rows). Flat records only: anything nested is rejected, so props can
          // never smuggle an opaque blob into the compiler.
          z.array(z.record(z.union([z.string(), z.number(), z.boolean()]))),
        ]),
      )
      .default({}),
    /**
     * Reuse escape hatch (issue #24): a live component id from
     * `find_component` / `inspect_design_system`. When present, the compiler
     * emits `createInstance` (+ `setVariant` when `variant` is present) instead
     * of drawing the component from frames and text; when absent, the component
     * draws itself exactly as before. Kept beside `props` (not inside it)
     * because `props` only carries flat scalars — a live id is a reference, not
     * a drawing instruction.
     */
    componentId: z.string().min(1).max(200).optional(),
    /**
     * Component-set variant selection as Property=Value pairs, applied via
     * `setVariant` after the instance is created. Only read when
     * `componentId` is present.
     */
    variant: z.record(z.string()).optional(),
  })
  .strict();

/**
 * An instance of a component that already exists in the live Figma file.
 *
 * This is the component-reuse half of the runtime (issue #20, workstream 6):
 * until now a semantic program could only draw its patterns from primitives,
 * so `design_runtime` screens shipped visually-similar-but-unrelated copies of
 * buttons, model rows and status pills while the file's own components sat
 * unused. An instance spec carries the live reference through the offline
 * compile exactly the way `textStyleId` does: the caller names the component
 * (an id from `find_component` or `inspect_design_system`), and the plugin
 * resolves and instantiates it at execution time.
 *
 * Extents are required and explicit, because the component's real size lives
 * in Figma and an offline layout cannot hug what it cannot measure — the
 * caller passes the measured size, and a missing one is a boundary error
 * rather than an invented number.
 */
export const InstanceSpecSchema = z
  .object({
    id: z.string().min(1).max(64),
    kind: z.literal("instance"),
    /** Component node id (COMPONENT or COMPONENT_SET) from find_component / inspect_design_system. */
    componentId: z.string().min(1).max(200),
    name: z.string().max(200).optional(),
    width: z.number().positive().max(20000),
    height: z.number().positive().max(20000),
    /** Component-set variant properties, applied via setVariant after creation. */
    variant: z.record(z.string(), z.string()).optional(),
  })
  .strict();

export type InstanceSpec = z.infer<typeof InstanceSpecSchema>;

/**
 * A connector between two nodes (spec §16).
 * This is the spec's `connector({ from, to, routing, label })`. Stored as data
 * rather than a pre-computed path so the geometry can be solved against the
 * boxes that were actually placed — a path baked by the model would not land on
 * the node it names.
 */
export const ConnectorSpecSchema = z
  .object({
    id: z.string().min(1).max(64),
    kind: z.literal("connector"),
    /** Node id. May reference a region or a content node. */
    from: z.string().min(1).max(64),
    to: z.string().min(1).max(64),
    routing: z.enum(["straight", "orthogonal", "curved"]).default("orthogonal"),
    /** Optional caption placed at the route's midpoint. */
    label: z.string().max(120).optional(),
    stroke: TokenRefSchema.optional(),
    strokeWeight: z.number().min(0).max(24).default(1),
    arrowStart: z.boolean().default(false),
    arrowEnd: z.boolean().default(true),
    dashPattern: z.array(z.number().min(0).max(64)).max(8).optional(),
    /** Bow for `curved` routing, as a fraction of the chord. */
    curvature: z.number().min(-2).max(2).default(0.2),
  })
  .strict();

export type ConnectorSpec = z.infer<typeof ConnectorSpecSchema>;

/**
 * A reusable variable / style definition (spec §22).
 *
 * Emitted before the nodes that use them, so a global refinement later is a
 * single edit rather than a sweep over hardcoded values.
 */
export const TokenSpecSchema = z
  .object({
    id: z.string().min(1).max(64),
    kind: z.literal("token"),
    name: z.string().min(1).max(120),
    type: z.enum(["color", "number", "string", "boolean"]),
    /** Collection name. Defaults to the runtime's own collection. */
    collection: z.string().max(120).optional(),
    /**
     * Values keyed by mode name. A single unnamed entry creates the default
     * value; several create a variable collection with modes.
     */
    values: z.record(z.union([z.string(), z.number(), z.boolean()])).default({}),
    /** Scopes the value, e.g. `CORNER_RADIUS`, `FONT_SIZE`, `GAP`. */
    scopes: z
      .array(z.enum(["ALL_SCOPES", "CORNER_RADIUS", "FONT_SIZE", "GAP", "WIDTH_HEIGHT", "OPACITY", "LETTER_SPACING", "LINE_HEIGHT"]))
      .max(8)
      .optional(),
    description: z.string().max(400).optional(),
  })
  .strict();

export type TokenSpec = z.infer<typeof TokenSpecSchema>;

/** A text style definition (spec §22). */
export const TextStyleSpecSchema = z
  .object({
    id: z.string().min(1).max(64),
    kind: z.literal("textStyle"),
    name: z.string().min(1).max(120),
    family: z.string().min(1).max(200).default("Inter"),
    weight: z.number().int().min(100).max(900).default(400),
    fontSize: z.number().positive().max(1000).default(16),
    lineHeight: z.number().positive().max(5000).optional(),
    letterSpacing: z.number().min(-100).max(1000).optional(),
    /** Hex fill applied by the style. */
    fill: TokenRefSchema.optional(),
  })
  .strict();

export type TextStyleSpec = z.infer<typeof TextStyleSpecSchema>;

/** A paint (colour) style definition (spec §22). */
export const PaintStyleSpecSchema = z
  .object({
    id: z.string().min(1).max(64),
    kind: z.literal("paintStyle"),
    name: z.string().min(1).max(120),
    color: z.string().min(1).max(64),
    opacity: z.number().min(0).max(1).default(1),
  })
  .strict();

export type PaintStyleSpec = z.infer<typeof PaintStyleSpecSchema>;

export const ContentSchema = z.discriminatedUnion("kind", [
  TextSpecSchema,
  ShapeSpecSchema,
  VectorSpecSchema,
  ComponentSpecSchema,
  InstanceSpecSchema,
  ConnectorSpecSchema,
]);

export type ContentSpec = z.infer<typeof ContentSchema>;

/* -------------------------------------------------------------------------- */
/* Canvas + root document                                                      */
/* -------------------------------------------------------------------------- */

/**
 * A canvas dimension.
 *
 * Accepts a number, `"fill"`, or `"hug"` so a region and a canvas can share the
 * same vocabulary. Out-of-range numbers fall back rather than failing the whole
 * screen — a bad width should not cost the user their design.
 */
const CanvasSize = z.union([z.literal("fill"), z.literal("hug"), z.number().positive().max(20000)]);

export const CanvasSchema = z
  .object({
    name: z.string().max(200).default("Screen"),
    width: CanvasSize.default(1440),
    height: CanvasSize.default(900),
    fill: TokenRefSchema.optional(),
    /** Base grid used for snapping and for the spacing scale. */
    grid: z.number().positive().max(200).default(8),
    /** Place the screen on a new page. Off keeps it on the current page. */
    newPage: z.boolean().default(false),
    /**
     * Deck mode (Figma Slides).
     *
     * When true, every region becomes its own 1920x1080 slide instead of a frame
     * on a shared canvas. One program, one deck. Relations between regions are
     * meaningless across slides and are skipped with a warning; connectors must
     * stay inside a single slide.
     */
    deck: z.boolean().default(false),
  })
  .strict();

/** Resolves a canvas dimension to a number, since the canvas cannot be flexible. */
export function canvasSize(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  return fallback;
}

/**
 * A visual intent layer (FigDes §4).
 *
 * Primitives describe what information exists; intent describes how it should
 * be *seen*: what the eye finds first, how dense the screen feels, whether the
 * composition is calm or insistent. Still structured data, still no eval — but
 * it is the difference between a UI compiler and an art director.
 *
 * Every field is optional and every field has a neutral default, so omitting
 * intent degrades to current behaviour rather than failing. Intent never invents
 * coordinates; it biases the decisions the layout engine already makes.
 */
export const VisualIntentSchema = z
  .object({
  /** Overall manner: a preset name, an accordion word, or a combination. */
  style: z.union([z.string().min(1).max(120), z.array(z.string().min(1).max(60)).min(1).max(6)]).optional(),
    /** Symmetric, asymmetric, radial, editorial... */
    composition: z.string().min(1).max(60).optional(),
    /** airy | calm | balanced | dense */
    density: z.enum(["airy", "calm", "balanced", "dense"]).optional(),
    /** Region or content id the eye should find first. */
    focal: z.string().min(1).max(64).optional(),
    /** Relative visual weight per region/content id, 0-1. */
    visualWeight: z.record(z.number().min(0).max(1)).default({}),
    /** flat | subtle | layered */
    depth: z.enum(["flat", "subtle", "layered"]).optional(),
    /** tight | even | generous */
    rhythm: z.enum(["tight", "even", "generous"]).optional(),
    /** loose | strong */
    alignment: z.enum(["loose", "strong"]).optional(),
    /** muted | restrained | bold */
    contrast: z.enum(["muted", "restrained", "bold"]).optional(),
  })
  .strict();

export type VisualIntent = z.infer<typeof VisualIntentSchema>;

/**
 * A Visual IR concept (FigDes visual layer).
 *
 * Semantic visual composition objects that compile into native nodes without
 * giving the model coordinates. A focal names the hero; an anchor names what
 * stays put; a cluster groups related objects; a field holds data readouts; a
 * stage is the primary canvas; a lens details another object; a trace draws the
 * path between objects; a layer groups depth; an orbit arranges around a
 * centre; a zone declares comparison or context areas.
 *
 * None of these map 1:1 to Figma nodes. They compile to regions, content,
 * relations and links in the Design IR below — which is what keeps the model
 * out of the geometry business while letting it think in visual terms.
 */
export const VisualConceptSchema = z
  .object({
    id: z.string().min(1).max(64),
    kind: z.enum(["focal", "anchor", "cluster", "field", "stage", "lens", "trace", "layer", "orbit", "zone"]),
    /** Node or region this concept refers to, where applicable. */
    target: z.string().min(1).max(64).optional(),
    /** Member content ids, for cluster/orbit/zone/layer. */
    members: z.array(z.string().min(1).max(64)).max(60).default([]),
    /** Zone kind: side-by-side comparison or a context rail. */
    zone: z.enum(["comparison", "context"]).optional(),
    /** Trace endpoints. */
    from: z.string().min(1).max(64).optional(),
    to: z.string().min(1).max(64).optional(),
    /** Trace/zone caption. */
    label: z.string().max(120).optional(),
    /** Title for created regions. */
    title: z.string().max(120).optional(),
  })
  .strict();

export type VisualConcept = z.infer<typeof VisualConceptSchema>;

/**
 * A relationship constraint (spec §18).
 *
 * Kept in the IR as data, solved by `runtime/constraints.ts`. The alternative —
 * having the model compute a coordinate — is the failure mode this replaces.
 */
export const RelationSchema = z
  .object({
    /** Node this constrains. Must be a region id or a content id. */
    id: z.string().min(1).max(64),
    /** Anchor box to sit to the right of. */
    rightOf: z.string().min(1).max(64).optional(),
    /** Anchor box to sit below. */
    below: z.string().min(1).max(64).optional(),
    alignTo: z.enum(["start", "center", "end", "stretch", "top", "middle", "bottom", "baseline"]).optional(),
    top: z.number().finite().optional(),
    left: z.number().finite().optional(),
    right: z.number().finite().optional(),
    bottom: z.number().finite().optional(),
    width: z.union([z.literal("fill"), z.literal("hug"), z.number().positive()]).optional(),
    height: z.union([z.literal("fill"), z.literal("hug"), z.number().positive()]).optional(),
    /** Distance from the anchor. */
    gap: z.number().min(0).max(2000).optional(),
    /** Distance from the parent's edges. */
    inset: z.number().min(0).max(2000).optional(),
  })
  .strict();

export type Relation = z.infer<typeof RelationSchema>;

/**
 * Design-system overrides (the pipeline's contract, consumed by the compiler).
 *
 * A file's own design system may already have decided the body and display
 * faces and the primary/text colours; a program that carries this block asks
 * the compiler to use those decisions wherever it would otherwise fall back
 * to its hardcoded defaults (the Inter type scale, the #242521 action surface
 * and text fill). Every field is optional and every override is a FALLBACK
 * replacement only: an explicit value stated in the program (a text spec's
 * `family`/`fill`, a component prop such as `color`/`surface`) always wins,
 * and omitting the whole block leaves compiled output byte-identical.
 */
export const DesignSystemSchema = z
  .object({
    bodyFamily: z.string().min(1).max(200).optional().describe("Body/label font family, replacing the compiler's Inter default."),
    displayFamily: z.string().min(1).max(200).optional().describe("Title/display font family, replacing the compiler's Inter default for display roles."),
    primaryColor: z.string().min(1).max(64).optional().describe('Primary action surface colour (buttons), replacing the hardcoded "#242521".'),
    textColor: z.string().min(1).max(64).optional().describe('Default text fill, replacing the hardcoded "#242521".'),
  })
  .strict();

export type DesignSystem = z.infer<typeof DesignSystemSchema>;

export const DesignIRSchema = z
  .object({
    canvas: CanvasSchema,
    regions: z.array(RegionSchema).min(1).max(40),
    content: z.array(ContentSchema).max(800).default([]),
    /** Relationship constraints applied after the shell layout (spec §18). */
    relations: z.array(RelationSchema).max(200).default([]),
    /** Variable, text style and paint style definitions (spec §22). */
    tokens: z
      .array(z.discriminatedUnion("kind", [TokenSpecSchema, TextStyleSpecSchema, PaintStyleSpecSchema]))
      .max(200)
      .default([]),
    /**
     * Named links used by the `tree` and `force` layouts, and by connectors.
     * Declared separately from connectors because a link does not have to be
     * drawn — a topology can be laid out as a tree and left unconnected.
     */
    links: z
      .array(z.object({ from: z.string().min(1).max(64), to: z.string().min(1).max(64), label: z.string().max(120).optional() }).strict())
      .max(400)
      .default([]),
    /**
     * How the screen should be seen (FigDes §4). Optional; omitting it
     * degrades to current behaviour rather than failing.
     */
    visualIntent: VisualIntentSchema.optional(),
    /**
     * Design-system overrides: the file's stated families/colours, applied by
     * the compiler only where a hardcoded default would otherwise be used.
     * Optional; omitting it degrades to current behaviour rather than failing.
     */
    designSystem: DesignSystemSchema.optional(),
    /** Optional product constraints checked after compiling (spec §29, §51). */
    constraints: z
      .object({
        noGenericCardGrid: z.boolean().default(false),
        maxMetricCards: z.number().int().min(0).max(24).optional(),
        noChatAsPrimary: z.boolean().default(false),
      })
      .partial()
      .optional(),
  })
  .strict();

export type DesignIR = z.infer<typeof DesignIRSchema>;

/* -------------------------------------------------------------------------- */
/* Resolved form (post-compile)                                                */
/* -------------------------------------------------------------------------- */

export interface ResolvedRegion extends Region {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ResolvedBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A box that knows its own id, which is what a relation or connector names. */
export interface PlacedBox extends ResolvedBox {
  id: string;
}

/**
 * A connector's resolved route, reported alongside the geometry it was solved
 * against. Carried on the compile result so the dispatch-time preflight can
 * re-prove the endpoints land on the nodes they name (preflight-blocking's
 * connector class) instead of silently skipping for lack of evidence.
 */
export interface ConnectorRoute {
  id: string;
  from: string;
  to: string;
  /** Resolved route endpoints, canvas-absolute like every resolved box. */
  endpoints: Array<{ x: number; y: number }>;
  /** Where a label was anchored, or null when the connector has none. */
  labelAt?: { x: number; y: number } | null;
}

export interface CompileResult {
  /** Ordered operations, ready to hand to the transaction executor. */
  operations: unknown[];
  regions: ResolvedRegion[];
  /** Every placed box by id: regions and content. */
  boxes: Map<string, PlacedBox>;
  /** Populated when a constraint was violated. Never silently ignored. */
  violations: Array<{ rule: string; message: string }>;
  /**
   * False when the resolved geometry is not what the program asked for.
   *
   * A dry run that produces a region outside the canvas, or a connector that
   * cannot resolve its endpoints, is not a plan — it is a list of operations
   * that will draw the wrong thing. Issue #11 asked that such runs "cannot be
   * applied", which needs a flag the caller can gate on rather than a message
   * buried in a warnings array. The operations are still returned: a designer
   * can inspect and repair the plan, they just cannot mistake it for a screen.
   */
  applicable: boolean;
  /** Why `applicable` is false. Empty when it is true. */
  inapplicableReasons: string[];
  /**
   * Every routed connector with its resolved endpoints and label anchor, so the
   * dispatch-time preflight can re-prove them against the final geometry.
   */
  connectorRoutes: ConnectorRoute[];
  /**
   * Issue #30 (phase-3 close-out): deliberate bleed, surfaced.
   *
   * Populated only when at least one child resolves outside the region that
   * owns it AND that region carries `constraints.overflow: "allow"` — the
   * declared-escape state the compiler reports as the advisory
   * `containment-allowed` rule. Without this block those findings lived only
   * in `violations`; here the result states the count and the escaping
   * children per region, so a bleed is something the caller sees and chose,
   * not something hidden among structural warnings. Overflow without the
   * declaration is `containment` — blocking — and never lands here.
   */
  boundsAdvisories?: {
    count: number;
    regions: Array<{ region: string; children: string[] }>;
    note: string;
  };  stats: {
    regionCount: number;
    contentCount: number;
    operationCount: number;
    layoutMs: number;
    /** Algorithms actually invoked, keyed by region id. */
    algorithms: Record<string, string>;
    /** How many boxes moved because of a relation rather than the shell layout. */
    constrained: number;
    /** How many text layers were re-flowed because a relation resized a region. */
    reflowed: number;
    /** Operations whose emitted position disagrees with the resolved box. */
    traceMismatches: number;
    /**
     * Whether a requested native auto-layout container was honoured.
     *
     * True when no region asked for one or the request was applied; false when
     * the compiler declined it (see the `auto-layout` violation, which is
     * always kept alongside this flag — declining is reported, never silent).
     */
    nativeLayoutApplied?: boolean;
    /**
     * How many measured text nodes sit inside an applied native auto-layout
     * container. Zero when no container was applied or none holds text — the
     * payload then says the layout stands on estimates or fixed extents.
     */
    measuredTextUsed?: number;
    /**
     * Vertical redistribution of sparse band space (issue #25 Phase B).
     *
     * Present whenever a band qualified for redistribution — including bands
     * that were left alone, where `notes` say why — and absent when no band was
     * sparse. `pixels` is the height redistributed around content, `bands` the
     * count of band rows re-centred. Nothing is stretched: only the position of
     * content inside a band changes, never a box or a declared size.
     */
    redistribution?: {
      /** Vertical px moved to balance sparse content within its band(s). */
      pixels: number;
      /** How many band rows were re-centred. */
      bands: number;
      /** The summary sentence for the payload: where the empty band height went. */
      note?: string;
      /** Bands that qualified but were left alone, each with the reason. */
      notes: string[];
    };
  };
}