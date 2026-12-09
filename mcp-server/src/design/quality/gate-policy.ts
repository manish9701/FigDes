/**
 * One severity policy for every quality tool (D2).
 *
 * The problem this fixes: review_design, score_design, critique_visual,
 * final_qa and design_guard each invented their own verdict vocabulary, and
 * advisory observations (a radius off a scale, a layer name, a spacing
 * preference) could come back as FAIL. A model that obeys that changes
 * deliberate choices, which is worse than no verdict at all.
 *
 * The policy is deliberately small and written down:
 *
 *  - BLOCKING: the screen is broken or unreadable. Overflow, clipped or
 *    overlapping text, AA contrast failures, missing fonts, unresolved node
 *    references, and anything the producing tool marked `critical`.
 *  - ADVISORY: everything else. It is reported, it is worth fixing, and it
 *    never produces FAIL.
 *
 * A check that could not run is neither: it stays in `notVerified`, and a run
 * with outstanding checks can reach REVIEW but never PASS.
 */
import type { Finding as ProtocolFinding } from "../../../../shared/protocol";

export type UnifiedSeverity = "blocking" | "advisory";

export interface UnifiedFinding {
  /** Stable id from the source tool, when it has one. */
  id?: string;
  /** Which tool produced it: review_design, critique_visual, design_guard… */
  source: string;
  rule: string;
  summary: string;
  severity: UnifiedSeverity;
  nodeIds?: string[];
}

export interface UnifiedGateReport {
  verdict: "PASS" | "REVIEW" | "FAIL";
  blocking: UnifiedFinding[];
  advisory: UnifiedFinding[];
  /** Checks that could not run. Non-empty means never PASS. */
  notVerified: string[];
  /** What actually ran, so a PASS has a scope. */
  checked: string[];
  reason: string;
}

/** Patterns that make a finding blocking, whatever severity it arrived with. */
const BLOCKING_PATTERNS: RegExp[] = [
  /\boverflow|\bclipp|\bclipped|\bcut[-\s]?off|outside (the )?(frame|canvas|bounds)|\bspill/i,
  /overlap|collision|collides|colliding/i,
  /contrast|a?11y|accessib/i,
  /missing[-\s]?font|font[-\s]?(not found|missing|unavailable)|unloaded font/i,
  /unresolved|missing[-\s]?node|node[-\s]?not[-\s]?found|broken[-\s]?reference|dangling/i,
];

function textOf(parts: Array<string | undefined>): string {
  return parts.filter((p): p is string => typeof p === "string" && p.length > 0).join(" ");
}

/**
 * Classifies one finding. `critical` is always blocking; otherwise the rule id,
 * category and summary are matched against the blocking vocabulary. Anything
 * unmatched is advisory by default: a false advisory costs a fix list, a false
 * blocking verdict costs trust.
 */
export function classifySeverity(input: { rule?: string; category?: string; severity?: string; summary?: string }): UnifiedSeverity {
  if (input.severity === "critical" || input.severity === "blocking") return "blocking";
  const text = textOf([input.rule, input.category, input.summary]);
  if (BLOCKING_PATTERNS.some((re) => re.test(text))) return "blocking";
  // Nothing to classify by and a serious claim: keep the legacy meaning
  // rather than calling an unlabelled serious finding advisory.
  if (text.trim().length === 0 && (input.severity === "serious" || input.severity === "high")) return "blocking";
  return "advisory";
}

/** Protocol findings (review_design / audit_design) into the shared shape. */
export function unifiedFromProtocolFindings(findings: readonly ProtocolFinding[], source: string): UnifiedFinding[] {
  return findings.map((f) => ({
    id: `${source}:${f.rule}:${(f.nodeIds ?? []).join(",")}`,
    source,
    rule: f.rule,
    summary: f.title,
    severity: classifySeverity({ rule: f.rule, severity: f.severity, summary: f.title }),
    ...(f.nodeIds !== undefined ? { nodeIds: [...f.nodeIds] } : {}),
  }));
}

/** Guard findings (design_guard) into the shared shape. */
export function unifiedFromGuardFindings(
  findings: ReadonlyArray<{ rule: string; verdict: string; message: string; evidence?: string }>,
  source = "design_guard",
): UnifiedFinding[] {
  return findings
    .filter((f) => f.verdict === "FAIL" || f.verdict === "WARNING")
    .map((f) => ({
      id: `${source}:${f.rule}`,
      source,
      rule: f.rule,
      summary: f.message,
      // One source of truth for guard severity: the verdict already encodes
      // the rule's declared severity. runGuard emits FAIL only when a rule
      // declared `severity: "fail"` breaches (guard.ts: a breach of any
      // other rule is WARNING), so a guard FAIL IS blocking by declaration
      // and a guard WARNING is advisory by declaration. The keyword
      // re-classification (`classifySeverity`) must not demote a FAIL to
      // advisory — that produced a top-level FAIL next to a unifiedGate
      // REVIEW of "advisory findings only". classifySeverity stays for
      // review/protocol/design findings, which carry no declared severity.
      severity: f.verdict === "FAIL" ? "blocking" : "advisory",
    }));
}

/** Normalized design findings (release gate / visual critic) into the shape. */
export function unifiedFromDesignFindings(
  findings: ReadonlyArray<{ id?: string; ruleId: string; severity: string; summary: string; affectedNodeIds?: string[] }>,
  source: string,
): UnifiedFinding[] {
  return findings.map((f) => ({
    ...(f.id !== undefined ? { id: f.id } : {}),
    source,
    rule: f.ruleId,
    summary: f.summary,
    severity: classifySeverity({ rule: f.ruleId, severity: f.severity, summary: f.summary }),
    ...(f.affectedNodeIds !== undefined ? { nodeIds: [...f.affectedNodeIds] } : {}),
  }));
}

/**
 * Aggregates any tool's findings into one report shape.
 *
 * `notVerified` is a first-class input: an outstanding check holds the gate at
 * REVIEW. PASS means the named checks ran and nothing blocking or advisory
 * was found.
 */
export function buildUnifiedGate(input: {
  findings: UnifiedFinding[];
  notVerified?: string[];
  checked?: string[];
}): UnifiedGateReport {
  const blocking = input.findings.filter((f) => f.severity === "blocking");
  const advisory = input.findings.filter((f) => f.severity === "advisory");
  const notVerified = input.notVerified ?? [];
  const checked = input.checked ?? [];

  const verdict: UnifiedGateReport["verdict"] =
    blocking.length > 0 ? "FAIL" : advisory.length > 0 || notVerified.length > 0 ? "REVIEW" : "PASS";

  const reason =
    blocking.length > 0
      ? `${blocking.length} blocking finding(s): ${blocking.slice(0, 3).map((f) => f.rule).join(", ")}. Repair these before anything else.`
      : advisory.length > 0
        ? `${advisory.length} advisory finding(s) (never blocking): ${advisory.slice(0, 3).map((f) => f.rule).join(", ")}. Fix or accept them; they do not stop done.`
        : notVerified.length > 0
          ? `Nothing blocking was found, but ${notVerified.length} check(s) could not run: ${notVerified.slice(0, 3).join("; ")}.`
          : "Every checked item ran and nothing blocking or advisory was found.";

  return { verdict, blocking, advisory, notVerified, checked, reason };
}
