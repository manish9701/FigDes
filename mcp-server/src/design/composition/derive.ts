/**
 * Task-driven region derivation (point A).
 *
 * The planner used to map a decision kind straight to a predefined region
 * shell. Shells are a useful foundation, but applied blindly they replace one
 * generic template with several specialized ones. This module derives regions
 * from the actual task instead:
 *
 *   1. every available-information item is classified into an information role
 *      (option, attribute, signal, relationship, setting, event, detail);
 *   2. regions are assembled to serve those roles for the stated decision, with
 *      each region's `because` citing the items it serves;
 *   3. the matched visual pattern is applied as *guidance* (density, focal
 *      emphasis, anti-pattern guards) and every applied rule is recorded;
 *   4. known components are resolved per region, so the plan reflects what will
 *      be reused rather than rebuilt.
 *
 * When the information is absent or unclassifiable, derivation returns null
 * and the caller falls back to the kind shells explicitly (provenance
 * `shell-fallback`) instead of pretending a guess was derived.
 */
import type { VisualPattern } from "../grammar/patterns";
import type { Composition } from "../../runtime/layout";
import type { Region } from "../../../../shared/ir";
import { rankComponents, type ComponentKnowledge, type ComponentRole } from "../system/component-intelligence";

export type InfoKind =
  | "option"
  | "attribute"
  | "signal"
  | "relationship"
  | "setting"
  | "event"
  | "detail"
  | "unknown";

export interface ClassifiedInfo {
  text: string;
  kind: InfoKind;
}

const KIND_PATTERNS: Array<{ kind: InfoKind; pattern: RegExp }> = [
  { kind: "relationship", pattern: /\bnodes?\b|links?|edges?|topolog|connect|latency|flow|assign|route|dependen|cluster-field|bandwidth/i },
  { kind: "setting", pattern: /setting|config|parameter|polic|preference|tune|threshold|schedule/i },
  { kind: "event", pattern: /event|log|activit|deploy|audit|history|incident|alert stream/i },
  { kind: "signal", pattern: /utili[sz]ation|errors?|health|status|pressure|cpu|signal|throughput|alerts?|live|watt|temp|disk|network|gpu|storage|load/i },
  { kind: "option", pattern: /model name|device|machine|provider|endpoint|option|choice|candidate|variant|running models|filter|facet|\bresults?\b|\brows?\b|listing/i },
  { kind: "attribute", pattern: /memory|vram|fit|throughput|version|size|spec|benchmark|score|statistic/i },
  { kind: "detail", pattern: /descri|document|sample|snippet|endpoint detail|credential/i },
];

/** Classifies one information item. Deterministic; unknown is an honest answer. */
export function classifyInfoItem(text: string): InfoKind {
  for (const { kind, pattern } of KIND_PATTERNS) {
    if (pattern.test(text)) return kind;
  }
  return "unknown";
}

export function classifyInformation(items: string[]): ClassifiedInfo[] {
  return items.map((text) => ({ text, kind: classifyInfoItem(text) }));
}

/**
 * The kind of product surface a brief is asking for.
 *
 * Decision classification answers "what is the user doing"; the surface answers
 * "what kind of page is this". They are deliberately separate: "choose a privacy
 * setting" classifies as a selection, but a consumer settings page is a single
 * content column with sections, not a navigation rail beside a comparison table
 * and an inspector. The surface only shapes the shell; the decision still shapes
 * the content.
 */
export type ProductSurface =
  | "settings"
  | "onboarding"
  | "pricing"
  | "marketing"
  | "dashboard"
  | "form"
  | "mobile";

export interface SurfaceInference {
  surface: ProductSurface | null;
  /** Why the surface was chosen, in the words that matched. Always explainable. */
  because: string;
}

/**
 * Surface vocabulary, checked most-specific first.
 *
 * Deliberately narrow: each rule needs a word that names the surface, not a word
 * that merely co-occurs with one. "Settings" is a surface; "set" is a verb and is
 * not in the pattern. When nothing matches the surface is `null` and every
 * existing decision-led behaviour is preserved.
 */
const SURFACE_RULES: Array<{ surface: ProductSurface; pattern: RegExp; why: string }> = [
  // Most specific first: a phone named anywhere in the higher tiers is a
  // mobile surface even when the same words also name settings/a form — a
  // 390px settings page is still one column, never an app shell.
  { surface: "mobile", pattern: /\b(mobile|phone|iphone|android|smartphone)\b/i, why: "names a phone/mobile screen" },
  { surface: "onboarding", pattern: /\b(onboard\w*|sign[ -]?up|welcome|getting started|first run|walkthrough|setup wizard)\b/i, why: "names a first-run journey" },
  { surface: "settings", pattern: /\b(settings?|preferences?|privacy|notifications?|permissions?|security settings?|profile settings?|account settings?)\b/i, why: "names account or product settings" },
  { surface: "pricing", pattern: /\b(pricing|subscriptions?|billing|paywall)\b/i, why: "names plans, pricing or billing" },
  { surface: "marketing", pattern: /\b(landing|marketing|homepage|hero section|waitlist|newsletter)\b/i, why: "names a marketing page" },
  { surface: "form", pattern: /\b(form|checkout|contact form|survey|questionnaire|intake)\b/i, why: "names a data-entry form" },
  { surface: "dashboard", pattern: /\b(dashboard|workspace|admin|console|overview|analytics)\b/i, why: "names an app workspace" },
];

/**
 * Infers a product surface from the decision, goal and artefact.
 *
 * Conservative and explainable by construction: it returns the first rule whose
 * word actually appears, with that word quoted, or `null` with the reason that
 * nothing matched. It never overrides the decision classification.
 *
 * The words are scanned in tiers of decreasing authority: the decision and goal
 * first (they name what the page is for), then the screen name and primary
 * object (they name what the page is). Available information is deliberately
 * NOT scanned: it is the page's data, not its surface, and a data item like
 * "settings the policy changes" must not turn an approval screen into a
 * settings page. A lower tier can never override a higher one, so a dashboard
 * decision whose screen name mentions settings still plans as a dashboard.
 */
export function inferProductSurface(input: {
  primaryDecision: string;
  goal?: string;
  artefact?: string;
  /** The screen's own name ("Privacy", "Settings"...), when the caller names it. */
  name?: string;
  /** The primary object the screen is about, when the caller names one. */
  primaryObject?: string;
  /**
   * The caller-sized canvas, when known. A phone-sized portrait canvas is a
   * mobile surface even when no brief word ever says "mobile"/"phone" — the
   * viewport the caller chose already named the surface. Both dimensions
   * must be finite numbers; a single dimension never infers anything.
   */
  canvasWidth?: number;
  canvasHeight?: number;
}): SurfaceInference {
  if (input.artefact === "mobile") {
    return { surface: "mobile", because: "the brief names a mobile artefact" };
  }
  if (input.artefact === "landing") {
    return { surface: "marketing", because: "the brief names a landing artefact" };
  }
  if (
    typeof input.canvasWidth === "number" &&
    Number.isFinite(input.canvasWidth) &&
    typeof input.canvasHeight === "number" &&
    Number.isFinite(input.canvasHeight) &&
    input.canvasWidth <= 500 &&
    input.canvasHeight > input.canvasWidth
  ) {
    return { surface: "mobile", because: `phone-sized canvas (${input.canvasWidth}x${input.canvasHeight})` };
  }
  const tiers = [
    [input.primaryDecision, input.goal ?? ""].join(" "),
    [input.name ?? "", input.primaryObject ?? ""].join(" "),
  ];
  for (const text of tiers) {
    for (const rule of SURFACE_RULES) {
      const match = text.match(rule.pattern);
      if (match) {
        return { surface: rule.surface, because: `'${match[0]}' ${rule.why}` };
      }
    }
  }
  return { surface: null, because: "no product-surface words in the decision, goal, screen name or primary object" };
}

/**
 * The navigation shell the file's existing screens already share, inferred
 * from their geometry (see plan/tools.ts) or stated by the caller.
 *
 * `"top"` — a wide band across the top (the top nav, recorded by height),
 * optionally with a step bar directly below it. `"side"` — a tall narrow
 * rail at the left. `"none"` — at least two existing frames were examined
 * and neither shell appears in a majority, so no shared nav is invented.
 * Absent entirely means no evidence either way: the historical
 * surface/decision-led behaviour is unchanged.
 */
export interface ExistingShell {
  nav: "top" | "side" | "none";
  topNavHeight?: number;
  stepBar?: boolean;
}

/** The inferred shell plus the frame counts that produced it. */
export interface ExistingShellInference extends ExistingShell {
  framesExamined: number;
  topNavFrames: number;
  sideRailFrames: number;
  stepBarFrames: number;
  because: string;
}

export interface DerivedRegion {
  id: string;
  role: Region["role"];
  composition: Composition;
  width: Region["width"];
  height: Region["height"];
  grow: number;
  gap?: number;
  padding?: number;
  /** Cites the information this region serves. Never generic. */
  because: string;
  reuse?: { componentId: string; name: string };
  infoKinds: InfoKind[];
}

export interface Derivation {
  strategy: "task-derived" | "shell-fallback" | "artefact-composition";
  pattern: string | null;
  infoKinds: InfoKind[];
  /**
   * Every classified item with its raw text preserved.
   *
   * Previously only `infoKinds` survived and the raw strings were lost, so
   * nothing downstream could verify what the plan was actually built from.
   * The raw text is the evidence; the kind is the interpretation.
   */
  information: ClassifiedInfo[];
  /** Items that matched nothing. Named so the caller can ask for better data. */
  unclassified: string[];
  /** Every pattern rule actually applied, so guidance is auditable. */
  appliedGuidance: string[];
  note: string;
}

function cite(items: ClassifiedInfo[], kinds: InfoKind[]): string {
  const names = items.filter((i) => kinds.includes(i.kind)).map((i) => i.text);
  if (names.length === 0) return "the stated decision";
  if (names.length <= 3) return names.join(", ");
  return `${names.slice(0, 3).join(", ")} (+${names.length - 3} more)`;
}

function resolveReuse(
  components: ComponentKnowledge[],
  regionId: string,
  role: ComponentRole,
): DerivedRegion["reuse"] {
  if (components.length === 0) return undefined;
  const [best] = rankComponents(components, { role, query: regionId, limit: 1 });
  if (best && best.score >= 0.6) return { componentId: best.component.nodeId, name: best.component.name };
  return undefined;
}

/**
 * Applies the pattern as constraints on derived regions and records each one.
 * Guidance never reorders regions and never changes grow: emphasis flows
 * through the art director, so a pattern cannot silently restructure the plan.
 */
export function applyPatternGuidance(
  regions: DerivedRegion[],
  pattern: VisualPattern | null,
): string[] {
  if (!pattern) return [];
  const applied: string[] = [];
  const gapByDensity = pattern.density === "sparse" ? 32 : pattern.density === "dense" ? 12 : 24;
  for (const region of regions) {
    if (region.gap === undefined) {
      region.gap = gapByDensity;
      applied.push(`'${region.id}' gap ${gapByDensity}px from '${pattern.name}' ${pattern.density} density.`);
    }
  }
  if (pattern.antiPatterns.some((a) => /equal|card/i.test(a))) {
    const grows = new Set(regions.map((r) => r.grow));
    if (regions.length >= 3 && grows.size === 1) {
      applied.push(`'${pattern.name}' forbids equal-weight surfaces: focal emphasis left to the art director, flagged here so it is not lost.`);
    }
  }
  if (pattern.relationshipRules.length > 0) {
    applied.push(`Relationship rule carried into build: ${pattern.relationshipRules[0]}.`);
  }
  return applied;
}

/**
 * Derives regions from the task. Returns null when there is nothing to derive
 * from (no items, or none classifiable) so the caller falls back explicitly.
 *
 * The region *vocabulary* (nav, header, map, inspector…) is product convention
 * and intentionally stable; what is task-driven is which regions exist, what
 * each one serves, how it is justified, and what gets reused.
 */
export function deriveRegions(input: {
  decisionKind: string;
  primaryDecision: string;
  info: string[];
  existingPatterns?: string[];
  pattern?: VisualPattern | null;
  components?: ComponentKnowledge[];
  /**
   * The inferred product surface. `null` means "explicitly none"; omitted means
   * infer it here from the decision. The planner passes its own inference so
   * both layers agree on one surface.
   */
  surface?: ProductSurface | null;
  /**
   * Whether a navigation rail may be planned. The planner computes this from
   * the surface plus any explicit nav/sidebar request and passes it in, so an
   * explicit request keeps its rail even on a content surface — without it,
   * derivation suppressed the rail for every non-dashboard surface and a
   * caller who explicitly asked for navigation silently lost it. Omitted means
   * the surface default: a rail only for app workspaces (`dashboard`) and for
   * no surface at all (the historical decision-led behaviour).
   */
  allowNavigation?: boolean;
  /**
   * The shell the file's existing screens share. `"top"` drops the side
   * rail (unless `allowNavigation` was passed explicitly true), sizes the
   * header to the shared top nav and adds a `steps` band under it when
   * `stepBar` is set; `"none"` likewise plans no rail. Omitted behaves
   * exactly as before.
   */
  existingShell?: ExistingShell;
}): { regions: DerivedRegion[]; derivation: Derivation } | null {
  const classified = classifyInformation(input.info);
  const known = classified.filter((i) => i.kind !== "unknown");
  if (known.length === 0) return null;

  const kinds = new Set(known.map((i) => i.kind));
  const has = (...ks: InfoKind[]): boolean => ks.some((k) => kinds.has(k));
  const components = input.components ?? [];
  const regions: DerivedRegion[] = [];
  const kind = input.decisionKind;
  const surface =
    input.surface !== undefined
      ? input.surface
      : inferProductSurface({ primaryDecision: input.primaryDecision }).surface;
  // A navigation rail is app-workspace chrome. Settings, onboarding, marketing,
  // pricing and form surfaces are content pages: they read in one column, and a
  // rail beside them is the app-shell reflex the surface names away. `null`
  // (no surface) keeps the historical behaviour. An explicit navigation
  // request (the planner's `allowNavigation`) wins over the surface default.
  // Existing-shell evidence refines the default: screens that share a top
  // nav (or share no nav at all) do not gain a side rail by surface default.
  // An explicitly passed `allowNavigation` still wins — the planner passes
  // false itself when the shell is top/none without an explicit side-nav
  // request, and true when the caller asked for one.
  const shellNav = input.existingShell?.nav;
  const allowNav =
    input.allowNavigation ??
    (shellNav === "top" || shellNav === "none" ? false : surface === null || surface === "dashboard");
  const addNav = (width: number, because = "orientation"): void => {
    if (!allowNav) return;
    regions.push({
      id: "nav", role: "navigation", composition: "instrument", width, height: "fill", grow: 0,
      because,
      infoKinds: [],
    });
  };

  if (kind === "topology") {
    regions.push({
      id: "rail", role: "status-rail", composition: "instrument", width: "fill", height: 56, grow: 0, padding: 16,
      because: `fleet summary for the relationship field (${cite(classified, ["signal", "attribute", "option"])}), read without focusing`,
      infoKinds: ["signal", "attribute"],
    });
    regions.push({
      id: "map", role: "primary-visual", composition: "topology", width: "fill", height: "fill", grow: 1, gap: 32, padding: 24,
      because: `the relationships themselves (${cite(classified, ["relationship", "option", "attribute"])}): ${cite(classified, ["relationship"])}, which are the content`,
      infoKinds: ["relationship", "option"],
    });
    // No inspector without a focus item: a topology has no single subject.
    // An option/focus item earns one; anything else would be a template reflex.
    const focus = known.find((i) => i.kind === "option" && /select|focus|detail/i.test(i.text));
    if (focus) {
      regions.push({
        id: "inspector", role: "inspector", composition: "split-view", width: 360, height: "fill", grow: 0, gap: 24,
        because: `detail for the focused subject '${focus.text}', subordinate to the field`,
        infoKinds: ["option"],
      });
    }
  } else if (kind === "select" || kind === "compare") {
    addNav(240, "orientation: where am I in the product");
    regions.push({
      id: "header", role: "header", composition: "editorial", width: "fill", height: 72, grow: 0, padding: 24,
      because: `the decision, stated: "${input.primaryDecision}"`,
      infoKinds: [],
    });
    regions.push({
      id: "content", role: "content", composition: "table", width: "fill", height: "fill", grow: 1, gap: 16, padding: 24,
      because: `the options (${cite(classified, ["option"])}) compared across ${cite(classified, ["attribute"])} — alignment does the comparing, not decoration`,
      infoKinds: ["option", "attribute"],
    });
    regions.push({
      id: "inspector", role: "inspector", composition: "split-view", width: 360, height: "fill", grow: 0, gap: 24,
      because: `detail for the currently focused option (${cite(classified, ["detail", "attribute"])})`,
      infoKinds: ["detail", "attribute"],
    });
  } else if (kind === "monitor") {
    const metricHeavy = known.filter((i) => i.kind === "signal" || i.kind === "attribute").length >= 4;
    regions.push({
      id: "rail", role: "status-rail", composition: "instrument", width: "fill", height: 64, grow: 0, padding: 16,
      because: `state at a glance (${cite(classified, ["signal"])}), read without focusing`,
      infoKinds: ["signal"],
    });
    regions.push({
      id: "primary-visual", role: "primary-visual", composition: "instrument", width: "fill", height: "fill", grow: 2, gap: 24, padding: 24,
      because: metricHeavy
        ? `one continuous signal surface for ${cite(classified, ["signal", "attribute"])} — grouped into a single instrument, never ${known.length} cards`
        : `the primary signal (${cite(classified, ["signal", "attribute"])}), given the most space`,
      infoKinds: ["signal", "attribute"],
    });
    regions.push({
      id: "detail", role: "secondary", composition: "split-view", width: "fill", height: 240, grow: 0, gap: 16, padding: 24,
      because: `the underlying data behind the signal (${cite(classified, ["event", "detail", "attribute"])})`,
      infoKinds: ["event", "detail"],
    });
  } else if (kind === "configure") {
    addNav(240);
    regions.push({
      id: "form", role: "content", composition: "editorial", width: 480, height: "fill", grow: 0, gap: 16, padding: 24,
      because: `the controls (${cite(classified, ["setting"])}), in one column so their order reads as a sequence`,
      infoKinds: ["setting"],
    });
    regions.push({
      id: "preview", role: "primary-visual", composition: "canvas", width: "fill", height: "fill", grow: 1, gap: 24, padding: 24,
      because: "the effect of the settings, so a change is never a leap of faith",
      infoKinds: [],
    });
  } else if (kind === "integration") {
    // Provider/endpoint/profile concepts, not generic settings: a provider
    // list beside an endpoint detail pane, with connection state visible. A
    // form would hide which provider each value belongs to.
    addNav(240);
    regions.push({
      id: "providers", role: "content", composition: "table", width: 420, height: "fill", grow: 0, gap: 12, padding: 24,
      because: `the providers (${cite(classified, ["option"])}), each showing connection state at a glance`,
      infoKinds: ["option"],
    });
    regions.push({
      id: "endpoint", role: "inspector", composition: "split-view", width: "fill", height: "fill", grow: 1, gap: 24, padding: 24,
      because: `endpoint, profile and credentials for the selected provider (${cite(classified, ["detail", "setting", "attribute"])})`,
      infoKinds: ["detail", "setting"],
    });
  } else if (kind === "explore") {
    addNav(240);
    regions.push({
      id: "filters", role: "header", composition: "editorial", width: "fill", height: 64, grow: 0, padding: 16,
      because: `narrowing (${cite(classified, ["attribute", "option"])}) before listing`,
      infoKinds: ["attribute"],
    });
    regions.push({
      id: "results", role: "content", composition: "table", width: "fill", height: "fill", grow: 1, gap: 12, padding: 24,
      because: `the results (${cite(classified, ["option", "event", "detail"])}), dense enough to scan`,
      infoKinds: ["option", "event"],
    });
  } else {
    // inspect / author and anything else: subject first, context beside it.
    addNav(208);
    regions.push({
      id: "subject", role: "primary-visual", composition: "canvas", width: "fill", height: "fill", grow: 2, gap: 24, padding: 32,
      because: `the thing being understood (${cite(classified, ["option", "detail", "attribute"])}), given the most room`,
      infoKinds: ["option", "detail"],
    });
    regions.push({
      id: "context", role: "inspector", composition: "split-view", width: 360, height: "fill", grow: 0, gap: 24,
      because: `surrounding state that gives the subject meaning (${cite(classified, ["signal", "event", "attribute"])})`,
      infoKinds: ["signal", "event"],
    });
  }

  // Existing-shell reuse, applied to the derived regions before reuse
  // resolution so inserted chrome resolves components like any other region.
  // A shared top nav replaces the side rail: the header carries the shared
  // band's own height, and a shared step bar sits directly under it. The
  // planner applies the same transform to shell-fallback regions, so this
  // post-step is idempotent there (an existing `steps` is never duplicated).
  if (shellNav === "top") {
    if (!allowNav) {
      for (let i = regions.length - 1; i >= 0; i--) {
        if (regions[i]!.role === "navigation") regions.splice(i, 1);
      }
    }
    const topHeight =
      typeof input.existingShell?.topNavHeight === "number" && input.existingShell.topNavHeight > 0
        ? Math.round(input.existingShell.topNavHeight)
        : 64;
    let header = regions.find((r) => r.id === "header");
    if (header) {
      header.width = "fill";
      header.height = topHeight;
      header.grow = 0;
      if (!/top nav/i.test(header.because)) {
        header.because = `${header.because} — reused top nav: the file's shared top navigation (${topHeight}px), not a side rail`;
      }
    } else {
      header = {
        id: "header", role: "header", composition: "editorial", width: "fill", height: topHeight, grow: 0, padding: 24,
        because: `reused top nav: the file's shared top navigation (${topHeight}px), carrying the decision stated: "${input.primaryDecision}"`,
        infoKinds: [],
      };
      const navIndex = regions.findIndex((r) => r.role === "navigation");
      regions.splice(navIndex >= 0 ? navIndex + 1 : 0, 0, header);
    }
    if (input.existingShell?.stepBar && !regions.some((r) => r.id === "steps")) {
      regions.splice(regions.indexOf(header) + 1, 0, {
        id: "steps", role: "secondary", composition: "editorial", width: "fill", height: 56, grow: 0, padding: 16,
        because: "the file's shared step bar below the top nav, reused as-is: where this screen stands in the flow, in order",
        infoKinds: [],
      });
    }
  } else if (shellNav === "none" && !allowNav) {
    for (let i = regions.length - 1; i >= 0; i--) {
      if (regions[i]!.role === "navigation") regions.splice(i, 1);
    }
  }

  const roleForReuse = (role: string): ComponentRole => {
    switch (role) {
      case "navigation": return "navigation";
      case "header": return "content";
      case "status-rail": return "status";
      case "primary-visual": return "visualization";
      case "inspector": return "inspector";
      case "content": return "content";
      case "secondary": return "data";
      default: return "unknown";
    }
  };
  for (const region of regions) {
    const reuse = resolveReuse(components, region.id, roleForReuse(region.role));
    if (reuse) region.reuse = reuse;
  }

  const appliedGuidance = applyPatternGuidance(regions, input.pattern ?? null);
  return {
    regions,
    derivation: {
      strategy: "task-derived",
      pattern: input.pattern?.id ?? null,
      infoKinds: [...kinds],
      information: classified,
      unclassified: classified.filter((i) => i.kind === "unknown").map((i) => i.text),
      appliedGuidance,
      note: `Derived from ${known.length} classified information item(s) for the '${kind}' decision; pattern '${input.pattern?.name ?? "none"}' applied as guidance, not structure.`,
    },
  };
}
