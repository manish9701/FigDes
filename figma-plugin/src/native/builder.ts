/**
 * FigDes Native Builder
 *
 * A small, plan-oriented layer over the real Figma Plugin API.
 *
 * Raw Plugin API execution gives the model capability, but leaves it to hand-write
 * every resize/append/font/layout ordering detail. This builder handles those
 * API footguns without choosing the visual direction for the model.
 *
 * It is intentionally NOT a template library. Composition remains model-led.
 */
import { toFigmaPathData } from "../../../shared/path";
import { PHOSPHOR_ICONS } from "./icons";
import { animateNode, animateSequence, animateTimeline } from "./motion";
import { readableTextOnSolid } from "../../../shared/contrast";

type AnyNode = any;
type AnyFigma = any;

/** One recorded builder shortfall, surfaced verbatim by `figdes.issues()`. */
export interface FigdesIssue {
  /** Short rule name, e.g. "sizing" or "vector". */
  rule: string;
  /** What was attempted, what was done instead, and why. */
  message: string;
  /** Node the issue refers to, when it already existed. */
  nodeId?: string;
}

/**
 * Hooks the script runner passes in so every node the builder creates counts
 * toward the open native transaction's ledger.
 *
 * `noteMutation` reads the transaction state itself (see transaction.ts), so a
 * builder used outside a transaction is simply not counted twice; the hook only
 * runs while the ledger is open.
 */
export interface BuilderHooks {
  readonlyMode?: boolean;
  /** Called for every node the builder creates, with the node's id when it is
   * already known. The runner records created ids as partial-progress
   * evidence; the transaction ledger counts only while it is open. */
  noteMutation?: (nodeId?: string) => void;
}

export interface BuilderOptions {
  name?: string;
  /**
   * Semantic role, used as the layer name when no explicit name is given.
   * Naming nodes from their role is what makes a later review read structure
   * instead of "Rectangle 214" (issue 11).
   */
  role?: string;
  parent?: AnyNode;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  /**
   * How the node sizes along each axis.
   *
   * "FILL" grows to the auto-layout parent's free axis and "HUG" shrinks to
   * the content. Both are only meaningful under an auto-layout — Figma's API
   * throws outside one. The builder translates: under a plain frame, FILL
   * adopts the parent's extent (what filling would have resolved to) and
   * HUG keeps the node's own size, and the repair is recorded as an issue
   * (see `figdes.issues()`) instead of being swallowed.
   */
  widthSizing?: "FIXED" | "HUG" | "FILL";
  heightSizing?: "FIXED" | "HUG" | "FILL";
  fill?: string | null;
  stroke?: string | null;
  strokeWeight?: number;
  radius?: number;
  opacity?: number;
  visible?: boolean;
  rotation?: number;
  clipsContent?: boolean;
}

export interface StackOptions extends BuilderOptions {
  direction?: "HORIZONTAL" | "VERTICAL";
  gap?: number;
  padding?: number | { top?: number; right?: number; bottom?: number; left?: number };
  align?: "MIN" | "CENTER" | "MAX" | "SPACE_BETWEEN";
  crossAlign?: "MIN" | "CENTER" | "MAX" | "BASELINE";
}

export interface FrameOptions extends StackOptions {
  /** Use free positioning for an intentional diagram, overlay, or artwork canvas. */
  layout?: "auto" | "free";
}

export interface TextOptions extends BuilderOptions {
  text: string;
  family?: string;
  style?: string;
  size?: number;
  weight?: number;
  lineHeight?: number | { value: number; unit: "PIXELS" | "PERCENT" | "AUTO"; };
  letterSpacing?: number;
  align?: "LEFT" | "CENTER" | "RIGHT" | "JUSTIFIED";
  verticalAlign?: "TOP" | "CENTER" | "BOTTOM";
  autoResize?: "NONE" | "WIDTH_AND_HEIGHT" | "HEIGHT" | "TRUNCATE";
  width?: number;
}

function color(input: string | null | undefined): { r: number; g: number; b: number } | null {
  if (!input) return null;
  const s = input.trim().replace(/^#/, "");
  const value = s.length === 3 ? s.split("").map((c) => c + c).join("") : s.slice(0, 6);
  if (!/^[0-9a-f]{6}$/i.test(value)) return null;
  const n = parseInt(value, 16);
  return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
}

function paint(input: string | null | undefined): any[] {
  const c = color(input);
  return c ? [{ type: "SOLID", color: c }] : [];
}

function placeAt(node: AnyNode, x?: number, y?: number): void {
  if (x === undefined && y === undefined) return;
  const parentMode = node.parent?.layoutMode;
  if (parentMode === "HORIZONTAL" || parentMode === "VERTICAL") node.layoutPositioning = "ABSOLUTE";
  if (x !== undefined) node.x = x;
  if (y !== undefined) node.y = y;
}

function setCommon(node: AnyNode, opts: BuilderOptions, figmaApi?: AnyFigma): AnyNode {
  if (opts.name !== undefined) node.name = opts.name;
  else if (opts.role !== undefined) node.name = opts.role;

  // Explicit coordinates always win. An unpositioned root is packed into free
  // canvas space BELOW, after its final size is known: the old maxX+120
  // heuristic ignored the vertical axis, so a tall existing frame and a new
  // one could overlap while both looked "placed" (issue 9).
  if (opts.width !== undefined || opts.height !== undefined) {
    const w = opts.width ?? node.width ?? 1;
    const h = opts.height ?? node.height ?? 1;
    node.resize(Math.max(1, w), Math.max(1, h));
  }
  if (opts.fill !== undefined) node.fills = paint(opts.fill);
  if (opts.stroke !== undefined) node.strokes = paint(opts.stroke);
  if (opts.strokeWeight !== undefined) node.strokeWeight = opts.strokeWeight;
  if (opts.radius !== undefined && "cornerRadius" in node) node.cornerRadius = opts.radius;
  if (opts.opacity !== undefined) node.opacity = opts.opacity;
  if (opts.visible !== undefined) node.visible = opts.visible;
  if (opts.rotation !== undefined) node.rotation = opts.rotation;
  if (opts.clipsContent !== undefined && "clipsContent" in node) node.clipsContent = opts.clipsContent;
  if (opts.parent) opts.parent.appendChild(node);
  placeAt(node, opts.x, opts.y);
  if (figmaApi && !opts.parent && opts.x === undefined && opts.y === undefined) {
    const spot = findFreeSpot(figmaApi.currentPage, node);
    node.x = spot.x;
    node.y = spot.y;
  }
  return node;
}

/**
 * Free-space finder for an unpositioned root node (issue 9).
 *
 * Same packing discipline the semantic runtime uses (right of the content,
 * then a new row below, then walk right until clear), applied to what is
 * actually on the page. Pure geometry against page children; explicit x/y
 * always bypasses it.
 */
function findFreeSpot(page: AnyNode, node: AnyNode, gap = 120): { x: number; y: number; reason: string } {
  const w = Math.max(1, Number(node.width) || 100);
  const h = Math.max(1, Number(node.height) || 100);
  const intersects = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): boolean =>
    a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  const rects = ((page.children ?? []) as AnyNode[])
    .filter((c) => c.id !== node.id && c.visible !== false)
    .map((c) => ({ x: Number(c.x) || 0, y: Number(c.y) || 0, w: Number(c.width) || 0, h: Number(c.height) || 0 }))
    .filter((r) => r.w > 0 && r.h > 0);
  if (rects.length === 0) return { x: 0, y: 0, reason: "empty page" };

  const right = Math.max(...rects.map((r) => r.x + r.w));
  const bottom = Math.max(...rects.map((r) => r.y + r.h));
  const candidates = [
    { x: right + gap, y: 0 },
    { x: 0, y: bottom + gap },
  ];
  for (const c of candidates) {
    if (!rects.some((r) => intersects({ ...c, w, h }, r))) return { ...c, reason: "free canvas beside existing content" };
  }

  // Crowded: walk right on the new row until the rectangle is clear. Bounded
  // so a pathological page cannot loop forever.
  let x = 0;
  const y = bottom + gap;
  for (let guard = 0; guard < 1000; guard++) {
    const blockers = rects.filter((r) => intersects({ x, y, w, h }, r));
    if (blockers.length === 0) break;
    x = Math.max(...blockers.map((r) => r.x + r.w)) + gap;
  }
  return { x, y, reason: "walked right to clear existing frames" };
}

function padding(node: AnyNode, value: StackOptions["padding"]): void {
  if (value === undefined) return;
  const p = typeof value === "number" ? { top: value, right: value, bottom: value, left: value } : value;
  if (p.top !== undefined) node.paddingTop = p.top;
  if (p.right !== undefined) node.paddingRight = p.right;
  if (p.bottom !== undefined) node.paddingBottom = p.bottom;
  if (p.left !== undefined) node.paddingLeft = p.left;
}

type SizingIssue = (rule: string, message: string, nodeId?: string) => void;

/**
 * Applies one axis sizing mode with parent context, instead of blindly setting
 * `layoutSizingHorizontal`/`layoutSizingVertical`.
 *
 * Figma's API throws "only supported on auto-layout" when FILL/HUG lands on a
 * child of a plain frame — the most common way a hand-written screen script
 * dies halfway through with several frames already placed. This function:
 *
 *   1. validates the value itself (an unknown string would corrupt or throw),
 *   2. sets FIXED directly (always legal),
 *   3. sets FILL/HUG directly when the node is inside a real auto-layout parent
 *      (and is not absolutely positioned, which disables layout sizing),
 *   4. otherwise applies what the sizing mode *resolves to* instead:
 *      FILL adopts the parent's inner extent (its size), HUG keeps the node's
 *      own size — and records a note in `figdes.issues()` so the repair is
 *      visible evidence, never a silent swallow.
 */
function applySizing(
  node: AnyNode,
  axis: "horizontal" | "vertical",
  value: string | undefined,
  report: SizingIssue,
): void {
  if (!value) return;
  const prop = axis === "horizontal" ? "layoutSizingHorizontal" : "layoutSizingVertical";
  const extentFor = (parent: AnyNode): number => {
    const extent = axis === "horizontal" ? parent.width : parent.height;
    return extent === undefined ? NaN : extent;
  };

  if (value !== "FIXED" && value !== "HUG" && value !== "FILL") {
    report("sizing", `${prop}: unknown sizing value '${String(value)}'. Use FIXED, HUG or FILL; the assignment was skipped.`);
    return;
  }

  const parent = node.parent;
  const inAutoLayout = parent !== null && parent !== undefined
    && (parent.type === "PAGE" ? false : parent.layoutMode !== undefined && parent.layoutMode !== "NONE");

  if (value === "FIXED") {
    try { node[prop] = value; } catch { /* FIXED is always legal; ignore. */ }
    return;
  }

  if (inAutoLayout && node.layoutPositioning !== "ABSOLUTE") {
    // The parent context is real, so the direct assignment is legal. If some
    // other Figma edge still refuses it (locked node, deleted parent), fall
    // through to the repair path rather than letting the script die here.
    try {
      node[prop] = value;
      return;
    } catch {
      /* fall through to the outside-auto-layout repair below */
    }
  }

  if (value === "FILL") {
    if (parent !== null && parent !== undefined) {
      const w = extentFor(parent);
      if (Number.isFinite(w)) {
        const width = axis === "horizontal" ? Math.max(1, w) : node.width;
        const height = axis === "vertical" ? Math.max(1, w) : node.height;
        node.resize(width, height);
        report(
          "sizing",
          `${prop} = FILL on '${node.name}' but its parent '${parent.name ?? parent.type}' is not an auto-layout frame` +
          ` (Figma only allows FILL/HUG under auto-layout). Applied what filling resolves to instead: the node was` +
          ` resized to the parent's ${axis === "horizontal" ? "width" : "height"} (${Math.round(Math.max(1, w))}px).`,
          node.id,
        );
        return;
      }
    }
    report(
      "sizing",
      `${prop} = FILL on '${node.name}' but the node has no parent yet, so there is nothing to fill.` +
      " The node kept its current size; append it (or build through figdes helpers) before applying FILL.",
      node.id,
    );
    return;
  }

  // HUG outside auto-layout: "shrink to content" has no meaning outside a
  // size-container relationship, so the node keeps its own size and the note
  // explains why, instead of a throw killing the rest of the script.
  report(
    "sizing",
    `${prop} = HUG on '${node.name}' but ${parent ? `'${parent.name ?? parent.type}' is not an auto-layout frame` : "the node has no parent yet"}.` +
    " The node kept its own size.",
    node.id,
  );
}

function setAutoLayout(node: AnyNode, opts: StackOptions): void {
  const direction = opts.direction ?? "VERTICAL";
  node.layoutMode = direction;

  // Switching a frame into Auto Layout can change its bounds. Restore the
  // caller's fixed dimensions before marking the remaining axes as hug.
  if ((opts.width !== undefined && node.width !== opts.width) ||
      (opts.height !== undefined && node.height !== opts.height)) {
    node.resize(Math.max(1, opts.width ?? node.width), Math.max(1, opts.height ?? node.height));
  }

  // createAutoLayout starts in AUTO/HUG mode. Preserve that behavior when the
  // caller has not fixed an axis; forcing FIXED on an empty stack collapses it
  // to its initial 1x1 size and is a common source of "beautiful but empty" output.
  const primaryFixed = direction === "HORIZONTAL" ? opts.width !== undefined : opts.height !== undefined;
  const counterFixed = direction === "HORIZONTAL" ? opts.height !== undefined : opts.width !== undefined;
  node.primaryAxisSizingMode = primaryFixed ? "FIXED" : "AUTO";
  node.counterAxisSizingMode = counterFixed ? "FIXED" : "AUTO";

  if (opts.gap !== undefined) node.itemSpacing = opts.gap;
  if (opts.align !== undefined) node.primaryAxisAlignItems = opts.align;
  if (opts.crossAlign !== undefined) node.counterAxisAlignItems = opts.crossAlign;
  padding(node, opts.padding);
  // widthSizing/heightSizing are NOT applied here. Sizing is a parent-context
  // call, so every factory applies it after the node has been appended (see
  // applyOptsSizing in createFigdesBuilder) — and records a note when the
  // context does not support FILL/HUG instead of letting Figma throw.
}

/**
 * A default layer name for an unnamed container, from its layout direction.
 *
 * Figma's "Frame 12" says nothing about what the node is for, and a review then
 * has to treat every container as a default-named layer. A horizontal stack is
 * a Row and a vertical one is a Stack, which is true regardless of what it
 * holds. A plain frame with no direction keeps Figma's own default name.
 */
function defaultContainerName(direction: StackOptions["direction"]): string | undefined {
  if (direction === "HORIZONTAL") return "Row";
  if (direction === "VERTICAL") return "Stack";
  return undefined;
}

function fontStyleForWeight(weight: number | undefined, fallback: string): string {
  if (weight === undefined) return fallback;
  if (weight >= 800) return "Extra Bold";
  if (weight >= 700) return "Bold";
  if (weight >= 600) return "Semi Bold";
  if (weight >= 500) return "Medium";
  return "Regular";
}

function safeLineHeight(value: TextOptions["lineHeight"]): any {
  if (value === undefined) return undefined;
  return typeof value === "number" ? { unit: "PIXELS", value } : value;
}

/**
 * Fonts already requested in this plugin session, keyed "family::style".
 *
 * `loadFontAsync` resolves (near-)instantly for a font that is already loaded,
 * but is not free — and every text call in a screen script asks for the same
 * two or three styles over and over. The cache turns the Nth text call into a
 * plain property set. Module-level on purpose: one Figma session, one cache.
 *
 * The map holds the in-flight promise, not a settled flag, so concurrent text
 * calls share one load instead of racing several.
 */
const fontLoads = new Map<string, Promise<void>>();

function ensureFont(figmaApi: AnyFigma, family: string, style: string): Promise<void> {
  const key = family + "::" + style;
  let p = fontLoads.get(key);
  if (p === undefined) {
    p = (async () => {
      try {
        await figmaApi.loadFontAsync({ family, style });
      } catch (err) {
        // Drop the failed entry so a later (or corrected) call can retry.
        fontLoads.delete(key);
        throw err;
      }
    })();
    fontLoads.set(key, p);
  }
  return p;
}

function nodeSummary(node: AnyNode): Record<string, unknown> {
  return { id: node.id, type: node.type, name: node.name, x: node.x, y: node.y, width: node.width, height: node.height };
}

/**
 * Built-in 16x16 single-path filled icons (defect: scripts kept inventing
 * ad-hoc geometry for the same handful of glyphs). Geometry is hand-settled
 * with straight edges and cubic circles only, because Figma's `vectorPaths`
 * grammar accepts M/L/C/Q/Z only — no arcs, no lowercase shorthand, no
 * implicit parameter repetition. `windingRule` allows EVENODD for icons whose
 * shape carries a cut-out (e.g. the warning triangle's exclamation).
 */
const ICON_PATHS: Record<string, { d: string; winding?: "NONZERO" | "EVENODD"; label: string }> = {
  dot: { label: "filled circle", d: "M8 1C11.866 1 15 4.134 15 8C15 11.866 11.866 15 8 15C4.134 15 1 11.866 1 8C1 4.134 4.134 1 8 1Z" },
  check: { label: "tick", d: "M3.06 7.94L7.06 11.94L14.06 4.94L11.94 7.06L4.94 14.06L0.94 10.06Z" },
  close: {
    label: "cross",
    d: "M11.94 1.94L14.06 4.06L4.06 14.06L1.94 11.94ZM4.06 1.94L14.06 11.94L11.94 14.06L1.94 4.06Z",
  },
  plus: { label: "plus", d: "M3 6.5L13 6.5L13 9.5L3 9.5ZM6.5 3L9.5 3L9.5 13L6.5 13Z" },
  minus: { label: "minus", d: "M3 6.5L13 6.5L13 9.5L3 9.5Z" },
  arrowRight: { label: "arrow pointing right", d: "M2 6.5L9.5 6.5L9.5 3L14 8L9.5 13L9.5 9.5L2 9.5Z" },
  arrowLeft: { label: "arrow pointing left", d: "M14 6.5L6.5 6.5L6.5 3L2 8L6.5 13L6.5 9.5L14 9.5Z" },
  arrowUp: { label: "arrow pointing up", d: "M6.5 14L6.5 6.5L3 6.5L8 2L13 6.5L9.5 6.5L9.5 14Z" },
  arrowDown: { label: "arrow pointing down", d: "M6.5 2L9.5 2L9.5 9.5L13 9.5L8 14L3 9.5L6.5 9.5Z" },
  caretUp: { label: "triangle pointing up", d: "M4 10L12 10L8 5Z" },
  caretDown: { label: "triangle pointing down", d: "M4 6L12 6L8 11Z" },
  caretLeft: { label: "triangle pointing left", d: "M10 4L10 12L5 8Z" },
  caretRight: { label: "triangle pointing right", d: "M6 4L6 12L11 8Z" },
  warning: {
    label: "triangle with exclamation",
    winding: "EVENODD",
    d: "M8 2L14.5 13.5L1.5 13.5ZM7.4 6.5L8.6 6.5L9 11L7 11ZM7.2 11.8L8.8 11.8L8.8 13.2L7.2 13.2Z",
  },
};

/**
 * Font/colour defaults discovered from the current page itself (see
 * `fileDefaults()` inside `createFigdesBuilder`). Every field is null when
 * the page carries no usable evidence, in which case callers fall back to
 * the historical hardcoded defaults (Inter / #242521).
 */
interface FileDefaults {
  /** Most frequent non-serif/display family on the page (body copy). */
  bodyFamily: string | null;
  /** Most frequent serif/display family on the page, if any exists. */
  displayFamily: string | null;
  /**
   * Most frequent TEXT fill colour, adopted only when it covers strictly
   * more than 40% of sampled text fills.
   */
  textColor: string | null;
  /**
   * Most frequent non-white fill among sampled top-level frames, adopted
   * only when it covers at least 30% of all sampled (examined) top-level
   * frames AND is dark (relative luminance <= 0.35, so a white button
   * label stays legible).
   */
  darkFill: string | null;
}

/** Family names that read as serif/display type rather than body copy. */
const DISPLAY_FAMILY_RE = /serif|georgia|times|playfair|instrument|libre|merriweather|lora/i;
/** Upper bound on nodes visited by one file-defaults scan. */
const FILE_DEFAULTS_VISIT_CAP = 400;
const TEXT_COLOR_DOMINANCE = 0.4;
const DARK_FILL_DOMINANCE = 0.3;
const DARK_FILL_MAX_LUMINANCE = 0.35;

export interface ButtonOptions extends StackOptions {
  text: string;
  /**
   * Optional leading icon: a Phosphor registry name (see `icon()`), drawn
   * before the label in the label's colour. Unknown names throw via
   * `icon()` — a silently blank icon is worse than a loud one.
   */
  icon?: string;
  /** Text colour. */
  textColor?: string;
  /** Text size. */
  textSize?: number;
  /** Text weight (500 Medium default). */
  weight?: number;
  /** Optional font family (file body family default, Inter fallback). */
  family?: string;
  /** Optional named font style (derived from weight by default). */
  style?: string;
  lineHeight?: TextOptions["lineHeight"];
  letterSpacing?: number;
}

export interface TitledFrameOptions extends StackOptions {
  /** Header string rendered above the body. */
  title: string;
  /** Direction of the body stack (VERTICAL default). */
  bodyDirection?: "HORIZONTAL" | "VERTICAL";
  /** Gap inside the body stack. */
  bodyGap?: number;
  /** Padding inside the body stack. */
  bodyPadding?: StackOptions["padding"];
  /** Title font size. */
  titleSize?: number;
}

export interface IconOptions extends BuilderOptions {
  /** Edge length in px (16 default — the registry's native size). */
  size?: number;
}

export interface DotGridOptions extends BuilderOptions {
  columns?: number;
  rows?: number;
  /** Dot diameter in px. */
  dot?: number;
  /** Distance between dots in px. */
  gap?: number;
  /** Dot colour. */
  dotColor?: string;
}

/** Hard ceiling for dot grids: past it the frame is real work to open, render
 * and inspect, and a guide grid does not need it. The cap trims the grid and
 * reports the clamp in `figdes.issues()`. */
const MAX_DOTS = 2500;

export function createFigdesBuilder(figmaApi: AnyFigma, hooks?: BuilderHooks) {
  const figdesIssues: FigdesIssue[] = [];
  const report = (rule: string, message: string, nodeId?: string): void => {
    figdesIssues.push(nodeId ? { rule, message, nodeId } : { rule, message });
  };
  // Count every node the builder itself creates while a native transaction is
  // open. The documentchange observer in script.ts only catches raw figma.*
  // writes and is batched asynchronously; these hooks give the ledger exact,
  // synchronous counts for builder-driven builds, so a screen script that
  // creates 25 frames can never report mutations: 0 (defect: a plain
  // "mutations: 0" next to status success read as "did nothing", and made the
  // rollback gate trust an empty ledger).
  const note = (nodeId?: string): void => {
    if (!hooks?.noteMutation) return;
    try { hooks.noteMutation(nodeId); } catch { /* counting must never break a build */ }
  };

  /** Applies the caller's widthSizing/heightSizing after the node is fully in
   * the tree: Figma refuses FILL/HUG until the node has a real parent, and the
   * parent context decides whether FILL can be honoured or must be repaired. */
  const applyOptsSizing = (node: AnyNode, opts: BuilderOptions): void => {
    if (opts.widthSizing !== undefined) applySizing(node, "horizontal", opts.widthSizing, report);
    if (opts.heightSizing !== undefined) applySizing(node, "vertical", opts.heightSizing, report);
  };

  const create = (kind: string, opts: BuilderOptions = {}): AnyNode => {
    const node =
      kind === "frame" ? figmaApi.createFrame()
      : kind === "component" ? figmaApi.createComponent()
      : kind === "rect" ? figmaApi.createRectangle()
      : kind === "ellipse" ? figmaApi.createEllipse()
      : kind === "line" ? figmaApi.createLine()
      : kind === "vector" ? figmaApi.createVector()
      : (() => { throw new Error("Unknown FigDes primitive: " + kind); })();
    note(node.id);
    return setCommon(node, opts, figmaApi);
  };

  const frame = (opts: FrameOptions = {}): AnyNode => {
    const node = create("frame", opts);
    if (opts.layout !== "free") {
      setAutoLayout(node, { ...opts, gap: opts.gap ?? 8 });
    }
    if (opts.layout !== "free" && opts.name === undefined && opts.role === undefined) {
      const derived = defaultContainerName(opts.direction);
      if (derived) node.name = derived;
    }
    applyOptsSizing(node, opts);
    return node;
  };

  const stack = (opts: StackOptions = {}): AnyNode => {
    const node = typeof figmaApi.createAutoLayout === "function"
      ? figmaApi.createAutoLayout(opts.direction ?? "VERTICAL")
      : figmaApi.createFrame();
    note(node.id);
    // figmaApi is required here so unpositioned stacks participate in the
    // automatic rightward root placement, exactly like every other creation.
    setCommon(node, opts, figmaApi);
    setAutoLayout(node, opts);
    if (opts.name === undefined && opts.role === undefined) {
      node.name = defaultContainerName(opts.direction ?? "VERTICAL") ?? node.name;
    }
    applyOptsSizing(node, opts);
    return node;
  };

  /**
   * Lazily-discovered file defaults, cached as one promise per builder
   * instance (one script run). A file built on Manrope / Instrument Serif /
   * #171512 should not receive Inter text on a #242521 button just because
   * those were the helpers' hardcoded defaults, so the first caller that
   * actually needs a default scans the current page once:
   *
   *   - a bounded depth-first walk visits at most
   *     `FILE_DEFAULTS_VISIT_CAP` (400) nodes and counts TEXT families plus
   *     each text node's first visible SOLID fill;
   *   - the body family is the most frequent family that does NOT look
   *     serif/display (falling back to the most frequent family overall
   *     when the page is all serif), and the display family is the most
   *     frequent serif/display one — ties keep the first seen;
   *   - the text colour is adopted only when the top fill covers strictly
   *     >40% of sampled text fills;
   *   - the dark fill is the most frequent non-white first SOLID fill of
   *     top-level FRAMEs (first 400 children), adopted only when it covers
   *     >=30% of all sampled top-level frames (fill-less frames included
   *     in the denominator) and is dark (luminance <= 0.35).
   *
   * Explicit opts always win at the call sites; discovery only fills gaps.
   * Everything is feature-detected and try/caught per node and overall: a
   * page without readable children, mixed fonts (`figma.mixed`, a symbol
   * with no family), or a throwing getter yields all-null defaults and the
   * callers' historical hardcoded fallbacks — discovery can never fail a
   * build. Because the scan runs before the calling helper creates its
   * node, a build never samples its own fresh frames or text.
   */
  let fileDefaultsPromise: Promise<FileDefaults> | null = null;
  const fileDefaults = (): Promise<FileDefaults> => {
    if (fileDefaultsPromise) return fileDefaultsPromise;
    fileDefaultsPromise = (async (): Promise<FileDefaults> => {
      const none: FileDefaults = { bodyFamily: null, displayFamily: null, textColor: null, darkFill: null };
      try {
        const page: AnyNode = figmaApi?.currentPage;
        if (!page) return none;

        const toHex = (c: any): string | null => {
          if (!c || typeof c !== "object") return null;
          const channels = [c.r, c.g, c.b];
          if (!channels.every((v) => typeof v === "number" && Number.isFinite(v))) return null;
          const byte = (v: number): string =>
            Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, "0").toUpperCase();
          return `#${channels.map(byte).join("")}`;
        };
        const firstSolidHex = (node: AnyNode): string | null => {
          const fills = node?.fills;
          if (!Array.isArray(fills)) return null;
          for (const p of fills as any[]) {
            try {
              if (!p || p.visible === false || p.opacity === 0) continue;
              if (typeof p === "string") {
                const c = color(p);
                if (c) return toHex(c);
                continue;
              }
              if (typeof p !== "object") continue;
              if (p.type !== undefined && p.type !== "SOLID") continue;
              if (typeof p.color === "string") {
                const c = color(p.color);
                if (c) return toHex(c);
                continue;
              }
              const hex = toHex(p.color);
              if (hex) return hex;
            } catch {
              /* one unreadable paint must not abort discovery */
            }
          }
          return null;
        };
        const topCount = (counts: Map<string, number>): { key: string; count: number } | null => {
          let best: { key: string; count: number } | null = null;
          for (const [key, count] of counts) {
            if (!best || count > best.count) best = { key, count };
          }
          return best;
        };

        const familyCounts = new Map<string, number>();
        const textColorCounts = new Map<string, number>();
        let textColorSamples = 0;
        let visited = 0;
        const stack: AnyNode[] = [];
        const pushChildren = (node: AnyNode): void => {
          try {
            const kids = node?.children;
            if (!Array.isArray(kids)) return;
            for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
          } catch {
            /* unreadable subtree: skip it */
          }
        };
        pushChildren(page);
        while (stack.length > 0 && visited < FILE_DEFAULTS_VISIT_CAP) {
          const node = stack.pop();
          if (!node) break;
          visited += 1;
          try {
            if (node.removed !== true && node.type === "TEXT") {
              const fn = node.fontName;
              if (fn && typeof fn === "object" && typeof fn.family === "string" && fn.family.trim()) {
                const family = fn.family.trim();
                familyCounts.set(family, (familyCounts.get(family) ?? 0) + 1);
              }
              const hex = firstSolidHex(node);
              if (hex) {
                textColorSamples += 1;
                textColorCounts.set(hex, (textColorCounts.get(hex) ?? 0) + 1);
              }
            }
          } catch {
            /* one unreadable node must not abort discovery */
          }
          pushChildren(node);
        }

        const bodyCounts = new Map<string, number>();
        const displayCounts = new Map<string, number>();
        for (const [family, count] of familyCounts) {
          (DISPLAY_FAMILY_RE.test(family) ? displayCounts : bodyCounts).set(family, count);
        }
        const bodyTop = topCount(bodyCounts) ?? topCount(familyCounts);
        const displayTop = topCount(displayCounts);
        const textTop = topCount(textColorCounts);
        const textColor =
          textTop && textColorSamples > 0 && textTop.count / textColorSamples > TEXT_COLOR_DOMINANCE
            ? textTop.key
            : null;

        const frameCounts = new Map<string, number>();
        let frameSamples = 0;
        try {
          const topChildren = Array.isArray(page.children) ? page.children.slice(0, FILE_DEFAULTS_VISIT_CAP) : [];
          for (const child of topChildren as AnyNode[]) {
            try {
              if (!child || child.type !== "FRAME" || child.removed === true) continue;
              // Denominator is every sampled frame, fill-less ones included:
              // the colour must cover >=30% of the sampled frames, not
              // merely of the frames that happen to carry a fill.
              frameSamples += 1;
              const hex = firstSolidHex(child);
              if (!hex) continue;
              if (hex !== "#FFFFFF") frameCounts.set(hex, (frameCounts.get(hex) ?? 0) + 1);
            } catch {
              /* one unreadable frame must not abort discovery */
            }
          }
        } catch {
          /* unreadable page children: no frame evidence */
        }
        const frameTop = topCount(frameCounts);
        let darkFill: string | null = null;
        if (frameTop && frameSamples > 0 && frameTop.count / frameSamples >= DARK_FILL_DOMINANCE) {
          const c = color(frameTop.key);
          if (c && 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b <= DARK_FILL_MAX_LUMINANCE) {
            darkFill = frameTop.key;
          }
        }

        return {
          bodyFamily: bodyTop?.key ?? null,
          displayFamily: displayTop?.key ?? null,
          textColor,
          darkFill,
        };
      } catch {
        return none;
      }
    })();
    return fileDefaultsPromise;
  };

  /**
   * One local text style per font signature, created on first use.
   *
   * A file with 490 text nodes and zero styles cannot be restyled globally,
   * which is the drift issue 11 measured. Styles are created only when the
   * host exposes the API (feature-detected, so the test harness and older
   * hosts are unaffected), reused by name afterwards, and cached per file
   * because `getLocalTextStylesAsync` is a document scan.
   */
  const textStyleCache = new Map<string, AnyNode | null>();
  const ensureTextStyle = async (family: string, style: string, size: number, lineHeight: TextOptions["lineHeight"]): Promise<AnyNode | null> => {
    if (typeof figmaApi.getLocalTextStylesAsync !== "function" || typeof figmaApi.createTextStyle !== "function") return null;
    const key = `${family}|${style}|${size}|${JSON.stringify(lineHeight ?? null)}`;
    if (textStyleCache.has(key)) return textStyleCache.get(key) ?? null;
    const name = `FigDes/${family}/${style}/${size}`;
    try {
      const existing = (await figmaApi.getLocalTextStylesAsync()) as AnyNode[];
      let found = existing.find((s) => s.name === name);
      if (!found) {
        found = figmaApi.createTextStyle();
        found.name = name;
        found.fontName = { family, style };
        found.fontSize = size;
        if (lineHeight !== undefined) found.lineHeight = safeLineHeight(lineHeight);
      }
      textStyleCache.set(key, found);
      return found;
    } catch {
      // Binding a style is an improvement, never a build failure.
      textStyleCache.set(key, null);
      return null;
    }
  };

  const text = async (opts: TextOptions): Promise<AnyNode> => {
    // Family resolution: an explicit family always wins. Otherwise the
    // file's body family, with the serif/display family reserved for
    // hero/title-sized text (size >= 28) so body copy never inherits the
    // heading face. No evidence on the page keeps the historical "Inter".
    // `ensureTextStyle` below is untouched: style names use this resolved
    // family exactly as they used the hardcoded one.
    let family: string;
    let discoveredFamily = false;
    let fallbackFamilies: string[] = [];
    if (opts.family !== undefined) {
      family = opts.family;
    } else {
      discoveredFamily = true;
      const defaults = await fileDefaults();
      const display = (opts.size ?? 16) >= 28 ? defaults.displayFamily : null;
      family = display ?? defaults.bodyFamily ?? "Inter";
      // If the discovered face cannot load the derived style (below), the
      // body face and then the historical Inter default are the fallbacks.
      fallbackFamilies = [display ? defaults.bodyFamily : null, "Inter"].filter(
        (f): f is string => typeof f === "string" && f.length > 0 && f !== family,
      );
    }
    let style = opts.style ?? fontStyleForWeight(opts.weight, "Regular");
    if (!discoveredFamily) {
      await ensureFont(figmaApi, family, style);
    } else {
      // A discovered family must never fail a build that Inter would have
      // survived. Derived style names are Inter-shaped ("Semi Bold",
      // "Extra Bold"): Manrope ships "SemiBold"/"ExtraBold", and serif
      // display faces such as Instrument Serif ship Regular only. So for
      // discovered families only, try the derived style, its spaceless
      // variant, then Regular, and fall through to the fallback faces —
      // an explicit family keeps the original throw-on-missing behaviour.
      const candidates = [...new Set([style, style.replace(/\s+/g, ""), "Regular"])];
      let loaded = false;
      let lastError: unknown = null;
      for (const fam of [...new Set([family, ...fallbackFamilies])]) {
        for (const cand of candidates) {
          try {
            await ensureFont(figmaApi, fam, cand);
            family = fam;
            style = cand;
            loaded = true;
            break;
          } catch (err) {
            lastError = err;
          }
        }
        if (loaded) break;
      }
      if (!loaded) {
        throw lastError instanceof Error ? lastError : new Error(`FigDes text: could not load font ${family} (${style}).`);
      }
    }
    const node = figmaApi.createText();
    note(node.id);
    node.fontName = { family, style };
    node.fontSize = opts.size ?? 16;
    if (opts.lineHeight !== undefined) node.lineHeight = safeLineHeight(opts.lineHeight);
    if (opts.letterSpacing !== undefined) node.letterSpacing = { unit: "PIXELS", value: opts.letterSpacing };
    if (opts.align !== undefined) node.textAlignHorizontal = opts.align;
    if (opts.verticalAlign !== undefined) node.textAlignVertical = opts.verticalAlign;
    if (opts.autoResize !== undefined) node.textAutoResize = opts.autoResize;
    if (opts.width !== undefined) node.resize(opts.width, Math.max(1, node.height));
    node.characters = opts.text;
    // A text layer's own words are its role: "Sign out", not "Text 14".
    if (opts.name === undefined && opts.role === undefined) node.name = opts.text.trim().slice(0, 48) || "Text";
    const textStyle = await ensureTextStyle(family, style, node.fontSize as number, opts.lineHeight);
    if (textStyle) {
      try {
        if (typeof node.setTextStyleIdAsync === "function") await node.setTextStyleIdAsync(textStyle.id);
        else node.textStyleId = textStyle.id;
      } catch {
        /* keep the raw font settings */
      }
    }
    setCommon(node, { ...opts, width: undefined, height: undefined }, figmaApi);
    applyOptsSizing(node, opts);
    return node;
  };

  const rect = (opts: BuilderOptions = {}) => { const node = create("rect", opts); applyOptsSizing(node, opts); return node; };
  const ellipse = (opts: BuilderOptions = {}) => { const node = create("ellipse", opts); applyOptsSizing(node, opts); return node; };
  const line = (opts: BuilderOptions = {}) => { const node = create("line", opts); applyOptsSizing(node, opts); return node; };

  const vector = (pathData: string, opts: BuilderOptions = {}) => {
    const node = create("vector", opts);
    let data: string;
    try {
      // Normalise before assigning: Figma's vectorPaths grammar accepts only
      // absolute M/L/C/Q/Z, while scripts legitimately arrive with relative
      // commands, H/V/S/T shorthand, implicit repeats or arcs. Flattening here
      // turns those into Figma-legal cubics instead of Figma's bare
      // "Invalid command" failure after the node was already created.
      data = toFigmaPathData(pathData);
    } catch (err) {
      // The path never reached Figma. The (empty) vector node is valid, the
      // rest of the script keeps its frames, and the shortfall is visible
      // evidence in figdes.issues() rather than a half-crashed build.
      const detail = err instanceof Error ? err.message : String(err);
      report("vector", `Vector '${opts.name ?? node.name}': path data could not be normalised (${detail}). The node was created without geometry.`);
      return node;
    }
    try {
      node.vectorPaths = [{ windingRule: "NONZERO", data }];
    } catch (err) {
      // Figma can still refuse well-formed state (e.g. coordinates outside its
      // accepted range). Same contract: keep the build, name the refusal.
      const detail = err instanceof Error ? err.message : String(err);
      report("vector", `Vector '${opts.name ?? node.name}': Figma refused the path data (${detail}). The node was created without geometry.`);
      return node;
    }
    // Applied after the paths land: assigning vectorPaths rescales the node to
    // the path's bounds, which would silently undo any earlier sizing.
    applyOptsSizing(node, opts);
    return node;
  };

  const append = (
    parent: AnyNode,
    child: AnyNode,
    sizing?: { horizontal?: "FIXED" | "HUG" | "FILL"; vertical?: "FIXED" | "HUG" | "FILL" },
  ) => {
    parent.appendChild(child);
    if (sizing?.horizontal) applySizing(child, "horizontal", sizing.horizontal, report);
    if (sizing?.vertical) applySizing(child, "vertical", sizing.vertical, report);
    return child;
  };

  const place = (node: AnyNode, x: number, y: number) => { placeAt(node, x, y); return node; };
  const fill = (node: AnyNode, value: string | null) => { node.fills = paint(value); return node; };
  const stroke = (node: AnyNode, value: string | null, weight = 1) => { node.strokes = paint(value); node.strokeWeight = weight; return node; };
  const radius = (node: AnyNode, value: number) => { if ("cornerRadius" in node) node.cornerRadius = value; return node; };
  const component = (opts: FrameOptions = {}) => {
    const node = create("component", opts);
    if (opts.layout !== "free") setAutoLayout(node, { ...opts, gap: opts.gap ?? 8 });
    applyOptsSizing(node, opts);
    return node;
  };

  const instance = async (componentId: string, opts: BuilderOptions = {}) => {
    const componentNode = await figmaApi.getNodeByIdAsync(componentId);
    if (!componentNode || componentNode.type !== "COMPONENT") {
      throw new Error("FigDes instance: " + componentId + " is not a local COMPONENT. Resolve the component first.");
    }
    const node = componentNode.createInstance();
    note(node.id);
    return setCommon(node, opts, figmaApi);
  };

  const connect = (
    from: AnyNode,
    to: AnyNode,
    opts: { stroke?: string; weight?: number; dash?: number[]; parent?: AnyNode } = {},
  ) => {
    const a = from.absoluteBoundingBox;
    const b = to.absoluteBoundingBox;
    if (!a || !b) throw new Error("FigDes connect requires nodes with absolute bounds.");
    const x1 = a.x + a.width / 2;
    const y1 = a.y + a.height / 2;
    const x2 = b.x + b.width / 2;
    const y2 = b.y + b.height / 2;
    const parent = opts.parent ?? figmaApi.currentPage;
    const lineNode = figmaApi.createLine();
    note(lineNode.id);
    // Append FIRST, then position in parent-local coordinates. Setting x/y
    // before append leaves absolute values reinterpreted as parent-local,
    // which parks every connector far outside its field (live defect: four
    // invisible edges + false overflow findings on a correct-looking screen).
    parent.appendChild(lineNode);
    const origin = parent.absoluteBoundingBox ?? { x: 0, y: 0 };
    placeAt(lineNode, x1 - (origin.x ?? 0), y1 - (origin.y ?? 0));
    lineNode.resize(Math.max(1, Math.hypot(x2 - x1, y2 - y1)), 0);
    lineNode.rotation = Math.atan2(y2 - y1, x2 - x1) * 180 / Math.PI;
    lineNode.strokes = paint(opts.stroke ?? "#9B9B95");
    lineNode.strokeWeight = opts.weight ?? 1;
    if (opts.dash) lineNode.dashPattern = opts.dash;
    return lineNode;
  };

  const inspect = (node: AnyNode) => nodeSummary(node);

  const set = (node: AnyNode, values: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) continue;
      if (key === "fill") node.fills = paint(value as string | null);
      else if (key === "stroke") node.strokes = paint(value as string | null);
      else if (key === "radius" && "cornerRadius" in node) node.cornerRadius = value;
      // Sizing modes are parent-context calls, not raw assignments: routing
      // them through applySizing repairs (and notes) the common throw that
      // Figma raises when FILL/HUG lands outside an auto-layout parent.
      else if (key === "layoutSizingHorizontal") applySizing(node, "horizontal", String(value), report);
      else if (key === "layoutSizingVertical") applySizing(node, "vertical", String(value), report);
      else (node as any)[key] = value;
    }
    return node;
  };

  /** Small muted supporting copy: size 13, weight 500, calm grey — all
   * overridable. A convenience preset, not a theme. Its family follows the
   * file body family through `text()`; its fill deliberately stays the
   * muted grey rather than adopting the dominant text colour, which is
   * primary ink and would undo the "supporting copy" role. */
  const label = (opts: Partial<TextOptions> & { text: string }) =>
    text({ size: 13, weight: 500, fill: "#6F716A", ...opts });

  /** Composed button: auto-layout pill with centred text. Dark surface and
   * white label by default, matching the repo's primary component language.
   * The surface is the file's dominant dark top-level frame fill when
   * discovery found one clearly dominant (`fileDefaults()`), else #242521;
   * the label and icon use a readable foreground on a solid fill. */
  const button = async (opts: ButtonOptions) => {
    // Discover before creating the stack so the scan never samples this
    // button itself. Only fetched when a default actually needs it (fill or
    // the label's family); explicit opts still win at both sites below.
    const defaults = opts.fill === undefined || opts.family === undefined ? await fileDefaults() : null;
    const fill = opts.fill ?? defaults?.darkFill ?? "#242521";
    const labelColor = opts.textColor ?? (typeof fill === "string" ? readableTextOnSolid(fill, "#FFFFFF") : "#FFFFFF");
    const node = stack({
      ...opts,
      name: opts.name ?? "Button",
      direction: opts.direction ?? "HORIZONTAL",
      gap: opts.gap ?? 8,
      padding: opts.padding ?? { top: 10, right: 18, bottom: 10, left: 18 },
      align: opts.align ?? "CENTER",
      crossAlign: opts.crossAlign ?? "CENTER",
      radius: opts.radius ?? 8,
      fill,
    });
    // Leading icon, appended BEFORE the label so the stack's flow reads
    // icon-then-label. 18px sits between the registry's native 16 and a
    // 20px button slot; the fill is the label colour so the pair reads as
    // one piece of ink. Unknown names keep `icon()`'s loud throw.
    if (opts.icon !== undefined) {
      icon(opts.icon, { parent: node, size: 18, fill: labelColor });
    }
    const textNode = await text({
      text: opts.text,
      parent: node,
      size: opts.textSize ?? 14,
      weight: opts.weight ?? 500,
      family: opts.family,
      style: opts.style,
      lineHeight: opts.lineHeight,
      letterSpacing: opts.letterSpacing,
      fill: labelColor,
    });
    textNode.name = "Label";
    return node;
  };

  /** Card with a header: outer auto-layout, title text, body stack for the
   * caller's content. Returns the parts; append into `body`. */
  const titledFrame = async (opts: TitledFrameOptions) => {
    // Discovered before the frame is created, for the same reason as in
    // `button()`: the scan must describe the file as it was, not this build.
    const defaults = await fileDefaults();
    const frame = stack({
      ...opts,
      name: opts.name ?? opts.title,
      direction: opts.direction ?? "VERTICAL",
      gap: opts.gap ?? 12,
      padding: opts.padding ?? 0,
      radius: opts.radius ?? 12,
      fill: opts.fill ?? "#FFFFFF",
      stroke: opts.stroke ?? "#D9D8D0",
      strokeWeight: opts.strokeWeight ?? 1,
    });
    const title = await text({
      text: opts.title,
      parent: frame,
      size: opts.titleSize ?? 14,
      weight: 600,
      // Title role qualifies for the display face at any size (the >=28
      // rule in `text()` governs untitled text); title ink is the file's
      // dominant text colour when clearly dominant, else #242521.
      family: defaults.displayFamily ?? defaults.bodyFamily ?? undefined,
      fill: defaults.textColor ?? "#242521",
    });
    title.name = "Title";
    const body = stack({
      name: "Body",
      parent: frame,
      direction: opts.bodyDirection ?? "VERTICAL",
      gap: opts.bodyGap ?? 8,
      padding: opts.bodyPadding,
      fill: null,
    });
    return { frame, title, body };
  };

  /** Built-in registered icon as a filled vector (Phosphor regular set, 16px by
   * default; legacy 16x16 glyphs where Phosphor has no equivalent). Unknown
   * names throw with the full list, because a silently blank icon is worse
   * than a loud one. */
  const icon = (name: string, opts: IconOptions = {}) => {
    const phosphor = PHOSPHOR_ICONS[name];
    const legacy = ICON_PATHS[name];
    if (!phosphor && !legacy) {
      const known = [...new Set([...Object.keys(PHOSPHOR_ICONS), ...Object.keys(ICON_PATHS)])].sort();
      throw new Error("Unknown FigDes icon '" + name + "'. Known icons: " + known.join(", ") + ".");
    }
    const node = create("vector", { ...opts, fill: opts.fill ?? "#242521" });
    const size = Math.max(1, opts.size ?? 16);
    const width = Math.max(1, opts.width ?? size);
    const height = Math.max(1, opts.height ?? size);
    // Phosphor paths are SVG path data (relative commands, arcs, commas);
    // normalise to Figma's absolute cubic grammar before assigning.
    const data = phosphor ? toFigmaPathData(phosphor) : legacy!.d;
    node.vectorPaths = [{ windingRule: phosphor ? "NONZERO" : (legacy!.winding ?? "NONZERO"), data }];
    // Resizing after assignment scales the path to the requested box; the
    // registry geometry (256 for Phosphor, 16 for legacy) renders proportionally.
    node.resize(width, height);
    node.name = name;
    return node;
  };

  /** Dot grid backed by real ellipse children (so exports, hit-testing and
   * review geometry all see it), capped at MAX_DOTS. */
  const dotGrid = (opts: DotGridOptions = {}) => {
    const askedColumns = Math.max(1, Math.floor(opts.columns ?? 12));
    const askedRows = Math.max(1, Math.floor(opts.rows ?? 8));
    let columns = askedColumns;
    let rows = askedRows;
    if (columns * rows > MAX_DOTS) {
      columns = Math.min(columns, MAX_DOTS);
      rows = Math.max(1, Math.min(rows, Math.floor(MAX_DOTS / columns)));
      report(
        "dot-grid",
        `Dot grid requested ${askedColumns}x${askedRows} (${askedColumns * askedRows} dots) but the builder caps a grid at ${MAX_DOTS} dots. Built ${columns}x${rows} (${columns * rows} dots) instead.`,
      );
    }
    const dot = Math.max(1, opts.dot ?? 3);
    const gap = Math.max(0, opts.gap ?? 12);
    const grid = create("frame", {
      name: opts.name ?? "Dot grid",
      parent: opts.parent,
      x: opts.x,
      y: opts.y,
      width: columns * dot + (columns - 1) * gap,
      height: rows * dot + (rows - 1) * gap,
      fill: opts.fill ?? null,
      clipsContent: false,
    });
    const dotFill = opts.dotColor ?? "#B7B7B1";
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < columns; col++) {
        create("ellipse", {
          name: "Dot",
          parent: grid,
          x: col * (dot + gap),
          y: row * (dot + gap),
          width: dot,
          height: dot,
          fill: dotFill,
        });
      }
    }
    return grid;
  };

  /** Warm the styles screen scripts almost always use, in the background. */
  const preloadFonts = (): Promise<void> =>
    Promise.allSettled([
      ensureFont(figmaApi, "Inter", "Regular"),
      ensureFont(figmaApi, "Inter", "Medium"),
      ensureFont(figmaApi, "Inter", "Semi Bold"),
      ensureFont(figmaApi, "Inter", "Bold"),
      ensureFont(figmaApi, "JetBrains Mono", "Regular"),
    ]).then(() => undefined);

  return {
    frame,
    stack,
    text,
    rect,
    ellipse,
    line,
    vector,
    component,
    instance,
    label,
    button,
    titledFrame,
    icon,
    dotGrid,
    animate(node: SceneNode, options: Parameters<typeof animateNode>[1]) {
      if (hooks?.readonlyMode) throw new Error("Set readonly to false to write Figma Motion keyframes.");
      return animateNode(node, options, note);
    },
    animateSequence(nodes: readonly SceneNode[], options: Parameters<typeof animateSequence>[1]) {
      if (hooks?.readonlyMode) throw new Error("Set readonly to false to write Figma Motion keyframes.");
      return animateSequence(nodes, options, note);
    },
    animateTimeline(options: Parameters<typeof animateTimeline>[0]) {
      if (hooks?.readonlyMode) throw new Error("Set readonly to false to write Figma Motion keyframes.");
      return animateTimeline(options, note);
    },
    append,
    place,
    fill,
    stroke,
    radius,
    connect,
    inspect,
    set,
    color,
    paint,
    fontStyleForWeight,
    preloadFonts,
    /** Notes collected during this build: sizing repairs, vector refusals,
     * dot-grid caps. Never empty-object nonsense — an empty array means the
     * build genuinely had nothing to report. */
    issues: () => figdesIssues.slice(),
    summary: nodeSummary,
  };
}
