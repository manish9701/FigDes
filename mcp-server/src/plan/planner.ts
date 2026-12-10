/**
 * Screen planning (spec §30, §31).
 *
 * ## The problem this prevents
 *
 * §51 names the failure mode exactly: "generic SaaS dashboard composition" and
 * "repeated three-card metric layouts". That happens when a model starts drawing
 * immediately, because the first thing it reaches for is a header and a row of
 * cards. Once those exist, every later decision is constrained by them.
 *
 * So this module answers a different question than "what should I draw". It
 * answers: **what is the one decision the user is making on this screen, and what
 * has to be on screen to make it?**
 *
 * That reframing is the whole mechanism. A screen whose primary decision is
 * "which model do I run" needs a comparison surface and a fit state, not three
 * big numbers. Deriving regions from the decision instead of from a layout habit
 * is what keeps the output off the dashboard template.
 *
 * ## Composition before implementation (§31)
 *
 * The output is a 2D composition model: named regions with resolved geometry, no
 * content, no children. Building it separately is not ceremony — it means the
 * expensive, hard-to-reverse decision (where things go) is made in a call that
 * creates nothing, so a wrong composition costs one message rather than an undo.
 */
import { defaultGutter, inferComposition, layoutRegions, type Composition } from "../runtime/layout";
import { deriveCompositionContract, type CompositionContract } from "../runtime/handoff";
import type { Region } from "../../../shared/ir";
import type { ProductRule } from "../../../shared/memory";
import { profileForProduct } from "../memory/profiles";
import { bestPattern } from "../design/grammar/matcher";
import { deriveRegions, classifyInformation, inferProductSurface, type Derivation, type ExistingShell, type ProductSurface } from "../design/composition/derive";
import { namesSpacingReason } from "../design/quality/type-criteria";
import type { ComponentKnowledge } from "../design/system/component-intelligence";

export type { ExistingShell } from "../design/composition/derive";

/* -------------------------------------------------------------------------- */
/* Intent                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * What the user came to do, in their words.
 *
 * `primaryDecision` is the field that matters. It is required, and it is a
 * short noun phrase ("select a model"), not a layout instruction. Everything else
 * is context used to decide what the primary decision needs in order to be made.
 */
export interface ScreenIntent {
  /** What the user is trying to accomplish, verbatim. */
  goal?: string;
  /** Who is looking at this. Shapes density and vocabulary. */
  audience?: "developer" | "operator" | "engineer" | "leadership" | "general";
  /**
   * The single decision this screen exists to support.
   *
   * Exactly one. A screen that needs two is a screen that needs splitting, and
   * saying so is more useful than silently building both.
   */
  primaryDecision: string;
  /** What data is genuinely available to answer it. */
  availableInformation?: string[];
  /** Patterns the file already uses. Reused rather than reinvented. */
  existingPatterns?: string[];
  /**
   * Known components (from find_component), so regions resolve reuse instead
   * of assuming a rebuild. Optional: without it the plan still derives, but
   * cannot name what will be instanced.
   */
  components?: ComponentKnowledge[];
  /** The model's own preference, used only as a tiebreaker. */
  desiredComposition?: Composition;
  /**
   * Visual direction in words ("technical-instrument", "editorial"...).
   *
   * Previously this never reached the planner — it was injected into the
   * program downstream, so planning ignored it. Now it biases pattern
   * matching and is recorded in the derivation, so the plan reflects it.
   */
  visualDirection?: string;
  /**
   * Explicit density preference from the artDirection stage ("low" |
   * "medium" | "high"). Overrides pattern density for gap guidance only;
   * it never reorders regions or changes grow.
   */
  densityPreference?: "low" | "medium" | "high";
  /**
   * A known screen archetype by name ("model-fit", "deployment"...), when the
   * caller states one. Resolved with archetypeFor; its priority items compile
   * into the plan's required information so the archetype is plan material,
   * not just echoed metadata.
   */
  archetype?: string;
  /**
   * The primary action the screen exists to commit ("Launch deployment").
   *
   * When present and no region already carries an action, the planner gives it
   * a region of its own — the decision's commit step is not left to whatever
   * chrome happens to have room.
   */
  primaryAction?: string;
  /** Secondary actions, recorded with the intent; the pipeline places them in the header band. */
  secondaryActions?: string[];
  /**
   * The states this screen has to express ("selected", "validating",
   * "cluster degraded"...). Merged into the art direction's interaction
   * states, so a caller-declared state is never silently dropped.
   */
  states?: string[];
  /** The primary object the screen is about, when the caller names one. Recorded with the intent. */
  primaryObject?: string;
  canvas?: { width?: number; height?: number; grid?: number };
  name?: string;
  /**
   * The resolved product profile for this project (GitHub issue #27), passed
   * in by the tools layer after profile resolution — the planner itself never
   * resolves one. `product` names the active profile; its absence
   * means a general, domain-neutral plan: no product archetype inference, no
   * product lifecycle states, no product-specific placement truth and no
   * product rule previews are allowed to enter.
   */
  product?: string;
  /**
   * The product truths active for this project (resolved along with the
   * product). Preview rules reference THESE ids, never a hard-coded global
   * set — so an unrelated project's plan cannot fire another product's rules.
   */
  rules?: ProductRule[];
  /**
   * The first-class artefact type the brief names ("editorial", "landing",
   * "mobile", "identity"...). Artefacts shape composition at the plan level:
   * the same decision reads differently on an editorial page than in an
   * admin console, and the artefact decides which reading applies.
   */
  artefact?: string;
  /**
   * The navigation shell the file's existing screens share, inferred by the
   * tools layer from top-level frame geometry (or stated by the caller).
   * `"top"` reuses that top nav (+ step bar) instead of defaulting to a
   * 240px side rail; `"side"` keeps the rail; `"none"` plans no rail.
   * Absent means no evidence and the surface/decision-led shell is unchanged.
   */
  existingShell?: ExistingShell;
}

/* -------------------------------------------------------------------------- */
/* Decision vocabulary                                                         */
/* -------------------------------------------------------------------------- */

/**
 * The kinds of decision a screen can exist to support.
 *
 * Recognised so the planner can pick a real composition rather than defaulting.
 * Anything unrecognised falls back to `inspect`, which is the least presumptuous
 * answer: a side panel next to a primary object, with no strong opinion about
 * which is which.
 */
type DecisionKind =
  | "select"        // choosing between options -> comparison surface
  | "deploy"        // launching onto infrastructure -> candidates + automatic placement + launch action
  | "monitor"       // watching state over time -> instrument
  | "configure"     // setting something -> form + preview
  | "explore"       // finding something -> list + filters
  | "inspect"       // understanding one thing -> detail + context
  | "compare"       // differences -> side by side
  | "topology"      // how things connect -> diagram
  | "integration"   // connecting an external provider -> provider list + endpoint detail
  | "author";       // creating something -> canvas + controls

const DECISION_PATTERNS: Array<{ kind: DecisionKind; pattern: RegExp }> = [
  { kind: "compare", pattern: /\b(compare|versus|vs\.?|difference|side by side)\b/i },
  /**
   * Pressure and attention decisions are about relationships and state, not
   * choosing between options. "Which pressured resource needs action" contains
   * "which", but answering it needs a topology/instrument that shows where the
   * strain is — not a comparison table of options. Checked before `select` so
   * the generic list-detail shell does not swallow it; checked after `compare`
   * so an explicit comparison ("compare pressure readings") still compares.
   */
  { kind: "topology", pattern: /\bpressur\w*|under pressure|needs attention|weak link|bottleneck|hotspot|which .* needs action\b/i },
  /**
   * Launching something onto infrastructure is a decision with prerequisites,
   * a fit check and a commit action — not a generic selection. Checked before
   * `select` because the generic choosing words otherwise swallow it: "Choose
   * a model deployment that fits the discovered compute cluster." reads as a
   * `select` and gets a bare option list with no placement, no fit and no
   * launch step.
   *
   * Deliberately conservative: bare "launch"/"ship" appears in many
   * non-deployment contexts ("launch the marketing site"), so those verbs only
   * count when the object is infrastructure the fleet runs (model, cluster,
   * fleet, node, machine, shard, device). Explicit deployment wording
   * (deploy/deployment/rollout) is unambiguous on its own.
   */
  {
    kind: "deploy",
    pattern: /\bdeploy\w*\b|\broll\s?out\b|\brollout\b|\b(?:launch|ship)\b(?=[^.!?]*\b(?:models?|clusters?|fleets?|nodes?|machines?|shards?|devices?)\b)|\b(?:models?|clusters?|fleets?|nodes?|machines?|shards?|devices?)\b(?=[^.!?]*\b(?:launch|ship)\b)/i,
  },
  /**
   * Asking/typing for something is authoring, not selecting. "Type a
   * request", "ask for a design", "describe what you want" and a named
   * composer are a user producing input in one column — checked before
   * `select` (whose bare "which"/"what" words otherwise swallow "ask what…"
   * and plan a comparison table) and before `explore`/`inspect`.
   *
   * Deliberately conservative: the verb must be paired with a request-ish
   * object in the same clause (`[^.!?]*` never crosses a sentence), or the
   * "type a/your/the …" shape, or the composer noun itself, or an explicit
   * send/submit of a request/message/prompt. A bare "type" (a type of
   * model) or asking a question with no object never fires here.
   */
  {
    kind: "author",
    pattern: /\b(?:ask|type|typing|describe|compose|dictate)\b[^.!?]*\b(?:request|prompt|message|anything|something|what|design|image|picture)\b|\btype\s+(?:a|your|the)\b|\bcomposer\b|\b(?:send|submit)\s+(?:a\s+)?(?:request|message|prompt)\b/i,
  },
  { kind: "select", pattern: /\b(select|choose|pick|which|what model|run what|switch to)\b/i },
  /**
   * Deliberately narrow.
   *
   * An earlier version matched `cluster`, `machines`, `nodes` and `graph`, which
   * meant "monitor cluster health" classified as a topology decision and got a
   * node-link diagram instead of an instrument. Words that merely *describe* a
   * group of things are not a statement that the relationships are the point.
   * `monitor` is also checked first, because "monitor X" is unambiguous and should
   * not be re-interpreted by whatever X happens to be.
   */
  { kind: "monitor", pattern: /\b(monitor|monitoring|watch|watching|track|status|health|utilisation|utilization|throughput|live|realtime|real-time|intervene)\b/i },
  { kind: "topology", pattern: /\b(topolog\w*|network topology|node-link|fleet|architecture|connectivity|how .* connect\w*)\b/i },
  // Integrations speak provider/endpoint/profile, so they get their own shell:
  // a provider list beside an endpoint detail pane, never a generic form.
  { kind: "integration", pattern: /\b(integrat\w*|provider|endpoint|webhook|api key|connect .* service)\b/i },
  { kind: "configure", pattern: /\b(configure|settings|setup|set up|tune|parameter|preference)\b/i },
  { kind: "explore", pattern: /\b(find|search|browse|filter|discover|list|explore)\b/i },
  { kind: "inspect", pattern: /\b(inspect|detail|understand|see|view|review|diagnose|why)\b/i },
  { kind: "author", pattern: /\b(create|new|add|compose|write|deploy|push|provision)\b/i },
];

/** Classifies the primary decision. Exported for tests and for reporting. */
export function classifyDecision(primaryDecision: string): DecisionKind {
  for (const { kind, pattern } of DECISION_PATTERNS) {
    if (pattern.test(primaryDecision)) return kind;
  }
  return "inspect";
}

/**
 * True when a region already carries the screen's primary action — either the
 * planner's own action region, or a shell region whose reason declares the
 * launch/commit step. Used both when honouring action intent and by the
 * plan-completeness check.
 */
export function isActionBearing(region: { id: string; because: string }): boolean {
  return region.id === "action" || /\b(launch|commit|primary|approve)\s+action\b/i.test(region.because);
}

/* -------------------------------------------------------------------------- */
/* Region synthesis                                                            */
/* -------------------------------------------------------------------------- */

interface PlannedRegion {
  id: string;
  role: Region["role"];
  composition: Composition;
  width: Region["width"];
  height: Region["height"];
  grow: number;
  gap?: number;
  padding?: number;
  /** Why this region exists. Shown to the user, and to the model. */
  because: string;
  /** Existing component this region will instance, resolved at plan time. */
  reuse?: { componentId: string; name: string };
}

/**
 * Builds the ordered region list for a decision kind.
 *
 * Hand-written per kind rather than generated, because these encode actual design
 * judgement about what each kind of screen needs. A generic algorithm here would
 * reproduce the dashboard it exists to prevent.
 */
const SHELLS: Record<DecisionKind, (intent: ScreenIntent) => PlannedRegion[]> = {
  /* Choosing between options: a comparison surface with the option list, plus an
     inspector for detail. The list is the widest region because comparing means
     reading across rows. */
  select: (intent) => {
    const patterns = intent.existingPatterns ?? [];
    const listLabel = patterns.some((p) => /table|list|grid/i.test(p)) ? "table" : "content";
    return [
      { id: "nav", role: "navigation", composition: "instrument", width: 240, height: "fill", grow: 0, because: "orientation: where am I in the product" },
      { id: "header", role: "header", composition: "editorial", width: "fill", height: 72, grow: 0, padding: 24, because: `the decision, stated: "${intent.primaryDecision}"` },
      { id: listLabel, role: "content", composition: "table", width: "fill", height: "fill", grow: 1, gap: 16, padding: 24, because: "the options, arranged so they can be compared rather than admired" },
      { id: "inspector", role: "inspector", composition: "split-view", width: 360, height: "fill", grow: 0, gap: 24, because: "detail for the currently focused option" },
    ];
  },

  /* Launching something onto infrastructure: the candidates compare in rows, and
     the inspector carries the placement decision — where the thing should run,
     required vs available capacity, and the fit verdict. When the active
     project profile STATES a placement truth (for example: placement is
     recommended automatically, never dragged by hand), that truth is claimed; a general
     project's deployment screen states it neutrally instead, because "the
     system decides for you" is one product's truth, not the decision's. The
     launch action itself arrives as an action region when the caller names it
     (see planScreen). */
  deploy: (intent) => {
    const spec = profileForProduct(intent.product);
    const placement = spec?.placementTruth
      ? `the automatic placement recommendation for the selected candidate: where it should run, required vs available memory, and the fit verdict — ${spec.placementTruth}`
      : "the placement decision for the selected candidate: where it should run, what is required against what is available, and the fit verdict — stated beside the launch, never discovered after it";
    return [
      { id: "nav", role: "navigation", composition: "instrument", width: 240, height: "fill", grow: 0, because: "orientation: where am I in the product" },
      { id: "header", role: "header", composition: "editorial", width: "fill", height: 72, grow: 0, padding: 24, because: `the deployment decision, stated: "${intent.primaryDecision}"` },
      { id: "candidates", role: "content", composition: "table", width: "fill", height: "fill", grow: 1, gap: 16, padding: 24, because: "the candidates, each row carrying what makes it eligible and its fit, so the choice reads across rows rather than as a gallery" },
      { id: "placement", role: "inspector", composition: "split-view", width: 360, height: "fill", grow: 0, gap: 24, because: placement },
    ];
  },

  /* Watching state: an instrument. Status rail for at-a-glance, primary visual for
     the thing being watched. */
  monitor: () => [
    { id: "rail", role: "status-rail", composition: "instrument", width: "fill", height: 64, grow: 0, padding: 16, because: "state at a glance, read without focusing" },
    { id: "primary-visual", role: "primary-visual", composition: "instrument", width: "fill", height: "fill", grow: 2, gap: 24, padding: 24, because: "the primary signal, given the most space" },
    { id: "detail", role: "secondary", composition: "split-view", width: "fill", height: 240, grow: 0, gap: 16, padding: 24, because: "the underlying data behind the signal" },
  ],

  /* How things connect: the diagram is the screen. A rail for context, the map
     filling everything else. No inspector, because a topology has no single
     subject to inspect. */
  topology: () => [
    { id: "rail", role: "status-rail", composition: "instrument", width: "fill", height: 56, grow: 0, padding: 16, because: "fleet summary: counts and aggregate state" },
    { id: "map", role: "primary-visual", composition: "topology", width: "fill", height: "fill", grow: 1, gap: 32, padding: 24, because: "the relationships themselves, which are the content" },
  ],

  compare: () => [
    { id: "nav", role: "navigation", composition: "instrument", width: 208, height: "fill", grow: 0, because: "orientation" },
    { id: "header", role: "header", composition: "editorial", width: "fill", height: 72, grow: 0, padding: 24, because: "what is being compared, stated plainly" },
    { id: "left", role: "content", composition: "split-view", width: "fill", height: "fill", grow: 1, gap: 24, padding: 24, because: "first subject" },
    { id: "right", role: "content", composition: "split-view", width: "fill", height: "fill", grow: 1, gap: 24, padding: 24, because: "second subject, aligned to the first so differences read as differences" },
  ],

  configure: () => [
    { id: "nav", role: "navigation", composition: "instrument", width: 240, height: "fill", grow: 0, because: "orientation" },
    { id: "form", role: "content", composition: "editorial", width: 480, height: "fill", grow: 0, gap: 16, padding: 24, because: "the controls, in one column so their order reads as a sequence" },
    { id: "preview", role: "primary-visual", composition: "canvas", width: "fill", height: "fill", grow: 1, gap: 24, padding: 24, because: "the effect of the settings, so a change is never a leap of faith" },
  ],

  explore: () => [
    { id: "nav", role: "navigation", composition: "instrument", width: 240, height: "fill", grow: 0, because: "orientation" },
    { id: "filters", role: "header", composition: "editorial", width: "fill", height: 64, grow: 0, padding: 16, because: "narrowing, before listing" },
    { id: "results", role: "content", composition: "table", width: "fill", height: "fill", grow: 1, gap: 12, padding: 24, because: "the results, dense enough to scan" },
  ],

  inspect: () => [
    { id: "nav", role: "navigation", composition: "instrument", width: 208, height: "fill", grow: 0, because: "orientation" },
    { id: "subject", role: "primary-visual", composition: "canvas", width: "fill", height: "fill", grow: 2, gap: 24, padding: 32, because: "the thing being understood, given the most room" },
    { id: "context", role: "inspector", composition: "split-view", width: 360, height: "fill", grow: 0, gap: 24, because: "surrounding state that gives the subject meaning" },
  ],

  // Integrations are provider/endpoint/profile concepts, not generic settings:
  // a provider list beside an endpoint detail pane, with the connection state
  // always visible. A form would hide which provider each value belongs to.
  integration: () => [
    { id: "nav", role: "navigation", composition: "instrument", width: 240, height: "fill", grow: 0, because: "orientation" },
    { id: "providers", role: "content", composition: "table", width: 420, height: "fill", grow: 0, gap: 12, padding: 24, because: "the providers, each showing connection state at a glance" },
    { id: "endpoint", role: "inspector", composition: "split-view", width: "fill", height: "fill", grow: 1, gap: 24, padding: 24, because: "endpoint, profile and credentials for the selected provider" },
  ],

  author: () => [
    { id: "nav", role: "navigation", composition: "instrument", width: 240, height: "fill", grow: 0, because: "orientation" },
    { id: "canvas", role: "primary-visual", composition: "canvas", width: "fill", height: "fill", grow: 1, padding: 32, because: "the work surface" },
    { id: "controls", role: "inspector", composition: "split-view", width: 320, height: "fill", grow: 0, gap: 24, because: "the actions that apply to the current selection" },
  ],
};

/**
 * Named screen templates (spec §14).
 *
 * The shells above already select by decision; this table names them so the
 * choice is explicit, comparable and paste-ready. A template is a promise about
 * what the screen is for, not a layout preset: "list-detail" for choosing
 * between options, "telemetry" for watching state, and so on.
 */
export interface ScreenTemplate {
  name: string;
  kinds: DecisionKind[];
  why: string;
}

export const SCREEN_TEMPLATES: ScreenTemplate[] = [
  { name: "topology", kinds: ["topology"], why: "relationships are the content; the diagram is the screen" },
  { name: "list-detail", kinds: ["select", "compare", "explore"], why: "options on one side, detail on the other; choosing needs both visible" },
  { name: "model-analysis", kinds: ["inspect"], why: "one subject given the most room, context beside it" },
  { name: "runtime", kinds: ["configure", "author"], why: "controls beside a live preview, so a change is never a leap of faith" },
  { name: "telemetry", kinds: ["monitor"], why: "state at a glance above the signal, data beneath it" },
  { name: "integration", kinds: ["integration"], why: "providers listed with state, endpoint detail for the selection" },
  { name: "deployment-fit", kinds: ["deploy"], why: "candidates compared in rows beside the automatic placement recommendation, with the launch action committed in the open" },
];

/** Names the screen template for a decision kind. Every kind has exactly one. */
export function templateFor(kind: DecisionKind): ScreenTemplate {
  return SCREEN_TEMPLATES.find((t) => t.kinds.includes(kind)) ?? SCREEN_TEMPLATES[2]!;
}

/**
 * Whether the inferred surface genuinely wants a navigation rail.
 *
 * Only an app workspace earns one by default. A caller can still ask for one by
 * naming navigation/sidebar/rail anywhere they describe the screen — decision,
 * goal, screen name, primary object, available information or existing
 * patterns: an explicit request wins over the surface default. No surface
 * (`null`) keeps the historical decision-led behaviour.
 *
 * Exported so every entry point (plan_screen, the pipeline) resolves the same
 * navigation decision from the same words instead of re-deriving it.
 */
export function surfaceWantsNavigation(surface: ProductSurface | null, intent: ScreenIntent): boolean {
  if (surface === null) return true;
  if (surface === "dashboard") return true;
  const explicit = [
    intent.primaryDecision,
    intent.goal ?? "",
    intent.name ?? "",
    intent.primaryObject ?? "",
    ...(intent.availableInformation ?? []),
    ...(intent.existingPatterns ?? []),
  ].join(" ");
  return /\b(nav(?:igation)?|sidebar|side rail)\b/i.test(explicit);
}

/**
 * Whether the caller explicitly asked for a SIDE navigation rail — the one
 * request that overrides reused top-nav evidence. "Top nav"/"top navigation"
 * phrases are stripped first: asking to reuse the file's top nav is not
 * asking for a sidebar, and counting it as one would keep the very rail the
 * evidence removes. A bare "navigation" still counts (the historical shells
 * read it as a rail). Exported for the tools/pipeline layers.
 */
export function explicitSideNavigationRequest(intent: ScreenIntent): boolean {
  const text = [
    intent.primaryDecision,
    intent.goal ?? "",
    intent.name ?? "",
    intent.primaryObject ?? "",
    ...(intent.availableInformation ?? []),
    ...(intent.existingPatterns ?? []),
  ].join(" ");
  const stripped = text.replace(/\btop[\s-]*(?:nav(?:igation)?|bar)\b/gi, " ");
  return /\b(sidebar|side\s*rail|side\s*nav(?:igation)?|left\s*rail|nav(?:igation)?)\b/i.test(stripped);
}

/** The shared top nav's height, or the 64px fallback when none was recorded. */
function topNavHeightFor(shell: ExistingShell): number {
  const h = shell.topNavHeight;
  return typeof h === "number" && Number.isFinite(h) && h > 0 ? Math.round(h) : 64;
}

/**
 * Applies existing-shell evidence to a planned region list, whatever its
 * source (task-derived or kind shell). Idempotent: derivation already
 * applies the top transform, so an existing header is re-sized in place and
 * an existing `steps` region is never duplicated.
 *
 * - `"top"`: no navigation side-rail region (unless the caller explicitly
 *   asked for one); the `header` becomes the reused top nav at the shared
 *   height, full width, first among content; a `steps` region (secondary,
 *   56px) sits directly under it when the existing screens share a step bar.
 * - `"side"`: unchanged — the decision shell's rail is the shared shell.
 * - `"none"`: no rail region (unless explicitly requested).
 */
function applyExistingShell(
  regions: PlannedRegion[],
  intent: ScreenIntent,
): { regions: PlannedRegion[]; applied: boolean; because: string } {
  const shell = intent.existingShell;
  if (!shell) return { regions, applied: false, because: "no existing-shell evidence" };
  const explicitSideNav = explicitSideNavigationRequest(intent);

  if (shell.nav === "side") {
    return {
      regions,
      applied: true,
      because: "existing screens share a side rail, so the decision shell's navigation rail is kept as-is",
    };
  }

  if (shell.nav === "none") {
    if (explicitSideNav) {
      return {
        regions,
        applied: false,
        because: "existing screens share no navigation shell, but the caller explicitly asked for a navigation rail, so it is kept",
      };
    }
    const hadNav = regions.some((r) => r.role === "navigation");
    return {
      regions: regions.filter((r) => r.role !== "navigation"),
      applied: hadNav,
      because: "existing screens share no navigation shell (no top band or side rail in a majority of frames), so no side rail is planned",
    };
  }

  // nav === "top"
  const topHeight = topNavHeightFor(shell);
  const out: PlannedRegion[] = explicitSideNav ? [...regions] : regions.filter((r) => r.role !== "navigation");
  let header = out.find((r) => r.id === "header");
  if (header) {
    header.width = "fill";
    header.height = topHeight;
    header.grow = 0;
    if (!/top nav/i.test(header.because)) {
      header.because = `${header.because} — reused top nav: the file's shared top navigation (${topHeight}px), not a side rail`;
    }
    // The top nav is the first content band; a kept side rail (explicit
    // request) stays ahead of it only in declaration order — the layout
    // engine extracts a side rail regardless of position.
    const at = out.indexOf(header);
    if (at > 0) {
      out.splice(at, 1);
      const navIndex = out.findIndex((r) => r.role === "navigation");
      out.splice(navIndex >= 0 ? navIndex + 1 : 0, 0, header);
    }
  } else {
    header = {
      id: "header", role: "header", composition: "editorial", width: "fill", height: topHeight, grow: 0, padding: 24,
      because: `reused top nav: the file's shared top navigation (${topHeight}px), carrying the decision stated: "${intent.primaryDecision}"`,
    };
    const navIndex = out.findIndex((r) => r.role === "navigation");
    out.splice(navIndex >= 0 ? navIndex + 1 : 0, 0, header);
  }
  if (shell.stepBar && !out.some((r) => r.id === "steps")) {
    out.splice(out.indexOf(header) + 1, 0, {
      id: "steps", role: "secondary", composition: "editorial", width: "fill", height: 56, grow: 0, padding: 16,
      because: "the file's shared step bar below the top nav, reused as-is: where this screen stands in the flow, in order",
    });
  }
  return {
    regions: out,
    applied: true,
    because: `existing screens share a top nav (${topHeight}px${shell.stepBar ? ", with a step bar below it" : ""}), reused instead of the default side rail${explicitSideNav ? " — an explicit navigation request keeps its rail beside it" : ""}`,
  };
}

/**
 * Surfaces whose page structure is owned by the surface rather than the
 * decision verb. Settings, onboarding and form pages read as one column;
 * marketing and pricing keep their decision shell (only the rail is dropped),
 * and dashboard/mobile are served by the existing decision and artefact paths.
 * Instruments and relationship maps stay composition-led: a settings word in
 * the brief does not turn a monitor into a form.
 */
function surfaceOwnsShell(surface: ProductSurface, kind: DecisionKind): boolean {
  if (surface === "dashboard" || surface === "mobile" || surface === "pricing" || surface === "marketing") return false;
  return !["deploy", "monitor", "topology"].includes(kind);
}

/**
 * The single-column shell a content surface follows: a header and its sections,
 * never nav + table + inspector. Configure keeps a preview beneath the controls,
 * because a setting that cannot be seen taking effect is not honestly settable.
 */
function surfaceShell(surface: ProductSurface, kind: DecisionKind): PlannedRegion[] {
  const regions: PlannedRegion[] = [
    { id: "header", role: "header", composition: "editorial", width: "fill", height: 72, grow: 0, padding: 24, because: `the ${surface} page's title and orientation, stated once, with no app rail` },
    { id: "form", role: "content", composition: "editorial", width: "fill", height: "fill", grow: 1, gap: 16, padding: 24, because: `the ${surface} sections, in one column so their order reads as a sequence` },
  ];
  if (kind === "configure") {
    regions.push({ id: "preview", role: "secondary", composition: "canvas", width: "fill", height: 240, grow: 0, gap: 16, padding: 24, because: "the effect of a change, shown beneath the controls rather than folded into a second pane" });
  }
  return regions;
}

/** The template name a content surface promises, when it owns the shell. */
function surfaceTemplateName(surface: ProductSurface): string {
  if (surface === "onboarding") return "onboarding-flow";
  if (surface === "form") return "form-single-column";
  return "settings-sections";
}

/* -------------------------------------------------------------------------- */
/* Screen archetypes (FigDes §23)                                              */
/* -------------------------------------------------------------------------- */

/**
 * Named screens with their objective, decision, information
 * priority and anti-patterns.
 *
 * Archetypes answer "which known screen is this" before planning starts, so a
 * request like "design the Model Fit screen" inherits its objective, decision
 * and template instead of re-deriving them from scratch — and inherits its
 * anti-patterns too, which is where the value compounds.
 */
export interface ScreenArchetype {
  name: string;
  objective: string;
  decision: string;
  kind: DecisionKind;
  template: string;
  priority: string[];
  antiPatterns: string[];
}

export const SCREEN_ARCHETYPES: ScreenArchetype[] = [
  { name: "compute-overview", objective: "Show fleet state at a glance", decision: "where needs attention", kind: "monitor", template: "telemetry", priority: ["status rail", "primary signal", "underlying data"], antiPatterns: ["KPI card walls", "chat-first layout"] },
  { name: "device-setup", objective: "Get a new device into the fleet", decision: "confirm the discovered device", kind: "configure", template: "runtime", priority: ["discovered device", "confirmation", "preview"], antiPatterns: ["manual pairing wizards", "QR-scan flows"] },
  { name: "device-detail", objective: "Understand one machine", decision: "diagnose this device", kind: "inspect", template: "model-analysis", priority: ["device subject", "health context", "actions"], antiPatterns: ["raw spec dumps"] },
  { name: "model-explorer", objective: "Choose between models", decision: "select a model", kind: "select", template: "list-detail", priority: ["comparable rows", "fit state", "detail inspector"], antiPatterns: ["marketing cards", "chat-first layout"] },
  { name: "model-fit", objective: "Decide whether a model runs here", decision: "run vs change model", kind: "compare", template: "list-detail", priority: ["fit verdict", "requires vs available", "recommended config", "run action"], antiPatterns: ["six-card checklists", "manual shard dragging as default"] },
  { name: "deployment", objective: "Ship a model to the fleet", decision: "confirm the rollout", kind: "configure", template: "runtime", priority: ["target selection", "preview of effect", "commit action"], antiPatterns: ["leaps of faith", "hidden consequences"] },
  { name: "runtime", objective: "Watch inference live", decision: "intervene or let run", kind: "monitor", template: "telemetry", priority: ["live signal", "controls", "recent events"], antiPatterns: ["static dashboards pretending to be live"] },
  { name: "topology", objective: "See how the fleet connects", decision: "find the weak link", kind: "topology", template: "topology", priority: ["relationship diagram", "selected node", "latency labels"], antiPatterns: ["node lists without edges", "unlabeled lines"] },
  { name: "performance", objective: "Compare throughput over time", decision: "is this regressing", kind: "compare", template: "list-detail", priority: ["overlaid traces", "baseline", "regression callout"], antiPatterns: ["single numbers without history"] },
  { name: "activity", objective: "Review what happened", decision: "what needs follow-up", kind: "explore", template: "list-detail", priority: ["filters", "dense event rows", "detail"], antiPatterns: ["undifferentiated logs"] },
  { name: "integration", objective: "Connect an external provider", decision: "configure this provider", kind: "integration", template: "integration", priority: ["provider list with state", "endpoint detail", "credentials"], antiPatterns: ["generic settings forms", "bespoke nouns"] },
  { name: "api", objective: "Use the product programmatically", decision: "copy the right call", kind: "explore", template: "list-detail", priority: ["endpoint list", "code sample", "auth state"], antiPatterns: ["prose documentation pages"] },
  { name: "fleet", objective: "Manage many machines", decision: "act on a subset", kind: "explore", template: "list-detail", priority: ["filters", "bulk selection", "group actions"], antiPatterns: ["one screen per machine"] },
  { name: "site", objective: "Understand one location", decision: "is this site healthy", kind: "inspect", template: "model-analysis", priority: ["site subject", "device roster", "alerts"], antiPatterns: ["fleet views scoped by accident"] },
  { name: "pool", objective: "Manage a resource pool", decision: "rebalance or hold", kind: "monitor", template: "telemetry", priority: ["capacity signal", "member list", "rebalance action"], antiPatterns: ["tables without totals"] },
  { name: "team", objective: "Manage people and access", decision: "grant or revoke", kind: "explore", template: "list-detail", priority: ["member list", "role detail", "audit trail"], antiPatterns: ["settings mazes"] },
  { name: "policy", objective: "Set fleet-wide rules", decision: "approve this policy", kind: "configure", template: "runtime", priority: ["rule controls", "blast-radius preview", "approve action"], antiPatterns: ["consequence-free toggles"] },
  { name: "audit", objective: "Trace what changed", decision: "find the cause", kind: "explore", template: "list-detail", priority: ["time filters", "event rows", "actor detail"], antiPatterns: ["raw log dumps"] },
  { name: "capacity", objective: "Plan headroom", decision: "add capacity or wait", kind: "monitor", template: "telemetry", priority: ["headroom signal", "growth trend", "recommendation"], antiPatterns: ["gauges without numbers"] },
];

/** Looks an archetype up by name (case- and separator-insensitive). */
export function archetypeFor(name: string): ScreenArchetype | undefined {
  const key = name.toLowerCase().replace(/[^a-z0-9]+/g, "");
  return SCREEN_ARCHETYPES.find((a) => a.name.replace(/[^a-z0-9]+/g, "") === key);
}

/**
 * Infers the archetype from the decision itself, when the caller did not name
 * one. Deliberately narrow: it fires only for the `deploy` kind, which no
 * existing classification produces, and ONLY while a profile that declares
 * archetype inference is active (GitHub issue #27) — a product's known-screen
 * inference must not apply to a general project's plan. Under a profile that
 * declares it,
 * a deployment decision about models is the model-fit screen (its priorities —
 * fit verdict, requires-vs-available, recommended config, run action — are
 * exactly what the plan must carry); one about the cluster or fleet itself is
 * the deployment screen.
 */
function inferArchetypeFromDecision(kind: DecisionKind, decision: string, product: string | undefined): ScreenArchetype | undefined {
  const spec = profileForProduct(product);
  if (!spec?.archetypeInference) return undefined;
  if (kind !== "deploy") return undefined;
  if (/\bmodel\w*\b/i.test(decision)) return archetypeFor("model-fit");
  if (/\bcluster\b|\bfleet\b|\broll\s?out\b|\brollout\b|\bshard\b/i.test(decision)) return archetypeFor("deployment");
  return undefined;
}

/**
 * Resolves the archetype for an intent: stated by name wins (explicitly
 * requested — valid under any profile), otherwise inferred ONLY when the
 * active product profile declares the inference. Exported so callers (plan
 * tools, the pipeline) resolve the same archetype the planner resolves,
 * instead of re-deriving it.
 */
export function resolveArchetype(primaryDecision: string, archetype?: string, product?: string): ScreenArchetype | undefined {
  if (archetype !== undefined) return archetypeFor(archetype);
  return inferArchetypeFromDecision(classifyDecision(primaryDecision), primaryDecision, product);
}

/* -------------------------------------------------------------------------- */
/* Artefact types (GitHub issue #27 — P0)                                     */
/* -------------------------------------------------------------------------- */

/**
 * The artefact types an artefact-led plan can follow.
 *
 * Decision kind answers "what is the user doing here". Artefact type answers
 * "what kind of thing am I designing" — and for several kinds, the artefact
 * decides the composition, not the decision: an editorial page's structure is
 * a reading rhythm whatever its decision; a landing page is a narrative with
 * one conversion action; a narrow-viewport flow is one column. Treating the
 * artefact as first-class input is what keeps FigDes from defaulting every
 * brief into an application shell.
 */
export const ARTEFACT_TYPES = [
  "product-ui", // application screens (the default decision-led path)
  "mobile", // narrow-viewport form/workflow
  "landing", // marketing page: narrative + one conversion action
  "editorial", // long-form/typographic structure
  "dataviz", // data visualisation with meaningful scales
  "diagram", // technical/system diagram with real connections
  "identity", // brand/identity exploration: editable vector geometry
  "design-system", // system specimens: tokens, type ramp, components
  "presentation", // decks: plan alongside format:'deck'
] as const;

export type ArtefactType = (typeof ARTEFACT_TYPES)[number];

export function isArtefactType(artefact: string): artefact is ArtefactType {
  return (ARTEFACT_TYPES as readonly string[]).includes(artefact);
}

interface ArtefactLayout {
  regions: PlannedRegion[];
  template: string;
  why: string;
  /** One adjustment the artefact makes to the canvas itself, when it does. */
  canvas?: { width: number; height: number };
}

/**
 * The composition each artefact-led type follows, with reasons.
 *
 * Written per type, like the decision shells: these encode actual design
 * judgement and would reproduce the wrong thing if generated. Every region's
 * `because` says why it exists in THIS artefact, not which slot it fills.
 */
const ARTEFACT_LAYOUTS: Record<Exclude<ArtefactType, "product-ui" | "presentation">, ArtefactLayout> = {
  mobile: {
    template: "mobile-flow",
    why: "a narrow viewport is one column with thumb-reachable actions, never two panes side by side",
    canvas: { width: 390, height: 844 },
    regions: [
      { id: "header", role: "header", composition: "editorial", width: "fill", height: 56, grow: 0, padding: 16, because: "where the flow stands: one line of orientation, no rail" },
      { id: "steps", role: "content", composition: "editorial", width: "fill", height: "fill", grow: 1, gap: 16, padding: 16, because: "the inputs and validation, stacked one-column: readable at arm's length, thumb-reachable, with errors inline at the control" },
      { id: "submit", role: "footer", composition: "editorial", width: "fill", height: 88, grow: 0, padding: 16, because: "the commit action, pinned and always visible: on a narrow viewport the primary action disappears into a scroll if it is not pinned" },
    ],
  },
  landing: {
    template: "landing-narrative",
    why: "a marketing page is a narrative with one conversion action, not a product tour",
    regions: [
      { id: "hero", role: "primary-visual", composition: "editorial", width: "fill", height: 480, grow: 2, gap: 24, padding: 48, because: "the promise, stated once, beside the single conversion action — a visitor reads this in five seconds or leaves" },
      { id: "proof", role: "content", composition: "editorial", width: "fill", height: 220, grow: 0, gap: 24, padding: 32, because: "the credibility band: results, names, one quote — evidence, not a second sales pitch" },
      { id: "explain", role: "content", composition: "split-view", width: "fill", height: "fill", grow: 1, gap: 32, padding: 32, because: "how it works, narrated in order — this is where detail belongs, not in the hero" },
      { id: "cta", role: "footer", composition: "editorial", width: "fill", height: 120, grow: 0, padding: 24, because: "the conversion action repeated once at the end of the narrative — not three CTAs competing mid-page" },
    ],
  },
  editorial: {
    template: "editorial-rhythm",
    why: "long-form structure is a reading rhythm: one column, set for line length, with the piece's own furniture",
    regions: [
      { id: "masthead", role: "header", composition: "editorial", width: "fill", height: 160, grow: 0, padding: 40, because: "the piece's masthead: publication, title and standfirst — the first read leads" },
      { id: "column", role: "content", composition: "editorial", width: 720, height: "fill", grow: 1, gap: 16, padding: 32, because: "the body, one column wide for a line length that stays readable (45-90 characters); hierarchy comes from the type ramp, not from boxes" },
      { id: "furniture", role: "inspector", composition: "editorial", width: 280, height: "fill", grow: 0, gap: 16, because: "the piece's furniture set beside the column: pull-quotes, captions and footnotes, never competing with the body" },
    ],
  },
  dataviz: {
    template: "data-axes",
    why: "a visualisation owes the reader real scales: axes, a legend, and the relationship the data actually has",
    regions: [
      { id: "titled", role: "header", composition: "editorial", width: "fill", height: 72, grow: 0, padding: 24, because: "the question the chart answers, stated plainly" },
      { id: "chart", role: "primary-visual", composition: "instrument", width: "fill", height: "fill", grow: 1, gap: 24, padding: 24, because: "the chart itself, drawn as editable vectors with evident scales and labelled series — not rectangles approximating bars" },
      { id: "legend", role: "inspector", composition: "split-view", width: 320, height: "fill", grow: 0, gap: 16, because: "the legend, units and data caveats beside the chart: a scale without units is decoration" },
    ],
  },
  diagram: {
    template: "relationship-map",
    why: "a diagram is its connections: nodes and edges as one semantic structure, not shapes placed on a canvas",
    regions: [
      { id: "map", role: "primary-visual", composition: "topology", width: "fill", height: "fill", grow: 1, gap: 32, padding: 24, because: "the relationships themselves: nodes as connected objects carrying real edges, re-relatable when a node moves or resizes" },
      { id: "legend", role: "inspector", composition: "split-view", width: 320, height: "fill", grow: 0, gap: 16, because: "labels, key and edge meanings: an unlabelled line shows nothing" },
    ],
  },
  identity: {
    template: "identity-exploration",
    why: "identity work lives as geometry: marks drawn as editable vectors and specimens beside them, never a screenshot in a frame",
    regions: [
      { id: "marks", role: "primary-visual", composition: "canvas", width: "fill", height: "fill", grow: 1, padding: 40, because: "the mark explorations, drawn as editable vector geometry with real anchor points — the artefact of this screen is the geometry itself" },
      { id: "palette", role: "content", composition: "editorial", width: 320, height: "fill", grow: 0, gap: 16, padding: 24, because: "the palette with names and values, and the restraint rule that governs using it" },
      { id: "ramp", role: "inspector", composition: "split-view", width: 320, height: "fill", grow: 0, gap: 16, because: "the type ramp and lockup rules, so the identity survives outside this artboard" },
    ],
  },
  "design-system": {
    template: "system-specimens",
    why: "a design-system artefact is its vocabulary: tokens, the type ramp and the component specimens that consume them",
    regions: [
      { id: "tokens", role: "content", composition: "table", width: 420, height: "fill", grow: 0, gap: 12, padding: 24, because: "the vocabulary: token names, values and where each is allowed, arranged for scanning rows" },
      { id: "specimens", role: "primary-visual", composition: "canvas", width: "fill", height: "fill", grow: 1, gap: 32, padding: 32, because: "the components as instances, shown at real sizes with their states — a specimen that is a rebuilt rectangle lies about the system" },
      { id: "ramp", role: "inspector", composition: "split-view", width: 320, height: "fill", grow: 0, gap: 16, because: "the type ramp with its sizes and use rules beside the specimens" },
    ],
  },
};

/** The artefact-led composition for a named type, or null for product-ui. */
export function artefactLayout(artefact: string | undefined): ArtefactLayout | null {
  if (artefact === undefined) return null;
  if (isArtefactType(artefact) === false) return null;
  if (artefact === "product-ui" || artefact === "presentation") return null;
  const layout = ARTEFACT_LAYOUTS[artefact as Exclude<ArtefactType, "product-ui" | "presentation">];
  return layout ?? null;
}

/* -------------------------------------------------------------------------- */
/* Warnings                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Flags an intent that will produce a generic result regardless of how well it
 * is executed.
 *
 * These are the §51 failure modes caught at planning time, which is far cheaper
 * than catching them in a render two passes later.
 */
function intentWarnings(intent: ScreenIntent, regions: PlannedRegion[]): string[] {
  const out: string[] = [];

  const metricish = /metric|total|count|average|avg|percentage|%/i;
  if (metricish.test(intent.primaryDecision)) {
    out.push(
      "The primary decision is phrased as a metric. Usually the number is the destination rather than the decision: " +
        "if the user only needs to read a value, a status rail is enough, and a whole screen for one number is where card walls come from. " +
        "If the number really is the decision - choosing between options by a figure - say what the options are.",
    );
  }

  if (!intent.availableInformation || intent.availableInformation.length === 0) {
    out.push(
      "No available information was listed. The planner will guess what to show. " +
        "Name the data you actually have - a plan built on assumed data produces confident, wrong layouts.",
    );
  }

  if (intent.primaryDecision.length > 80) {
    out.push("primaryDecision is unusually long. State it as a short noun phrase ('select a model'), not a sentence describing a screen.");
  }

  const generic = /dashboard|admin|overview|home|main page|analytics/i.test(intent.primaryDecision);
  if (generic) {
    out.push(
      `'${intent.primaryDecision}' names a page type, not a decision. Page types are what produce generic layouts. ` +
        "Name what the user decides here instead.",
    );
  }

  if (!intent.audience) {
    out.push("No audience given. Density and vocabulary will default to a general consumer; name the audience if that is not right.");
  }

  return out;
}

/* -------------------------------------------------------------------------- */
/* Pass plan (§32)                                                             */
/* -------------------------------------------------------------------------- */

export interface PlannedPass {
  pass: number;
  name: string;
  /** What this pass may add. */
  add: string[];
  /** What this pass must not do yet. */
  hold: string[];
  /** How the pass is judged done. */
  done: string;
  /** Human approval required before moving on (§38). */
  checkpoint: boolean;
}

const PASS_NAMES = ["composition", "information", "visual refinement", "interaction states", "QA"] as const;

/**
 * The five-pass strategy from §32, specialised to this screen.
 *
 * The `hold` list is the important half. Without an explicit "not yet", a model
 * asked to build in passes will do everything in pass one anyway — the passes only
 * work if each says what it is *not* allowed to touch.
 */
export function planPasses(intent: ScreenIntent, regions: PlannedRegion[], composition: Composition): PlannedPass[] {
  const regionNames = regions.map((r) => r.id);

  return [
    {
      pass: 1,
      name: PASS_NAMES[0],
      add: [`Empty frames for: ${regionNames.join(", ")}`, "One headline naming the decision", "The primary visual as a single placeholder"],
      hold: [
        "No text content beyond the headline",
        "No repeated components - not one card, pill or row",
        "No metrics. Pass 1 is where three-card layouts appear, and they are impossible to remove once every region is full.",
      ],
      done: "You can name each region and say why it exists, and the composition is one you would defend.",
      checkpoint: true,
    },
    {
      pass: 2,
      name: PASS_NAMES[1],
      add: [
        `Labels and content inside: ${regionNames.join(", ")}`,
        `Real data from: ${(intent.availableInformation ?? []).join(", ") || "whatever you actually have"}`,
        "Controls the decision needs, and nothing more",
        "Component instances via find_component, not rebuilt from rectangles",
      ],
      hold: ["No visual polish. Spacing and type tuning is pass 3, and doing it now means doing it twice."],
      done: "A person who knows the domain can read every value and complete the decision.",
      checkpoint: false,
    },
    {
      pass: 3,
      name: PASS_NAMES[2],
      add: ["Spacing, scale, alignment, density", "Typography hierarchy and a monospaced face for machine data", "Whitespace as deliberate space, not leftover"],
      hold: ["No new content or regions. This pass only tunes what exists; adding here hides a structural problem."],
      done: "review_design returns no high-confidence findings and nothing looks accidental.",
      checkpoint: false,
    },
    {
      pass: 4,
      name: PASS_NAMES[3],
      add: ["hover, selected, disabled", "loading, empty, error, success"],
      hold: ["No layout changes. A state that does not fit reveals a pass 1 or 2 problem, not a state problem."],
      done: "Every state that can occur is drawn, especially empty and error.",
      checkpoint: false,
    },
    {
      pass: 5,
      name: PASS_NAMES[4],
      add: ["review_design, render_design (detail low), design_guard"],
      hold: ["No fixes invented from a render alone. Judge hierarchy and balance from the image; take structure from the tools."],
      done: "design_guard returns no FAIL, review_design has no high-confidence findings, and one render confirms the composition reads.",
      checkpoint: true,
    },
  ];
}

/* -------------------------------------------------------------------------- */
/* Plan                                                                        */
/* -------------------------------------------------------------------------- */

export interface CompositionBox {
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  why: string;
}

export interface ScreenPlan {
  intent: {
    goal?: string;
    audience?: string;
    /** Raw information items the plan was derived from. Survives classification. */
    availableInformation?: string[];
    /** File patterns the plan was asked to respect. */
    existingPatterns?: string[];
    /** Visual direction that biased pattern selection. */
    visualDirection?: string;
    primaryDecision: string;
    decisionKind: DecisionKind;
    canvas: { width: number; height: number; grid: number };
    /** The primary action the caller named, echoed so the build carries it. */
    primaryAction?: string;
    /** Secondary actions the caller named, echoed. */
    secondaryActions?: string[];
    /** States the caller declared, echoed. */
    states?: string[];
    /** The primary object the caller named, echoed. */
    primaryObject?: string;
    /** The resolved product id this plan was planned under, when one is. */
    product?: string;
    /** The artefact type the brief named, echoed. */
    artefact?: string;
    /** The existing-shell evidence this plan was planned under, echoed. */
    existingShell?: ExistingShell;
  };
  composition: Composition;
  /** The named screen template this plan follows (spec §14). */
  template: ScreenTemplate;
  /**
   * The product surface inferred from the decision, goal and artefact, with the
   * words that produced it. Absent when nothing named a surface. It shapes the
   * shell (a settings page is one content column, not an app shell) but the
   * decision classification still shapes the content.
   */
  surface?: { type: ProductSurface; because: string };
  /**
   * The artefact-led composition the plan follows, when the brief named an
   * artefact that owns one (issue #27). Absent for decision-led plans.
   */
  artefact?: { type: string; why: string };
  /**
   * The shared shell of the file's existing screens and whether this plan
   * reused it — so a caller can see why the shell was chosen (top nav with
   * step bar vs the default side rail). Absent when there was no evidence.
   * The tools layer enriches it with the inference frame counts.
   */
  shellReuse?: {
    nav: ExistingShell["nav"];
    topNavHeight?: number;
    stepBar?: boolean;
    applied: boolean;
    because: string;
    framesExamined?: number;
    /**
     * Frames actually used as majority evidence, after frames named like the
     * screen being planned (earlier outputs of this same screen) are skipped.
     * Equals `framesExamined` when no self-generated frames were skipped.
     */
    framesUsed?: number;
    /** Usable frames skipped because their name matches the current screen. */
    framesSkippedSelfGenerated?: number;
    topNavFrames?: number;
    sideRailFrames?: number;
    stepBarFrames?: number;
  };
  /**
   * The product profile this plan was planned under: the resolved product
   * (null = general, domain-neutral) and how many product rules were active
   * for preview checks. The tools layer attaches WHERE the profile resolved
   * from (argument, memory, key or none) as `profileSource`.
   */
  profile: { product: string | null; ruleCount: number };
  profileSource?: string;
  /**
   * The archetype this plan follows — stated by the caller or inferred from
   * the decision (see resolveArchetype) — when one resolves.
   */
  archetype?: ScreenArchetype;
  /**
   * Every information item the plan is required to carry: what the caller
   * stated, plus the resolved archetype's priority items. Archetype priority
   * was previously dead data; now it is plan material the build consumes.
   */
  requiredInformation: string[];
  /**
   * How the regions were determined: task-derived from the actual information,
   * or an explicit kind-shell fallback. A fallback is honest, not a failure —
   * but it must never masquerade as derived.
   */
  derivation: Derivation;
  /** The §31 2D model: geometry only, no content. */
  boxes: CompositionBox[];
  regions: PlannedRegion[];
  passes: PlannedPass[];
  /** The art director's decisions (FigDes §5): what the eye finds and why. */
  artDirection: ArtDirection;
  /** Compositions worth comparing, recommended first (FigDes §6). */
  compositionCandidates: Array<{ composition: Composition; recommended: boolean; why: string }>;
  /** Genuinely different visual directions. These are art-direction options, not three names for the same dashboard shell. */
  visualDirections: Array<{ id: string; name: string; principle: string; geometry: string; surface: string; density: string; trade: string }>;
  /** Execution guidance derived from the composition, not tool convenience. */
  execution: {
    mode: "native" | "hybrid" | "semantic";
    recommendedTool: "figdes_use_figma" | "design_runtime";
    nativeRequired: boolean;
    renderGate: boolean;
    reason: string;
  };
  /** Native composition contract for the direct Figma Plugin API path. */
  nativeComposition?: {
    buildOrder: string[];
    geometryPolicy: string;
    visualPrimitives: string[];
    relationshipPrimitives: string[];
    structureRequirements: string[];
  };
  /** Rule ids the plan is likely to trip, with what to do instead. */
  guardPreview: Array<{ rule: string; therefore: string }>;
  /** Composition alternatives worth putting to the user (§38). */
  alternatives: Array<{ composition: Composition; trade: string }>;
  warnings: string[];
  /** Ready to hand to design_runtime as a region skeleton. */
  program: {
    canvas: { name: string; width: number; height: number; grid: number };
    regions: Array<{ fn: string; id: string; args: Record<string, unknown> }>;
    /**
     * The composition contract (issue #28).
     *
     * The plan's composition model, frozen so the build can be measured
     * against it. `null` only when the plan resolved no geometry to check.
     */
    compositionContract?: CompositionContract | null;
    /**
     * The art director's taste, in the runtime's own vocabulary.
     *
     * Focal region plus hierarchy-derived weights, so a plan built from this
     * program inherits the plan's visual decisions instead of re-deriving (or
     * losing) them. Density is deliberately unset: it is a manner choice for
     * the author or the visualDirection, not something to infer from geometry.
     */
    visualIntent: { focal?: string; visualWeight: Record<string, number>; style?: string };
  };
}

/**
 * What the art director decides (FigDes §5).
 *
 * Every field answers one of the responsibilities: what the eye sees first,
 * what supports it, where whitespace is intentional, which object is the hero
 * and how large it is, how data becomes visual rather than another card. All
 * derived from the plan itself — nothing here is a guess about content that
 * does not exist yet.
 */
export interface ArtDirection {
  /** The region the eye finds first, or null when no region earns it. */
  focal: { id: string; why: string } | null;
  /** Regions ordered by visual priority, rank 1 first. */
  hierarchy: Array<{ rank: number; id: string; why: string }>;
  /** Reuse vs build guidance, grounded in the file's existing patterns. */
  componentStrategy: string;
  /** How this screen's data becomes visual rather than cards. */
  visualizationStrategy: string;
  /** Concrete composition constraints the builder must preserve. */
  compositionPrinciples: string[];
  /** Visual patterns this screen should actively reject. */
  avoid: string[];
  /** States this screen must draw, including profile runtime states where relevant. */
  interactionStates: string[];
  /** What could still go wrong, cheapest to hear now. */
  designRisks: string[];
  /** Three concrete visual directions to prevent the builder from collapsing into one template. */
  visualDirections: Array<{ id: string; name: string; principle: string; geometry: string; surface: string; density: string; trade: string }>;
}

/**
 * Produces the full screen plan.
 *
 * Geometry is resolved through the real layout engine rather than invented here,
 * so the plan shows the same numbers the build will produce. A plan that
 * disagreed with the build would be worse than no plan.
 */
export function planScreen(rawIntent: ScreenIntent): ScreenPlan {
  const intent: ScreenIntent = { ...rawIntent };

  // An artefact-led composition takes priority over the canvas default: a
  // mobile flow plans at 390x844 unless the caller sized the canvas itself.
  const artefact = artefactLayout(intent.artefact);

  const width = typeof intent.canvas?.width === "number" ? intent.canvas.width : (artefact?.canvas?.width ?? 1440);
  const height = typeof intent.canvas?.height === "number" ? intent.canvas.height : (artefact?.canvas?.height ?? 900);
  const grid = typeof intent.canvas?.grid === "number" && intent.canvas.grid > 0 ? intent.canvas.grid : 8;

  // The product surface is inferred from the words alongside the decision
  // classification. It is not a replacement for the classification: "choose a
  // privacy setting" still classifies as a selection, but the surface says this
  // is a settings page, so the shell is one content column rather than a nav
  // rail beside a comparison table and an inspector.
  const surfaceInference = inferProductSurface({
    primaryDecision: intent.primaryDecision,
    ...(intent.goal !== undefined ? { goal: intent.goal } : {}),
    ...(intent.artefact !== undefined ? { artefact: intent.artefact } : {}),
    // The screen name and primary object are part of how a caller names a
    // page: "review saved data" on a screen called "Privacy" is a settings
    // page even when neither the decision nor the goal says so. Available
    // information is deliberately not scanned — it is data, not surface.
    ...(intent.name !== undefined ? { name: intent.name } : {}),
    ...(intent.primaryObject !== undefined ? { primaryObject: intent.primaryObject } : {}),
    // The already-resolved canvas (caller-sized, else the explicit
    // artefact's default, else the desktop default): a phone-sized
    // portrait canvas infers the mobile surface even when no word in the
    // brief says "mobile"/"phone".
    canvasWidth: width,
    canvasHeight: height,
  });
  const surface = surfaceInference.surface;
  /**
   * The artefact composition this plan actually follows. An explicitly
   * named artefact wins; otherwise a mobile SURFACE (named in the words, or
   * inferred from a phone-sized canvas) follows the mobile artefact's
   * single-column flow instead of a derived/shell composition — a narrow
   * viewport is never a table or list-detail, whatever the decision verb
   * classified as. The canvas itself is untouched: `width`/`height` above
   * already honour a caller-sized canvas, and the mobile artefact's
   * 390x844 default applies only through that computation when the brief
   * explicitly named the mobile artefact.
   */
  const effectiveArtefact = artefact ?? (surface === "mobile" ? artefactLayout("mobile") : null);
  const implicitMobileArtefact = artefact === null && effectiveArtefact !== null;
  // Resolved before derivation, not after: derivation needs it to know
  // whether a content surface may still plan the rail the caller explicitly
  // asked for. Resolving it only afterwards stripped nav from shells but
  // could not restore the rail derivation had already suppressed.
  const wantsNav = surfaceWantsNavigation(surface, intent);

  let decisionKind = classifyDecision(intent.primaryDecision);

  // Signal-heavy fallback: an 'inspect' verdict with no subject to inspect but
  // several live signals is a monitoring task wearing inspect's clothes (e.g.
  // "intervene or let the run continue" + throughput/latency/errors). Nudged
  // explicitly, with a warning, never silently.
  const kindNudges: string[] = [];
  if (decisionKind === "inspect") {
    const infoKinds = classifyInformation(intent.availableInformation ?? []).map((i) => i.kind);
    const signals = infoKinds.filter((k) => k === "signal").length;
    const hasSubject = infoKinds.some((k) => k === "option" || k === "relationship" || k === "detail");
    if (signals >= 2 && !hasSubject) {
      decisionKind = "monitor";
      kindNudges.push(
        `Reads as monitoring (${signals} live signals, no subject to inspect): planned as an instrument, not an inspection. Say otherwise if wrong — the classifier only saw '${intent.primaryDecision}'.`,
      );
    }
  }

  // The archetype this plan follows: stated by name (valid under any
  // profile, because it is explicitly requested), else inferred from the
  // decision — and inference applies only while a product profile that
  // declares it is active (issue #27). Its priority items compile into the
  // plan's required information below, so a known screen's information
  // priorities are plan material rather than echoed metadata.
  const archetype = resolveArchetype(intent.primaryDecision, intent.archetype, intent.product);

  // Region derivation order (see below). The visual direction biases pattern
  // matching (a stated "editorial" manner should pull the editorial pattern
  // up) but never overrides the decision kind: manner is a preference, the
  // task is the requirement. `deploy` still uses its shell rather than a
  // derivation, because the placement decision, the required-vs-available fit
  // and the launch step are structural to the decision, not derivable from
  // information kinds — and under a product profile the shell claims that
  // product's placement truth, never all products'.
  const patternForPlan = bestPattern(decisionKind, [intent.goal ?? intent.primaryDecision, intent.visualDirection ?? ""].join(" "));

  /**
   * Region source, in priority order (issue #27):
   * 1. an explicit artefact type that owns its own composition — the artefact
   *    decides, because an editorial rhythm or a mobile flow is not the
   *    product's decision structure, whatever the decision is. A mobile
   *    surface with no explicit artefact layout follows the mobile flow the
   *    same way (see `effectiveArtefact`);
   * 2. the task-derived composition, which serves the actual information for
   *    the stated decision;
   * 3. the decision-kind shell, the explicit fallback when nothing is
   *    classifiable to derive from.
   */
  let regions: PlannedRegion[];
  let derivation: Derivation;
  let regionSource: "artefact" | "derived" | "shell" = "derived";
  if (effectiveArtefact !== null) {
    regions = effectiveArtefact.regions.map((r) => ({ ...r }));
    derivation = {
      strategy: "artefact-composition",
      pattern: patternForPlan?.id ?? null,
      infoKinds: classifyInformation(intent.availableInformation ?? []).map((i) => i.kind),
      information: classifyInformation(intent.availableInformation ?? []),
      unclassified: classifyInformation(intent.availableInformation ?? []).filter((i) => i.kind === "unknown").map((i) => i.text),
      appliedGuidance: [
        implicitMobileArtefact
          ? `Product surface 'mobile' inferred (${surfaceInference.because}): the phone-sized canvas / mobile surface plans as a mobile flow (${effectiveArtefact.template}) — a single column, never a table or list-detail composition — even though no artefact was named explicitly. Stated information drives the content that fills it.`
          : `The brief names the artefact '${intent.artefact}'; the plan follows that artefact's composition (${effectiveArtefact.template}). Stated information drives the content that fills it.`,
      ],
      note: implicitMobileArtefact
        ? `Mobile surface (${surfaceInference.because}): the phone-sized canvas / mobile surface plans as a mobile flow — ${effectiveArtefact.why}.`
        : effectiveArtefact.why,
    };
    regionSource = "artefact";
  } else {
    const derived =
      decisionKind === "deploy"
        ? null
        : deriveRegions({
            decisionKind,
            primaryDecision: intent.primaryDecision,
            info: intent.availableInformation ?? [],
            ...(intent.existingPatterns !== undefined ? { existingPatterns: intent.existingPatterns } : {}),
            ...(patternForPlan ? { pattern: patternForPlan } : {}),
            ...(intent.components !== undefined ? { components: intent.components } : {}),
            surface,
            // Top/none shell evidence suppresses the derived rail unless the
            // caller explicitly asked for a side nav (a "top nav" request
            // does not count) — the same rule applyExistingShell enforces
            // on the shell-fallback path below.
            allowNavigation:
              intent.existingShell &&
              (intent.existingShell.nav === "top" || intent.existingShell.nav === "none") &&
              !explicitSideNavigationRequest(intent)
                ? false
                : wantsNav,
            ...(intent.existingShell !== undefined ? { existingShell: intent.existingShell } : {}),
          });
    if (derived) {
      regions = derived.regions.map((r) => ({
        id: r.id,
        role: r.role,
        composition: r.composition,
        width: r.width,
        height: r.height,
        grow: r.grow,
        ...(r.gap !== undefined ? { gap: r.gap } : {}),
        ...(r.padding !== undefined ? { padding: r.padding } : {}),
        because: r.because,
        ...(r.reuse !== undefined ? { reuse: r.reuse } : {}),
      }));
      derivation = derived.derivation;
    } else {
      regions = SHELLS[decisionKind](intent);
      const attempted = classifyInformation(intent.availableInformation ?? []);
      derivation = {
        strategy: "shell-fallback",
        pattern: patternForPlan?.id ?? null,
        infoKinds: [],
        information: attempted,
        unclassified: attempted.filter((i) => i.kind === "unknown").map((i) => i.text),
        appliedGuidance: [],
        note:
          decisionKind === "deploy"
            ? "Deploy uses the deployment shell even when information is classifiable: the placement decision, the required-vs-available fit and the launch action are structural to the decision, not derivable from information kinds."
            : "No classifiable information to derive from: kind shell used explicitly. Name the data you actually have for a task-derived composition.",
      };
      regionSource = "shell";
    }
  }

  // Surface-driven shell: a settings, onboarding or form surface is a content
  // page. The decision still classifies (and still shapes the content), but the
  // shell is one column with a header and sections instead of a nav rail, a
  // comparison table and an inspector. Only applied when the caller did not ask
  // for navigation and the decision is not composition-led.
  const surfaceShellRegions =
    effectiveArtefact === null && surface !== null && !wantsNav && surfaceOwnsShell(surface, decisionKind)
      ? surfaceShell(surface, decisionKind)
      : null;
  if (surfaceShellRegions !== null && surface !== null) {
    regions = surfaceShellRegions;
    derivation.appliedGuidance.push(
      `Product surface '${surface}' inferred (${surfaceInference.because}): the decision still classifies as '${decisionKind}', but the shell is a single content column, not nav + table + inspector.`,
    );
    derivation.note = `${derivation.note} Surface '${surface}': ${surfaceInference.because}.`;
  }

  // Navigation is optional. Only an app workspace keeps it by default; a
  // settings, onboarding, marketing, pricing or form surface drops it unless
  // the caller explicitly asked (see surfaceWantsNavigation). `deploy` keeps
  // its shell untouched: the launch surface is an app workspace, and its
  // region contract is structural.
  if (!wantsNav && decisionKind !== "deploy") {
    const hadNav = regions.some((r) => r.role === "navigation");
    regions = regions.filter((r) => r.role !== "navigation");
    if (hadNav) {
      derivation.appliedGuidance.push(
        `No navigation rail: '${surface ?? "the brief"}' is not an app workspace. Only a dashboard/workspace surface, or an explicit nav/sidebar request, plans one.`,
      );
    }
  }

  // Existing-shell reuse: the file's screens already share a shell, so this
  // screen reuses it instead of defaulting to a 240px side rail. Precedence:
  // an artefact that owns its composition wins, and so does a content
  // surface that owns its shell (settings/onboarding/form) — shell evidence
  // shapes app/dashboard screens and surfaces that keep their decision shell.
  // With no evidence the surface/decision behaviour above is untouched, and
  // with `"side"` evidence the rail simply stays.
  let shellReuse: ScreenPlan["shellReuse"];
  if (intent.existingShell !== undefined) {
    const shell = intent.existingShell;
    const base: NonNullable<ScreenPlan["shellReuse"]> = {
      nav: shell.nav,
      ...(shell.nav === "top" ? { topNavHeight: topNavHeightFor(shell) } : {}),
      stepBar: shell.nav === "top" && shell.stepBar === true,
      applied: false,
      because: "",
    };
    if (effectiveArtefact !== null) {
      shellReuse = {
        ...base,
        because: implicitMobileArtefact
          ? `existing screens use a ${shell.nav === "top" ? "top nav" : shell.nav} shell, but the inferred 'mobile' surface (${surfaceInference.because}) plans as a mobile flow, which owns this composition, so it is not applied`
          : `existing screens use a ${shell.nav === "top" ? "top nav" : shell.nav} shell, but the '${intent.artefact}' artefact owns this composition, so it is not applied`,
      };
    } else if (surfaceShellRegions !== null && surface !== null) {
      shellReuse = {
        ...base,
        because: `existing screens use a ${shell.nav === "top" ? "top nav" : shell.nav} shell, but the inferred '${surface}' surface owns this shell (content surfaces take precedence over shell reuse), so it is not applied`,
      };
    } else {
      const appliedShell = applyExistingShell(regions, intent);
      regions = appliedShell.regions;
      shellReuse = { ...base, applied: appliedShell.applied, because: appliedShell.because };
      if (appliedShell.applied) {
        derivation.appliedGuidance.push(`Existing-shell reuse: ${appliedShell.because}.`);
      }
    }
  }

  // Action intent: when the caller names the primary action, it must have a
  // place on the screen. Most shells leave the action to chrome; when no
  // region already carries one, the action gets a region of its own — the
  // decision's commit step is not left to whatever space is left over.
  // Callers that name no action see no change.
  if (intent.primaryAction !== undefined && !regions.some(isActionBearing)) {
    regions.push({
      id: "action",
      // Chrome ("footer"), not content: information slots must not drift into
      // the commit step, and the role is how chrome is recognised downstream.
      role: "footer",
      composition: "editorial",
      width: "fill",
      height: 96,
      grow: 0,
      padding: 24,
      because: `the primary action '${intent.primaryAction}': the decision is committed here, with the prerequisites that gate it visible beside it`,
    });
    derivation.appliedGuidance.push(
      `The caller named the primary action '${intent.primaryAction}' and no shell region carries it, so an action region was added rather than hiding the commit step in chrome.`,
    );
  }

  /* --- one rhythm step between sibling regions, at the source -------------- */

  // The shells used to stack three improvisations: chrome regions defaulted
  // to the raw grid (8px) while content regions kept their shell-declared
  // 16px and 24px steps — the deployment-fit plan carried 8/16/24px across
  // four regions, and the type-and-space skill's one-rhythm criterion fails
  // that HIGH ("the spacing rhythm has collapsed"). Fixed where the gaps are
  // born: every sibling region defaults to ONE rhythm step, two grid units,
  // unless its own reason states a spacing rationale (`namesSpacingReason`,
  // the same predicate the criteria audit reads for documented exceptions).
  // An explicit density preference below still overrides uniformly — one
  // caller-stated step is still one rhythm.
  const rhythmStep = grid * 2;
  const rhythmExempt: string[] = [];
  for (const r of regions) {
    if (r.gap !== undefined && r.gap !== rhythmStep && namesSpacingReason(r.because)) {
      rhythmExempt.push(r.id);
      continue;
    }
    r.gap = rhythmStep;
  }
  derivation.appliedGuidance.push(
    `Sibling-region gaps default to one rhythm step (${rhythmStep}px = ${grid}px grid × 2), so the plan carries a single spacing rhythm instead of per-region improvisation.` +
      (rhythmExempt.length > 0
        ? ` Regions keeping another step with a stated spacing reason: ${rhythmExempt.join(", ")}.`
        : ""),
  );

  // An explicit density preference overrides pattern gap guidance only. It
  // never reorders regions or changes grow: manner adjusts spacing, the task
  // still decides structure. Recorded so the override is auditable.
  if (intent.densityPreference !== undefined && regionSource === "derived") {
    const gap = intent.densityPreference === "low" ? 32 : intent.densityPreference === "high" ? 12 : 24;
    for (const r of regions) r.gap = gap;
    derivation.appliedGuidance.push(`Explicit density preference '${intent.densityPreference}': region gaps set to ${gap}px, pattern density overridden for spacing only.`);
  }
  // A stated visual direction biased pattern selection above; record what it
  // did so the choice is auditable rather than invisible.
  if (intent.visualDirection !== undefined) {
    derivation.appliedGuidance.push(`Visual direction '${intent.visualDirection}': pattern matching biased toward it; selected pattern '${patternForPlan?.name ?? "none"}' for the '${decisionKind}' decision.`);
  }
  // An explicit preference wins, but only among compositions that make sense for
  // the roles in play. Overriding to `canvas` for a topology screen would produce
  // a map with no room for it.
  const inferred = inferComposition(regions.map((r) => ({ role: r.role, composition: r.composition, width: r.width, grow: r.grow })));
  const viable = new Set<Composition>(["editorial", "instrument", "canvas", "topology", "table", "timeline", "split-view", "spatial", "diagram", "sequence", "comparison"]);
  const requested = intent.desiredComposition;

  const composition: Composition = requested && viable.has(requested) && requested !== "canvas" ? requested : inferred;

  if (requested === "canvas" && inferred !== "canvas") {
    intent.desiredComposition = undefined;
  }

  // Resolve geometry with the actual engine so the plan and the build agree.
  const gutter = defaultGutter(grid);
  const irRegions = regions.map((r) => ({
    id: r.id,
    role: r.role,
    composition: r.composition,
    width: r.width,
    height: r.height,
    grow: r.grow,
    children: [] as string[],
    gap: r.gap,
    padding: r.padding,
  })) as Region[];

  const laid = layoutRegions({ regions: irRegions, canvasW: width, canvasH: height, gutter });
  const byId = new Map(laid.map((r) => [r.id, r]));

  const boxes: CompositionBox[] = regions.map((r) => {
    const box = byId.get(r.id);
    return {
      name: r.id,
      x: box?.x ?? 0,
      y: box?.y ?? 0,
      w: Math.round(box?.w ?? 0),
      h: Math.round(box?.h ?? 0),
      why: r.because,
    };
  });

  const warnings = [...kindNudges, ...intentWarnings(intent, regions)];

  // Would this plan trip a product rule? Checked against the *plan*, before any
  // content exists, which is the only moment a structural change is still cheap.
  const guardPreview = previewRules(regions, intent);

  const alternatives = viableAlternatives(composition, decisionKind);

  const passes = planPasses(intent, regions, composition);

  const artDirection = directArt(intent, decisionKind, boxes, regions, guardPreview, warnings);
  const visualDirections = buildVisualDirections(decisionKind, composition, artDirection.focal?.id ?? null, intent.audience);
  artDirection.visualDirections = visualDirections;
  const execution = executionProfile(decisionKind, composition);

  // The program carries visualIntent (focal + weights) that the runtime turns
  // into growth — `Math.round(weight * 2)` when it beats declared grow, focal
  // forced to at least 2. A preview that ignores that growth is not a preview,
  // so the final geometry is resolved WITH the overlay the build will apply.
  // The formula mirrors the interpreter exactly; if either changes, the
  // plan/build agreement test fails and says so.
  const grownRegions = regions.map((r) => {
    const rank = artDirection.hierarchy.find((h) => h.id === r.id)?.rank ?? 3;
    const chrome = r.role === "navigation" || r.role === "header" || r.role === "footer" || r.role === "status-rail";
    const weight = chrome ? 0.15 : rank === 1 ? 0.9 : rank === 2 ? 0.6 : 0.35;
    let grow = r.grow;
    const inferred = Math.round(weight * 2);
    if (inferred > grow) grow = inferred;
    if (artDirection.focal?.id === r.id && grow < 2) grow = 2;
    return { ...r, grow };
  });
  const relaid = layoutRegions({
    regions: grownRegions.map((r) => ({
      id: r.id,
      role: r.role,
      composition: r.composition,
      width: r.width,
      height: r.height,
      grow: r.grow,
      children: [] as string[],
      gap: r.gap,
      padding: r.padding,
    })) as Region[],
    canvasW: width,
    canvasH: height,
    gutter,
  });
  const relayedById = new Map(relaid.map((r) => [r.id, r]));
  const finalBoxes: CompositionBox[] = grownRegions.map((r) => {
    const box = relayedById.get(r.id);
    return {
      name: r.id,
      x: box?.x ?? 0,
      y: box?.y ?? 0,
      w: Math.round(box?.w ?? 0),
      h: Math.round(box?.h ?? 0),
      why: r.because,
    };
  });

  const compositionCandidates = [
    { composition, recommended: true, why: `Inferred from the ${decisionKind} decision: ${artDirection.focal ? `built around '${artDirection.focal.id}'` : "no single focal region"}.` },
    ...alternatives.map((a) => ({ composition: a.composition, recommended: false, why: a.trade })),
  ];

  // Archetype priority becomes required information: stated items first, the
  // archetype's priorities appended (deduped, case-insensitive), so a known
  // screen's information priorities are plan material the build consumes.
  const requiredInformation = [
    ...new Set([
      ...(intent.availableInformation ?? []),
      ...(archetype?.priority ?? []).filter(
        (p) => !(intent.availableInformation ?? []).some((i) => i.toLowerCase() === p.toLowerCase()),
      ),
    ]),
  ];

  const template: ScreenTemplate =
    effectiveArtefact !== null
      ? { name: effectiveArtefact.template, kinds: [], why: effectiveArtefact.why }
      : surfaceShellRegions !== null && surface !== null
        ? { name: surfaceTemplateName(surface), kinds: [], why: `${surface} surface: ${surfaceInference.because}` }
        : templateFor(decisionKind);

  return {
    intent: {
      ...(intent.goal !== undefined ? { goal: intent.goal } : {}),
      ...(intent.audience !== undefined ? { audience: intent.audience } : {}),
      ...(intent.availableInformation !== undefined ? { availableInformation: intent.availableInformation } : {}),
      ...(intent.existingPatterns !== undefined ? { existingPatterns: intent.existingPatterns } : {}),
      ...(intent.visualDirection !== undefined ? { visualDirection: intent.visualDirection } : {}),
      primaryDecision: intent.primaryDecision,
      decisionKind,
      canvas: { width, height, grid },
      ...(intent.primaryAction !== undefined ? { primaryAction: intent.primaryAction } : {}),
      ...(intent.secondaryActions !== undefined ? { secondaryActions: intent.secondaryActions } : {}),
      ...(intent.states !== undefined ? { states: intent.states } : {}),
      ...(intent.primaryObject !== undefined ? { primaryObject: intent.primaryObject } : {}),
      ...(intent.product !== undefined ? { product: intent.product } : {}),
      ...(intent.artefact !== undefined ? { artefact: intent.artefact } : {}),
      ...(intent.existingShell !== undefined ? { existingShell: intent.existingShell } : {}),
    },
    composition,
    template,
    ...(shellReuse !== undefined ? { shellReuse } : {}),
    ...(surface !== null ? { surface: { type: surface, because: surfaceInference.because } } : {}),
    ...(artefact !== null ? { artefact: { type: String(intent.artefact), why: artefact.why } } : {}),
    profile: { product: intent.product ?? null, ruleCount: (intent.rules ?? []).length },
    ...(archetype !== undefined ? { archetype } : {}),
    requiredInformation,
    derivation,
    boxes: finalBoxes,
    regions,
    passes,
    artDirection,
    compositionCandidates,
    visualDirections,
    execution,
    nativeComposition: execution.mode === "semantic" ? undefined : nativeCompositionProfile(decisionKind, composition, artDirection),
    guardPreview,
    alternatives,
    warnings,
    program: {
      canvas: { name: intent.name ?? screenName(intent), width, height, grid },
      regions: regions.map((r) => ({
        fn: primitiveFor(r.role),
        id: r.id,
        args: {
          // The role travels with the region. The primitive name only says
          // what shape the region is; the role says what it *is*, and it is
          // what the composition inference and the product guard reason
          // about. Dropping it turned a content column into a generic frame.
          role: r.role,
          ...(typeof r.width === "number" ? { width: r.width } : { width: r.width }),
          ...(typeof r.height === "number" ? { height: r.height } : { height: r.height }),
          ...(r.grow > 0 ? { grow: r.grow } : {}),
          ...(r.gap !== undefined ? { gap: r.gap } : {}),
          ...(r.padding !== undefined ? { padding: r.padding } : {}),
          composition: r.composition,
        },
      })),
      /**
       * The composition contract (issue #28).
       *
       * The plan's composition model, frozen: the regions, the box each one
       * was given, the relations between them, and the focal. It travels with
       * the program into the build, so the build is measured against the plan
       * that produced it. Without it the runtime is free to resolve a
       * *different* composition and report the build as complete.
       */
      compositionContract: deriveCompositionContract({
        boxes: finalBoxes,
        regions: grownRegions.map((r) => ({ id: r.id, role: r.role, composition: r.composition })),
        artDirection,
        intent: { canvas: { width, height } },
        source: "plan_screen",
      }),
      visualIntent: {
        ...(artDirection.focal !== null ? { focal: artDirection.focal.id } : {}),
        // Rank sets the weight, but chrome never grows no matter its rank: a
        // navigation rail absorbing slack is a layout bug wearing taste as a
        // disguise.
        visualWeight: Object.fromEntries(
          artDirection.hierarchy.map((h) => {
            const role = regions.find((r) => r.id === h.id)?.role;
            const chrome = role === "navigation" || role === "header" || role === "footer" || role === "status-rail";
            return [h.id, chrome ? 0.15 : h.rank === 1 ? 0.9 : h.rank === 2 ? 0.6 : 0.35];
          }),
        ),
      },
    },
  };
}

/* -------------------------------------------------------------------------- */

/**
 * The art director's decisions, derived from the plan itself.
 *
 * Nothing here guesses at content that does not exist yet: the focal region is
 * the largest hero/primary-visual (or the largest region), the hierarchy is
 * area order, and the strategies follow from the decision kind. A null focal
 * is an honest answer — some screens genuinely have none — and it reads as a
 * prompt to reconsider, not as a failure.
 */
function directArt(
  intent: ScreenIntent,
  kind: DecisionKind,
  boxes: CompositionBox[],
  regions: PlannedRegion[],
  guardPreview: Array<{ rule: string; therefore: string }>,
  warnings: string[],
): ArtDirection {
  const byId = new Map(boxes.map((b) => [b.name, b]));
  const area = (id: string): number => {
    const b = byId.get(id);
    return b ? Math.max(0, b.w) * Math.max(0, b.h) : 0;
  };

  const roleWeight: Record<PlannedRegion["role"], number> = {
    "primary-visual": 100,
    hero: 100,
    content: 72,
    secondary: 55,
    inspector: 34,
    "status-rail": 28,
    header: 22,
    navigation: 12,
    footer: 10,
    slide: 70,
    stage: 85,
    column: 60,
    custom: 45,
  };

  const kindBoost = (region: PlannedRegion): number => {
    if (kind === "topology" && region.id === "map") return 35;
    if (kind === "monitor" && region.id === "primary-visual") return 30;
    if ((kind === "select" || kind === "compare") && (region.id === "content" || region.id === "table")) return 25;
    if (kind === "inspect" && region.id === "subject") return 30;
    if (kind === "configure" && region.id === "preview") return 25;
    return 0;
  };

  /**
   * The action region carries the screen's purpose, so it ranks in the top
   * two instead of trailing the chrome (D5: "Delete everything" ranked fifth
   * of five, below the nav and header). Focal candidacy is computed from
   * non-chrome regions only, so this boost cannot make a footer the focal.
   */
  const actionBoost = (region: PlannedRegion): number => (region.id === "action" || isActionBearing(region) ? 75 : 0);

  const nonChrome = regions.filter((r) => !["navigation", "header", "footer", "status-rail"].includes(r.role));
  const focalRegion = [...nonChrome].sort((a, b) => {
    const aScore = roleWeight[a.role] + kindBoost(a) + Math.min(40, area(a.id) / Math.max(1, intent.canvas?.width ?? 1440) / Math.max(1, intent.canvas?.height ?? 900) * 100);
    const bScore = roleWeight[b.role] + kindBoost(b) + Math.min(40, area(b.id) / Math.max(1, intent.canvas?.width ?? 1440) / Math.max(1, intent.canvas?.height ?? 900) * 100);
    return bScore - aScore;
  })[0];

  const focal = focalRegion
    ? {
        id: focalRegion.id,
        why: kindBoost(focalRegion) > 0
          ? `'${focalRegion.id}' is the semantic focal for the ${kind} decision; geometry supports the role rather than defining it.`
          : `'${focalRegion.id}' has the strongest visual role and enough area to carry the first read.`,
      }
    : null;

  const ordered = [...regions].sort((a, b) => {
    const aScore = roleWeight[a.role] + kindBoost(a) + actionBoost(a) + Math.min(40, area(a.id) / Math.max(1, intent.canvas?.width ?? 1440) / Math.max(1, intent.canvas?.height ?? 900) * 100);
    const bScore = roleWeight[b.role] + kindBoost(b) + actionBoost(b) + Math.min(40, area(b.id) / Math.max(1, intent.canvas?.width ?? 1440) / Math.max(1, intent.canvas?.height ?? 900) * 100);
    return bScore - aScore;
  });
  const roleRank = (role: PlannedRegion["role"]): string => {
    if (role === "hero" || role === "primary-visual") return "primary surface";
    if (role === "content" || role === "secondary") return "supporting surface";
    if (role === "inspector" || role === "status-rail") return "chrome";
    return "chrome";
  };
  const hierarchy = ordered.map((r, i) => ({ rank: i + 1, id: r.id, why: `${roleRank(r.role)}: ${r.because}` }));

  const patterns = intent.existingPatterns ?? [];
  const componentStrategy =
    patterns.length > 0
      ? `Reuse the file's own patterns first (${patterns.slice(0, 5).join(", ")}): find_component before building, instance over rebuild, promote repeats with create_component.`
      : "No existing patterns were named: build from semantic primitives, promote anything repeated with create_component, and never rebuild a card out of rectangles twice.";

  const VISUALIZATION: Record<DecisionKind, string> = {
    select: "Options as rows that read across, detail beside them; comparison is alignment, not decoration.",
    deploy: "Candidate deployments compared in rows, each with its fit verdict, beside the automatic placement recommendation — never a shard-dragging work surface.",
    compare: "Two subjects side by side on identical structure, so differences read as differences.",
    monitor: "Instrument readouts with a status rail: state at a glance, signal large, data beneath.",
    topology: "A node-link diagram with routed, labelled edges; the relationships are the content.",
    configure: "Controls in one column beside a live preview, so a change is never a leap of faith.",
    explore: "Dense scannable results under narrowing filters.",
    inspect: "One subject given the most room, context beside it.",
    integration: "Providers listed with connection state, endpoint detail for the selection.",
    author: "A work surface with the actions that apply to the current selection.",
  };

  const BASE_STATES = ["default", "hover", "selected", "disabled", "loading", "empty", "error", "success"];
  /**
   * Lifecycle states come from the ACTIVE product profile (issue #27): the
   * words a product uses for its objects' states are product vocabulary, and
   * a general project's plan carries none of it. A general deployment still
   * expresses its two decision-level states (validation and launch
   * readiness); everything beyond that, the brief declares via `states`,
   * which is always merged below.
   */
  const spec = profileForProduct(intent.product);
  const profileStates = (spec?.runtimeStates as Record<string, string[] | undefined> | undefined)?.[kind] ?? [];
  const GENERAL_DEPLOY_STATES = ["validating", "ready to launch"];
  let interactionStates =
    kind === "deploy"
      ? [...BASE_STATES, "focused", ...profileStates, ...GENERAL_DEPLOY_STATES]
      : (kind === "topology" || kind === "monitor") && profileStates.length > 0
        ? [...BASE_STATES, ...profileStates]
        : kind === "select" || kind === "explore"
          ? [...BASE_STATES, "focused"]
          : BASE_STATES;
  // Caller-declared states are requirements, not suggestions: merged in
  // (deduped, case-insensitive) so a stated state is never dropped.
  if (intent.states !== undefined) {
    interactionStates = [
      ...interactionStates,
      ...intent.states.filter((s) => !interactionStates.some((x) => x.toLowerCase() === s.toLowerCase())),
    ];
  }

  const designRisks = [
    ...guardPreview.map((g) => g.therefore),
    ...warnings,
    ...(focal === null ? ["No region earns focal status: the screen may read as a set of equal panels."] : []),
    ...(regions.length > 4 ? [`${regions.length} regions compete for attention; verify each earns its surface.`] : []),
    ...audienceGuidance(intent.audience),
  ];

  return {
    focal,
    hierarchy,
    componentStrategy,
    visualizationStrategy: VISUALIZATION[kind],
    compositionPrinciples: compositionPrinciples(kind, intent.product),
    avoid: compositionAvoid(kind),
    interactionStates,
    designRisks,
    visualDirections: [],
  };
}


/**
 * Audience shapes density and vocabulary — previously a passive label that
 * travelled with the plan but changed nothing. Each audience gets one
 * concrete, build-actionable guidance string, recorded as a design risk so it
 * is seen at build time rather than buried in a field nobody reads.
 */
function audienceGuidance(audience: ScreenIntent["audience"]): string[] {
  switch (audience) {
    case "leadership":
      return ["Audience is leadership: sparse density, one verdict-first headline, outcomes over mechanics. Compress telemetry into a single trend plus the decision it implies."];
    case "operator":
      return ["Audience is operator: dense but structured into continuous fields, never card stacks. State markers on the trace, intervention action unambiguous and always visible."];
    case "engineer":
      return ["Audience is engineer: precise technical vocabulary, monospaced values, full context available. Do not simplify away the detail this reader decides with."];
    case "developer":
      return ["Audience is developer: identifiers, endpoints and states named exactly as in the system. Copy-pasteable values beat paraphrase."];
    case "general":
      return ["Audience is general consumer: plain language over jargon, progressive disclosure for anything technical. The first read must need no domain knowledge."];
    default:
      return [];
  }
}

function buildVisualDirections(
  kind: DecisionKind,
  composition: Composition,
  focal: string | null,
  audience?: ScreenIntent["audience"],
): Array<{ id: string; name: string; principle: string; geometry: string; surface: string; density: string; trade: string }> {
  const focalLabel = focal ?? "the primary surface";
  const base = {
    spatial: {
      id: "spatial-field", name: "Spatial field",
      principle: "Let the primary object and its relationships carry the screen; chrome disappears into the edges.",
      geometry: "One dominant field, deliberate asymmetry, native vectors/lines for relationships, large negative space.",
      surface: "Mostly open canvas with one or two grounded surfaces; avoid enclosing every object.",
      density: "Low-to-medium; density is concentrated around the focal object.",
      trade: "Most distinctive and memorable, but requires stronger spatial placement and relationship design.",
    },
    editorial: {
      id: "editorial-focus", name: "Editorial focus",
      principle: "Use scale, typography and whitespace to make the decision obvious before the controls.",
      geometry: "Oversized focal region with offset supporting context; no equal-width panel grid.",
      surface: "Quiet canvas, restrained surfaces, typography doing more hierarchy work than borders.",
      density: "Low; supporting information is compressed into a few intentional clusters.",
      trade: "Calmest and most premium, but sacrifices raw information density.",
    },
    instrument: {
      id: "technical-instrument", name: "Technical instrument",
      principle: "Treat data as an instrument with traces, states and relationships rather than KPI cards.",
      geometry: "Continuous primary surface, aligned readouts, rails and traces; use grids only where measurement benefits.",
      surface: "Layered canvas/surface hierarchy with technical dividers and restrained state accents.",
      density: "Medium-to-high, but structured into continuous fields instead of card stacks.",
      trade: "Best for operators and developers; visually richer, but easier to over-densify.",
    },
  };
  // Tailor the three directions to the decision instead of returning three generic templates.
  if (kind === "topology") {
    base.spatial.principle = "The network itself is the hero; use clusters, distance and edge paths to reveal weak links.";
    base.editorial.principle = "A calm topology with one highlighted path or weak link, supported by a compact narrative rail.";
    base.instrument.principle = "A live network instrument where health, latency and flow are encoded into nodes and edges.";
  } else if (kind === "select" || kind === "compare") {
    base.spatial.principle = "Place options in a meaningful field so relative fit is visible before opening detail.";
    base.editorial.principle = "Make the recommended option visually dominant and let comparison evidence stay subordinate.";
    base.instrument.principle = "Use aligned comparison traces/rows with one clear verdict column rather than option cards.";
  } else if (kind === "configure") {
    base.spatial.principle = "Keep the configured object visible as a real object; controls orbit it rather than replacing it.";
    base.editorial.principle = "Make the consequence of the configuration the visual headline, with a quiet control column.";
    base.instrument.principle = "Expose configuration as a technical control surface with live feedback and clear commit state.";
  } else if (kind === "monitor") {
    base.spatial.principle = "Use one continuous signal field with spatial annotations rather than a dashboard of readouts.";
    base.editorial.principle = "Make the current state and one meaningful trend the story; compress secondary telemetry.";
    base.instrument.principle = "Build a real instrument: traces, event stream, state markers and one intervention point.";
  } else if (kind === "inspect") {
    base.spatial.principle = "Give the subject a physical or system-like presence and let context orbit the object.";
    base.editorial.principle = "Treat the subject as an editorial hero with a small amount of high-value evidence.";
    base.instrument.principle = "Treat the subject as a live technical object with diagnostic layers and state evidence.";
  }
  // Order the three directions for the audience. All three always remain:
  // ordering is emphasis, not exclusion. A general or leadership audience leads
  // with the calm editorial read; developers, engineers and operators lead with
  // the instrument, whose density is what they decide with.
  const audienceLabel = audience ?? "general";
  const calmFirst = audience === undefined || audience === "general" || audience === "leadership";
  const order: Array<keyof typeof base> = calmFirst
    ? ["editorial", "spatial", "instrument"]
    : ["instrument", "spatial", "editorial"];
  const lead = order[0];
  return order.map((key) => {
    const d = base[key];
    return {
      ...d,
      principle:
        d.principle +
        " Focal: " + focalLabel + "." +
        (key === lead
          ? ` Leads for the ${audienceLabel} audience: ${calmFirst ? "calm editorial hierarchy before technical density" : "technical precision before editorial calm"}.`
          : ""),
    };
  });
}
function compositionPrinciples(kind: DecisionKind, product?: string): string[] {
  const map: Record<DecisionKind, string[]> = {
    select: ["Make one option visually selected; use alignment for comparison, not containers.", "Keep the inspector subordinate to the option field."],
    deploy: ["The candidate rows carry their own fit verdicts, so the choice reads without opening detail.", "The placement recommendation is automatic and shown as a verdict — the placement is computed for the user, not assembled by hand."],
    compare: ["Give both subjects equal structural treatment, then make the meaningful difference dominant.", "Avoid equal-weight decorative panels."],
    monitor: ["The live signal owns the canvas; telemetry supports it.", "Use one continuous instrument surface before adding cards."],
    topology: ["Relationships are the content: nodes, edges and state read as one spatial system.", "Use open space to separate clusters instead of boxing every node."],
    configure: ["Keep the effect of a change visible beside the control.", "Treat the preview as a visual object, not a secondary card."],
    explore: ["Results should scan as a field of related items.", "Use density and alignment before adding containers."],
    inspect: ["The subject gets the largest uninterrupted surface.", "Context frames the subject instead of competing with it."],
    integration: ["Connection state is visible in the provider field.", "Endpoint detail stays subordinate to provider choice."],
    author: ["The work surface is the screen; controls frame it.", "Do not turn the workspace into settings cards."],
  };
  const principles = map[kind];
  // A product profile contributes its own placement claim (issue #27): the
  // The fleet vocabulary above is an ordinary profile statement, active only
  // under that product's projects.
  const spec = profileForProduct(product);
  const placementClaim = spec?.placementTruth;
  if (kind === "deploy" && placementClaim) return [...principles, placementClaim];
  return principles;
}

function compositionAvoid(kind: DecisionKind): string[] {
  const map: Record<DecisionKind, string[]> = {
    select: ["marketing-card grid", "three equal KPI cards", "chat-first composition"],
    deploy: ["dragging placement pieces together by hand instead of using the recommendation", "launch action hidden in chrome", "candidate cards without fit verdicts"],
    compare: ["generic SaaS split-card template", "decorative symmetry without semantic comparison"],
    monitor: ["KPI card wall", "static dashboard pretending to be live", "multiple competing status rails"],
    topology: ["boxed node grid", "unlabelled connector spaghetti", "sidebar replacing the topology"],
    configure: ["wizard-like card stack", "controls with no live consequence preview"],
    explore: ["card gallery when rows are more scannable", "empty decorative hero"],
    inspect: ["raw specification dump", "equal-weight side panels"],
    integration: ["generic settings maze", "provider cards without connection state"],
    author: ["toolbar-heavy chrome", "settings-card workspace"],
  };
  return map[kind];
}

function nativeCompositionProfile(kind: DecisionKind, composition: Composition, artDirection: ArtDirection): ScreenPlan["nativeComposition"] {
  const spatial = composition === "topology" || composition === "spatial" || composition === "diagram";
  const monitoring = kind === "topology" || kind === "monitor" || kind === "inspect";
  if (spatial || monitoring) {
    return {
      buildOrder: ["canvas-and-focal", "primary-relationships", "supporting-context", "controls-and-states", "polish"],
      geometryPolicy: "Prefer native Figma geometry. Use auto-layout for structural containers, absolute positioning only for deliberate spatial relationships, and vectors/connectors for relationships. Never turn the composition into equal-weight cards.",
      visualPrimitives: ["frames", "auto-layout", "vectors", "lines", "ellipses", "text", "components", "instances"],
      relationshipPrimitives: ["position", "connector paths", "strokes", "grouping", "selection state", "spatial proximity"],
      structureRequirements: [
        "Keep the focal region '" + (artDirection.focal?.id ?? "primary visual") + "' visually dominant.",
        "Relationships must remain legible without reading every label.",
        "Name every major node semantically; never leave default layer names.",
        "Do not use repeated metric cards as the primary composition.",
      ],
    };
  }
  return {
    buildOrder: ["composition", "semantic-content", "controls-and-states", "polish"],
    geometryPolicy: "Use native auto-layout for structural hierarchy and native components for repeated UI. Avoid absolute coordinates except for deliberate visual relationships.",
    visualPrimitives: ["frames", "auto-layout", "text", "components", "instances", "vectors"],
    relationshipPrimitives: ["auto-layout", "spacing", "alignment", "grouping"],
    structureRequirements: [
      "Preserve the focal hierarchy led by '" + (artDirection.focal?.id ?? "primary content") + "'.",
      "Use real components for repeated UI.",
      "Avoid equal-weight card grids unless comparison is the actual decision.",
    ],
  };
}

function executionProfile(kind: DecisionKind, composition: Composition): ScreenPlan["execution"] {
  const nativeKinds = new Set<DecisionKind>(["topology", "monitor", "inspect"]);
  const hybridKinds = new Set<DecisionKind>(["compare", "select", "deploy", "configure", "author"]);
  const nativeRequired = nativeKinds.has(kind) || composition === "topology" || composition === "spatial" || composition === "diagram";
  const mode = nativeRequired ? "native" : hybridKinds.has(kind) ? "hybrid" : "semantic";
  const recommendedTool = mode === "semantic" ? "design_runtime" : "figdes_use_figma";
  const renderGate = mode !== "semantic";
  const reason = nativeRequired
    ? "This is a composition-led " + kind + " screen: use native execution so spatial relationships survive implementation."
    : mode === "hybrid"
      ? "This " + kind + " screen benefits from a native composition with semantic components inside it."
      : "This " + kind + " screen is information-led and can use semantic layout safely.";
  return { mode, recommendedTool, nativeRequired, renderGate, reason };
}

/** Maps a semantic role onto the runtime primitive that creates it. */
function primitiveFor(role: Region["role"]): string {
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
    case "slide":
      return "slide";
    case "stage":
      return "stage";
    case "column":
      return "column";
    default:
      return "frame";
  }
}

/**
 * Deck narrative: a sequence with an arc, not N copies of one layout.
 *
 * Five acts, each with its own composition so consecutive slides never repeat:
 * a title hook (editorial), the context (split-view), the core idea as a
 * diagram (diagram), the evidence as data (comparison), and the action as a
 * sequence (sequence). The planner names the arc; design_runtime builds one
 * 1920x1080 slide per region; deckOutline keeps the arc visible in the file.
 */
export interface DeckAct {
  id: string;
  title: string;
  composition: Composition;
  why: string;
}

export function planDeckNarrative(intent: ScreenIntent): { acts: DeckAct[]; regions: PlannedRegion[] } {
  const decision = intent.primaryDecision;
  const acts: DeckAct[] = [
    { id: "s1-hook", title: `Hook: ${decision}`, composition: "editorial", why: "the promise, stated large enough to read from the back of the room" },
    { id: "s2-context", title: "Context", composition: "split-view", why: "where things stand, two subjects side by side so the gap reads" },
    { id: "s3-idea", title: "Core idea", composition: "diagram", why: "the mechanism as a diagram: boxes and arrows, not paragraphs" },
    { id: "s4-proof", title: "Evidence", composition: "comparison", why: "the numbers that make the idea believable, compared rather than listed" },
    { id: "s5-action", title: "Action", composition: "sequence", why: "what happens next, ordered so the order is the message" },
  ];
  const regions: PlannedRegion[] = acts.map((a) => ({
    id: a.id,
    role: "slide",
    composition: a.composition,
    width: 1920,
    height: 1080,
    grow: 0,
    gap: 32,
    padding: 96,
    because: `${a.title}: ${a.why}`,
  }));
  return { acts, regions };
}

/**
 * A screen name derived from the decision.
 *
 * Humanised rather than slugified: this becomes a Figma layer name, and
 * `SelectModelScreen` in the layer list helps nobody.
 *
 * Exported so the tools layer can pass the exact canvas name a plan will
 * build (`intent.name ?? screenName(intent)`) into shell inference, which
 * skips frames already carrying that name (see plan/tools.ts).
 */
export function screenName(intent: ScreenIntent): string {
  const words = intent.primaryDecision
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 4);
  if (words.length === 0) return "Screen";
  const [first, ...rest] = words;
  return [first!, ...rest].map((w, i) => (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w)).join(" ");
}

/**
 * Compositions worth putting to the user.
 *
 * §38 asks for a checkpoint when a major composition choice is uncertain. Rather
 * than always stalling, only offer alternatives when there is a genuine trade —
 * two options that would both work is noise.
 */
function viableAlternatives(composition: Composition, kind: DecisionKind): Array<{ composition: Composition; trade: string }> {
  const out: Array<{ composition: Composition; trade: string }> = [];

  if (kind === "monitor" || kind === "topology") {
    out.push({ composition: "instrument", trade: "denser, more numeric, reads as telemetry rather than as an object" });
    out.push({ composition: "editorial", trade: "more whitespace and fewer readouts, reads as a report rather than a monitor" });
    out.push({ composition: "timeline", trade: "event timeline, better for reviewing how the state evolved" });
  } else if (kind === "deploy") {
    out.push({ composition: "split-view", trade: "candidates beside the placement recommendation, more context per candidate" });
    out.push({ composition: "table", trade: "rows read across for comparison, cheaper per candidate" });
  } else if (kind === "select" || kind === "compare") {
    out.push({ composition: "table", trade: "rows read across for comparison, cheaper per option" });
    out.push({ composition: "spatial", trade: "options positioned by some measure, better when one option is clearly better" });
    out.push({ composition: "split-view", trade: "options beside detail, more context per option" });
  } else if (kind === "explore" || kind === "inspect") {
    out.push({ composition: "split-view", trade: "list and detail side by side, more context per item" });
    out.push({ composition: "canvas", trade: "one thing at a time, less scanning" });
    out.push({ composition: "table", trade: "rows for scanning many items, cheaper per row" });
  } else if (kind === "configure") {
    out.push({ composition: "split-view", trade: "form beside a live preview, so each setting shows its effect" });
    out.push({ composition: "table", trade: "tabular review, better when many settings must be scanned together" });
    out.push({ composition: "editorial", trade: "document-first setup narrative, better for complex multi-part configuration" });
  } else if (kind === "integration") {
    out.push({ composition: "split-view", trade: "provider list beside endpoint detail, more context per provider" });
    out.push({ composition: "instrument", trade: "status-first connection health, better for diagnosing failures" });
    out.push({ composition: "table", trade: "tabular endpoint inventory, better for many providers at a glance" });
  } else if (kind === "author") {
    out.push({ composition: "split-view", trade: "canvas beside an inspector, so structure and properties stay visible" });
    out.push({ composition: "editorial", trade: "document-first flow, better for long-form content" });
    out.push({ composition: "sequence", trade: "step-by-step creation flow, better for guided multi-stage authoring" });
  }

  return out.filter((a) => a.composition !== composition).slice(0, 2);
}

/**
 * Checks the plan against the product rules that can be judged without content.
 *
 * Only structural rules are previewable here: a rule about text or component
 * counts cannot fire until there is text or components. Pretending otherwise
 * would report a clean plan for a screen that later fails, which is worse than
 * reporting nothing.
 */
function previewRules(regions: PlannedRegion[], intent: ScreenIntent): Array<{ rule: string; therefore: string }> {
  const out: Array<{ rule: string; therefore: string }> = [];

  /**
   * Product rules are checked ONLY against the rules the active project
   * profile resolved (GitHub issue #27) — never against a hard-coded global
   * set. A metric-led screen under a profile previews the metric-wall
   * truth it declares; the same screen on a general project previews nothing
   * product-specific (the always-on generic-plan audit still runs).
   */
  const spec = profileForProduct(intent.product);
  const metricWallRuleId = spec?.metricWallRuleId ?? null;
  const metricWallRule =
    metricWallRuleId !== null
      ? (intent.rules ?? []).find((r) => r.id === metricWallRuleId) ??
        (spec ? spec.rules.find((r) => r.id === metricWallRuleId) : undefined)
      : undefined;

  const metricish = /metric|total|count|average|avg|percentage|kpi|stat/i.test(intent.primaryDecision);
  const hasCardishRegion = regions.some((r) => r.id === "content" && (r.composition === "table" || r.composition === "canvas"));

  if (metricish && hasCardishRegion && metricWallRule) {
    out.push({
      rule: metricWallRule.id,
      therefore: `The decision is phrased as a metric and this plan has a content region that could become a card row. ${metricWallRule.therefore} Keep the metric as one readout inside a wider surface, not as the screen's organising idea.`,
    });
  }

  const railCount = regions.filter((r) => r.role === "status-rail").length;
  if (railCount > 1) {
    out.push({
      rule: "composition.rail-count",
      therefore: `${railCount} status rails will read as competing headers. Merge them into one rail above the content.`,
    });
  }

  if (regions.length > 4) {
    out.push({
      rule: "composition.region-count",
      therefore: `${regions.length} regions on one screen is a lot to hold at once. Check whether two of them belong on the same surface before building.`,
    });
  }

  return out;
}