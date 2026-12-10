/**
 * Design critic rules (spec §8, §9, §25).
 *
 * Every rule is a pure function over measured facts. Two properties matter more
 * than coverage:
 *
 *  1. No invented scores. The spec asks for `Hierarchy 84/100`; that number
 *     cannot be computed honestly, so this engine reports findings with the
 *     measurements that triggered them plus a coarse confidence band instead.
 *
 *  2. Confidence has to mean something. "high" is reserved for rules that are
 *     arithmetic or exact comparison. Anything that involves a judgement about
 *     intent is medium, and therefore never auto-fixes.
 */
import {
  OperationSchema,
  isDefaultLayerName,
  RADIUS_SCALE,
  type Finding,
  type NodeMetrics,
  type MetricsReport,
  type Operation,
} from "../../../shared/protocol";
import { contrastRatio, repairTextColour, requiredRatio, round2 } from "./contrast";

const BOLD_STYLES = /bold|black|heavy/i;
/**
 * Layer-name vocabulary for something that behaves like a control.
 *
 * This is a *signal*, never a verdict: a name is free text, so a rename must not
 * be able to create or remove a finding on its own (D4). See `looksInteractive`.
 */
const INTERACTIVE = /button|btn|link|toggle|switch|checkbox|radio|tab|chip|cta|close|action/i;
/** Children whose size strongly implies they are decoration, not layout. */
const DECORATIVE = /^(LINE|VECTOR|ELLIPSE|POLYGON|STAR)$/;

export type RuleSet = "review" | "audit";

/**
 * Where the design will run, which decides the tap-target floor.
 *
 * Touch has one floor (44px). Desktop/web follows WCAG 2.2 AA at 24px and
 * treats 44 as a comfortable recommendation.
 */
export type TargetPlatform = "desktop" | "touch";

interface Ctx {
  byId: Map<string, NodeMetrics>;
  childrenOf: Map<string, NodeMetrics[]>;
  baseSpacing: number;
  dominantRadius: number | null;
  /**
   * The file's radius scale: the global steps (`RADIUS_SCALE`, pill sentinel
   * included) plus every radius value used at least three times across the
   * scanned nodes. Derived once in `runRules`.
   */
  radiusScale: number[];
  /** Defaults to "desktop" when the caller says nothing. */
  platform: TargetPlatform;
}

export interface RuleOptions {
  /** Report scan metadata for the caller. */
  scan?: { pageLoads: number; pagesCached: boolean };
  /** Target platform for size-based rules. Default: inferred from the scan root (phone-sized portrait ⇒ touch), else desktop. */
  platform?: TargetPlatform;
}

/* -------------------------------------------------------------------------- */
/* Engine                                                                       */
/* -------------------------------------------------------------------------- */

const REVIEW_RULES: Array<{ name: string; fn: (n: NodeMetrics, c: Ctx) => Finding[] }> = [
  { name: "text-contrast", fn: textContrast },
  { name: "overflow", fn: overflow },
  { name: "radius-inconsistency", fn: siblingRadiusMismatch },
  { name: "default-layer-name", fn: defaultLayerName },
  { name: "tap-target-size", fn: tinyTapTarget },
  { name: "off-grid-geometry", fn: offGridGeometry },
  { name: "text-outside-autolayout", fn: textOutsideAutoLayout },
  { name: "off-scale-spacing", fn: offScaleSpacing },
  { name: "duplicate-siblings", fn: duplicateSiblings },
  { name: "icon-only-control", fn: iconOnlyControl },
  { name: "color-only-state", fn: colorOnlyState },
  { name: "tiny-technical-text", fn: tinyTechnicalText },
  { name: "card-wall", fn: cardWall },
  { name: "vector-stroke-system", fn: vectorStrokeSystem },
  { name: "repeating-slide-layout", fn: repeatingSlideLayout },
  { name: "font-family-count", fn: fontFamilyCount },
  { name: "button-overload", fn: buttonOverload },
  { name: "text-route-collision", fn: textRouteCollision },
  { name: "text-collision", fn: textCollision },
  { name: "connector-endpoint-ambiguous", fn: connectorEndpointAmbiguous },
  { name: "sibling-region-overlap", fn: siblingRegionOverlap },
  { name: "fake-primitive", fn: fakePrimitive },
];

/**
 * Fake-primitive advisory (issue #24 follow-up: semantic-fidelity).
 *
 * A thin filled RECTANGLE doing a LINE/VECTOR's job, or a FRAME that merely
 * re-draws a component the file already owns, looks right and edits wrong.
 * Advisory severity only (`minor`/`low`): the shape is a heuristic over names
 * and aspect ratios, never proof of intent — it advises, it never blocks or
 * auto-fixes.
 *
 * D4: the decision is structural first. The thin-rect branch keys on the
 * measured shape (a flat, long, unstroked, childless RECTANGLE); the name only
 * classifies *which* line it stands in for, because a 400x1 filled rect named
 * "Card fill" is geometrically identical to one named "Section divider" and the
 * honest answer there is silence rather than a guess. The frame-redraw branch
 * keys on a plain FRAME sitting beside a real INSTANCE of the same size, with
 * the variant vocabulary used only to sharpen the wording.
 */
const DIVIDER_ROLE = /divider|hairline|separator|\brule\b|under-?line/i;
const CONNECTOR_ROLE = /connector|edge|link-line|arrow-line/i;
const INSTANCE_LIKE_FRAME = /variant|state=|size=|component/i;

/** A filled rectangle whose body is a drawn line: flat, long, unstroked, empty. */
function isLineImitatingRect(n: NodeMetrics, c: Ctx): boolean {
  if (n.type !== "RECTANGLE") return false;
  if (n.stroke !== undefined && n.stroke !== null) return false;
  if (n.text && n.text.content.trim().length > 0) return false;
  if ((c.childrenOf.get(n.id) ?? []).length > 0) return false;
  const horizontal = n.h <= 2 && n.w / Math.max(1, n.h) >= 8;
  const vertical = n.w <= 2 && n.h / Math.max(1, n.w) >= 8;
  return horizontal || vertical;
}

function fakePrimitive(n: NodeMetrics, c: Ctx): Finding[] {
  if (isLineImitatingRect(n, c)) {
    const connector = CONNECTOR_ROLE.test(n.name);
    const divider = DIVIDER_ROLE.test(n.name);
    // The geometry proves "this is a line drawn as a filled rect"; the name
    // says whether it is meant as one. Without that intent an identical 400x1
    // rect could be a card's fill sliver, so the conservative trade is to stay
    // silent when the name is ambiguous.
    if (connector || divider) {
      const lineWord = connector ? "a connector edge" : "a divider";
      return [
        {
          rule: "fake-primitive",
          confidence: "low",
          severity: "minor",
          title: `'${n.name}' is a ${Math.round(n.w)}×${Math.round(n.h)} filled rectangle acting as ${lineWord}`,
          evidence: { w: Math.round(n.w), h: Math.round(n.h), role: "divider-or-connector", actual: "RECTANGLE(fill)", expected: "LINE or VECTOR(stroke)" },
          nodeIds: [n.id],
          guidance: `Replace with a LINE or VECTOR with a stroke: a 1px filled rect cannot take endpoints, arrowheads or vector strokes, so connectors never attach and dividers cannot join the stroke system. Advisory only — confirm the role before rebuilding.`,
        },
      ];
    }
  }
  // A FRAME the same size as a real INSTANCE beside it, but which is not an
  // instance of anything: likely a hand-redraw of an existing component. The
  // structural match is what makes it suspicious; the name only decides how
  // specific the advice can be.
  if (n.type === "FRAME" && !n.instanceOf && n.parentId) {
    const siblings = c.childrenOf.get(n.parentId) ?? [];
    const instanceSibling = siblings.find((s) => s.type === "INSTANCE" && s.instanceOf);
    const sameSize = instanceSibling !== undefined
      && Math.abs(n.w - instanceSibling.w) <= 8
      && Math.abs(n.h - instanceSibling.h) <= 8;
    if (instanceSibling && sameSize) {
      const variantNamed = INSTANCE_LIKE_FRAME.test(n.name);
      return [
        {
          rule: "fake-primitive",
          confidence: "low",
          severity: "minor",
          title: `'${n.name}' matches the size of the real instance beside it but is a plain frame`,
          evidence: {
            actual: "FRAME",
            expected: "INSTANCE",
            siblingInstances: true,
            sizeMatch: `${Math.round(n.w)}x${Math.round(n.h)}`,
            variantNamed,
          },
          nodeIds: [n.id],
          guidance: `Prefer create_instance of the existing component over a redrawn frame, so overrides and variant links survive. Advisory only — confirm the component exists before replacing.`,
        },
      ];
    }
  }
  return [];
}

const AUDIT_RULES: Array<{ name: string; fn: (n: NodeMetrics, c: Ctx) => Finding[] }> = [
  { name: "unstyled-text", fn: unstyledText },
  { name: "unnamed-frame-children", fn: unnamedFrameChildren },
];

/**
 * How many rules a ruleset evaluates.
 *
 * Reported with every verdict, because "no findings" only means something next
 * to the number of rules that could have produced one.
 */
export function evaluatedRuleCount(ruleset: RuleSet): number {
  return ruleset === "audit" ? AUDIT_RULES.length : REVIEW_RULES.length;
}

/** The names of the rules a ruleset evaluates, for a report that has to be auditable. */
export function evaluatedRuleNames(ruleset: RuleSet): string[] {
  return (ruleset === "audit" ? AUDIT_RULES : REVIEW_RULES).map((r) => r.name);
}

export function runRules(metrics: MetricsReport, ruleset: RuleSet, options: RuleOptions = {}): Finding[] {
  const nodes = metrics.nodes.filter((n) => n.visible);
  if (nodes.length === 0) return [];

  const byId = new Map(nodes.map((n) => [n.id, n]));

  // One rule, one finding. A file-wide sweep over thousands of nodes can emit
  // hundreds of instances of the same problem; the critic is a to-do list, so
  // cap each rule and state plainly that it was capped. Repeating the same
  // finding 400 times would crowd out the distinct problems in the context
  // window and read as noise rather than signal.
  //
  // Generous, because repetition is now collapsed after the fact: the cap
  // exists to bound traversal, not to decide what the reviewer gets to see. At
  // 12 it was silently truncating a 64-node audit to 12 and the "+N more"
  // counts were the only record of the rest (issue #12, B3).
  const PER_RULE_CAP = 500;

  const childrenOf = new Map<string, NodeMetrics[]>();
  for (const n of nodes) {
    if (!n.parentId) continue;
    const list = childrenOf.get(n.parentId);
    if (list) list.push(n);
    else childrenOf.set(n.parentId, [n]);
  }

  // The file's own radius scale: a radius value joins the global steps when
  // it is used consistently ACROSS the file — at least three times under at
  // least two different parents. A value used once flags; a homogeneous
  // sibling group at one off-scale value (six cards at 7px under one parent)
  // is drift within a group, not a file scale, and still flags.
  const consistentRadii: number[] = [];
  {
    const byValue = new Map<number, { count: number; parents: Set<string> }>();
    for (const n of nodes) {
      if (typeof n.radius !== "number" || n.radius <= 0) continue;
      const entry = byValue.get(n.radius) ?? { count: 0, parents: new Set<string>() };
      entry.count += 1;
      entry.parents.add(n.parentId ?? "");
      byValue.set(n.radius, entry);
    }
    for (const [v, e] of byValue) {
      if (e.count >= 3 && e.parents.size >= 2) consistentRadii.push(v);
    }
  }

  const ctx: Ctx = {
    byId,
    childrenOf,
    baseSpacing: inferBase([
      ...nodes.flatMap((n) => (typeof n.itemSpacing === "number" ? [n.itemSpacing] : [])),
      ...nodes.flatMap((n) => (n.padding ? [n.padding.top, n.padding.left] : [])),
    ]),
    dominantRadius: dominant(nodes.flatMap((n) => (typeof n.radius === "number" && n.radius > 0 ? [n.radius] : []))),
    radiusScale: [...new Set<number>([...RADIUS_SCALE, ...consistentRadii])].sort((a, b) => a - b),
    // Platform: explicit option wins. Otherwise a phone-sized scan root
    // (portrait, ≤500px wide — a 390px phone screen) is judged by touch
    // rules, not desktop ones: without this, mobile screens were silently
    // held to the 24px desktop floor instead of the 44px touch minimum.
    platform: options.platform ?? inferPlatform(nodes),
  };

  const rules = ruleset === "audit" ? AUDIT_RULES : REVIEW_RULES;
  const perRule: Record<string, number> = {};
  const suppressed: Record<string, number> = {};
  const out: Finding[] = [];

  for (const n of nodes) {
    for (const rule of rules) {
      for (const finding of rule.fn(n, ctx)) {
        const seen = perRule[finding.rule] ?? 0;
        if (seen >= PER_RULE_CAP) {
          suppressed[finding.rule] = (suppressed[finding.rule] ?? 0) + 1;
          continue;
        }
        perRule[finding.rule] = seen + 1;
        out.push(finding);
      }
    }
  }

  // Dedupe, then collapse repetition, then order by severity. Grouping before
  // ordering is what stops one repeated rule from occupying the top of the list
  // regardless of how minor it is.
  const trimmed = groupRepetitive(dedupe(out)).sort(compareFindings);

  // Attach an honest count of what was left out rather than silently dropping it.
  for (const f of trimmed) {
    const extra = suppressed[f.rule];
    if (extra) {
      f.evidence = { ...f.evidence, additionalOccurrences: extra, note: `+${extra} more of this rule were suppressed` };
    }
  }

  // Evidence provenance (P1): every finding carries source type, confidence,
  // target ids, coordinate space and rule version — so a stale or heuristic
  // result can never certify as geometry, and a local/absolute mismatch
  // downgrades instead of hard-failing (see overflow above).
  for (const f of trimmed) {
    if (f.ruleVersion === undefined) f.ruleVersion = RULE_VERSION;
    if (f.evidenceType === undefined) f.evidenceType = evidenceTypeFor(f.rule);
    if (f.coordinateSpace === undefined) {
      const spaces = f.nodeIds
        .map((id) => byId.get(id)?.coordSpace)
        .filter((s): s is NonNullable<typeof s> => s !== undefined);
      f.coordinateSpace = spaces.includes("local-unverified") ? "local-unverified" : spaces.includes("parent-local") ? "parent-local" : "legacy";
      if (f.coordinateSpace === "local-unverified" && f.confidence === "high") f.confidence = "low";
    }
  }

  return trimmed;
}

/** Touch when the scan root is a phone-sized portrait frame; desktop otherwise. */
function inferPlatform(nodes: NodeMetrics[]): TargetPlatform {
  const root = nodes.find((n) => n.depth === 0) ?? nodes[0];
  if (root && root.w > 0 && root.w <= 500 && root.h > root.w) return "touch";
  return "desktop";
}

const RULE_VERSION = "figdes-evaluator-1";

function evidenceTypeFor(rule: string): Finding["evidenceType"] {
  switch (rule) {
    case "text-contrast":
    case "tiny-technical-text":
      return "accessibility";
    case "overflow":
    case "off-grid-geometry":
    case "off-scale-spacing":
    case "tap-target-size":
    case "duplicate-siblings":
    case "vector-stroke-system":
    case "sibling-region-overlap":
    case "text-collision":
      return "geometry";
    case "unstyled-text":
    case "unnamed-frame-children":
    case "font-family-count":
      return "design-system";
    default:
      return "heuristic";
  }
}

/**
 * Ordering for the to-do list.
 *
 * **Severity first.** This was confidence-first, and it buried real defects.
 * The live audit of a hard-test cluster-routing frame (issue #12, B3) returned
 * twelve `unstyled-text` findings and nothing else, because that rule is
 * `high` confidence / `minor` severity: twelve cosmetic notes about text styles
 * outranked any overlap, contrast or tap-target defect, whatever their severity.
 *
 * Confidence is still meaningful, but as a tiebreak *within* a severity band —
 * which is what it always should have been. "We are certain this is a minor
 * cosmetic issue" is not a reason to read it before "this is a broken layout".
 */
function compareFindings(a: Finding, b: Finding): number {
  const sev = { critical: 0, serious: 1, minor: 2 };
  const conf = { high: 0, medium: 1, low: 2 };
  return sev[a.severity] - sev[b.severity] || conf[a.confidence] - conf[b.confidence] || a.rule.localeCompare(b.rule);
}

/**
 * How many affected nodes a grouped finding will list individually.
 *
 * The count is always exact; only the list is capped, because a 400-node file
 * should not put 400 ids in the context window to say "400 layers are unstyled".
 */
const GROUP_NODE_CAP = 40;

/**
 * Collapse findings that say the same thing about different nodes.
 *
 * A file with sixty unstyled text layers produced sixty findings, capped to
 * twelve, all identical apart from which layer they named — so the critic's
 * twelve slots were spent on one repeated note and the distinct problems in the
 * frame had nowhere to appear (issue #12, B3: "12 findings returned, all
 * `unstyled-text` ... indicating weak prioritization/deduplication").
 *
 * Only *point* findings group — ones that name exactly one node. A finding that
 * already lists several nodes (`duplicate-siblings`, `card-wall`) has grouped
 * itself and is left alone, which also means rules that aggregate deliberately
 * keep their existing titles and evidence.
 *
 * Grouping never loses a repair: `suggestedOperations` from every member is
 * unioned and deduplicated by target, so a grouped finding still fixes all the
 * nodes it claims to cover.
 */
function groupRepetitive(findings: Finding[]): Finding[] {
  const groups = new Map<string, Finding[]>();
  const passthrough: Finding[] = [];

  for (const f of findings) {
    if (f.nodeIds.length !== 1) {
      passthrough.push(f);
      continue;
    }
    // Confidence and severity are part of the identity: two contrast findings at
    // different ratios are different problems, while twelve unstyled labels are
    // the same one.
    const key = `${f.rule}|${f.confidence}|${f.severity}`;
    const bucket = groups.get(key);
    if (bucket) bucket.push(f);
    else groups.set(key, [f]);
  }

  const out: Finding[] = [...passthrough];

  for (const members of groups.values()) {
    if (members.length === 1) {
      out.push(members[0]!);
      continue;
    }
    out.push(collapse(members));
  }

  return out;
}

/** One finding standing for `members`, with the per-node repairs preserved. */
function collapse(members: Finding[]): Finding {
  const rep = members[0]!;
  const count = members.length;

  const ids: string[] = [];
  const seen = new Set<string>();
  const ops: Operation[] = [];
  const seenOps = new Set<string>();
  for (const m of members) {
    for (const id of m.nodeIds) {
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    for (const o of m.suggestedOperations ?? []) {
      const key = `${(o as { type?: string }).type}:${(o as { target?: string }).target ?? ""}`;
      if (seenOps.has(key)) continue;
      seenOps.add(key);
      ops.push(o);
    }
  }

  return {
    ...rep,
    // The representative's title names one layer, which would understate a
    // grouped finding, so the count leads and the example follows.
    title: `${count} nodes: ${stripLayerName(rep.title)}`,
    evidence: {
      ...rep.evidence,
      occurrences: count,
      grouped: true,
      example: rep.title,
      /** What each affected node looks like, when the samples differ. */
      samples: members
        .slice(0, 5)
        .map((m) => m.title)
        .join(" | "),
    },
    nodeIds: ids.slice(0, GROUP_NODE_CAP),
    ...(ops.length > 0 ? { suggestedOperations: ops } : { suggestedOperations: rep.suggestedOperations }),
  };
}

/**
 * Drop a leading quoted layer name from a title so it reads as a general
 * statement once it stands for several nodes.
 *
 * Only strips when the title actually opens with a quoted name. `"Row 3" is not
 * using a text style` becomes `is not using a text style`, and the representative
 * title is kept in `evidence.example` so nothing is lost.
 */
function stripLayerName(title: string): string {
  const m = /^"[^"]*"\s*(.*)$/.exec(title);
  return m?.[1] ? m[1] : title;
}

export function summarise(findings: Finding[]) {
  const byRule: Record<string, number> = {};
  let high = 0;
  let medium = 0;
  let low = 0;
  let critical = 0;

  for (const f of findings) {
    byRule[f.rule] = (byRule[f.rule] ?? 0) + 1;
    if (f.confidence === "high") high += 1;
    else if (f.confidence === "medium") medium += 1;
    else low += 1;
    if (f.severity === "critical") critical += 1;
  }

  return { total: findings.length, high, medium, low, critical, byRule };
}

/* -------------------------------------------------------------------------- */
/* High-confidence rules                                                        */
/* -------------------------------------------------------------------------- */

/**
 * The colour a viewer actually sees immediately behind a text node.
 *
 * ## Why this is not `n.background`
 *
 * The plugin composites ancestor fills, which is right for the common case. It
 * is blind to the case that dominates real UI: a control drawn as a *pair* of
 * siblings — a filled rectangle and a text layer sitting on top of it, both
 * parented to the region rather than to each other. The text's ancestor chain
 * then leads to the region and the page, so white button text on a dark button
 * was measured against warm-white and reported as 1.06:1 (issue #11).
 *
 * A false positive here is worse than a false negative: it sends a designer to
 * "fix" a button that is correct, and the repair darkens label text that was
 * already the right colour.
 *
 * Precedence follows paint order. Among the text's own siblings, an opaque one
 * that encloses the text's box and was painted *earlier* is behind the glyphs,
 * so it wins over the shared parent. Only when no such sibling exists does the
 * composited ancestor chain apply.
 *
 * The result names its provenance so the finding can be argued with: a reviewer
 * who disagrees with which surface counts can see which surface was chosen.
 */
function effectiveSurface(n: NodeMetrics, c: Ctx, fallback: string): { hex: string; via: string; concrete: boolean } {
  const siblings = n.parentId ? (c.childrenOf.get(n.parentId) ?? []) : [];
  const textZ = typeof n.zIndex === "number" ? n.zIndex : 0;
  const EPS = 1;

  let best: { node: NodeMetrics; z: number } | null = null;
  for (const s of siblings) {
    if (s.id === n.id || s.type === "TEXT") continue;
    if (typeof s.fill !== "string" || s.fill.length === 0) continue;
    // Only a surface that is opaque enough to *be* the backdrop counts; a 20%
    // tint is decoration, and treating it as opaque would invent a contrast bug.
    if (typeof s.fillAlpha === "number" && s.fillAlpha < 0.9) continue;
    const sZ = typeof s.zIndex === "number" ? s.zIndex : 0;
    if (sZ > textZ) continue; // painted after the text, so it covers it
    const encloses =
      s.x <= n.x + EPS && s.y <= n.y + EPS && s.x + s.w >= n.x + n.w - EPS && s.y + s.h >= n.y + n.h - EPS;
    if (!encloses) continue;
    // Later siblings are painted on top of earlier ones, so the highest zIndex
    // still below the text is the one actually nearest.
    if (!best || sZ > best.z) best = { node: s, z: sZ };
  }

  if (best) return { hex: best.node.fill!, via: `sibling surface '${best.node.name}'`, concrete: true };

  // No painted sibling behind it. The parent itself is the next surface worth
  // measuring against, and for a component that paints itself — an active nav
  // pill, a chip, a badge — it is the *only* one there is.
  //
  // This was the gap behind issue L05: an active nav label sits directly on its
  // own accent pill, so the sibling scan found nothing and the rule fell
  // through to the composited ancestor walk. That walk composites through the
  // rail behind the pill, which is the wrong backdrop, and the result measured
  // as passing. A label drawn in the pill's own fill is invisible, and the
  // reviewer reported a 1.0:1 pair as clean.
  //
  // Marked `concrete` so the `ratio <= 1.001` guard above treats a same-colour
  // parent as real invisible text rather than as a measurement artefact.
  if (n.parentId) {
    const parent = c.byId.get(n.parentId);
    if (parent && typeof parent.fill === "string" && parent.fill.length > 0) {
      const opaqueEnough = !(typeof parent.fillAlpha === "number" && parent.fillAlpha < 0.9);
      const encloses =
        parent.x <= n.x + EPS && parent.y <= n.y + EPS && parent.x + parent.w >= n.x + n.w - EPS && parent.y + parent.h >= n.y + n.h - EPS;
      if (opaqueEnough && encloses) {
        return { hex: parent.fill, via: `parent surface '${parent.name}'`, concrete: true };
      }
    }
  }

  return { hex: fallback, via: "composited ancestor fills", concrete: false };
}

/** WCAG AA contrast. Arithmetic over colours already composited on the client. */
function textContrast(n: NodeMetrics, c: Ctx): Finding[] {
  // A missing `background` is not grounds for silence. It used to be: the rule
  // returned early, which meant a client that could not composite the ancestor
  // fills got no contrast checking at all. But `effectiveSurface` can resolve a
  // real backdrop from the parent's own fill without compositing anything, so
  // the early return threw away the one measurement that was still available.
  if (n.type !== "TEXT" || !n.text?.color) return [];
  if (n.text.family === "mixed" || !n.text.size) return [];
  // Invisible or empty text is not a contrast problem.
  if (n.text.content.trim().length === 0) return [];

  // Measured against what is actually behind the glyphs, not merely what is
  // behind the text node's parent.
  const surface = effectiveSurface(n, c, n.background ?? "");
  const ratio = contrastRatio(n.text.color, surface.hex);
  if (ratio === null) return [];

  // A ratio of exactly 1 from the *composited* path means the text colour and the
  // background resolved to the same value, which usually means the measurement is
  // wrong rather than the design — opacity, blending or an unresolved variable
  // that the client could not read. Reporting those floods the reviewer with fake
  // criticals.
  //
  // From a *concrete* sibling surface it means the opposite: there is a known
  // painted panel, the text is literally on top of it, and both resolve to the
  // same hex. That is invisible text, and it is exactly as real as any other
  // contrast defect — so it is reported.
  if (ratio <= 1.001 && !surface.concrete) return [];

  // Fully transparent text is invisible but not a contrast problem.
  if (n.text.length > 0 && n.text.content.trim().length === 0) return [];

  const bold = BOLD_STYLES.test(n.text.style ?? "");
  const required = requiredRatio(n.text.size, bold);
  if (ratio >= required) return [];

  // A measured, palette-safe repair, proposed with the finding.
  //
  // Without one this rule is arithmetic but unactionable, which is why
  // `refine_screen` skipped every contrast finding it raised: hard stress test
  // #10 found eight `#777777`-on-white labels at 4.48:1, applied zero fixes and
  // returned budget-exhausted. A high-confidence finding that arrives with no
  // `suggestedOperations` is invisible to every automated repair loop, and the
  // rule reads as noise rather than as work.
  //
  // The candidate moves the fill along its own hue towards the reachable end of
  // the lightness range, so the design keeps its voice. The achieved ratio is
  // reported in the evidence so the repair can be verified rather than trusted.
  const repair = repairTextColour(n.text.color, surface.hex, required);

  return [
    {
      rule: "text-contrast",
      confidence: "high",
      severity: ratio < 3 ? "critical" : "serious",
      title: `Text contrast ${round2(ratio)}:1 is below the WCAG AA minimum of ${required}:1`,
      evidence: {
        textColor: n.text.color,
        background: surface.hex,
        /** Which surface the measurement used, so the number can be argued with. */
        surfaceSource: surface.via,
        ratio: round2(ratio),
        required,
        fontSize: n.text.size,
        bold,
        layerName: n.name,
        ...(repair
          ? {
              proposedFill: repair.hex,
              proposedRatio: repair.ratio,
              repairVerified: repair.ratio >= required,
            }
          : {
              repairUnavailable:
                "No text colour reaches the required ratio against this surface. Change the surface, not the text.",
            }),
      },
      nodeIds: [n.id],
      ...(repair
        ? {
            suggestedOperations: validated([{ type: "setFill", target: n.id, fill: repair.hex }]),
          }
        : {}),
      guidance: repair
        ? `Set this layer's fill to ${repair.hex} to reach ${repair.ratio}:1, holding the hue and moving only lightness.`
        : `Lighten or darken the surface behind it — no text colour reaches this ratio on ${n.background ?? "this surface"} without changing the design's voice.`,
    },
  ];
}

/** Child extends past its parent's box. Pure geometry, so high confidence — unless the coordinates are unverified. */
function overflow(n: NodeMetrics, c: Ctx): Finding[] {
  if (!n.parentId || n.type === "PAGE" || n.type === "DOCUMENT") return [];
  const parent = c.byId.get(n.parentId);
  if (!parent || parent.type === "PAGE") return [];

  // Figma reports child x/y relative to the parent, so the child's box is
  // directly comparable with the parent's size.
  const right = n.x + n.w;
  const bottom = n.y + n.h;
  const spills: string[] = [];
  if (right > parent.w + 0.5) spills.push("right");
  if (bottom > parent.h + 0.5) spills.push("bottom");
  if (n.x < -0.5) spills.push("left");
  if (n.y < -0.5) spills.push("top");
  if (spills.length === 0) return [];

  // Unverified coordinate space (no absolute box existed at collection time):
  // report uncertainty at low confidence rather than a high-confidence hard
  // failure. Genuine overflow on canonical parent-local coordinates still
  // fails loud. Absent coordSpace is legacy payloads, kept as-is.
  if (n.coordSpace === "local-unverified") {
    return [
      {
        rule: "overflow",
        confidence: "low",
        severity: "minor",
        title: `"${n.name}" may extend past the edge of "${parent.name}" (unverified coordinates)`,
        evidence: {
          parentSize: `${parent.w}x${parent.h}`,
          childBox: `x=${round2(n.x)} y=${round2(n.y)} w=${n.w} h=${n.h}`,
          spills: spills.join(", "),
          coordinateSpace: "local-unverified",
        },
        nodeIds: [n.id],
        guidance: `Re-measure with canonical parent-local bounds before treating this as a defect.`,
      },
    ];
  }

  return [
    {
      rule: "overflow",
      confidence: "high",
      severity: "serious",
      title: `"${n.name}" extends past the edge of "${parent.name}"`,
      evidence: {
        parentSize: `${parent.w}x${parent.h}`,
        childBox: `x=${round2(n.x)} y=${round2(n.y)} w=${n.w} h=${n.h}`,
        spills: spills.join(", "),
        /**
         * The collision taxonomy (issue #20): every collision-class finding
         * carries a machine-readable classification, so a consumer can tell
         * a containment breach from a sibling overlap or an intentional
         * layering without parsing rule names or reasoning prose.
         */
        collision: { type: "containment", involvedIds: [n.id, parent.id], intent: "accidental", classification: `${n.type} escaping ${parent.type}` },
      },
      nodeIds: [n.id, parent.id],
      guidance: `Shrink or reposition it so it stays inside "${parent.name}", or turn on clip content if the overhang is intentional.`,
    },
  ];
}

/**
 * Sibling frames disagree on radius.
 *
 * Evaluated on the parent, and reports the minority children. Checking each
 * child against its siblings separately would emit N findings for one problem.
 */
function siblingRadiusMismatch(n: NodeMetrics, c: Ctx): Finding[] {
  const siblings = c.childrenOf.get(n.id);
  if (!siblings || siblings.length < 2) return [];

  const withRadius = siblings.filter((s): s is NodeMetrics & { radius: number } => typeof s.radius === "number" && s.radius > 0);
  if (withRadius.length === 0) return [];

  // A circle is not an off-scale rectangle.
  //
  // Issue #11 asked for dots and circles not to be misclassified. A status dot is
  // a frame whose radius is half its shortest side; that is the correct value for
  // that shape, and reporting it as drift is a false positive that also drags a
  // real repair (`setCornerRadius`) toward destroying the circle.
  const circular = withRadius.filter((s) => s.radius >= Math.min(s.w, s.h) / 2 - 0.5);
  const candidates = withRadius.filter((s) => !circular.includes(s));

  /**
   * Off-scale is a scale fact, not a comparison (defect fix: hoisted above the
   * comparison gates).
   *
   * The drift analysis below needed two differing values AND two non-circular
   * candidates before it would run, so three real off-scale cases stayed
   * silent: a single radius-bearing child inside a card (withRadius < 2), a
   * group where every radius-bearing node used the same off-scale value such
   * as all six cards at 7px (one distinct value), and one non-circular node
   * whose siblings are all circles (candidates < 2 — the comparison is
   * meaningless but the scale violation is not). The comparison is about the
   * *group*; the scale is about the *number*, and `onScale` is arithmetic over
   * the file's steps. So the off-scale set is computed first and reported even
   * when the group comparison below has nothing to compare — with the circles
   * keeping their exemption.
   */
  /**
   * The file's own scale wins over the global default (D3): a file that
   * consistently uses 16px radii is not drifting, it has a scale. The scale
   * is derived once in `runRules` (`ctx.radiusScale`): the global steps
   * [0, 4, 8, 12] plus the pill sentinel, plus every radius value occurring
   * at least three times across the scanned nodes. Deriving it from ALL
   * consistently used radii — not only the single dominant one — means a
   * file using both 12px and 16px consistently flags neither, while a lone
   * 16px among 12px siblings still flags as off-scale. The evidence below
   * names this derived scale (`evidence.scale` / the title).
   */
  const fileScale: number[] = c.radiusScale;
  const onScale = (v: number): boolean => fileScale.some((step) => (step === 999 ? v >= 24 : Math.abs(step - v) < 0.5));
  const nearestStep = (v: number): number =>
    fileScale.filter((s) => s !== 999).reduce((best, s) => (Math.abs(s - v) < Math.abs(best - v) ? s : best), fileScale[0]!);
  const scaled = fileScale.filter((s) => s !== 999);

  const drifted = candidates.filter((s) => !onScale(s.radius));

  // The sibling-comparison legs (sibling divergence, majority matching) still
  // need a comparable group; the off-scale leg does not Gate only when neither
  // has anything to add.
  const distinctValues = new Set(withRadius.map((s) => s.radius));
  const comparable =
    withRadius.length >= 2 &&
    distinctValues.size >= 2 &&
    candidates.length >= 2;
  if (drifted.length === 0 && !comparable) return [];

  const counts = new Map<number, number>();
  for (const s of withRadius) counts.set(s.radius, (counts.get(s.radius) ?? 0) + 1);
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);

  const majority = ranked[0]![0];

  // Two different questions, and they need different answers:
  //  - off-scale values are drift; snap each to the documented step nearest it.
  //  - on-scale values that merely disagree with their siblings are a hierarchy
  //    decision, not a defect. Matching the majority is offered, not asserted.
  //
  // The proposal never leaves the scale. When the majority itself is off-scale,
  // matching it would move correct values onto a value the scale does not have,
  // so the nearest step wins instead.
  //
  // The pill sentinel 999 is likewise never a proposal TARGET, even though it
  // stays on-scale as a value for drift detection (`onScale` treats >=24 as
  // pill-ok, so a pill majority reads on-scale). Proposing 999 would let the
  // auto-fix pill a composer/image block whose siblings happen to be pills —
  // `nearestStep` already excludes 999, so it is the only safe target there.
  const majorityOnScale = onScale(majority);
  const propose = (radius: number): number => (majorityOnScale && majority !== 999 ? majority : nearestStep(radius));

  const offendersToReport = drifted.length > 0
    ? drifted
    : candidates.filter((s) => s.radius !== majority);
  if (offendersToReport.length === 0) return [];

  const otherValues = ranked
    .slice(1)
    .map(([v, count]) => `${v}px x${count}`)
    .join(", ");

  const proposed = propose;
  const offScale = drifted.length > 0;
  const offScaleValues = [...distinctValues].filter((v) => !onScale(v));

  return [
    {
      rule: "radius-inconsistency",
      confidence: "high",
      severity: "minor",
      title: offScale
        ? `${offendersToReport.length} of ${withRadius.length} sized children of "${n.name}" use off-scale corner radius${offScaleValues.length > 1 ? "es" : ""} ${offScaleValues.map((v) => `${v}px`).join(" and ")} (scale: ${scaled.join("/")}px)`
        : `${offendersToReport.length} of ${withRadius.length} sized children of "${n.name}" use a different corner radius than their siblings`,
      evidence: {
        scale: scaled.join("/") + "px",
        majorityRadius: majority,
        majorityOnScale: majorityOnScale,
        kind: offScale ? "off-scale" : "sibling-divergence",
        otherRadii: otherValues,
        comparisonEligible: comparable,
        circularExcluded: circular.map((o) => `${o.name}=${o.radius}px (circular)`).join(", ") || null,
        offenders: offendersToReport.map((o) => `${o.name}=${o.radius}px`).join(", "),
      },
      nodeIds: offendersToReport.map((o) => o.id),
      suggestedOperations: validated(
        offendersToReport.map((o) => ({ type: "setCornerRadius", target: o.id, radius: proposed(o.radius) })),
      ),
      guidance: offScale
        ? `Snap the off-scale values to the documented step nearest them (${offendersToReport
            .map((o) => `${o.radius}->${proposed(o.radius)}`)
            .join(", ")}).${majorityOnScale ? "" : ` The ${majority}px majority is itself off-scale, so it is not used as the target — fix it too.`}`
        : majority === 999
          ? `The majority radius is the 999px pill sentinel, which is never proposed as a target. Snap these to the nearest scale step (${offendersToReport.map((o) => `${o.radius}->${proposed(o.radius)}`).join(", ")}), or keep them if the difference is a deliberate hierarchy.`
          : `Align these to the ${majority}px radius their siblings use, or keep them if the difference is a deliberate hierarchy.`,
    },
  ];
}

/** Figma's own default names. Detected from the name AND the plugin's own flag. */
function defaultLayerName(n: NodeMetrics): Finding[] {
  // The name alone misses bare "Frame"/"Rectangle" names the plugin creates;
  // the measured flag comes from the node's own default-name detection, so
  // either signal is enough (D3).
  if (!isDefaultLayerName(n.name) && n.defaultNamed !== true) return [];
  if (n.type === "PAGE" || n.type === "DOCUMENT") return [];
  return [
    {
      rule: "default-layer-name",
      confidence: "high",
      severity: "minor",
      title: `Layer "${n.name}" still has a default name`,
      evidence: { layerName: n.name, nodeType: n.type },
      nodeIds: [n.id],
      guidance:
        "Rename it after its role, for example \"Deployment Card\" or \"Throughput Value\", following the naming style already used in this file.",
    },
  ];
}

/** Text not bound to a text style. */
function unstyledText(n: NodeMetrics): Finding[] {
  if (n.type !== "TEXT" || !n.text || n.text.styled) return [];
  return [
    {
      rule: "unstyled-text",
      confidence: "high",
      severity: "minor",
      title: `"${n.name}" is not using a text style`,
      evidence: { family: n.text.family, size: n.text.size, style: n.text.style, layerName: n.name },
      nodeIds: [n.id],
      guidance: "Apply or create a text style so this can be updated centrally.",
    },
  ];
}

/** Most children of a frame still unnamed. Reported once per frame. */
function unnamedFrameChildren(n: NodeMetrics, c: Ctx): Finding[] {
  const children = c.childrenOf.get(n.id);
  if (!children || children.length < 3) return [];

  const defaults = children.filter((ch) => isDefaultLayerName(ch.name));
  if (defaults.length < Math.ceil(children.length / 2)) return [];

  return [
    {
      rule: "unnamed-frame-children",
      confidence: "high",
      severity: "minor",
      title: `${defaults.length} of ${children.length} children of "${n.name}" have default names`,
      evidence: { defaults: defaults.length, total: children.length },
      nodeIds: defaults.map((d) => d.id),
      guidance: "Name these layers after their role so the file stays navigable for everyone.",
    },
  ];
}

/* -------------------------------------------------------------------------- */
/* Medium-confidence rules                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Whether a node reads as an interactive control, inferred from geometry first.
 *
 * A layer name is free text: "Deploy Button" can be a caption, "Frame 12" can
 * be the primary action. Keying the control rules on `INTERACTIVE.test(name)`
 * meant a rename created or erased findings, which is not a property a critic
 * should have (D4). So the name is demoted to one signal among several.
 *
 * A control must first have a *body*: not text, not a group, not a decorative
 * primitive, not a rule, finite dimensions, height 16..96 and width >= 16.
 * Then it needs a PRIMARY signal — an interaction-vocabulary name OR an
 * affordance (stroke or radius>0) — AND at least two signals in total:
 *
 *   (a) a label      - text in its subtree, or a text sibling on its row
 *   (b) auto-layout  - it is a layout container
 *   (c) affordance   - a stroke, or a rounded/pill corner radius
 *   (d) a name       - interaction vocabulary
 *
 * Auto-layout is demoted from the primary gate: it is only a corroborating
 * signal now. Auto-layout alone is how builders wrap every label, so a
 * passive auto-layout label wrapper with descendant text (auto-layout +
 * label = two signals, but no name and no affordance) read as interactive
 * and drew tap-target findings on eyebrows/labels. It is not evidence of a
 * control. Icon-only controls still read as controls in practice because
 * they carry a name signal or a radius/stroke affordance (plus a second
 * signal such as auto-layout or the name). The primary signal anchors the
 * inference; the second distinct signal corroborates it. A single signal
 * on its own is never enough either — a plain filled rectangle with a
 * button-ish name scores one and is NOT a control. Missing a marginal
 * control is preferable to flagging a decorative rectangle, because a
 * false tap-target or icon-only finding trains callers to ignore the engine.
 */
function looksInteractive(n: NodeMetrics, c: Ctx): boolean {
  if (n.type === "TEXT" || n.type === "GROUP") return false;
  if (DECORATIVE.test(n.type)) return false;
  if (isRuleLike(n)) return false;
  if (!Number.isFinite(n.w) || !Number.isFinite(n.h)) return false;
  // A compact body: something you can hit, not a page region.
  if (n.w < 16 || n.h < 16 || n.h > 96) return false;

  const hasAutoLayout = n.layoutMode !== undefined && n.layoutMode !== "NONE";
  const hasAffordance =
    (n.stroke !== undefined && n.stroke !== null) || (typeof n.radius === "number" && n.radius > 0);
  const hasNameSignal = INTERACTIVE.test(n.name);

  // Primary gate: a name signal or an affordance must anchor the inference.
  // Auto-layout alone does not anchor it — builders wrap every label in
  // auto-layout, so auto-layout + descendant text must not read as a control
  // (the eyebrow-label false positive). It still counts below as one of the
  // two required signals.
  if (!hasNameSignal && !hasAffordance) return false;

  // ...plus at least one other distinct signal (label / affordance / name /
  // auto-layout), so a lone name or a lone affordance is not a control on
  // its own.
  const hasLabel = hasVisibleLabel(n, c);

  // A wordless mark with no control name is decoration, not a control: a
  // logo tile (radius/auto-layout affordances, vector children, no text)
  // read as an icon-only button. Real icon-only controls carry a name
  // signal ("Icon button", glyph names) — with neither label nor name,
  // nothing ties the shape to an action.
  if (!hasLabel && !hasNameSignal) return false;

  // A sentence is copy, not a control label: a pill eyebrow whose only text
  // is a clause ("Shopping, but honest") collects affordance + auto-layout
  // + label signals yet reads as a tagline, not a tappable chip. Buttons
  // name their action in a word or two; a comma/semicolon or a long clause
  // is prose. A name signal still wins — a real button may carry a long
  // label under a control name.
  if (!hasNameSignal && hasLabel) {
    const texts = subtreeTexts(n, c)
      .map((t) => t.trim())
      .filter((t) => t.length > 0);
    const sentenceLike =
      texts.length > 0 && texts.every((t) => /[,;:]/.test(t) || t.split(/\s+/).length > 4);
    if (sentenceLike) return false;
  }

  const signals = [hasLabel, hasAutoLayout, hasAffordance, hasNameSignal].filter(Boolean).length;
  return signals >= 2;
}

/**
 * Below the platform's tap-target floor. The control inference is geometric
 * (see `looksInteractive`), hence medium at most.
 *
 * The floor is platform-aware (D3): touch needs 44x44, while desktop/web only
 * requires WCAG 2.2 AA's 24x24 and treats 44 as a recommendation. A control
 * between 24 and 44 on desktop is an advisory, not a defect; below 24 it is a
 * real finding on every platform.
 *
 * Static text is never a tap target by itself (handoff §6): a connector label
 * named "link …" or ordinary text is not a control. Semantic role/state
 * decides — a bare TEXT node has neither, so it is skipped like GROUP.
 */
function tinyTapTarget(n: NodeMetrics, c: Ctx): Finding[] {
  if (!looksInteractive(n, c)) return [];

  const platform = c.platform;
  const smallest = Math.min(n.w, n.h);
  // Touch has a single floor. Desktop has a floor (AA) and a recommendation.
  const floor = platform === "touch" ? 44 : 24;
  const recommended = 44;
  if (smallest >= recommended) return [];

  const underFloor = smallest < floor;
  const floorSource = platform === "touch" ? "touch platform minimum" : "WCAG 2.2 AA 2.5.8";
  if (!underFloor) {
    // 24..43 on desktop: passes AA, misses the comfortable size. Advisory only.
    return [
      {
        rule: "tap-target-size",
        confidence: "low",
        severity: "minor",
        title: `"${n.name}" reads as interactive and measures ${n.w}x${n.h}: above the ${floor}px ${platform} floor but under the ${recommended}px recommendation`,
        evidence: { width: n.w, height: n.h, floor, recommended, platform, floorSource, nodeType: n.type },
        nodeIds: [n.id],
        guidance: `It clears the ${floor}px minimum. Grow the hit area to ${recommended}x${recommended} where spacing allows, or wrap the visual in an invisible frame so the target is comfortable without changing the appearance.`,
      },
    ];
  }

  return [
    {
      rule: "tap-target-size",
      confidence: "medium",
      severity: "serious",
      title: `"${n.name}" reads as interactive but measures only ${n.w}x${n.h}, below the ${floor}px ${platform} floor`,
      evidence: { width: n.w, height: n.h, floor, recommended, platform, floorSource, nodeType: n.type },
      nodeIds: [n.id],
      guidance:
        `Grow the hit area to at least ${floor}x${floor} for ${platform}, or wrap the visual in an invisible frame so the target is large without changing the appearance.`,
    },
  ];
}

/** Every text content in the node's subtree (itself included). */
function subtreeTexts(n: NodeMetrics, c: Ctx): string[] {
  const out: string[] = [];
  const stack: NodeMetrics[] = [n];
  const seen = new Set<string>();
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (seen.has(current.id)) continue;
    seen.add(current.id);
    if (current.text && current.text.content.trim().length > 0) out.push(current.text.content);
    const kids = c.childrenOf.get(current.id);
    if (kids) stack.push(...kids);
  }
  return out;
}

/**
 * True when any text exists in the node's subtree, including itself.
 *
 * Iterative rather than recursive: a 14-deep frame tree would blow the stack
 * otherwise, and this runs on every candidate node.
 */
function subtreeHasText(n: NodeMetrics, c: Ctx): boolean {
  const stack: NodeMetrics[] = [n];
  const seen = new Set<string>();
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (seen.has(current.id)) continue;
    seen.add(current.id);
    if (current.text && current.text.content.trim().length > 0) return true;
    const kids = c.childrenOf.get(current.id);
    if (kids) stack.push(...kids);
  }
  return false;
}

/**
 * A label drawn *beside* a shape rather than inside it.
 *
 * ## Why this exists
 *
 * Hard stress test #10 flagged a green state dot as "colour only" while the word
 * ONLINE sat next to it as a sibling, and a primary action's background
 * rectangle as an unlabelled control while its caption sat beside it. Both are
 * the same mistake in the reviewer: it read one primitive node in isolation and
 * treated the absence of a *descendant* as the absence of a label.
 *
 * In real files a control is a *group* — a background rectangle with a caption
 * layered over it, or a dot with a word beside it. So a sibling text node that
 * sits within the same row (vertically overlapping) and whose centre falls
 * inside the shape's horizontal span counts as the label.
 *
 * The check is deliberately geometric rather than semantic: it does not guess
 * that "ONLINE" describes the dot, only that the two occupy the same row and
 * overlap horizontally. A label far away, in another column, or on a different
 * row is not accepted, so the finding still fires where it should.
 */
function hasSiblingLabel(n: NodeMetrics, c: Ctx): boolean {
  if (!n.parentId) return false;
  const siblings = c.childrenOf.get(n.parentId) ?? [];
  const right = n.x + n.w;
  const centreY = n.y + n.h / 2;
  const LABEL_PADDING = 4;

  for (const s of siblings) {
    if (s.id === n.id) continue;
    if (s.type !== "TEXT" || !s.text) continue;
    if (s.text.content.trim().length === 0) continue;

    const sCentreY = s.y + s.h / 2;
    // Same row: the two verticals overlap by most of the smaller box.
    const overlapY = Math.min(n.y + n.h, s.y + s.h) - Math.max(n.y, s.y);
    const minHeight = Math.min(n.h, s.h);
    if (overlapY <= 0 || overlapY < minHeight * 0.5) continue;

    // Horizontally adjacent or overlapping, with a small tolerance so a label
    // flush to the edge still counts.
    const horizontalGap = Math.max(0, Math.max(n.x - (s.x + s.w), s.x - right));
    if (horizontalGap > LABEL_PADDING * 4) continue;

    // Not a caption for something far above or below this row.
    if (Math.abs(sCentreY - centreY) > Math.max(n.h, s.h)) continue;
    return true;
  }

  // A toggle/switch/checkbox is commonly labelled ABOVE or BELOW itself inside
  // the same row component, which the same-row test rejects (D3: a labelled
  // toggle was reported as icon-only). For those control kinds only, accept a
  // sibling text within a short vertical distance.
  if (/toggle|switch|checkbox|radio/i.test(n.name)) {
    for (const s of siblings) {
      if (s.id === n.id || s.type !== "TEXT" || !s.text) continue;
      if (s.text.content.trim().length === 0) continue;
      const verticalGap = Math.max(0, Math.max(n.y - (s.y + s.h), s.y - (n.y + n.h)));
      if (verticalGap <= Math.max(n.h, s.h) * 1.5) return true;
    }
  }
  return false;
}

/** True when the node is text, or has text, or has a label drawn beside it. */
function hasVisibleLabel(n: NodeMetrics, c: Ctx): boolean {
  return subtreeHasText(n, c) || hasSiblingLabel(n, c);
}

/** A control with no text anywhere inside it or beside it. */
function iconOnlyControl(n: NodeMetrics, c: Ctx): Finding[] {
  if (!looksInteractive(n, c)) return [];
  if (hasVisibleLabel(n, c)) return [];

  return [
    {
      rule: "icon-only-control",
      confidence: "medium",
      severity: "serious",
      title: `"${n.name}" looks interactive but carries no text label`,
      evidence: { nodeType: n.type, size: `${n.w}x${n.h}`, searched: "subtree and adjacent siblings" },
      nodeIds: [n.id],
      guidance:
        "An icon alone is ambiguous to sighted users and invisible to assistive tech. Add a visible label beside or inside it, or at minimum a tooltip and an accessible name.",
    },
  ];
}

/**
 * State communicated by colour alone: a status-ish node with no text.
 *
 * D4: the indicator is inferred from its body first. A small box with a solid,
 * saturated fill and no text of its own is a state swatch whether it is called
 * "Status", "Dot" or "Ellipse 4". The old name regex still contributes, but it
 * is one signal: a name alone cannot make a large empty frame a state
 * indicator, and it never overrides a text label sitting beside the node.
 */
const STATE_NAME = /status|pill|badge|health|state|dot|indicator/i;

function hexRgb(hex: string): { r: number; g: number; b: number } | null {
  const s = hex.trim().replace(/^#/, "");
  const value = s.length === 3 ? s.split("").map((ch) => ch + ch).join("") : s.slice(0, 6);
  if (!/^[0-9a-f]{6}$/i.test(value)) return null;
  const v = parseInt(value, 16);
  return { r: (v >> 16) & 255, g: (v >> 8) & 255, b: v & 255 };
}

/** A flat, opaque, chromatic fill — the paint a state swatch is made of. */
function isSolidSaturatedFill(n: NodeMetrics): boolean {
  if (typeof n.fill !== "string" || n.fill.length === 0) return false;
  if (n.fillKind !== undefined) return false; // gradient/image, not a flat colour
  if (typeof n.fillAlpha === "number" && n.fillAlpha < 0.9) return false;
  const rgb = hexRgb(n.fill);
  if (!rgb) return false;
  const max = Math.max(rgb.r, rgb.g, rgb.b);
  const min = Math.min(rgb.r, rgb.g, rgb.b);
  if (max < 40) return false; // near-black, not a readable state colour
  return (max - min) / max >= 0.2; // greys and near-whites are surfaces, not states
}

function looksLikeStateIndicator(n: NodeMetrics, c: Ctx): boolean {
  if (n.type === "TEXT") return false;
  if (isRuleLike(n)) return false;
  // A node with words beside (or inside) it is not communicating by colour alone.
  if (hasVisibleLabel(n, c)) return false;

  const finite = Number.isFinite(n.w) && Number.isFinite(n.h) && n.w > 0 && n.h > 0;
  // A dot and a pill are both "small": compact height, bounded width. A panel
  // or a band is not, however it is named.
  const small = finite && Math.min(n.w, n.h) >= 4 && n.h <= 48 && n.w <= 200;
  const solid = isSolidSaturatedFill(n);
  const empty = !subtreeHasText(n, c);

  const geometric = small && solid && empty;
  const named = STATE_NAME.test(n.name);
  // A name still needs a body: either a small box or a solid colour to point at.
  return geometric || (named && (small || solid));
}

function colorOnlyState(n: NodeMetrics, c: Ctx): Finding[] {
  if (!looksLikeStateIndicator(n, c)) return [];

  return [
    {
      rule: "color-only-state",
      confidence: "medium",
      severity: "serious",
      title: `"${n.name}" communicates state with no text`,
      evidence: { nodeType: n.type, fill: n.fill ?? null, searched: "subtree and adjacent siblings" },
      nodeIds: [n.id],
      guidance:
        "Colour alone does not survive color-blindness, greyscale or a glance. Put the state in words next to the colour: Healthy, Degraded, Error.",
    },
  ];
}

const MONO_FAMILIES = /mono|menlo|consolas|courier|sFMono|jetbrains|code/i;

/**
 * Whether a string carries information a user has to read.
 *
 * ## Why this exists
 *
 * Issue #11 found a homepage where the reviewer flagged twelve 9px technical
 * labels as too small — correctly, because they were latencies and shard
 * assignments, which are operational data and not decoration. But the rule had no
 * way to tell those from a 9px caption marking a decorative boundary, so the
 * only honest-looking response was to flag every one of them and say nothing
 * about what to change.
 *
 * So text is classified, and the classification decides the minimum. An
 * identifier, a latency, a count or a status is operational: it is read, not
 * glanced at, so it must clear the readable baseline. A caption or a separator
 * label is annotation: it is texture supporting something else, so a smaller size
 * is a legitimate choice and no finding is raised.
 */
type TextRole = "operational" | "annotation";

const OPERATIONAL_HINT =
  /\b\d+(?:\.\d+)?\s*(?:ms|s|%|mb|gb|tb|k|pb|b|f|x)?\b|\d+\s*[×x]\s*[a-z0-9]+|\b(?:ok|error|warn|fail(?:ed)?|online|offline|degraded|healthy|ready|busy|idle|pending|running|stopped|primary|replica|latency|throughput|shards?|nodes?|devices?|cluster|gpu|cpu|vram|ram|memory|tokens?\/s)\b|^\s*[-#]?\s*[a-z]{2,}[-_a-z0-9]*[-_a-z0-9]+\s*$/i;

const ANNOTATION_HINT = /\b(?:axis|caption|legend|figure|table|note|footnote|section|scroll|hint|label|separator|divider|gridline)\b/i;

function classifyTextRole(content: string, name: string): TextRole {
  const text = `${name} ${content}`;
  // An annotation hint wins over an incidental digit: "Grid 12 columns" is a
  // caption, even though it contains a number.
  if (ANNOTATION_HINT.test(text)) return "annotation";
  if (OPERATIONAL_HINT.test(text)) return "operational";
  // A bare short uppercase tag ("ONLINE", "PRIMARY") is state a user reads.
  if (content.length <= 24 && /^[A-Z0-9][A-Z0-9 \-./]*$/.test(content.trim())) return "operational";
  return "annotation";
}

/**
 * Minimum size for a role.
 *
 * Operational data must be readable at 100% zoom with no effort: 11px is the
 * floor the existing rule used. Annotation may go smaller, because it is not
 * meant to be read closely — but it still gets a floor, below which it stops
 * being texture and starts being noise.
 */
const MIN_SIZE: Record<TextRole, number> = { operational: 11, annotation: 9 };

/** Technical text set below the readable minimum for its role. */
function tinyTechnicalText(n: NodeMetrics): Finding[] {
  if (n.type !== "TEXT" || !n.text) return [];
  if (n.text.size === null || n.text.size === undefined) return [];
  if (!n.text.family || !MONO_FAMILIES.test(n.text.family)) return [];

  const content = n.text.content.trim();
  if (content.length === 0) return [];

  const role = classifyTextRole(content, n.name);
  const minimum = MIN_SIZE[role];
  if (n.text.size >= minimum) return [];

  // The recommended size is the floor, not the next step up: the rule reports
  // illegibility, and silently enlarging a layer changes the layout the designer
  // measured.
  const proposed = minimum;

  return [
    {
      rule: "tiny-technical-text",
      confidence: role === "operational" ? "high" : "low",
      severity: role === "operational" ? "serious" : "minor",
      title:
        role === "operational"
          ? `Operational text at ${n.text.size}px is below the readable minimum of ${minimum}px`
          : `Annotation text at ${n.text.size}px is below the ${minimum}px floor for its role`,
      evidence: {
        size: n.text.size,
        family: n.text.family,
        minimum,
        role,
        reasoning:
          role === "operational"
            ? "this text carries data a user has to read, not decoration"
            : "this text annotates something else, so a smaller size is a legitimate choice",
        content: content.slice(0, 40),
      },
      nodeIds: [n.id],
      // A concrete fix rather than advice. The previous rule had no operation at
      // all, which is why the repair loop skipped all twelve of them.
      suggestedOperations: validated([{ type: "setTextStyle", target: n.id, fontSize: proposed }]),
      guidance:
        role === "operational"
          ? `Raise this to ${proposed}px. It is ${content.slice(0, 30)}, which a user has to read — at ${n.text.size}px it is texture, not information.`
          : `This is annotation, so ${n.text.size}px is defensible down to ${minimum}px. If it must stay smaller, consider removing it.`,
    },
  ];
}

/**
 * The card-wall failure mode (FigDes §21).
 *
 * Counts bordered rectangles (frames/rectangles/components with both a fill and
 * a stroke or a radius that reads as a card) and measures their share of the
 * canvas. Peer cards — same parent, similar size, in a plain container — trigger
 * the warning the spec asks for: convert a cluster into a visual field, chart,
 * topology or open composition.
 *
 * Semantic exclusions (quality-reliability P0, made structural in D4): members
 * of topology fields, inspectors, rails, panels, bands and graphs are structure,
 * not peer cards. The old test was the container's *name*, so renaming a
 * topology changed the verdict. Structure is durable: a field scatters card
 * sizes and mixes non-card children (routes, labels, dots), while a KPI wall
 * repeats equal boxes. The name is kept only to tip an ambiguous case.
 *
 * A warning, never a failure: sometimes the screen genuinely is a card grid,
 * and a critic that fails those is a critic that gets ignored.
 */
const EXEMPT_CARD_CONTAINERS = /topolog|map|field|graph|inspector|rail|panel|band|decision|primary-visual|hero|status-rail|split-view|cluster-field|instrument-rail/i;

/**
 * Whether a container reads as structured furniture (a field, inspector, rail)
 * rather than a wall of peer cards.
 *
 * Structural signals decide: card-like children of *differing* sizes mean a
 * diagram/inspector layout, and non-card children (vectors, lines, text, dots)
 * mean the container holds drawing, not just cards. The name only settles the
 * ambiguous case of a small, equal-sized group inside an auto-layout row.
 */
function isStructureContainer(parent: NodeMetrics | undefined, children: NodeMetrics[]): boolean {
  if (!parent) return false;
  const cardish = children.filter(
    (ch) => ch.w > 40 && ch.h > 24 && ((ch.stroke !== undefined && ch.stroke !== null) || (typeof ch.radius === "number" && ch.radius >= 4)),
  );
  const sizeBuckets = new Set(cardish.map((ch) => `${Math.round(ch.w / 8)}x${Math.round(ch.h / 8)}`));
  const mixedSizes = cardish.length >= 2 && sizeBuckets.size >= 2;
  // Drawing primitives (routes, rules, dots) mean the container holds a diagram,
  // not just cards. A single heading text does not: that would exempt every
  // dashboard whose content frame has a title above its KPI grid.
  const hasDrawingChildren = children.some((ch) => ch.type === "VECTOR" || ch.type === "LINE" || ch.type === "ELLIPSE");
  const autoLayout = parent.layoutMode !== undefined && parent.layoutMode !== "NONE";
  const nameSaysStructure = EXEMPT_CARD_CONTAINERS.test(parent.name);

  if (mixedSizes || hasDrawingChildren) return true;
  // Tiebreak only: an equal-sized group is ambiguous, so a name that says
  // field/inspector can settle it when the group is small or laid out.
  return nameSaysStructure && (autoLayout || cardish.length <= 2);
}

function cardWall(n: NodeMetrics, c: Ctx): Finding[] {
  // One screen, one verdict: only the top-level frame is judged, so a file
  // with five screens produces five findings, not five hundred.
  if (n.depth !== 0 || (n.type !== "FRAME" && n.type !== "COMPONENT")) return [];

  const canvasArea = Math.max(1, n.w * n.h);
  const cards: NodeMetrics[] = [];
  const stack: NodeMetrics[] = [n];
  const seen = new Set<string>();

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (seen.has(current.id)) continue;
    seen.add(current.id);

    const isCard =
      (current.type === "FRAME" || current.type === "RECTANGLE" || current.type === "COMPONENT" || current.type === "INSTANCE") &&
      current.id !== n.id &&
      ((current.stroke !== undefined && current.stroke !== null) || (typeof current.radius === "number" && current.radius >= 4)) &&
      current.w > 40 &&
      current.h > 24;
    if (isCard) {
      const parent = current.parentId ? c.byId.get(current.parentId) : undefined;
      const siblings = parent ? (c.childrenOf.get(parent.id) ?? []) : [];
      if (!isStructureContainer(parent, siblings)) cards.push(current);
    }

    const kids = c.childrenOf.get(current.id);
    if (kids) stack.push(...kids);
  }

  if (cards.length < 3) return [];

  // Peers share a parent AND a size: three lookalikes in one container is a
  // wall; three lookalikes scattered across regions — or three differently
  // sized layout regions — is a system.
  const byParentSize = new Map<string, NodeMetrics[]>();
  for (const card of cards) {
    const key = `${card.parentId ?? ""}|${Math.round(card.w / 8)}x${Math.round(card.h / 8)}`;
    byParentSize.set(key, [...(byParentSize.get(key) ?? []), card]);
  }
  let peers: NodeMetrics[] = [];
  let peerParent = "";
  for (const group of byParentSize.values()) {
    if (group.length >= 3 && group.length > peers.length) {
      peers = group;
      peerParent = group[0]?.parentId ?? "";
    }
  }
  if (peers.length < 3) return [];

  const cardArea = peers.reduce((a, card) => a + card.w * card.h, 0);
  const share = cardArea / canvasArea;
  if (share < 0.4) return [];

  const parentName = peerParent ? (c.byId.get(peerParent)?.name ?? peerParent) : "screen";
  // Semantic downgrade (P1 false-positive fix): peers with distinct labels are
  // distinct objects (devices, models, rows) — not a generic peer-card wall.
  // A true SaaS wall repeats the same metric-card shape AND the same kind of
  // content; topology/inspector members differ by label, stroke or content.
  const peerTexts = new Set(
    peers.flatMap((p) => {
      const kids = c.childrenOf.get(p.id) ?? [];
      const own = c.byId.get(p.id)?.text?.content?.trim() ?? "";
      const kidTexts = kids.map((k) => k.text?.content?.trim() ?? "").filter((t) => t.length > 0);
      return [...(own ? [own.slice(0, 40)] : []), ...kidTexts.map((t) => t.slice(0, 40))];
    }),
  );
  const distinctContent = peerTexts.size >= peers.length;
  return [
    {
      rule: "card-wall",
      confidence: distinctContent ? "low" : "medium",
      severity: "minor",
      title: `${peers.length} bordered cards cover ${Math.round(share * 100)}% of the screen${distinctContent ? " (distinct content — likely structured members, not peers)" : ""}`,
      evidence: { cards: peers.length, areaShare: Math.round(share * 100), peerParent: parentName, peerIds: peers.slice(0, 6).map((card) => card.id).join(","), distinctLabels: peerTexts.size },
      nodeIds: peers.slice(0, 12).map((card) => card.id),
      guidance:
        "Consider converting one card cluster into a visual field, chart, topology, or open composition. Cards are containers, not content.",
    },
  ];
}

/**
 * A structural rule rather than a duplicated object.
 *
 * A 1px divider, a column guide or a hairline separator is *supposed* to repeat
 * identically — that repetition is the rhythm. Hard stress test #10 reported a
 * table's row separators as "3 identical children", which is the reviewer
 * mistaking a table for three copies of something.
 *
 * Identified by shape, not by name, because a designer names the rows "Row 1",
 * "Row 2", "Row 3" and leaves the rules named "Line". A rule is anything that
 * spans most of its container's width while being too thin to carry content.
 */
/**
 * A repeated piece of row furniture rather than a duplicated object.
 *
 * A device list repeats one green status dot and the word ONLINE per row. That
 * repetition is the design: the dot means the same thing in every row, so making
 * it different in one row would be the defect. Reporting those as duplicates
 * pushes a designer to break the rhythm, and the live retest found exactly that —
 * two duplicate-sibling groups on the homepage, both intentional row furniture.
 *
 * Identified by role and scale, not by name alone, because a designer labels rows
 * "Row 1", "Row 2", "Row 3" and leaves the furniture named "Status Dot" or
 * nothing. The distinguishing property is that the node communicates state
 * rather than content: it is small relative to its parent, or it is a short
 * repeated label.
 */
function isRowFurniture(s: NodeMetrics, parentWidth: number, parentHeight: number): boolean {
  // Explicit intent, when the layer says so.
  if (INDICATOR_NAME.test(s.name)) return true;

  // A short, repeated text label next to a status is furniture: "ONLINE",
  // "HEALTHY", "READY". Long prose is content, and three identical paragraphs are
  // worth a second look.
  if (s.type === "TEXT" && s.text?.content) {
    const content = s.text.content.trim();
    if (content.length > 0 && content.length <= 16) return true;
  }

  // Small relative to its container. An indicator is a sliver of the row it sits
  // in — a status dot is typically under a tenth of the row's shorter side.
  // The threshold is deliberately tight: at a quarter, three 100px rectangles in
  // a 400px frame qualified as furniture and the rule stopped catching real
  // duplicates, which is the worse failure of the two.
  const smallerSide = Math.min(s.w, s.h);
  if (smallerSide > 0 && parentWidth > 0 && parentHeight > 0) {
    if (smallerSide <= Math.min(parentWidth, parentHeight) * 0.12) return true;
  }
  return false;
}

const INDICATOR_NAME = /status|pill|badge|health|state|dot|indicator|chip|led|online|offline/i;

function isStructuralSeparator(s: NodeMetrics, parentWidth: number): boolean {
  const thinEnough = s.h <= 2 || s.w <= 2;
  const spansContainer = parentWidth > 0 && s.w >= parentWidth * 0.6;
  const nameSaysSo = /divider|separator|rule|stroke|hairline|guide|border|spacer/i.test(s.name);
  const noContent = !s.text?.content?.trim();
  return noContent && (nameSaysSo || (thinEnough && spansContainer));
}

/** Siblings identical in type, size, fill and content. */
function duplicateSiblings(n: NodeMetrics, c: Ctx): Finding[] {
  const siblings = c.childrenOf.get(n.id);
  if (!siblings || siblings.length < 3) return [];

  // Separators are excluded before grouping: a table's rules are not copies of
  // an object, so counting them here only ever produces a false positive.
  const candidates = siblings.filter((s) => !isStructuralSeparator(s, n.w));
  if (candidates.length < 3) return [];

  const groups = new Map<string, NodeMetrics[]>();
  for (const s of candidates) {
    // Stroke and descendant text are part of identity: nodes that differ by
    // health ring or by label are distinct objects, not copies. Without this,
    // every topology map flagged its machines as duplicates.
    const kids = c.childrenOf.get(s.id) ?? [];
    const kidText = kids.map((k) => k.text?.content ?? "").filter((t) => t.length > 0).join("|").slice(0, 120);
    const stroke = s.stroke?.hex !== undefined ? `${s.stroke.hex}/${s.stroke.weight ?? 0}` : "-";
    const key = `${s.type}|${round2(s.w)}x${round2(s.h)}|${s.fill ?? "-"}|${stroke}|${s.text?.content || kidText || "-"}`;
    const g = groups.get(key);
    if (g) g.push(s);
    else groups.set(key, [s]);
  }

  const out: Finding[] = [];
  for (const group of groups.values()) {
    if (group.length < 3) continue;
    // Repeating a piece of row furniture is the design, not a copy-paste error.
    // Every member must be furniture: one real card among three dots is a finding,
    // three dots among three dots is a list.
    if (group.every((s) => isRowFurniture(s, n.w, n.h))) continue;
    const first = group[0]!;
    out.push({
      rule: "duplicate-siblings",
      confidence: "medium",
      severity: "minor",
      title: `${group.length} identical children in "${n.name}"`,
      evidence: {
        count: group.length,
        size: `${first.w}x${first.h}`,
        fill: first.fill ?? null,
        content: first.text?.content ?? null,
        parentName: n.name,
      },
      nodeIds: group.map((g) => g.id),
      guidance:
        "These look like copies of the same thing. Promote one to a component and replace the rest with instances, or delete the ones you do not need.",
    });
  }
  return out;
}

/**
 * Inconsistent stroke weights across sibling vector artwork.
 *
 * A logo family or diagram set drawn on one stroke system uses one or two
 * weights; five distinct hairlines across six siblings reads as accidental.
 * Parent-level (runs once per parent with 2+ stroked vectors) so a single
 * finding names the family, not six findings naming six vectors.
 */
function vectorStrokeSystem(n: NodeMetrics, c: Ctx): Finding[] {
  const siblings = c.childrenOf.get(n.id);
  if (!siblings) return [];
  const stroked = siblings.filter(
    (s) => (s.type === "VECTOR" || s.type === "BOOLEAN_OPERATION") && typeof s.stroke?.weight === "number",
  );
  if (stroked.length < 2) return [];
  const weights = [...new Set(stroked.map((s) => Math.round((s.stroke?.weight ?? 0) * 100) / 100))].sort((a, b) => a - b);
  if (weights.length <= 2) return [];
  return [
    {
      rule: "vector-stroke-system",
      confidence: "medium",
      severity: "minor",
      title: `${stroked.length} sibling vectors use ${weights.length} stroke weights (${weights.join(", ")})`,
      evidence: { vectors: stroked.length, weights: weights.join(", "), parentName: n.name },
      nodeIds: stroked.map((s) => s.id),
      guidance:
        "Unify the family on one stroke system (e.g. grid/4 regular, grid/8 hairline). Consistent strokes are what make separate marks read as one logo.",
    },
  ];
}

/**
 * Repeating slide-sized siblings with identical child counts.
 *
 * A deck where every 1920x1080 sibling holds the same structure is N copies
 * of one layout, not a narrative. Fires once per parent of slide-sized frames
 * so the fix is aimed at the deck, not at one slide.
 */
function repeatingSlideLayout(n: NodeMetrics, c: Ctx): Finding[] {
  const siblings = c.childrenOf.get(n.id);
  if (!siblings) return [];
  const slides = siblings.filter((s) => (s.type === "FRAME" || s.type === "SLIDE") && Math.abs(s.w - 1920) < 4 && Math.abs(s.h - 1080) < 4);
  if (slides.length < 3) return [];
  const childCounts = slides.map((s) => c.childrenOf.get(s.id)?.length ?? 0);
  const first = childCounts[0];
  if (first === undefined || !childCounts.every((v) => v === first)) return [];
  return [
    {
      rule: "repeating-slide-layout",
      confidence: "low",
      severity: "minor",
      title: `${slides.length} slides share the same structure (${first} children each)`,
      evidence: { slides: slides.length, childrenEach: first },
      nodeIds: slides.map((s) => s.id),
      guidance:
        "Vary the compositions across the arc: title, split, diagram, evidence, action. A deck is a sequence, and repetition flattens the narrative.",
    },
  ];
}

/**
 * More than three font families in one file (report §18 governance).
 *
 * A file-wide finding carried once by the first text node in document order:
 * three families is a system, four is the start of drift. Mixed-font nodes are
 * skipped rather than counted as a family, because "mixed" is a measurement
 * limit, not a typeface.
 */
function fontFamilyCount(n: NodeMetrics, c: Ctx): Finding[] {
  if (n.type !== "TEXT") return [];
  const byFamily = new Map<string, string[]>();
  for (const [id, m] of c.byId) {
    if (m.type !== "TEXT" || !m.text?.family) continue;
    if (m.text.family === "mixed") continue;
    const list = byFamily.get(m.text.family) ?? [];
    if (list.length < 12) list.push(id);
    byFamily.set(m.text.family, list);
  }
  if (byFamily.size <= 3) return [];
  const first = [...c.byId.values()].find((m) => m.type === "TEXT");
  if (!first || first.id !== n.id) return [];
  return [
    {
      rule: "font-family-count",
      confidence: "high",
      severity: "minor",
      title: `${byFamily.size} font families in one file (${[...byFamily.keys()].join(", ")})`,
      evidence: { families: [...byFamily.keys()].join(", "), count: byFamily.size },
      nodeIds: [...byFamily.values()].flat().slice(0, 12),
      guidance:
        "Consolidate on at most three families (display, body, mono). Extra families are usually pasted-in components that never got re-styled.",
    },
  ];
}

/** True when the node is a button by name or by component ancestry. */
function isButtonLike(m: NodeMetrics, c: Ctx): boolean {
  if (/button/i.test(m.name)) return true;
  if (m.type === "INSTANCE" && m.instanceOf) {
    const main = c.byId.get(m.instanceOf);
    if (main && /button/i.test(main.name) && (main.type === "COMPONENT" || main.type === "COMPONENT_SET")) return true;
  }
  return false;
}

/** True when a component-set (variants, not screen buttons) sits overhead. */
function insideComponentSet(m: NodeMetrics, c: Ctx): boolean {
  let current: NodeMetrics | undefined = m;
  const seen = new Set<string>();
  while (current?.parentId && !seen.has(current.parentId)) {
    seen.add(current.parentId);
    const parent = c.byId.get(current.parentId);
    if (!parent) break;
    if (parent.type === "COMPONENT_SET") return true;
    current = parent;
  }
  return false;
}

/**
 * More than five buttons on one screen (report §18 governance).
 *
 * Emitted once per topmost scanned tree so a six-button screen yields one
 * finding, not six. Variant sets are excluded: six variants of one button are
 * a component, not six competing actions.
 */
function buttonOverload(n: NodeMetrics, c: Ctx): Finding[] {
  let top: NodeMetrics = n;
  const seen = new Set<string>();
  while (top.parentId && c.byId.has(top.parentId) && !seen.has(top.parentId)) {
    seen.add(top.parentId);
    top = c.byId.get(top.parentId)!;
  }
  if (top.id !== n.id) return [];

  const buttons: string[] = [];
  // Visited set, like every other tree walk in this file. A metrics payload can
  // name a node as its own parent — which a root node with a stale parentId does
  // — and an unguarded recursion over that is a stack overflow in the middle of
  // a review, reported as a crash rather than as a defect.
  const visited = new Set<string>();
  const visit = (m: NodeMetrics): void => {
    if (visited.has(m.id)) return;
    visited.add(m.id);
    if (isButtonLike(m, c) && !insideComponentSet(m, c) && buttons.length < 12) buttons.push(m.id);
    for (const child of c.childrenOf.get(m.id) ?? []) visit(child);
  };
  visit(top);
  if (buttons.length <= 5) return [];
  return [
    {
      rule: "button-overload",
      confidence: "medium",
      severity: "minor",
      title: `${buttons.length} buttons compete on "${top.name}"`,
      evidence: { buttons: buttons.length, screenName: top.name },
      nodeIds: buttons,
      guidance:
        "More than five buttons on one screen means no clear primary action. Promote one to primary, demote the rest to quiet links, or move secondary actions behind the primary flow.",
    },
  ];
}

/* -------------------------------------------------------------------------- */
/* Route / label collisions                                                     */
/* -------------------------------------------------------------------------- */

/** Layer names that identify a connector rather than a decorative rule. */
const ROUTE_NAME = /\broute|connector|connection|\blink\b|\bedge\b|\btrace\b|\bspan\b|\bwire\b|\bpath\b/i;
/**
 * Layer names that identify a decoration rather than a connection.
 *
 * A topology's background grid, a divider, a hairline and a field's
 * background are all long and flat, and all of them sit under content. A
 * device label that crosses a grid line is not "annotation for the
 * connection" — the grid is not a connection, and the label was never
 * claiming to be.
 */
const DECORATION_NAME = /\bgrid|divider|separator|underline|hairline|background\b|\bborder\b|\bstroke\b|\brule\b/i;
/** Types a drawn connection can take in Figma. */
const ROUTE_TYPES = new Set(["VECTOR", "LINE", "ELLIPSE", "FRAME", "RECTANGLE", "VECTOR_NETWORK"]);

/**
 * What a shape *is*, in the review's terms.
 *
 * The reviewer has to tell a topology connector from a search field, a card
 * and a background, because a placeholder inside a search field is the field's
 * *content* and a label sitting on a connector is a collision. Reading every
 * long, flat rectangle as a connector is what made the search field's
 * placeholder a "serious text-route-collision": the field is 320x32, which is
 * a 10:1 aspect ratio, and the aspect ratio was the only signal the rule had.
 */
export type SurfaceRole = "connector" | "input" | "card" | "background" | "shape";

/**
 * Classifies a shape by how it is built.
 *
 * The order matters: a name that says "route" wins, because a designer
 * labelling something "Route A/B" has told us what it is, and a vector is a
 * vector. Only then does the geometry decide, and the geometry is strict about
 * *thinness*: a route is a line, and a line is thin in absolute terms.
 */
export function surfaceRole(m: NodeMetrics, parent?: NodeMetrics): SurfaceRole {
  if (m.type === "VECTOR" || m.type === "LINE" || m.type === "VECTOR_NETWORK") return "connector";
  if (!ROUTE_TYPES.has(m.type)) return "shape";
  if (ROUTE_NAME.test(m.name)) return "connector";
  // A named decoration is a decoration, whatever its proportions: a
  // topology's grid lines are long and flat, and a device label that crosses
  // one is not annotating a connection.
  if (DECORATION_NAME.test(m.name)) return "shape";

  const long = Math.max(m.w, m.h);
  const thin = Math.min(m.w, m.h);
  // A drawn line: long and thin in absolute terms. Twelve pixels is the
  // ceiling, because a search field, a divider and a route are all "long and
  // flat" — and only one of them is a connection.
  if (long >= 100 && thin <= 12) return "connector";
  if (long >= 100 && long / Math.max(1, thin) >= 8 && thin <= 4) return "connector";

  // An input: a bordered, shallow surface. The border is what makes it a
  // field rather than a card.
  if ((m.type === "RECTANGLE" || m.type === "FRAME") && m.stroke !== undefined && m.h >= 16 && m.h <= 72) return "input";
  // A card: a filled, rounded surface.
  if ((m.type === "RECTANGLE" || m.type === "FRAME") && (m.radius ?? 0) > 0 && m.fill) return "card";
  // A background: a large flat surface behind everything in its parent.
  if (
    (m.type === "RECTANGLE" || m.type === "FRAME") &&
    m.stroke === undefined &&
    (m.radius ?? 0) === 0 &&
    parent !== undefined &&
    m.w >= parent.w * 0.8 &&
    m.h >= parent.h * 0.8
  ) {
    return "background";
  }
  return "shape";
}

/**
 * A node that reads as a route line rather than as a shape.
 *
 * Kept as the narrow question the collision rule asks: is this sibling a
 * connection? A topology connection is long, thin and mostly one axis. That is
 * a stronger signal than the layer name: FigDes emits connectors as
 * `createVector` nodes called "Vector", so name matching alone would miss every
 * line it drew itself. A name that says "route" still counts even for a short
 * one, because a designer labelling something "Route A/B" has told us what it
 * is.
 */
function isRouteLine(m: NodeMetrics, parent?: NodeMetrics): boolean {
  return surfaceRole(m, parent) === "connector";
}

/**
 * Whether a box sits *inside* another one.
 *
 * The search field's placeholder is inside the field, and a card's title is
 * inside the card. That is the content of a surface, not a collision with it.
 */
function contains(outer: NodeMetrics, inner: NodeMetrics): boolean {
  return (
    inner.x >= outer.x - 0.5 &&
    inner.y >= outer.y - 0.5 &&
    inner.x + inner.w <= outer.x + outer.w + 0.5 &&
    inner.y + inner.h <= outer.y + outer.h + 0.5
  );
}

/**
 * Whether a node is a rule rather than a control.
 *
 * A divider, a hairline and a topology's link are all flat and thin, and all
 * of them can be named with a word the interactive pattern matches - "Node link
 * left", "Quick action divider". They cannot be pressed, they cannot be
 * tabbed to, and reporting them as unlabelled controls or as too-small tap
 * targets is a false positive that buries the real ones.
 */
function isRuleLike(n: NodeMetrics): boolean {
  if (n.type === "TEXT" || n.type === "GROUP") return false;
  // A rule is thin: a control has a body.
  if (Math.min(n.w, n.h) > 6) return false;
  // And it is flat: a rule is wider than it is tall, or taller than wide.
  if (Math.max(n.w, n.h) < 40) return false;
  return true;
}

/** Area of the overlap between two boxes, or 0 when they do not touch. */
function overlapArea(a: NodeMetrics, b: NodeMetrics): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/**
 * A label sitting across a route line.
 *
 * This is the defect the live render kept showing and no rule could see: on
 * a live cluster-routing test frame, the Mac mini's "MEMORY TOO LOW" warning
 * sat directly on the topology's horizontal route, so it read as route
 * annotation rather than as a warning about the machine. The reviewer returned
 * twelve text-style notes and nothing about it, because nothing was measuring
 * whether a label and a line occupied the same pixels (issue #12, B3 and the
 * render note: "warning placement and route-label collision need fixing").
 *
 * Reported on the label, since the label is what has to move: a line is usually
 * the one thing in a topology that must stay put.
 *
 * Confidence is medium rather than high because "reads as annotation" is a
 * judgement; the *geometry* — they overlap — is measured, and that is stated in
 * the evidence so the finding can be argued with rather than taken on trust.
 */
function textRouteCollision(n: NodeMetrics, c: Ctx): Finding[] {
  if (n.type !== "TEXT" || !n.text) return [];
  if (n.text.content.trim().length === 0) return [];
  const siblings = c.childrenOf.get(n.parentId ?? "");
  if (!siblings || siblings.length < 2) return [];

  const hits: Array<{ route: NodeMetrics; area: number }> = [];
  for (const s of siblings) {
    if (s.id === n.id) continue;
    const role = surfaceRole(s, c.byId.get(s.parentId ?? ""));
    // Only a real connection can collide with a label. An input, a card or a
    // background is a surface the label may legitimately sit inside: the
    // placeholder in a search field is the field's content, and reporting it
    // as a collision is a false positive that trains people to ignore the
    // rule.
    if (role !== "connector") continue;
    // The line has to pass *through* the label, not graze its edge.
    //
    // Testing for depth of overlap is wrong for exactly the case that matters: a
    // 2px route crossing a 16px label shares only 2px vertically, which is the
    // whole reason the first version of this rule never fired. What separates a
    // collision from a neighbour is whether the line's centre falls within the
    // label's vertical span and then runs along it - the label is *on* the line.
    const lineCentre = s.h <= s.w ? s.y + s.h / 2 : s.x + s.w / 2;
    const withinSpan = s.h <= s.w ? lineCentre >= n.y && lineCentre <= n.y + n.h : lineCentre >= n.x && lineCentre <= n.x + n.w;
    if (!withinSpan) continue;
    const overlapAlong = s.h <= s.w
      ? Math.min(n.x + n.w, s.x + s.w) - Math.max(n.x, s.x)
      : Math.min(n.y + n.h, s.y + s.h) - Math.max(n.y, s.y);
    if (overlapAlong < n.w * 0.5 && overlapAlong < n.h * 0.5) continue;
    const area = overlapArea(n, s);
    if (area <= 0) continue;
    hits.push({ route: s, area });
  }
  if (hits.length === 0) return [];

  hits.sort((a, b) => b.area - a.area);
  const worst = hits[0]!.route;
  return [
    {
      rule: "text-route-collision",
      confidence: "medium",
      severity: "serious",
      title: `"${n.text.content.slice(0, 40)}" sits across the route line "${worst.name}"`,
      evidence: {
        labelId: n.id,
        labelBox: `${Math.round(n.w)}x${Math.round(n.h)} at (${Math.round(n.x)}, ${Math.round(n.y)})`,
        routeId: worst.id,
        routeType: worst.type,
        routeBox: `${Math.round(worst.w)}x${Math.round(worst.h)} at (${Math.round(worst.x)}, ${Math.round(worst.y)})`,
        overlapPx2: Math.round(hits[0]!.area),
        collidingRoutes: hits.length,
        collision: { type: "label-over-route", involvedIds: [n.id, worst.id], intent: "accidental", classification: "text across a route line" },
        reasoning:
          "the label's box and the route's box occupy the same pixels, so the label reads as annotation for the connection rather than as information about the node it belongs to",
      },
      nodeIds: [n.id, worst.id],
      guidance:
        "Move the label clear of the route — above or below the line, or beside its own node — or give it a surface so it separates from the line behind it. Do not move the route: it is the one element in a topology whose position carries meaning.",
    },
  ];
}

/** Climb guard: a corrupt parent chain cannot hang the engine. */
const ROOT_BOX_MAX_DEPTH = 64;

/**
 * Composes a node's parent-local box into the scan's root-relative space.
 *
 * Issue #30's metrics report x/y parent-local (see NodeMetrics.coordSpace), so
 * two text layers in different subtrees cannot be compared directly — a label
 * at (4, 4) inside one card and a value at (4, 4) inside another are 600px
 * apart in reality. Summing each ancestor's parent-local offset up the
 * `parentId` chain puts both boxes in one frame.
 *
 * The chain ends at the scan cut: the first parent that is not in the metrics
 * map (the scan root's own parent lies outside the scan). That cut id is part
 * of the result, because two boxes are only comparable when their chains were
 * cut at the SAME unknown ancestor — a cut at a different unknown node means
 * the two climbed boxes still live in different frames, and comparing them
 * would invent overlaps. Fail-open: skip the pair, never report it.
 */
function composedRootBox(n: NodeMetrics, c: Ctx): { x: number; y: number; w: number; h: number; cut: string } {
  let x = n.x;
  let y = n.y;
  let parentId = n.parentId;
  let cut = "";
  let depth = 0;
  while (typeof parentId === "string" && parentId.length > 0 && depth++ < ROOT_BOX_MAX_DEPTH) {
    const p = c.byId.get(parentId);
    if (!p) {
      cut = parentId;
      break;
    }
    x += p.x;
    y += p.y;
    parentId = p.parentId;
  }
  return { x, y, w: n.w, h: n.h, cut };
}

/**
 * Two stacked headline/text lines whose line-boxes overlap only by font slack.
 *
 * A text node's box is its line-box (ascent + descent), not its glyph ink: two
 * stacked lines at a tight leading routinely overlap by a few px in box terms
 * while the ink itself never touches. That slack is not a collision, so both
 * overlap rules skip the pair when the boxes overlap almost fully across the
 * width (>=80% of the narrower line) but only a small fraction of a line
 * height vertically (<=35% of the smaller font size, 2px floor). A genuine
 * collision — overlapH a large fraction of the line height — still fires.
 */
function adjacentTextLines(
  a: { w: number; h: number; text?: { size?: number | null } | null },
  b: { w: number; h: number; text?: { size?: number | null } | null },
  overlapW: number,
  overlapH: number,
): boolean {
  const sizeA = a.text?.size;
  const sizeB = b.text?.size;
  if (typeof sizeA !== "number" || typeof sizeB !== "number" || !(sizeA > 0) || !(sizeB > 0)) return false;
  if (overlapW < 0.8 * Math.min(a.w, b.w)) return false;
  return overlapH <= Math.max(2, 0.35 * Math.min(sizeA, sizeB));
}

/**
 * Text lying over text, across subtrees (defect fix: nothing measured this).
 *
 * The live render kept showing it and no rule could see it: a "MEMORY TOO
 * LOW"-style value drawn on top of a machine's hostname reads as one string,
 * so both texts are unreadable. `sibling-region-overlap` already catches
 * text-on-text when the two layers share a parent; this rule is for the missed
 * half — text in one stack over text in another (a fill-region value over a
 * titled body, a badge over a hero). It composes both boxes with
 * `composedRootBox` and reports the genuine pixel overlap.
 *
 * Guidance-only, by design: no `suggestedOperations`. Two overlapping text
 * layers are usually an accident, but they can also be a deliberate overlay
 * (a watermark, a count badge pinned over a title) — the geometry without the
 * intent, so the fix belongs to a human (or a model acting on the guidance),
 * not to an auto-fix.
 */
function textCollision(n: NodeMetrics, c: Ctx): Finding[] {
  if (n.type !== "TEXT" || !n.text || n.text.content.trim().length === 0) return [];
  if (!(n.w > 0) || !(n.h > 0)) return [];

  const a = composedRootBox(n, c);
  const aArea = a.w * a.h;

  const hits: Array<{ other: NodeMetrics; overlapW: number; overlapH: number; coverage: number }> = [];
  for (const s of c.byId.values()) {
    // Each pair is emitted once, from the lexicographically first id: the
    // engine visits every node, so without this both sides would report the
    // same collision as two findings about two positions.
    if (s.id <= n.id) continue;
    if (s.type !== "TEXT" || !s.text || s.text.content.trim().length === 0) continue;
    if (!(s.w > 0) || !(s.h > 0)) continue;
    // Same-parent overlap is sibling-region-overlap's case (it knows the paint
    // order and containment nuance); this rule covers only cross-subtree pairs.
    if (s.parentId === n.parentId) continue;
    const b = composedRootBox(s, c);
    if (b.cut !== a.cut) continue;
    const overlapW = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
    const overlapH = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    // An edge shared to within a pixel is how adjacent labels are built; a
    // graze narrower than that on either axis is rounding, not a collision.
    if (overlapW <= 1 || overlapH <= 1) continue;
    // Stacked lines whose line-boxes overlap only by ascent/descent slack
    // (few px, ink clear) are adjacent lines, not a cross-subtree collision.
    if (adjacentTextLines({ w: a.w, h: a.h, text: n.text }, { w: b.w, h: b.h, text: s.text }, overlapW, overlapH)) continue;
    const bArea = b.w * b.h;
    if (aArea <= 0 || bArea <= 0) continue;
    const coverage = (overlapW * overlapH) / Math.min(aArea, bArea);
    hits.push({ other: s, overlapW, overlapH, coverage });
  }
  if (hits.length === 0) return [];

  hits.sort((p, q) => q.coverage - p.coverage);
  const worst = hits[0]!;
  const serious = worst.coverage > 0.15;
  const label = n.text.content.trim().slice(0, 40);
  const otherLabel = worst.other.text!.content.trim().slice(0, 40);
  return [
    {
      rule: "text-collision",
      confidence: "high",
      severity: serious ? "serious" : "minor",
      title: `"${label}" overlaps text "${otherLabel}"${serious ? ` (covers ${Math.round(worst.coverage * 100)}% of it)` : ""}`,
      evidence: {
        textIds: `${n.id} + ${worst.other.id}`,
        composedBoxes: {
          [n.id]: `${Math.round(a.w)}x${Math.round(a.h)} at root(${Math.round(a.x)}, ${Math.round(a.y)})`,
          [worst.other.id]: `${Math.round(worst.other.w)}x${Math.round(worst.other.h)} at root(${Math.round(worst.other.x)}, ${Math.round(worst.other.y)})`,
        },
        overlapPx: { width: Math.round(worst.overlapW), height: Math.round(worst.overlapH) },
        coverage: Number(worst.coverage.toFixed(3)),
        collidingTexts: hits.length,
        collision: { type: "text-over-text", involvedIds: [n.id, worst.other.id], intent: "accidental", classification: serious ? "one text covers most of another" : "text boxes share pixels" },
        reasoning:
          "the two text layers occupy the same pixels, so neither can be read — this came from different parents, which is why the sibling checks could not see it",
      },
      nodeIds: [n.id, worst.other.id],
      guidance:
        "These two texts cannot both be read. Move one clear of the other, give each a surface, restack the region in auto-layout, or delete whichever is redundant. Advisory only — a deliberate overlay (badge, watermark) is a legitimate exception.",
    },
  ];
}

/**
 * Two sibling regions covering each other.
 *
 * A region declared `{ width: "fill", right: N }` measures from wherever it was
 * positioned, and nothing in the program says it has to start after a sibling
 * that already occupies the left edge. So a 220px nav rail and a `fill` region
 * both resolve to x=0 and sit on top of each other. The compiler is right —
 * it did exactly what it was told — and the result is a screen whose primary
 * visual is buried under its own navigation (issue L06: on the applied frame
 * all three device nodes rendered inside the dark rail).
 *
 * `overflow` cannot see this, and the reason is structural rather than a gap in
 * its logic: it asks whether a node leaves its parent, and a region inside its
 * parent by definition cannot. The failure is a sibling relationship, and only a
 * sibling rule can express it.
 *
 * Backdrops are the one legitimate overlap, and they are told apart by paint
 * order rather than by geometry: a full-bleed surface drawn first is what the
 * rest of the screen sits on. Anything painted after and covering it is not a
 * backdrop, it is an accident.
 *
 * Severity follows how much is hidden. An overlap smaller than a hairline is
 * rounding; one that swallows a meaningful fraction of the covered region is
 * serious, because content is genuinely unreachable behind it.
 */
function siblingRegionOverlap(n: NodeMetrics, c: Ctx): Finding[] {
  // Two text layers sharing the same pixels is a collision on its own: a
  // label drawn on top of another label has no surface that explains it. So
  // text is a candidate too, but only against other text - a text inside a
  // surface is that surface's content, which is the containment case and not
  // a defect.
  const isRegion = n.type === "FRAME" || n.type === "COMPONENT" || n.type === "INSTANCE";
  const isText = n.type === "TEXT";
  if (!isRegion && !isText) return [];
  const siblings = c.childrenOf.get(n.parentId ?? "");
  if (!siblings || siblings.length < 2) return [];

  const nArea = n.w * n.h;
  if (nArea <= 0) return [];

  const hits: Array<{ occluded: NodeMetrics; occluding: NodeMetrics; area: number; covers: number }> = [];
  const order = new Map(siblings.map((s, i) => [s.id, i]));
  for (const s of siblings) {
    if (s.id === n.id) continue;
    if (isText) {
      // Text is only compared against text. A text inside a rectangle, a
      // frame or a card is that surface's content.
      if (s.type !== "TEXT") continue;
    } else if (s.type !== "FRAME" && s.type !== "COMPONENT" && s.type !== "INSTANCE") continue;
    const area = overlapArea(n, s);
    if (area <= 0) continue;
    const overlapW = Math.min(n.x + n.w, s.x + s.w) - Math.max(n.x, s.x);
    const overlapH = Math.min(n.y + n.h, s.y + s.h) - Math.max(n.y, s.y);
    // An edge shared to within a pixel is how adjacent regions are built.
    if (overlapW <= 1 || overlapH <= 1) continue;

    // Two stacked text lines overlapping only by line-box slack (ascent/
    // descent beyond the glyph ink) are adjacent lines, not a covered region.
    if (isText && adjacentTextLines(n, s, overlapW, overlapH)) continue;

    // Containment in *geometry* is not nesting in the *tree*. A card in a panel
    // is a child, and a child is never a sibling — so if one of these boxes
    // swallows the other, something is still being covered.
    const nHoldsS = n.x <= s.x && n.y <= s.y && n.x + n.w >= s.x + s.w && n.y + n.h >= s.y + s.h;
    const sHoldsN = s.x <= n.x && s.y <= n.y && s.x + s.w >= n.x + n.w && s.y + s.h >= n.y + n.h;

    // Paint order decides who lost. Figma draws later siblings on top, so of any
    // two overlapping siblings the one drawn first is the one that lost pixels.
    // A full-bleed surface painted first and used as the backdrop for what
    // follows is the one legitimate version of this — and it reads as
    // containment with the container drawn first, which is exactly the case to
    // let through.
    //
    // The test is symmetric on purpose. Deciding from only one side made the
    // same pair pass or fail depending on which node the rule happened to visit
    // first, so a backdrop was reported half the time.
    let occluded: NodeMetrics;
    let occluding: NodeMetrics;
    if (nHoldsS) {
      occluded = s;
      occluding = n;
      if ((order.get(n.id) ?? 0) < (order.get(s.id) ?? 0)) continue; // container is the backdrop
    } else if (sHoldsN) {
      occluded = n;
      occluding = s;
      if ((order.get(s.id) ?? 0) < (order.get(n.id) ?? 0)) continue;
    } else {
      occluded = (order.get(n.id) ?? 0) <= (order.get(s.id) ?? 0) ? n : s;
      occluding = occluded === n ? s : n;
    }

    hits.push({ occluded, occluding, area, covers: area / (occluded.w * occluded.h) });
  }
  if (hits.length === 0) return [];

  hits.sort((a, b) => b.area - a.area);
  const worst = hits[0]!;
  const occluded = worst.occluded;
  const occluding = worst.occluding;
  const swallowed = Math.round(worst.covers * 100);
  return [
    {
      rule: "sibling-region-overlap",
      confidence: "high",
      severity: worst.covers > 0.15 ? "serious" : "minor",
      title: `"${occluded.name}" is ${swallowed}% covered by its sibling "${occluding.name}"`,
      evidence: {
        occludedId: occluded.id,
        occludedBox: `${Math.round(occluded.w)}x${Math.round(occluded.h)} at (${Math.round(occluded.x)}, ${Math.round(occluded.y)})`,
        occludingId: occluding.id,
        occludingBox: `${Math.round(occluding.w)}x${Math.round(occluding.h)} at (${Math.round(occluding.x)}, ${Math.round(occluding.y)})`,
        overlapPx2: Math.round(worst.area),
        percentCovered: swallowed,
        overlappingSiblings: hits.length,
        collision: { type: "sibling", involvedIds: [occluded.id, occluding.id], intent: "accidental", classification: "two siblings of the same parent drawn over each other" },
        reasoning:
          "two sibling regions share pixels and the covered one is drawn first, so whatever it paints is hidden behind the one drawn later. Neither region leaves its parent, so an overflow check cannot see it.",
      },
      nodeIds: [occluded.id, occluding.id],
      guidance:
        "Give the covered region an explicit left edge — `leftOf`, or `rightOf` the sibling it has to clear — instead of letting it fill from x=0. A `fill` width measures from where the region already sits and does not know a sibling is in the way.",
    },
  ];
}

/**
 * A route that stops inside a node rather than at its edge.
 *
 * A topology connection has to say what it means at the node it reaches. If the
 * line ends *on* the boundary, the reading is unambiguous — it connects. If it
 * ends a few pixels inside, the diagram is asserting nothing: the reader cannot
 * tell whether the line terminates at the card, passes behind it, or merely
 * happens to overlap. Measured on a live cluster-routing test frame, three
 * routes run x=520 to x=880 while the runtime card spans x=878–1122, so all three
 * stop 2px inside it and none of them says which (issue #13).
 *
 * Reported on the line, because the line is what is ambiguous, and the fix is
 * one of: extend it to the edge, end it at the centre with an explicit
 * terminator, or move it clear of the node entirely.
 */
function connectorEndpointAmbiguous(n: NodeMetrics, c: Ctx): Finding[] {
  if (!isRouteLine(n)) return [];
  const siblings = c.childrenOf.get(n.parentId ?? "");
  if (!siblings || siblings.length < 2) return [];

  // A straight line's endpoints are the midpoints of its two short ends.
  const horizontal = n.w >= n.h;
  const ends: Array<{ x: number; y: number; side: string }> = horizontal
    ? [
        { x: n.x, y: n.y + n.h / 2, side: "left" },
        { x: n.x + n.w, y: n.y + n.h / 2, side: "right" },
      ]
    : [
        { x: n.x + n.w / 2, y: n.y, side: "top" },
        { x: n.x + n.w / 2, y: n.y + n.h, side: "bottom" },
      ];

  // One pixel of slack, so a line that lands exactly on the boundary is fine.
  const INSIDE = 1;

  // A node that *contains* the route is its container, not a connection target.
  //
  // Ancestors alone were not enough: the connector is created directly under the
  // screen frame with the region beside it, so `Topology` never appeared in the
  // ancestor chain and still got matched — "Route \"orthogonal connector n0 ->
  // n1\" ends 83px inside \"Topology\"", on the live apply.
  //
  // Containment is the precise statement: if a node's bounds hold the whole
  // route, the route was drawn inside it and can never be anchoring to it.
  // Containment also subsumes the ancestor case, so this replaces that walk.
  const contains = (s: NodeMetrics): boolean =>
    s.x <= n.x && s.y <= n.y && s.x + s.w >= n.x + n.w && s.y + s.h >= n.y + n.h;

  const hits: Array<{ node: NodeMetrics; end: { x: number; y: number; side: string }; depth: number }> = [];

  for (const end of ends) {
    for (const s of siblings) {
      if (s.id === n.id || s.type === "TEXT") continue;
      if (contains(s)) continue;
      // Only a substantial node can be an anchor. Rules and labels are furniture.
      if (s.w < 40 || s.h < 24) continue;
      const insideX = end.x > s.x + INSIDE && end.x < s.x + s.w - INSIDE;
      const insideY = end.y > s.y + INSIDE && end.y < s.y + s.h - INSIDE;
      if (!insideX || !insideY) continue;
      const depth = Math.min(end.x - s.x, s.x + s.w - end.x, end.y - s.y, s.y + s.h - end.y);
      hits.push({ node: s, end, depth });
    }
  }
  if (hits.length === 0) return [];

  const worst = hits.sort((a, b) => a.depth - b.depth)[0]!;
  return [
    {
      rule: "connector-endpoint-ambiguous",
      confidence: "medium",
      severity: "serious",
      title: `Route "${n.name}" ends ${Math.round(worst.depth)}px inside "${worst.node.name}"`,
      evidence: {
        routeId: n.id,
        routeBox: `${Math.round(n.w)}x${Math.round(n.h)} at (${Math.round(n.x)}, ${Math.round(n.y)})`,
        endpoint: `${worst.end.side} at (${Math.round(worst.end.x)}, ${Math.round(worst.end.y)})`,
        targetId: worst.node.id,
        targetBox: `${Math.round(worst.node.w)}x${Math.round(worst.node.h)} at (${Math.round(worst.node.x)}, ${Math.round(worst.node.y)})`,
        insideByPx: Math.round(worst.depth),
        endpointsAffected: hits.length,
        reasoning: "the line stops inside the node's bounds rather than at its edge, so the diagram does not say whether the route connects to it, passes behind it, or simply overlaps it",
      },
      nodeIds: [n.id, worst.node.id],
      guidance:
        "End the route on the node's edge so the connection is explicit, or terminate it at the node's centre with an arrowhead. A line that ends inside a shape reads as a mistake in whichever direction the reader happens to assume.",
    },
  ];
}

/**
 * Node types whose position is a layout decision worth judging against the
 * grid. Leaves, text and glyph boxes inherit subpixel offsets from their
 * container and from text layout, so flagging every one of them floods the
 * review (45 leaf flags on a 2px grid is the reported noise).
 */
const OFF_GRID_CONTAINER_TYPES = new Set(["FRAME", "COMPONENT", "INSTANCE", "GROUP", "SECTION"]);

/**
 * A node within this distance of a grid line counts as on-grid. Live
 * geometry is measured subpixel, so demanding exact multiples flagged
 * positions a designer would read as aligned.
 */
const OFF_GRID_TOLERANCE_PX = 1;

/**
 * Position that does not sit on the inferred spacing grid.
 *
 * Only position is checked, never size. Content-driven elements are routinely
 * 100px or 250px wide without that being a defect, so testing w/h produced
 * noise on almost every frame. Misalignment is the real problem.
 *
 * Only container/region-level nodes (FRAME/COMPONENT/INSTANCE/GROUP/SECTION)
 * are judged — not every leaf/text/glyph box. A node within
 * `OFF_GRID_TOLERANCE_PX` (1px) of a grid line is on-grid. When the inferred
 * base (`ctx.baseSpacing`, the dominant spacing base) is < 4px the grid is
 * too fine to judge intent — with a 1px tolerance a 2px grid accepts
 * everything anyway — so no node is flagged rather than flooding the review
 * off a GCD-like minimum.
 */
function offGridGeometry(n: NodeMetrics, c: Ctx): Finding[] {
  if (c.baseSpacing === 0 || n.depth === 0) return [];
  if (!OFF_GRID_CONTAINER_TYPES.has(n.type)) return [];

  const base = c.baseSpacing;
  if (base < 4) return [];

  const onGridWithinTolerance = (value: number): boolean =>
    Math.abs(value - Math.round(value / base) * base) <= OFF_GRID_TOLERANCE_PX;

  const offenders: string[] = [];
  if (!onGridWithinTolerance(n.x)) offenders.push("x");
  if (!onGridWithinTolerance(n.y)) offenders.push("y");
  if (offenders.length === 0) return [];

  return [
    {
      rule: "off-grid-geometry",
      confidence: "medium",
      severity: "minor",
      title: `"${n.name}" is not aligned to the ${base}px grid`,
      evidence: { x: round2(n.x), y: round2(n.y), base, tolerance: OFF_GRID_TOLERANCE_PX, offenders: offenders.join(",") },
      nodeIds: [n.id],
      guidance: `Snap ${offenders.join(" and ")} to the nearest multiple of ${base}px (within ${OFF_GRID_TOLERANCE_PX}px counts as on-grid), or leave it if this element is intentionally off-grid.`,
    },
  ];
}

/** Absolutely positioned text inside a frame that uses auto layout. */
function textOutsideAutoLayout(n: NodeMetrics, c: Ctx): Finding[] {
  if (n.type !== "TEXT" || !n.parentId) return [];
  const parent = c.byId.get(n.parentId);
  if (!parent?.layoutMode || parent.layoutMode === "NONE") return [];

  // Only a child the file says is pinned is a finding.
  //
  // This used to fire on every text node inside an auto-layout frame, because
  // auto-layout children *always* report absolute x/y — there is nothing to
  // compare, so it had no discriminating power at all. The live review of a
  // 44-node frame returned twenty of these, all of them noise: the layers were
  // in the layout, and the rule was reporting the thing Figma always returns.
  //
  // `layoutPositioning` is the only field that actually says whether a child
  // opts out of the layout. When it is absent the honest answer is "do not
  // know", and not knowing is not a finding (issue #14, B4/B6: improve the
  // rule's precision rather than suppress legitimate ones — this is the
  // illegitimate kind).
  if (n.layoutPositioning !== "ABSOLUTE") return [];

  return [
    {
      rule: "text-outside-autolayout",
      confidence: "medium",
      severity: "minor",
      title: `"${n.name}" is absolutely positioned inside the auto-layout frame "${parent.name}"`,
      evidence: { parentLayout: parent.layoutMode, layoutPositioning: n.layoutPositioning, x: round2(n.x), y: round2(n.y) },
      nodeIds: [n.id],
      guidance:
        "Auto layout normally owns child position. Either accept that this one layer is pinned, or restructure so the text takes part in the layout.",
    },
  ];
}

/** Padding that is not a multiple of the base unit. */
function offScaleSpacing(n: NodeMetrics, c: Ctx): Finding[] {
  if (c.baseSpacing === 0 || !n.padding) return [];

  const base = c.baseSpacing;
  const bad = Object.entries(n.padding).filter(
    ([, value]) => typeof value === "number" && value !== 0 && !onGrid(value, base),
  ) as Array<[string, number]>;

  if (bad.length === 0) return [];

  return [
    {
      rule: "off-scale-spacing",
      confidence: "medium",
      severity: "minor",
      title: `"${n.name}" has padding that is off the ${base}px scale`,
      evidence: { base, offenders: bad.map(([s, v]) => `${s}=${v}`).join(", ") },
      nodeIds: [n.id],
      guidance: `Round ${bad.map(([s]) => s).join(", ")} to the nearest ${base}px multiple.`,
    },
  ];
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                      */
/* -------------------------------------------------------------------------- */

function onGrid(value: number, base: number): boolean {
  if (base <= 0) return true;
  return Math.abs(value / base - Math.round(value / base)) < 0.02;
}

function dominant(values: number[]): number | null {
  if (values.length === 0) return null;
  const counts = new Map<number, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
}

/**
 * Guess the base unit of a spacing system.
 *
 * Returns the LARGEST unit that explains the observed values, not the smallest.
 * Iterating ascending would label an 8px-grid file as a 2px grid, which then
 * makes every off-grid rule silently never fire. Candidate bases are the
 * observed values themselves (the real base is almost always one of them) plus
 * the common 10/8/4/2 steps. Zero means no consistent base was found, and
 * callers must then make no grid claims at all.
 */
export function inferBase(values: number[]): number {
  const positives = values.filter((v) => Number.isFinite(v) && v > 0);
  if (positives.length === 0) return 0;

  // A base of 1 would accept every integer, which is not a spacing system but
  // the absence of one. Restrict to plausible steps and return 0 when none fit,
  // so the grid rules stay silent rather than endorsing everything as aligned.
  const plausible = new Set([2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24]);
  const distinct = [...new Set(positives.map((v) => Math.round(v * 100) / 100))];
  const candidates = [...new Set([...distinct, 8, 4, 2])]
    .filter((c) => plausible.has(c))
    .sort((a, b) => b - a);

  const total = positives.length;
  for (const base of candidates) {
    const on = positives.filter((v) => onGrid(v, base)).length;
    if (on / total >= 0.8) return base;
  }
  return 0;
}

function dedupe(findings: Finding[]): Finding[] {
  const seen = new Set<string>();
  const out: Finding[] = [];
  for (const f of findings) {
    const key = `${f.rule}:${f.nodeIds.slice().sort().join(",")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(f);
  }
  return out;
}

/**
 * Parse candidate operations against the allowlist. Anything that would not
 * validate is dropped rather than shipped, so `suggestedOperations` can never
 * bypass OperationSchema.
 */
export function validated(candidates: unknown[]): Operation[] | undefined {
  const ok: Operation[] = [];
  for (const c of candidates) {
    const parsed = OperationSchema.safeParse(c);
    if (parsed.success) ok.push(parsed.data);
  }
  return ok.length > 0 ? ok : undefined;
}