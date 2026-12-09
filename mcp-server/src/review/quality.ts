/**
 * Professional design quality gate.
 *
 * The visual critic describes what is wrong; this module decides whether the
 * result is safe to call "done". It deliberately uses verdicts/evidence rather
 * than pretending a single aesthetic number can certify a design.
 */
import type { AestheticDimension, CritiqueReport } from "./critique";

export interface QualityGateReport {
  status: "PASS" | "REVIEW" | "FAIL";
  blockingIssues: string[];
  /**
   * Advisory observations: real, worth fixing, and never blocking (D2).
   * Kept separate from blockingIssues so a preference cannot read as broken.
   */
  advisoryIssues: string[];
  repairPlan: string[];
  renderRequired: boolean;
  reason: string;
}

const COMPOSITION_CRITICAL = new Set([
  "Focal clarity",
  "Hierarchy",
  "Composition",
  "Card-wall tendency",
  "Template feel",
]);

export function evaluateQualityGate(
  critique: Pick<CritiqueReport, "verdict" | "dimensions">,
  options: { compositionLed?: boolean; renderReviewed?: boolean; genericityScore?: number; rubricAnswered?: boolean } = {},
): QualityGateReport {
  const compositionLed = options.compositionLed ?? false;
  const renderReviewed = options.renderReviewed ?? false;
  // Absent means "not tracked by this caller": keep the old render-only rule.
  const rubricAnswered = options.rubricAnswered ?? true;

  const blockingIssues: string[] = [];
  const advisoryIssues: string[] = [];

  /**
   * A dimension the critic marked FAIL is a hard verdict and still blocks.
   * Advisoryness applies to WATCH observations and to review findings (radius,
   * naming, spacing): those are opinions about taste, not a critic saying the
   * screen fails. Routing a hard FAIL to advisory would let "no focal region"
   * pass as a preference.
   */
  for (const d of critique.dimensions) {
    if (d.verdict !== "FAIL") continue;
    blockingIssues.push(`${d.dimension}: ${d.suggestion ?? d.evidence}`);
  }

  // Phase 9 — Anti-Generic Gate: Genericity > 70 → FAIL. Calibrated through
  // benchmark tests rather than treated as a permanent number.
  if (options.genericityScore !== undefined && options.genericityScore > 70) {
    blockingIssues.push(`Genericity: ${options.genericityScore}/100 exceeds 70 — the screen reads as template-generated.`);
  }

  // Composition-critical WATCH is a judgement call, not a defect: it joins
  // the advisory list instead of blocking the gate.
  if (compositionLed) {
    for (const d of critique.dimensions) {
      if (COMPOSITION_CRITICAL.has(d.dimension) && d.verdict === "WATCH") {
        advisoryIssues.push(`${d.dimension}: ${d.suggestion ?? d.evidence}`);
      }
    }
  }

  const repairPlan = critique.dimensions
    .filter((d) => d.verdict !== "PASS")
    .map((d) => d.suggestion ?? d.evidence)
    .filter((v, i, all) => all.indexOf(v) === i)
    .slice(0, 8);

  const renderRequired = compositionLed && (!renderReviewed || !rubricAnswered);

  if (blockingIssues.length > 0) {
    return {
      status: "FAIL",
      blockingIssues,
      advisoryIssues,
      repairPlan,
      renderRequired,
      reason: "The composition has a blocking visual-quality issue and must be repaired before it is considered done.",
    };
  }

  if (renderRequired) {
    return {
      status: "REVIEW",
      blockingIssues: [],
      advisoryIssues,
      repairPlan,
      renderRequired: true,
      reason: !rubricAnswered
        ? "Composition-led work must be rendered, the fixed rubric answered from the image, and the result visually judged before the quality gate can pass."
        : "Composition-led work must be rendered and visually judged before the quality gate can pass.",
    };
  }

  if (critique.verdict === "WATCH") {
    return {
      status: "REVIEW",
      blockingIssues: [],
      advisoryIssues,
      repairPlan,
      renderRequired: false,
      reason: "The design is structurally acceptable but still has visual watch items worth resolving.",
    };
  }

  if (advisoryIssues.length > 0) {
    return {
      status: "REVIEW",
      blockingIssues: [],
      advisoryIssues,
      repairPlan,
      renderRequired: false,
      reason: "Advisory observations remain (never blocking): fix or accept them before calling it done.",
    };
  }

  return {
    status: "PASS",
    blockingIssues: [],
    advisoryIssues: [],
    repairPlan: [],
    renderRequired: false,
    reason: "No blocking visual-quality findings remain.",
  };
}

/** Safe routing hint for an agent deciding how to repair a failed composition. */
export function repairPriority(dimension: AestheticDimension): "composition" | "hierarchy" | "density" | "polish" {
  if (dimension.verdict === "PASS") return "polish";
  if (dimension.dimension === "Composition" || dimension.dimension === "Template feel" || dimension.dimension === "Card-wall tendency") {
    return "composition";
  }
  if (dimension.dimension === "Focal clarity" || dimension.dimension === "Hierarchy") return "hierarchy";
  if (dimension.dimension === "Whitespace" || dimension.dimension === "Density" || dimension.dimension === "Visual balance") return "density";
  return "polish";
}
