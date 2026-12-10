/**
 * Read-only serialization of Figma nodes.
 *
 * SPEC §34: never ship a whole document to the model. Everything here is
 * depth-limited and node-budgeted, and truncation is reported honestly rather
 * than silently dropped.
 */
import type { InspectedNode } from "../../shared/protocol";
import { allPages } from "./cache";

export interface InspectOptions {
  depth: number;
  includeText: boolean;
  budget: number;
  /**
   * Character ceiling for one walk (issue 6). The node budget alone let a
   * single frame expand into every child, vector path data included, so a
   * "budget: 150" inspect could still return hundreds of KB. Optional so
   * existing callers keep their behaviour; the file tools pass it.
   */
  maxChars?: number;
  /** Include raw vector path data (default false: structure counts suffice). */
  includeVectorData?: boolean;
  /**
   * Resume cursor from a previous truncated walk: the path of child indices
   * where that walk stopped. The next call continues there instead of
   * re-sending the already-seen prefix.
   */
  cursor?: number[];
}

export const DEFAULT_INSPECT: InspectOptions = {
  depth: 4,
  includeText: true,
  budget: 400,
  maxChars: 120_000,
  includeVectorData: false,
};

/** Shared walk state: the character ledger and the resume cursor. */
interface WalkState {
  chars: number;
  maxChars: number;
  includeVectorData: boolean;
  /** Path to resume from, consumed by the first level that matches it. */
  cursor: number[] | null;
  /** First child not walked, as a path, when a walk was cut short. */
  nextCursor: number[] | null;
}

interface WalkResult {
  node: InspectedNode;
  truncated: boolean;
  remaining: number;
}

/**
 * Approximate serialized size of one node, without its children.
 *
 * Deliberately cheap: exact JSON.stringify per node would double the walk.
 * Fixed overhead covers keys and numbers; text and vector data dominate real
 * payloads, which is exactly what the character cap needs to see.
 */
function nodeChars(out: InspectedNode): number {
  let n = 64 + out.name.length * 2;
  if (out.characters) n += out.characters.length * 2;
  if (out.vector?.data) n += out.vector.data.reduce((a, d) => a + d.length, 0);
  return n;
}

function serialize(node: SceneNode, depth: number, opts: InspectOptions, budget: number, state: WalkState, path: number[]): WalkResult {
  const out: InspectedNode = {
    id: node.id,
    type: node.type,
    name: node.name,
  };

  if ("visible" in node) out.visible = node.visible;
  if ("opacity" in node && typeof node.opacity === "number") out.opacity = node.opacity;

  out.x = Math.round(node.x * 100) / 100;
  out.y = Math.round(node.y * 100) / 100;
  const size = absoluteSize(node);
  out.width = Math.round(size.w * 100) / 100;
  out.height = Math.round(size.h * 100) / 100;

  if ("layoutMode" in node && node.layoutMode && node.layoutMode !== "NONE") {
    out.layoutMode = `${node.layoutMode} gap=${Math.round((node as FrameNode).itemSpacing)}`;
  }

  if (opts.includeText && node.type === "TEXT") {
    const t = node as TextNode;
    const chars = t.characters.length > 300 ? `${t.characters.slice(0, 300)}…` : t.characters;
    out.characters = chars;
    out.fontSize = typeof t.fontSize === "number" ? t.fontSize : undefined;
    out.fontName = typeof t.fontName === "object" ? `${t.fontName.family} ${t.fontName.style}` : "mixed";
  }

  if (node.type === "VECTOR" || node.type === "BOOLEAN_OPERATION" || node.type === "STAR" || node.type === "POLYGON") {
    const v = node as VectorNode;
    try {
      const paths = v.vectorPaths ?? [];
      let curves = 0;
      for (const p of paths) {
        const d = p.data;
        for (let i = 0; i < d.length; i++) {
          const ch = d[i];
          if (ch === "C" || ch === "Q") curves += 1;
        }
      }
      (out as InspectedNode & { vector?: unknown }).vector = {
        subpathCount: paths.length,
        curveCount: curves,
        winding: paths.map((p) => p.windingRule),
        // Raw path data is revision evidence, not layout information, and it
        // is what made an inspect of one frame explode (issue 6). It is opt-in
        // now; the structure counts above stay so the node is still described.
        ...(state.includeVectorData
          ? { data: paths.map((p) => (p.data.length > 1000 ? `${p.data.slice(0, 1000)}…` : p.data)) }
          : {}),
      };
    } catch {
      /* vectorPaths can throw on unusual nodes; inspect must not fail for it */
    }
    if ("strokes" in node && Array.isArray((node as VectorNode).strokes)) {
      try {
        const strokes = (node as VectorNode).strokes;
        const weight = (node as VectorNode).strokeWeight;
        (out as InspectedNode & { vector?: Record<string, unknown> }).vector = {
          ...(((out as InspectedNode & { vector?: Record<string, unknown> }).vector ?? {}) as Record<string, unknown>),
          ...(typeof weight === "number" ? { strokeWeight: weight } : {}),
          strokeCount: strokes.length,
        };
      } catch {
        /* best-effort */
      }
    }
  }

  // Charge this node against the character ledger before walking children:
  // the cap must stop a deep subtree, and a parent's own text is part of the
  // cost even when every child is dropped.
  state.chars += nodeChars(out);

  let left = budget - 1;

  if ("children" in node && node.children.length > 0) {
    out.childCount = node.children.length;

    if (depth <= 0) {
      // Summary-only level (e.g. inspect_file's default depth 0 for
      // top-level frames): the child count above is the summary, and
      // omittedChildren says how many children were not expanded.
      out.omittedChildren = node.children.length;
      out.truncated = true;
      return { node: out, truncated: true, remaining: left };
    }

    const children: InspectedNode[] = [];
    let truncated = false;

    // Resume support: at each level that matches the cursor's prefix, start
    // from the recorded child index. Levels off the cursor path start at 0.
    const cursor = state.cursor;
    const onCursorPath = cursor !== null && cursor.length > path.length && path.every((v, i) => cursor[i] === v);
    const startIndex = onCursorPath ? Math.max(0, Math.min(node.children.length, cursor![path.length] ?? 0)) : 0;

    for (let i = startIndex; i < node.children.length; i++) {
      if (left <= 0 || state.chars >= state.maxChars) {
        truncated = true;
        if (state.nextCursor === null) state.nextCursor = [...path, i];
        break;
      }
      const child = node.children[i]!;
      const r = serialize(child, depth - 1, opts, left, state, [...path, i]);
      children.push(r.node);
      left = r.remaining;
      if (r.truncated) truncated = true;
      // A deep cut already set the resume point; later siblings would sit
      // before it in document order, so emitting them and then resuming at
      // the cursor would duplicate them on the next call.
      if (state.nextCursor !== null) {
        truncated = true;
        break;
      }
      // Hard stop so a pathological document cannot stall the main thread.
      if (left <= 0 || state.chars >= state.maxChars) {
        truncated = true;
        if (state.nextCursor === null) state.nextCursor = [...path, i + 1];
        break;
      }
    }

    if (truncated) {
      out.childCount = node.children.length;
      out.omittedChildren = Math.max(0, node.children.length - children.length);
      out.truncated = true;
    }

    out.children = children;
    return { node: out, truncated, remaining: left };
  }

  return { node: out, truncated: false, remaining: left };
}

/** Width/height without triggering an exception on unusual node types. */
function absoluteSize(node: SceneNode): { w: number; h: number } {
  try {
    // Text geometry: the layout box is the live truth. absoluteRenderBounds is
    // ink bounds (the glyphs only, no line height) and can lag font loading —
    // exactly how a 69x16 label was reported as 66.96x9 (issue 5). Overlap and
    // overflow checks must not be built on ink bounds.
    if (node.type === "TEXT") return { w: node.width, h: node.height };
    if ("absoluteRenderBounds" in node && node.absoluteRenderBounds) {
      const b = node.absoluteRenderBounds;
      if (b.width > 0 || b.height > 0) return { w: b.width, h: b.height };
    }
    return { w: node.width, h: node.height };
  } catch {
    return { w: 0, h: 0 };
  }
}

function walkState(opts: InspectOptions): WalkState {
  return {
    chars: 0,
    maxChars: typeof opts.maxChars === "number" && opts.maxChars > 0 ? opts.maxChars : Number.POSITIVE_INFINITY,
    includeVectorData: opts.includeVectorData === true,
    cursor: Array.isArray(opts.cursor) && opts.cursor.length > 0 ? opts.cursor : null,
    nextCursor: null,
  };
}

export function inspectNodes(nodes: readonly SceneNode[], opts: InspectOptions = DEFAULT_INSPECT): {
  selection: InspectedNode[];
  truncated: boolean;
  /** Resume point when truncated: pass it as `cursor` on the next call. */
  nextCursor?: number[];
  /** When this snapshot was taken; geometry is only as fresh as this stamp. */
  capturedAt: string;
} {
  const selection: InspectedNode[] = [];
  let truncated = false;
  let left = opts.budget;
  const state = walkState(opts);
  // A resumed multi-root walk continues at the recorded root instead of
  // re-sending the already-seen prefix.
  const startRoot = state.cursor !== null ? Math.max(0, Math.min(nodes.length, state.cursor[0] ?? 0)) : 0;

  for (let i = startRoot; i < nodes.length; i++) {
    if (left <= 0 || state.chars >= state.maxChars) {
      truncated = true;
      if (state.nextCursor === null) state.nextCursor = [i];
      break;
    }
    const r = serialize(nodes[i]!, opts.depth, opts, left, state, [i]);
    selection.push(r.node);
    left = r.remaining;
    if (r.truncated) truncated = true;
    if (state.nextCursor !== null) {
      truncated = true;
      break;
    }
  }

  return {
    selection,
    truncated,
    ...(state.nextCursor !== null ? { nextCursor: state.nextCursor } : {}),
    capturedAt: new Date().toISOString(),
  };
}

/** Top-level frames on a page, with a shallow look at what is inside them. */
export function inspectTopLevelFrames(page: PageNode, opts: InspectOptions = DEFAULT_INSPECT): {
  topLevelFrames: InspectedNode[];
  truncated: boolean;
  nextCursor?: number[];
  capturedAt: string;
} {
  const topLevelFrames: InspectedNode[] = [];
  let truncated = false;
  let left = opts.budget;
  const state = walkState(opts);

  // Newest first: page.children appends at the end, so oldest-first order
  // truncates exactly the frames the agent just built — which then read as
  // "my build vanished" when they are sitting right there on the canvas.
  // Truncation now drops the oldest frames instead; the truncated flag (always
  // returned) says so honestly. The cursor indexes this same newest-first
  // order, so it is only valid while the page has not changed.
  const ordered = [...page.children].reverse();
  const start = state.cursor !== null ? Math.max(0, Math.min(ordered.length, state.cursor[0] ?? 0)) : 0;
  for (let i = start; i < ordered.length; i++) {
    if (left <= 0 || state.chars >= state.maxChars) {
      truncated = true;
      if (state.nextCursor === null) state.nextCursor = [i];
      break;
    }
    const child = ordered[i]!;
    if (child.type === "FRAME" || child.type === "COMPONENT" || child.type === "COMPONENT_SET") {
      const r = serialize(child, Math.min(opts.depth, 2), opts, left, state, [i]);
      topLevelFrames.push(r.node);
      left = r.remaining;
      if (r.truncated) truncated = true;
      if (state.nextCursor !== null) {
        truncated = true;
        break;
      }
    }
  }

  return {
    topLevelFrames,
    truncated,
    ...(state.nextCursor !== null ? { nextCursor: state.nextCursor } : {}),
    capturedAt: new Date().toISOString(),
  };
}

/** Cheap node-type census for inspect_file, bounded so a huge page cannot stall. */
export function countByType(page: PageNode, limit = 10_000): { counts: Record<string, number>; truncated: boolean } {
  const counts: Record<string, number> = {};
  let visited = 0;
  let truncated = false;
  const visit = (node: BaseNode & { children?: readonly BaseNode[] }) => {
    if (truncated) return;
    if (visited >= limit) {
      truncated = true;
      return;
    }
    visited += 1;
    counts[node.type] = (counts[node.type] ?? 0) + 1;
    if ("children" in node && node.children) {
      for (const c of node.children) visit(c as BaseNode & { children?: readonly BaseNode[] });
    }
  };
  for (const child of page.children) visit(child);
  return { counts, truncated };
}

export async function listPages(): Promise<Array<{ id: string; name: string; childCount: number }>> {
  const pages = await allPages();
  return pages.map((p) => ({ id: p.id, name: p.name, childCount: p.children.length }));
}