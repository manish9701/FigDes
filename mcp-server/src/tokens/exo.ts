/**
 * The canonical EXO design tokens (spec §7, §17).
 *
 * ## Why a seed exists
 *
 * Tokens only work if they exist before anyone needs them. Expecting every
 * screen to declare `exo/surface` from scratch means the third screen invents
 * `surface-2`, and the design system is back to hardcoded hex with extra steps.
 * One call creates the whole set, idempotently: re-running updates values in
 * place rather than duplicating names.
 *
 * ## Where the values come from
 *
 * Not invented here. Every value is already in use somewhere in this codebase
 * or the spec's visual identity: warm neutral canvas, technical editorial type,
 * yellow intent/action, green health, dark runtime surfaces, thin rules, small
 * radii. The seed gathers them into one collection instead of leaving them
 * scattered across a hundred string literals.
 */

export interface ExoToken {
  name: string;
  type: "color" | "number";
  values: Record<string, string | number>;
  scopes?: string[];
  description?: string;
}

/** Paint tokens: the EXO palette as variables. */
export const EXO_PAINT_TOKENS: ExoToken[] = [
  { name: "canvas", type: "color", values: { default: "#F7F5EF" }, description: "Warm neutral canvas. Screens start here." },
  { name: "surface", type: "color", values: { default: "#FFFDF9" }, description: "Raised surfaces: cards, panels, dialogs." },
  { name: "sidebar", type: "color", values: { default: "#111111" }, description: "Navigation rail and window chrome." },
  { name: "text", type: "color", values: { default: "#242521" }, description: "Primary text." },
  { name: "muted", type: "color", values: { default: "#6F716A" }, description: "Secondary text and metadata." },
  { name: "border", type: "color", values: { default: "#E0E0E0" }, description: "Hairlines and rules. Thin, never heavy." },
  { name: "action", type: "color", values: { default: "#F2C94C" }, description: "Intent and primary action. Yellow, used sparingly." },
  { name: "actionSoft", type: "color", values: { default: "#F2C94C33" }, description: "Active navigation and soft action fills." },
  { name: "health", type: "color", values: { default: "#2D7A4D" }, description: "System health. Green, never neon." },
  { name: "healthSoft", type: "color", values: { default: "#2D7A4D1A" }, description: "Healthy-state backgrounds." },
  { name: "warning", type: "color", values: { default: "#B26A00" }, description: "Degraded states and cautions." },
  { name: "error", type: "color", values: { default: "#D13415" }, description: "Failures and destructive intent." },
  { name: "runtime", type: "color", values: { default: "#111111" }, description: "Dark runtime and high-information surfaces." },
  { name: "info", type: "color", values: { default: "#0B6BCB" }, description: "Informational accents: links, selections, shard markers." },
];

/** Spacing scale, 4px base. */
export const EXO_SPACING_TOKENS: ExoToken[] = [4, 8, 12, 16, 20, 24, 32, 40, 48, 64].map((value) => ({
  name: `space/${value}`,
  type: "number" as const,
  values: { default: value },
  scopes: ["GAP"],
  description: `Spacing step ${value}px.`,
}));

/** Corner radii. Small by identity: 4, 8, 12. */
export const EXO_RADIUS_TOKENS: ExoToken[] = [4, 8, 12].map((value) => ({
  name: `radius/${value}`,
  type: "number" as const,
  values: { default: value },
  scopes: ["CORNER_RADIUS"],
  description: `Corner radius ${value}px.`,
}));

export interface ExoTextStyle {
  name: string;
  family: string;
  weight: number;
  fontSize: number;
  lineHeight?: number;
  letterSpacing?: number;
}

/** The EXO type ramp as named styles. Technical values ship monospaced. */
export const EXO_TEXT_STYLES: ExoTextStyle[] = [
  { name: "exo/display", family: "Inter", weight: 700, fontSize: 56 },
  { name: "exo/pageTitle", family: "Inter", weight: 600, fontSize: 32 },
  { name: "exo/sectionTitle", family: "Inter", weight: 600, fontSize: 18 },
  { name: "exo/body", family: "Inter", weight: 400, fontSize: 14 },
  { name: "exo/label", family: "Inter", weight: 500, fontSize: 12 },
  { name: "exo/caption", family: "Inter", weight: 400, fontSize: 11 },
  { name: "exo/technical", family: "JetBrains Mono", weight: 400, fontSize: 12 },
];

/** Dark-theme overrides: surfaces invert, intent colours hold. */
export const DARK_OVERRIDES: Record<string, string> = {
  canvas: "#16150F",
  surface: "#1E1D17",
  sidebar: "#0C0B09",
  text: "#F2F0E8",
  muted: "#A3A099",
  border: "#35332B",
  actionSoft: "#F2C94C26",
  healthSoft: "#2D7A4D33",
  runtime: "#000000",
};

/* -------------------------------------------------------------------------- */
/* Packs                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * The neutral core pack (issue 12).
 *
 * EXO's set is one product's identity, but the seed used to emit it into every
 * file. A general project gets semantic tokens with generic values instead:
 * the same *structure* (one collection, colour/spacing/radius variables, one
 * type ramp) with no other product's palette or naming.
 */
const CORE_PAINT_TOKENS: ExoToken[] = [
  { name: "color/canvas", type: "color", values: { default: "#FFFFFF" }, description: "Page background." },
  { name: "color/surface", type: "color", values: { default: "#F7F7F5" }, description: "Raised surfaces: cards, panels, dialogs." },
  { name: "color/surfaceRaised", type: "color", values: { default: "#FFFFFF" }, description: "The topmost surface in a stack." },
  { name: "color/text", type: "color", values: { default: "#111111" }, description: "Primary text." },
  { name: "color/muted", type: "color", values: { default: "#666666" }, description: "Secondary text and metadata." },
  { name: "color/border", type: "color", values: { default: "#E5E5E5" }, description: "Hairlines and rules." },
  { name: "color/action", type: "color", values: { default: "#2563EB" }, description: "Primary action and selection." },
  { name: "color/actionSoft", type: "color", values: { default: "#2563EB1A" }, description: "Soft action backgrounds." },
  { name: "color/success", type: "color", values: { default: "#16A34A" }, description: "Healthy and confirmed states." },
  { name: "color/warning", type: "color", values: { default: "#D97706" }, description: "Degraded states and cautions." },
  { name: "color/error", type: "color", values: { default: "#DC2626" }, description: "Failures and destructive intent." },
  { name: "color/info", type: "color", values: { default: "#0284C7" }, description: "Informational accents: links, markers." },
];

const CORE_TEXT_STYLES: ExoTextStyle[] = [
  { name: "core/display", family: "Inter", weight: 700, fontSize: 48 },
  { name: "core/pageTitle", family: "Inter", weight: 600, fontSize: 32 },
  { name: "core/sectionTitle", family: "Inter", weight: 600, fontSize: 20 },
  { name: "core/body", family: "Inter", weight: 400, fontSize: 14 },
  { name: "core/label", family: "Inter", weight: 500, fontSize: 12 },
  { name: "core/caption", family: "Inter", weight: 400, fontSize: 11 },
  { name: "core/code", family: "JetBrains Mono", weight: 400, fontSize: 12 },
];

export interface TokenPack {
  id: string;
  collection: string;
  paint: ExoToken[];
  spacing: ExoToken[];
  radius: ExoToken[];
  textStyles: ExoTextStyle[];
  darkOverrides: Record<string, string>;
}

const SHARED_SPACING: ExoToken[] = [4, 8, 12, 16, 20, 24, 32, 40, 48, 64].map((value) => ({
  name: `space/${value}`,
  type: "number" as const,
  values: { default: value },
  scopes: ["GAP"],
  description: `Spacing step ${value}px.`,
}));

export const TOKEN_PACKS: Record<string, TokenPack> = {
  exo: {
    id: "exo",
    collection: "exo",
    paint: EXO_PAINT_TOKENS,
    spacing: EXO_SPACING_TOKENS,
    radius: EXO_RADIUS_TOKENS,
    textStyles: EXO_TEXT_STYLES,
    darkOverrides: DARK_OVERRIDES,
  },
  core: {
    id: "core",
    collection: "core",
    paint: CORE_PAINT_TOKENS,
    spacing: SHARED_SPACING,
    radius: [4, 8, 12, 16].map((value) => ({
      name: `radius/${value}`,
      type: "number" as const,
      values: { default: value },
      scopes: ["CORNER_RADIUS"],
      description: `Corner radius ${value}px.`,
    })),
    textStyles: CORE_TEXT_STYLES,
    darkOverrides: {},
  },
};

/** Resolves a pack id; unknown ids fall back to the neutral core pack. */
export function tokenPack(id?: string | null): TokenPack {
  const wanted = (id ?? "").trim().toLowerCase();
  return TOKEN_PACKS[wanted] ?? TOKEN_PACKS.core!;
}

/**
 * Builds a pack's seed as operations.
 *
 * Everything goes into one collection, so the file gains one source of truth
 * instead of fourteen loose variables. Idempotent by construction: every op is
 * create-or-update.
 *
 * `themes` adds modes beyond the default. "Dark" inverts the surfaces while
 * keeping intent colours stable: action and success mean the same thing at
 * night, only the canvas they sit on changes.
 */
export function seedOperations(packId: string, opts: { themes?: string[] } = {}): Array<Record<string, unknown>> {
  const pack = tokenPack(packId);
  const ops: Array<Record<string, unknown>> = [];
  const wantsDark = (opts.themes ?? []).some((t) => t.toLowerCase() === "dark");

  for (const token of [...pack.paint, ...pack.spacing, ...pack.radius]) {
    const values: Record<string, string | number> = { ...token.values };
    if (wantsDark && token.type === "color") {
      const dark = pack.darkOverrides[token.name];
      if (dark !== undefined) values.Dark = dark;
    }
    ops.push({
      type: "createVariable",
      id: `${pack.id}-${token.name.replace(/[^a-zA-Z0-9]+/g, "-")}`,
      name: token.name,
      variableType: token.type,
      collection: pack.collection,
      values,
      ...(token.scopes !== undefined ? { scopes: token.scopes } : {}),
      ...(token.description !== undefined ? { description: token.description } : {}),
    });
  }

  for (const style of pack.textStyles) {
    ops.push({
      type: "createTextStyle",
      id: `${pack.id}-style-${style.name.replace(/[^a-zA-Z0-9]+/g, "-")}`,
      name: style.name,
      family: style.family,
      weight: style.weight,
      fontSize: style.fontSize,
      ...(style.lineHeight !== undefined ? { lineHeight: style.lineHeight } : {}),
      ...(style.letterSpacing !== undefined ? { letterSpacing: style.letterSpacing } : {}),
    });
  }

  return ops;
}

/** How many variables and styles a pack declares. Reported, not trusted. */
export function seedCounts(packId: string): { pack: string; variables: number; textStyles: number } {
  const pack = tokenPack(packId);
  return {
    pack: pack.id,
    variables: pack.paint.length + pack.spacing.length + pack.radius.length,
    textStyles: pack.textStyles.length,
  };
}

/** Back-compat wrappers: the EXO pack by its old name. */
export function exoSeedOperations(opts: { themes?: string[] } = {}): Array<Record<string, unknown>> {
  return seedOperations("exo", opts);
}

export function exoSeedCounts(): { variables: number; textStyles: number } {
  const { pack: _pack, ...counts } = seedCounts("exo");
  return counts;
}