/**
 * The neutral core design-token pack.
 *
 * ## Why a seed exists
 *
 * Tokens only work if they exist before anyone needs them. Expecting every
 * screen to declare `color/surface` from scratch means the third screen
 * invents `surface-2`, and the design system is back to hardcoded hex with
 * extra steps. One call creates the whole set, idempotently: re-running
 * updates values in place rather than duplicating names.
 *
 * ## Where the values come from
 *
 * Semantic, product-neutral values: a plain page background, raised-surface
 * greys, one action colour and the usual success / warning / error / info
 * set, a 4px spacing scale, small radii and a generic type ramp. A project
 * that needs its own identity redefines the values (or declares its own
 * variables) in its file; the seed only guarantees the structure exists.
 */

export interface CoreToken {
  name: string;
  type: "color" | "number";
  values: Record<string, string | number>;
  scopes?: string[];
  description?: string;
}

/** Alias kept neutral for callers that speak in token specs. */
export type TokenSpec = CoreToken;

export const CORE_PAINT_TOKENS: CoreToken[] = [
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

export const CORE_SPACING_TOKENS: CoreToken[] = [4, 8, 12, 16, 20, 24, 32, 40, 48, 64].map((value) => ({
  name: `space/${value}`,
  type: "number" as const,
  values: { default: value },
  scopes: ["GAP"],
  description: `Spacing step ${value}px.`,
}));

export const CORE_RADIUS_TOKENS: CoreToken[] = [4, 8, 12, 16].map((value) => ({
  name: `radius/${value}`,
  type: "number" as const,
  values: { default: value },
  scopes: ["CORNER_RADIUS"],
  description: `Corner radius ${value}px.`,
}));

export interface CoreTextStyle {
  name: string;
  family: string;
  weight: number;
  fontSize: number;
  lineHeight?: number;
  letterSpacing?: number;
}

export const CORE_TEXT_STYLES: CoreTextStyle[] = [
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
  paint: CoreToken[];
  spacing: CoreToken[];
  radius: CoreToken[];
  textStyles: CoreTextStyle[];
  darkOverrides: Record<string, string>;
}

export const TOKEN_PACKS: Record<string, TokenPack> = {
  core: {
    id: "core",
    collection: "core",
    paint: CORE_PAINT_TOKENS,
    spacing: CORE_SPACING_TOKENS,
    radius: CORE_RADIUS_TOKENS,
    textStyles: CORE_TEXT_STYLES,
    darkOverrides: {},
  },
};

/** Resolves a pack id; the neutral core pack is the only pack, so every id resolves to it. */
export function tokenPack(id?: string | null): TokenPack {
  void id;
  return TOKEN_PACKS.core!;
}

/**
 * Builds the core pack's seed as operations.
 *
 * Everything goes into one collection, so the file gains one source of truth
 * instead of fourteen loose variables. Idempotent by construction: every op
 * is create-or-update.
 *
 * `themes` may name extra modes. The core pack declares no dark overrides,
 * so naming "dark" is accepted for compatibility and changes nothing beyond
 * the default mode.
 *
 * The `packId` argument is accepted for back-compat with earlier callers
 * that selected a pack by profile; it is ignored — the core pack is always
 * seeded.
 */
export function seedOperations(packId: string = "core", opts: { themes?: string[] } = {}): Array<Record<string, unknown>> {
  void packId;
  void opts;
  const pack = tokenPack("core");
  const ops: Array<Record<string, unknown>> = [];

  for (const token of [...pack.paint, ...pack.spacing, ...pack.radius]) {
    const values: Record<string, string | number> = { ...token.values };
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

/** How many variables and styles the core pack declares. Reported, not trusted. */
export function seedCounts(packId: string = "core"): { pack: string; variables: number; textStyles: number } {
  void packId;
  const pack = tokenPack("core");
  return {
    pack: pack.id,
    variables: pack.paint.length + pack.spacing.length + pack.radius.length,
    textStyles: pack.textStyles.length,
  };
}
