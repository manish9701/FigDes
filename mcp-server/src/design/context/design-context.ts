/**
 * System 5 — Design Context Memory (spec §11).
 *
 * A product-level context object: what the product is, how it should look,
 * what it must avoid, and which tokens/components/patterns carry that taste.
 * The second screen for the same product receives the same context without
 * rediscovering everything from scratch (Phase 2 acceptance).
 *
 * This module owns the *shape* and the merge logic. Persistence stays with the
 * existing project-memory store (`memory/store.ts`): context is derived from
 * discovery + recorded notes, never a second source of truth.
 */
import type { DesignDiscovery } from "../discovery/index";
import type { ComponentKnowledge } from "../system/component-intelligence";
import type { TokenSystem } from "../system/token-intelligence";
import type { TypographySystem } from "../system/typography";

export type VisualDirection = "spatial-field" | "editorial-focus" | "technical-instrument" | "custom";

export interface DesignDecision {
  id: string;
  decision: string;
  reason?: string;
}

export interface DesignConstraint {
  id: string;
  constraint: string;
}

export interface AntiPattern {
  id: string;
  pattern: string;
  therefore: string;
}

export interface BrandRule {
  id: string;
  rule: string;
}

export interface PatternKnowledge {
  id: string;
  name: string;
  whenToUse: string;
}

export interface DesignContext {
  productName: string;
  audience: string[];
  productDescription: string;
  designIntent: string;
  visualDirection: VisualDirection;
  typography: TypographySystem | null;
  tokens: TokenSystem | null;
  components: ComponentKnowledge[];
  patterns: PatternKnowledge[];
  existingScreens: Array<{ id: string; name: string }>;
  decisions: DesignDecision[];
  constraints: DesignConstraint[];
  antiPatterns: AntiPattern[];
  brandRules: BrandRule[];
}

/**
 * General (domain-neutral) defaults (GitHub issue #27).
 *
 * No product description, no borrowed anti-patterns, no borrowed brand rules:
 * a project that resolved to no product profile builds its context purely
 * from what IT states and records. Empty strings rather than a product's
 * taste, and `contextBrief` skips the empty segments instead of lying.
 */
export function generalDefaultContext(): DesignContext {
  return {
    productName: "",
    audience: [],
    productDescription: "",
    designIntent: "",
    visualDirection: "custom",
    typography: null,
    tokens: null,
    components: [],
    patterns: [],
    existingScreens: [],
    decisions: [],
    constraints: [],
    antiPatterns: [],
    brandRules: [],
  };
}

/**
 * Builds a context from discovery plus already-recorded product notes.
 * Recorded notes (decisions/constraints/anti-patterns) win over defaults;
 * discovery fills tokens/typography/components/screens.
 */
export function buildDesignContext(input: {
  discovery?: DesignDiscovery | null;
  /** The resolved product id, when a project profile declares one. Accepted for call-site compatibility; the base context is always the general defaults. */
  product?: string | null;
  productName?: string;
  audience?: string[];
  visualDirection?: VisualDirection;
  tokens?: TokenSystem | null;
  typography?: TypographySystem | null;
  components?: ComponentKnowledge[];
  decisions?: DesignDecision[];
  constraints?: DesignConstraint[];
  antiPatterns?: AntiPattern[];
  brandRules?: BrandRule[];
}): DesignContext {
  // The base context is always the general, domain-neutral defaults: a
  // project builds its product context from what IT states and records
  // (passed in below), never from another product's taste baked into the
  // engine. Recorded project data applied over the base wins throughout.
  const base = generalDefaultContext();
  return {
    productName: input.productName ?? base.productName,
    audience: input.audience ?? base.audience,
    productDescription: base.productDescription,
    designIntent: base.designIntent,
    visualDirection: input.visualDirection ?? base.visualDirection,
    typography: input.typography ?? base.typography,
    tokens: input.tokens ?? base.tokens,
    components: input.components ?? [],
    patterns: base.patterns,
    existingScreens: (input.discovery?.screens ?? []).map((s) => ({ id: s.id, name: s.name })),
    decisions: input.decisions ?? [],
    constraints: input.constraints ?? [],
    antiPatterns: [...base.antiPatterns, ...(input.antiPatterns ?? [])],
    brandRules: [...base.brandRules, ...(input.brandRules ?? [])],
  };
}

/** Compact prompt fragment: what the planner and compiler actually need. */
export function contextBrief(ctx: DesignContext): string {
  const lines: string[] = [];
  // Empty base segments (a general project) are skipped, not printed as "
  // Product: — ." Non-empty ones go first.
  if (ctx.productName || ctx.designIntent) {
    lines.push(`Product: ${ctx.productName}${ctx.designIntent ? ` — ${ctx.designIntent}` : ""}.`);
  }
  if (ctx.audience.length > 0) {
    lines.push(`Direction: ${ctx.visualDirection}. Audience: ${ctx.audience.join(", ")}.`);
  } else {
    lines.push(`Direction: ${ctx.visualDirection}.`);
  }
  if (ctx.antiPatterns.length > 0) {
    lines.push(`Avoid: ${ctx.antiPatterns.map((a) => a.pattern).join("; ")}.`);
  }
  if (ctx.decisions.length > 0) lines.push(`Decisions: ${ctx.decisions.map((d) => d.decision).join("; ")}.`);
  if (ctx.typography) lines.push(`Type: ${ctx.typography.primary} / mono ${ctx.typography.mono}.`);
  return lines.join(" ");
}
