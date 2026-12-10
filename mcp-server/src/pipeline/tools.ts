/**
 * `design_pipeline` — the intent → plan → build → verify loop (issue #16).
 *
 * ## Why one tool
 *
 * The pieces existed: `design_brief` wrote down the why, `plan_screen` worked
 * out the where, `design_runtime` built it, `review_design` and
 * `critique_visual` checked it. What did not exist was the *link* between
 * them, and the link is what makes the difference between a screen and a
 * collection of nodes that happen to be on the same canvas.
 *
 * The link is a trace: brief → plan → operations → node ids → checks →
 * repairs → render. Every stage writes into it, and the final report is built
 * from the trace rather than from what the last call happened to return. That
 * is the only way "verified" can mean something.
 *
 * ## The order the stages run in, and why it is that order
 *
 *   1. **Normalize the brief.** A contradictory brief is refused here, before
 *      anything is created. G11's requirement, literally.
 *   2. **Plan the composition.** Regions with bounds, hierarchy, content and
 *      constraints — reviewable before it exists.
 *   3. **Build the program.** Semantic primitives, auto-layout containers
 *      where they are safe, explicit text widths, no invented numbers.
 *   4. **Verify the structure.** Against the *resolved geometry*, not the
 *      operation log.
 *   5. **Apply.** One tracked transaction, one id, one undo.
 *   6. **Verify the live screen.** Read the file back, run the rules, render.
 *   7. **Repair.** Targeted, bounded, idempotent — never a regeneration.
 *   8. **Report.** Six buckets, honestly filled.
 */
import { z } from "zod";
import type { MetricsReport, TransactionResult } from "../../../shared/protocol";
import { runRules } from "../review/rules";
import { verifyRepairs } from "../review/verdict";
import { effectiveRules, loadMemory, projectKey } from "../memory/store";
import { assertKnownProfile, profileForProduct } from "../memory/profiles";
import { runGuard, snapshotFromMetrics } from "../memory/tools";
import { contentRevision } from "../design/quality/revision";
import { analyzeScreenshot, type ScreenshotAnalysis } from "../design/quality/screenshot-qa";
import { guardMutation, resolveExistingResources } from "../plan/gate";
import { dispatchTransaction } from "../transaction";
import { containmentOnlyPreflightContext } from "../preflight";
import { executeRuntime } from "../runtime/interpreter";
import { measureProgramText } from "../runtime/measure";
import { inferComposition } from "../runtime/layout";
import { reuseAdvisory, placeRootInFreeCanvas } from "../runtime/tools";
import type { PreflightContext } from "../preflight-blocking";
import type { Session, SessionRegistry } from "../sessions";
import { BriefInputSchema } from "./contracts";
import { normalizeBrief } from "./brief";
import { buildCompositionPlan } from "./plan";
import { buildProgram, applyMeasuredWidths, type DiscoveredDesignSystem } from "./program";
import { verifyLive, verifyPlan, type CompiledProgram, type LiveEvidence } from "./verify";
import { compileVisualIntent, reviewVisualIntelligence, toPipelineFinding } from "../design/skills/intent-compiler";
import { resolveCompositionHintSources } from "../design/skills/composition";
import { resolveCompositionAlternatives } from "../design/skills/alternatives";
import { auditTypeCriteria } from "../design/quality/type-criteria";
import { evaluateGenericity } from "../design/quality/genericity";
import { planRepairs, deduplicateOperations } from "./repair";
import { buildReport } from "./report";
import {
  buildDecisionRecord,
  loadDecisionRecordForFile,
  persistDecisionRecordForFile,
  resumeDrift,
  type DecisionRecordInput,
  type ParsedDecisionRecord,
  type ResumeDrift,
} from "../design/decision-record";
import type { PipelineCheck, PipelineFinding, PipelineTrace } from "./contracts";

export const DesignPipelineArgs = z
  .object({
    sessionId: z.string().max(200).optional(),
    /** The brief. Everything the pipeline needs to know about the screen. */
    brief: BriefInputSchema,
    /**
     * `plan` stops before Figma: the brief is normalized, the composition is
     * planned, the program is compiled and verified, and nothing is created.
     * `build` goes all the way.
     */
    mode: z.enum(["plan", "build"]).optional().describe("'plan' creates nothing; 'build' applies to Figma. Default 'build'."),
    /** Compile and verify without touching Figma, even in build mode. */
    dryRun: z.boolean().optional(),
    description: z.string().max(1000).optional(),
    /** The transaction id. Reuse it to retry safely: a retry never duplicates. */
    transactionId: z.string().max(200).optional(),
    /** Records that a human approved a change the pipeline refused. */
    approved: z.boolean().optional(),
    reason: z.string().max(400).optional(),
    /** Issue #30 (phase-3 close-out): the case identity (e.g. a benchmark case id) recorded in the decision record, so a run tied to a named case speaks for itself instead of `caseId: null`. */
    caseId: z.string().min(1).max(200).optional(),
    /** Render the built frame and read it back. Default true. */
    render: z.boolean().optional(),
    /** How many targeted repairs may be applied. Default 2, 0 disables. */
    repairBudget: z.number().int().min(0).max(5).optional(),
    /** How many rounds of build → verify → repair → rebuild. Default 1. */
    maxRounds: z.number().int().min(1).max(3).optional(),
  })
  .strict();

/** The trace, built as the pipeline runs. */
function newTrace(briefId: string, planId: string): PipelineTrace {
  return {
    briefId,
    planId,
    stages: [],
    operations: [],
    nodeIds: [],
    checks: [],
    findings: [],
    repairs: [],
    render: null,
  };
}

function stage(trace: PipelineTrace, name: string, detail: string, ids: string[] = []): void {
  trace.stages.push({ stage: name, at: Date.now(), detail, ids });
}

/**
 * The labels the program carries, lower-cased, so the verifier can ask
 * "is this information on the screen?" without guessing at node names.
 */
function programLabels(program: { content: Array<{ args: Record<string, unknown> }> }): string[] {
  const labels: string[] = [];
  for (const call of program.content) {
    // `detail` is the fitGauge's caption line, which carries the information
    // label the gauge answers ("fit verdict for the selected model — 1.48 TB
    // headroom"), so required information stays verifiable.
    for (const key of ["text", "label", "title", "value", "date", "detail"]) {
      const v = call.args[key];
      if (typeof v === "string" && v.length > 0) labels.push(v);
    }
    // A comparison call carries its copy nested: option names up top, and
    // per-attribute rows below (row label + one v{0..} cell per option).
    // Names only for options — a photo is an asset, not information.
    const options = call.args["options"];
    if (Array.isArray(options)) {
      for (const option of options) {
        if (typeof option !== "object" || option === null) continue;
        const name = (option as Record<string, unknown>)["name"];
        if (typeof name === "string" && name.length > 0) labels.push(name);
      }
    }
    const rows = call.args["rows"];
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (typeof row !== "object" || row === null) continue;
        const record = row as Record<string, unknown>;
        const rowLabel = record["label"];
        if (typeof rowLabel === "string" && rowLabel.length > 0) labels.push(rowLabel);
        for (const [key, value] of Object.entries(record)) {
          if (/^v\d+$/.test(key) && typeof value === "string" && value.length > 0) labels.push(value);
        }
      }
    }
  }
  return labels;
}

/**
 * Tiny case-insensitive composition alias match (issue #25, workstream 2).
 *
 * The receipt compares a caller-requested composition against the runtime's
 * applied one; a handful of vocabulary pairs describe the same arrangement
 * (`topology`/`spatial`/`diagram` are one family; `comparison` is a
 * `split-view` by another name). Deliberately kept this small: anything not
 * listed must match exactly or be a mismatch — the receipt errs honest.
 */
const COMPOSITION_ALIASES: Record<string, string[]> = {
  topology: ["spatial", "diagram"],
  spatial: ["topology", "diagram"],
  diagram: ["topology", "spatial"],
  comparison: ["split-view"],
  "split-view": ["comparison"],
};

/**
 * The pipeline's product channel (GitHub issue #27): the brief's explicit
 * `profile` id names a registered profile and is validated (an unknown one
 * fails loudly instead of silently planning general); the display `product`
 * name is descriptive text that only becomes a profile when it matches one.
 * Returns the id exactly as the tool layer hands it to `effectiveRules`, or
 * null for a run with no profile: general, domain-neutral defaults.
 */
function resolvePipelineProfile(brief: { profile?: string | null; product: string | null }): string | null {
  if (brief.profile !== undefined && brief.profile !== null) {
    assertKnownProfile(brief.profile);
    return brief.profile;
  }
  // The display name keeps its pre-profile behaviour: it applies only when it
  // finds a registered profile (case-insensitive), and the CANONICAL id is
  // handed downstream — display product text is not itself a
  // profile id, and effectiveRules must be fed registry keys (issue #27).
  const matched = profileForProduct(brief.product ?? undefined);
  return matched ? matched.id : null;
}

export function compositionMatches(requested: string | null | undefined, applied: string | null | undefined): boolean {
  if (typeof requested !== "string" || typeof applied !== "string") return false;
  const r = requested.trim().toLowerCase();
  const a = applied.trim().toLowerCase();
  if (r.length === 0 || a.length === 0) return false;
  return r === a || (COMPOSITION_ALIASES[r] ?? []).includes(a);
}

/* -------------------------------------------------------------------------- */
/* The file's design system, discovered before the program is built           */
/* -------------------------------------------------------------------------- */

/**
 * Derives the pipeline's design-system view from an `extract_design_system`
 * report (scope "page", the same call `plan/gate.ts` makes for existing
 * resources). Conservative by contract: only fields the report actually
 * evidences are returned — an undiscovered field is absent, never guessed.
 *
 * - `bodyFamily`: the most frequent text family (`fonts` text-node counts;
 *   typography labels, then text-style families, as fallbacks).
 * - `displayFamily`: a serif/display family if the file has one (by name, or
 *   a non-body family used at display sizes in the text styles), else the
 *   body family.
 * - `primaryColor`: a variable named for the primary/action/button/cta role
 *   holding a hex value; else the most frequent dark fill whose samples name
 *   a button/action; else the most frequent dark fill seen at least twice.
 * - `textColor`: a variable named for text/foreground/ink holding a hex
 *   value. The report's colour census mixes fills and text fills without
 *   distinguishing them, so no text colour is inferred from it.
 */
export function derivePipelineDesignSystem(report: unknown): DiscoveredDesignSystem | undefined {
  const root = (typeof report === "object" && report !== null ? report : {}) as Record<string, unknown>;
  const asArray = (v: unknown): Array<Record<string, unknown>> =>
    Array.isArray(v) ? v.filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null) : [];
  const hexOf = (v: unknown): string | undefined => {
    if (typeof v !== "string") return undefined;
    const m = v.trim().match(/^#([0-9a-f]{6})([0-9a-f]{2})?$/i);
    if (!m) return undefined;
    const rgb = m[1]!.toUpperCase();
    return m[2] !== undefined && m[2].toUpperCase() !== "FF" ? `#${rgb}${m[2].toUpperCase()}` : `#${rgb}`;
  };
  const brightnessOf = (hex: string): number => {
    const r = parseInt(hex.slice(1, 3), 16) / 255;
    const g = parseInt(hex.slice(3, 5), 16) / 255;
    const b = parseInt(hex.slice(5, 7), 16) / 255;
    return 0.299 * r + 0.587 * g + 0.114 * b;
  };
  const usableFamily = (v: unknown): string | undefined => {
    if (typeof v !== "string") return undefined;
    const family = v.trim();
    return family.length > 0 && family.toLowerCase() !== "mixed" ? family : undefined;
  };
  const tallyTop = (tally: Map<string, number>): string | undefined => {
    let best: { family: string; count: number } | undefined;
    for (const [family, count] of tally) {
      if (
        best === undefined ||
        count > best.count ||
        (count === best.count && family.toLowerCase() < best.family.toLowerCase())
      ) {
        best = { family, count };
      }
    }
    return best?.family;
  };

  /* --- families ------------------------------------------------------------ */

  const textStyles = asArray((root["styleDetails"] as Record<string, unknown> | undefined)?.["text"]);
  const styleFamilyStats = new Map<string, { count: number; maxSize: number }>();
  for (const style of textStyles) {
    const family = usableFamily(style["family"]);
    if (family === undefined) continue;
    const size = typeof style["size"] === "number" && Number.isFinite(style["size"]) ? (style["size"] as number) : 0;
    const hit = styleFamilyStats.get(family) ?? { count: 0, maxSize: 0 };
    hit.count += 1;
    hit.maxSize = Math.max(hit.maxSize, size);
    styleFamilyStats.set(family, hit);
  }

  const bodyTally = new Map<string, number>();
  for (const font of asArray(root["fonts"])) {
    const family = usableFamily(font["family"]);
    const nodes = typeof font["textNodes"] === "number" && Number.isFinite(font["textNodes"]) ? (font["textNodes"] as number) : 0;
    if (family !== undefined && nodes > 0) bodyTally.set(family, (bodyTally.get(family) ?? 0) + nodes);
  }
  if (bodyTally.size === 0) {
    // Typography labels read "Manrope SemiBold @16": family words, then the
    // style word, then the size. Drop the size, then the trailing style word.
    const STYLE_WORDS = new Set(["regular", "medium", "semibold", "bold", "light", "thin", "black", "extrabold", "italic", "roman", "normal"]);
    const typoTally = new Map<string, number>();
    for (const entry of asArray(root["typography"])) {
      const label = typeof entry["label"] === "string" ? entry["label"] : "";
      const count = typeof entry["count"] === "number" && Number.isFinite(entry["count"]) ? (entry["count"] as number) : 0;
      const words = label.replace(/\s*@.*$/, "").trim().split(/\s+/).filter(Boolean);
      if (words.length >= 2 && STYLE_WORDS.has(words[words.length - 1]!.toLowerCase())) words.pop();
      const family = usableFamily(words.join(" "));
      if (family !== undefined && count > 0) typoTally.set(family, (typoTally.get(family) ?? 0) + count);
    }
    for (const [family, count] of typoTally) bodyTally.set(family, count);
  }
  if (bodyTally.size === 0) {
    for (const [family, stats] of styleFamilyStats) bodyTally.set(family, stats.count);
  }
  const bodyFamily = tallyTop(bodyTally);

  const isDisplayish = (family: string): boolean => /serif|display|editorial/i.test(family);
  let displayFamily: string | undefined;
  if (bodyFamily !== undefined) {
    const displayishTally = new Map([...bodyTally].filter(([family]) => family !== bodyFamily && isDisplayish(family)));
    displayFamily = tallyTop(displayishTally);
    if (displayFamily === undefined) {
      const bySize = [...styleFamilyStats.entries()]
        .filter(([family]) => family !== bodyFamily)
        .sort((a, b) => b[1].maxSize - a[1].maxSize || b[1].count - a[1].count || a[0].localeCompare(b[0]));
      const named = bySize.find(([family]) => isDisplayish(family));
      const large = bySize.find(([, stats]) => stats.maxSize >= 28);
      displayFamily = named?.[0] ?? large?.[0] ?? bodyFamily;
    }
  }

  /* --- colours ------------------------------------------------------------- */

  const variableHexes = new Map<string, string>();
  const variableValues = root["variableValues"];
  if (typeof variableValues === "object" && variableValues !== null) {
    for (const [name, value] of Object.entries(variableValues as Record<string, unknown>)) {
      const hex = hexOf(value);
      if (hex !== undefined) variableHexes.set(name, hex);
    }
  }
  for (const variable of asArray(root["variables"])) {
    const name = typeof variable["name"] === "string" ? (variable["name"] as string) : "";
    const hex = hexOf(variable["value"]);
    if (name.length > 0 && hex !== undefined && !variableHexes.has(name)) variableHexes.set(name, hex);
  }
  const variableByRole = (patterns: RegExp[], excluded: RegExp): string | undefined => {
    for (const pattern of patterns) {
      const matches = [...variableHexes.entries()]
        .filter(([name]) => pattern.test(name) && !excluded.test(name))
        .sort((a, b) => a[0].localeCompare(b[0]));
      if (matches.length > 0) return matches[0]![1];
    }
    return undefined;
  };

  const primaryColor =
    variableByRole(
      [/primary/i, /action/i, /button/i, /\bcta\b/i, /brand/i, /accent/i],
      /text|foreground|background|surface|disabled|placeholder/i,
    ) ?? colorFallbacks(asArray(root["colors"]), hexOf, brightnessOf);

  const textColor = variableByRole(
    [/text/i, /foreground/i, /\bink\b/i],
    /background|primary|accent|button|disabled|placeholder|secondary|muted/i,
  );

  const discovered: DiscoveredDesignSystem = {
    ...(bodyFamily !== undefined ? { bodyFamily } : {}),
    ...(displayFamily !== undefined ? { displayFamily } : {}),
    ...(primaryColor !== undefined ? { primaryColor } : {}),
    ...(textColor !== undefined ? { textColor } : {}),
  };
  return Object.keys(discovered).length > 0 ? discovered : undefined;
}

/** The colour-census fallbacks for the primary (dark/action) fill. */
function colorFallbacks(
  colors: Array<Record<string, unknown>>,
  hexOf: (v: unknown) => string | undefined,
  brightnessOf: (hex: string) => number,
): string | undefined {
  const byHex = new Map<string, { hex: string; count: number; samples: string }>();
  for (const entry of colors) {
    const hex = hexOf(entry["hex"]);
    if (hex === undefined) continue;
    const count = typeof entry["count"] === "number" && Number.isFinite(entry["count"]) ? (entry["count"] as number) : 0;
    const samples = Array.isArray(entry["sampleNames"]) ? entry["sampleNames"].join(" ") : "";
    const hit = byHex.get(hex) ?? { hex, count: 0, samples: "" };
    hit.count += count;
    hit.samples = `${hit.samples} ${samples}`;
    byHex.set(hex, hit);
  }
  const entries = [...byHex.values()];
  const actionNamed = entries
    .filter((e) => /button|\bcta\b|primary[\s_-]?action|action/i.test(e.samples) && brightnessOf(e.hex) < 0.55)
    .sort((a, b) => b.count - a.count || a.hex.localeCompare(b.hex));
  if (actionNamed.length > 0) return actionNamed[0]!.hex;
  const dark = entries
    .filter((e) => brightnessOf(e.hex) < 0.45 && e.count >= 2)
    .sort((a, b) => b.count - a.count || brightnessOf(a.hex) - brightnessOf(b.hex) || a.hex.localeCompare(b.hex));
  return dark[0]?.hex;
}

/**
 * Reads the file's design system for this one pipeline call. Never fails the
 * build: no session, a plugin error, or a report with nothing to derive all
 * return undefined and the build proceeds on the runtime's defaults.
 */
async function fetchPipelineDesignSystem(session: Session): Promise<DiscoveredDesignSystem | undefined> {
  try {
    const report = await session.request("extract_design_system", {
      scope: "page",
      includeVariables: true,
      includeStyles: true,
    });
    return derivePipelineDesignSystem(report);
  } catch {
    return undefined;
  }
}

/**
 * First-build completeness blockers (issue #26).
 *
 * `verifyPlan`'s required-information-missing / primary-action-missing /
 * region-off-canvas findings and the type-criteria readable-labels (<11px)
 * failures used to ride the findings flow as advisories while the apply
 * proceeded — a first build that ships without what the brief says the
 * screen cannot work without is a screen that works without it. Critical
 * and high findings in those classes refuse the apply (same pattern as the
 * transaction-edge brief gate: nothing created, actionable message);
 * medium/low stay advisory.
 */
export function firstBuildBlockers(
  structure: { findings: PipelineFinding[] },
  typeCriteria: { findings: PipelineFinding[] },
): PipelineFinding[] {
  const blockingStructure = structure.findings.filter(
    (f) =>
      (f.id.startsWith("required-information-missing") ||
        f.id === "primary-action-missing" ||
        f.id.startsWith("region-off-canvas") ||
        // The empty-shell classes: a region built with no content, or
        // placeholder copy on the screen, block a first build exactly like
        // missing required information does.
        f.id.startsWith("region-empty") ||
        // Planned primary content (required items, headline, primary action)
        // missing from the compiled program blocks the same way — the
        // planned-content-present check's critical findings, never its
        // warning-level optional ones (those are medium and filtered below).
        f.id.startsWith("planned-content-missing") ||
        f.id.startsWith("placeholder-copy")) &&
      (f.severity === "critical" || f.severity === "high"),
  );
  const blockingType = typeCriteria.findings.filter((f) => f.rule === "type.space.readable-labels");
  return [...blockingStructure, ...blockingType];
}

/**
 * Findings → the record's outstanding-issue shape (issue #30).
 *
 * The same `ruleId ?? rule ?? id` mapping `scripts/run-issue22-benchmark.mjs`
 * applies when it freezes a record, so a run record and a benchmark record
 * are two files of the same shape, not two dialects.
 */
function recordIssue(raw: unknown, fallbackRule: string): { rule: string; summary: string; severity: string } {
  const f = (raw ?? null) as Record<string, unknown> | null;
  return {
    rule: String(f?.["ruleId"] ?? f?.["rule"] ?? f?.["id"] ?? fallbackRule ?? "unknown"),
    summary: String(f?.["summary"] ?? f?.["why"] ?? f?.["detail"] ?? ""),
    severity: String(f?.["severity"] ?? "critical"),
  };
}

/**
 * The decision-record persist hook (issue #30 — §7, "the previous design
 * intent is not lost").
 *
 * Builds the record from the pipeline's complete context and persists it for
 * the run's file identity. Best effort by contract: the record is a durable
 * note, so a failed write (an unreadable disk, a key the store refuses,
 * anything else) comes back as a note on the payload — the build itself is
 * never failed by persistence. One record per file: a later run for the same
 * file overwrites the previous one, bounding the store the way
 * `memory/store.ts` bounds project memory (one file per key, never grows).
 */
async function persistPipelineDecisionRecord(
  fileKey: string | null,
  input: DecisionRecordInput,
): Promise<{ file: string | null; note: string }> {
  if (fileKey === null) {
    return {
      file: null,
      note: "No decision record was persisted: the run has no file identity (a Figma fileKey or a file name), and an unkeyed store would let one run's brief masquerade as another run's intent.",
    };
  }
  try {
    const record = buildDecisionRecord(input);
    const persisted = await persistDecisionRecordForFile(fileKey, record);
    if (persisted.file !== null) {
      return {
        file: persisted.file,
        note: `Decision record persisted to ${persisted.file} (one per file; the next run for this file reads it back on entry, so a restart does not redesign from scratch).`,
      };
    }
    return { file: null, note: `The decision record could not be persisted (${persisted.problem ?? "unknown reason"}); the build is unaffected.` };
  } catch (err) {
    return { file: null, note: `The decision record could not be persisted (${err instanceof Error ? err.message : String(err)}); the build is unaffected.` };
  }
}

export async function designPipelineTool(
  session: Session | null,
  registry: SessionRegistry,
  rawArgs: unknown,
): Promise<unknown> {
  const args = DesignPipelineArgs.parse(rawArgs);
  const mode = args.mode ?? "build";
  const dryRun = args.dryRun === true;

  /* --- stage 1: the brief ------------------------------------------------ */

  const briefId = `brief_${Date.now().toString(36)}`;
  const { brief, assumptions, clarifications, blockers } = normalizeBrief(args.brief, briefId);
  const trace = newTrace(briefId, `plan_${Date.now().toString(36)}`);
  stage(trace, "brief", `Normalized the brief: ${brief.screen}.`, [briefId]);

  /* --- stage 0: the decision record on disk (issue #30) --------------------- */

  /**
   * Repairs and resumes start here: whatever a previous run of the pipeline
   * recorded for this file is read back from disk before anything else, so a
   * restarted session regains the recorded direction, constraints,
   * discoveries and skills instead of redesigning from scratch. The record
   * is keyed by the file identity (the same `projectKey` project memory
   * keys on: fileKey first, file name for dev-mode files); a run with no
   * file identity has nothing durable to read from and says so. This never
   * gates: the record is context, not a precondition — a missing, corrupt
   * or unreadable record only ever becomes a note on the payload.
   */
  const recordFileKey =
    (session?.fileKey ?? "").trim().length > 0 || (session?.fileName ?? "").trim().length > 0
      ? projectKey(session?.fileKey ?? undefined, session?.fileName ?? undefined)
      : null;
  let decisionRecord: ParsedDecisionRecord | null = null;
  let decisionRecordNote: string;
  if (recordFileKey !== null) {
    const loaded = await loadDecisionRecordForFile(recordFileKey);
    decisionRecord = loaded.record;
    decisionRecordNote = loaded.record
      ? `Decision record for file key '${recordFileKey}' loaded from ${loaded.file} (recorded for screen '${loaded.record.brief.screen}' at ${loaded.record.recordedAt}).`
      : loaded.problem
        ? `Decision record not usable: ${loaded.problem}`
        : `No decision record on disk for file key '${recordFileKey}' (${loaded.file}): this run starts from the brief alone.`;
  } else {
    decisionRecordNote =
      "No decision record was read: the run has no file identity (a Figma fileKey or a file name), so there is no durable key to read a record under.";
  }
  const decisionReadback = { decisionRecord, decisionRecordNote };

  const blocking = blockers.filter((b) => b.severity === "blocking");

  // Product rules are loaded once, before any build stage: the runtime guard at
  // build time and the final guard both check against the merged set — the
  // active profile's truths plus every rule recorded for this project via
  // project_memory — so a recorded rule is enforced during generation, not only
  // at final review. The profile channel (issue #27): the brief's explicit
  // `profile` id named first; the display `product` name remains a
  // descriptive fallback that only applies when it finds a registered profile.
  const { memory } = loadMemory(projectKey(session?.fileKey ?? undefined, session?.fileName ?? undefined));
  const resolvedPipelineProduct = resolvePipelineProfile(brief);
  if (blocking.length > 0) {
    // Nothing is created. The brief is contradictory, and a screen built from
    // a contradictory brief is a screen that is wrong in a way nobody can
    // point at afterwards.
    stage(trace, "brief-blocked", `${blocking.length} blocking contradiction(s) in the brief.`);
    return {
      ...decisionReadback,
      status: "blocked",
      stage: "brief",
      brief,
      blockers,
      clarifications,
      assumptions,
      whatToFix: blocking.map((b) => `${b.message} → ${b.fix}`),
      note: "Nothing was created in Figma: the brief contradicts itself, and building it would place content the brief does not allow.",
      trace,
    };
  }

  /* --- stage 1.5: the skill layer (issue #22) ------------------------------ */

  /**
   * The skill layer runs after the brief is normalized and before the plan:
   * brief signals select the applicable skills, the skills decide, and the
   * compiler merges their canonical fields into one visual intent the runtime
   * already parses. Every selection skip carries its reason, so "no skills
   * ran" is a documented decision, never a silent default.
   */
  const intelligence = compileVisualIntent(brief, {
    statedInformation: args.brief.availableInformation,
  });
  stage(
    trace,
    "skills",
    intelligence.selection.selected.length > 0
      ? `Skills: ${intelligence.selection.selected.join(", ")} applied (${intelligence.decisions.length} decision(s), ${intelligence.notes.length} note(s)); ${intelligence.selection.skipped.length} skipped with reasons.`
      : `No skills selected for these brief signals (${intelligence.signals.join(", ") || "none"}); ${intelligence.selection.skipped.length} skipped with reasons.`,
    intelligence.selection.selected,
  );

  /* --- the resume-drift guard, vs the record read back at entry (issue #30) --- */

  /**
   * §7's guard on the wire: the record's recorded direction against the
   * intent this run recompiled. A change of manner (style/density) on a
   * resume without a new brief is named, not silently applied. Compared only
   * when the record is from the same screen (one record per file may hold
   * another screen's); and additive by contract — drift is surfaced on the
   * payload, never gated on here.
   */
  let decisionRecordDrift: ResumeDrift | null = null;
  if (decisionRecord !== null && decisionRecord.brief.screen.trim().toLowerCase() === brief.screen.trim().toLowerCase()) {
    decisionRecordDrift = resumeDrift(decisionRecord, intelligence.intent ?? null);
    decisionRecordNote = `${decisionRecordNote} ${
      decisionRecordDrift.drifted
        ? `Resume drift vs the recorded intent: ${decisionRecordDrift.reasons.join("; ")}.`
        : "The recompiled intent matches the recorded manner."
    }`;
    stage(
      trace,
      "decision-record",
      decisionRecordDrift.drifted ? `Resume drift: ${decisionRecordDrift.reasons.join("; ")}.` : "No resume drift against the recorded intent.",
    );
  } else if (decisionRecord !== null) {
    decisionRecordNote = `${decisionRecordNote} The record describes screen '${decisionRecord.brief.screen}', not this screen; it is carried for context, and no drift check was run.`;
  }

  /* --- stage 1.6: composition alternatives (issue #22 §3) ------------------ */

  /**
   * At least three genuinely different composition hypotheses are proposed,
   * scored on the dimensions the brief's own content can measure, and
   * selected by the shared `selectComposition` engine — before the plan
   * commits to one. Selection steers the plan only when it is legitimate:
   * no caller-stated composition (a stated composition is a hard constraint
   * the engine may rank against but never replace), no disqualified winner,
   * and an audited-distinct set. The planner keeps every viability rule.
   */
  const alternatives = resolveCompositionAlternatives({
    primaryDecision: brief.primaryDecision,
    requiredInformation: brief.requiredInformation,
    optionalInformation: brief.optionalInformation,
    ...(brief.desiredComposition !== undefined ? { desiredComposition: brief.desiredComposition } : {}),
    ...(brief.existingPatterns.length > 0 ? { existingPatterns: brief.existingPatterns } : {}),
  });
  stage(
    trace,
    "alternatives",
    `Composition alternatives: ${alternatives.selection.considered.length} candidate(s), audited ${alternatives.selection.audit.distinct ? "pairwise-distinct" : `NON-distinct (${alternatives.selection.audit.warnings.join("; ")})`}; ${alternatives.selectedFamily !== null ? `selected '${alternatives.selectedFamily}' (${alternatives.selection.selected?.total ?? "?"}/100)` : "nothing cleared the dimension floors"}; steering ${alternatives.steeredComposition !== null ? `the plan to '${alternatives.steeredComposition}'` : "none (planner composes freely)"}.`,
    alternatives.considered.map((c) => c.candidate.id),
  );

  /* --- stage 2: the plan ------------------------------------------------- */

  const plan = buildCompositionPlan(
    brief,
    trace.planId,
    intelligence,
    alternatives.steeredComposition !== null
      ? {
          selectedComposition: alternatives.steeredComposition,
          provenance:
            alternatives.provenance.find((p) => p.startsWith("Selected ")) ??
            `Selected composition '${alternatives.steeredComposition}' is the alternatives engine's choice (issue #22 §3); the planner kept its viability rules.`,
        }
      : undefined,
  );
  stage(
    trace,
    "plan",
    `Planned ${plan.regions.length} region(s) and ${plan.content.length} content slot(s) for '${plan.canvas.name}'.`,
    plan.regions.map((r) => r.id),
  );

  /* --- stage 2.5: review-phase skills (issue #22) -------------------------- */

  /**
   * The anti-generic review examines the plan — template tells are cheapest to
   * fix before a node exists. Findings ride the existing findings flow; they
   * are recorded with evidence and never auto-applied as repairs.
   */
  const visualReview = reviewVisualIntelligence(plan, brief);
  if (visualReview.findings.length > 0) {
    trace.findings.push(
      ...visualReview.findings.map((f) =>
        toPipelineFinding(
          f.rule,
          f,
          plan.regions.filter((r) => f.summary.includes(`'${r.id}'`) || f.evidence.includes(`'${r.id}'`)).map((r) => r.id),
        ),
      ),
    );
    stage(
      trace,
      "visual-review",
      `Anti-generic review: ${visualReview.findings.length} finding(s) — ${visualReview.findings.map((f) => f.rule).join(", ")}. Findings are recorded for the caller, not auto-repaired.`,
    );
  } else {
    stage(trace, "visual-review", `Anti-generic review passed: no template-driving patterns. ${visualReview.notes.join(" ")}`);
  }

  /* --- stage 3 + 4: the program and the offline verification -------------- */

  /**
   * The file's design system, read FIRST (build mode with a live session
   * only — plan/dry runs create nothing and must not pay for, or be gated on,
   * a metadata round trip). The discovered families/colours ride into the
   * built program as its top-level `designSystem` field and onto the text
   * primitives the builder creates directly, so a file built on Manrope /
   * Instrument Serif / #171512 gets a screen in its own system instead of the
   * runtime defaults (Inter / #242521). Cached for this call only; a failed
   * read proceeds without it and never fails the build.
   */
  const discoveredDesignSystem =
    session !== null && mode !== "plan" && !dryRun ? await fetchPipelineDesignSystem(session) : undefined;
  if (mode !== "plan" && !dryRun) {
    stage(
      trace,
      "design-system",
      discoveredDesignSystem !== undefined
        ? `Read the file's design system first: ${Object.entries(discoveredDesignSystem)
            .map(([key, value]) => `${key} '${value}'`)
            .join(", ")}. Carried into the built program as 'designSystem'.`
        : session !== null
          ? "Read the file's design system first, but no families or colours could be derived from it; the program carries no 'designSystem' field and the runtime defaults apply. The build is unaffected."
          : "No live session, so the file's design system could not be read; the program carries no 'designSystem' field.",
      discoveredDesignSystem !== undefined ? [discoveredDesignSystem.bodyFamily ?? "", discoveredDesignSystem.displayFamily ?? ""].filter(Boolean) : [],
    );
  }

  const built = buildProgram(brief, plan, intelligence, discoveredDesignSystem);
  // Two passes, and the first one is for the *widths*: the column a text lands
  // in depends on the region's size, and the region's size depends on the
  // content's heights. So the first compile resolves the widths, the plugin
  // measures the text at them, and the second compile lays the screen out with
  // the heights Figma will really produce.
  const firstPass = executeRuntime(built.program, { rules: effectiveRules(memory, resolvedPipelineProduct) }) as unknown as CompiledProgram;
  const widths = new Map<string, number>();
  for (const [id, box] of firstPass.boxes) widths.set(id, box.w);
  // Issue #25 RC1: the first pass's operations go to the measurement so
  // primitive-emitted text (deviceNode labels, statusPills, metrics…) is
  // measured, not just direct `fn:"text"` calls.
  const measured = await measureProgramText(session, built.program, widths, firstPass.operations as unknown[]);
  const refined = applyMeasuredWidths(built.program, firstPass.boxes);
  const compiled = (
    measured.metrics.size > 0
      ? executeRuntime(refined.program, { textMetrics: measured.metrics, rules: effectiveRules(memory, resolvedPipelineProduct) })
      : executeRuntime(refined.program, { rules: effectiveRules(memory, resolvedPipelineProduct) })
  ) as unknown as CompiledProgram;
  const program = refined.measured > 0 ? refined.program : built.program;
  const operations = compiled.operations as Array<Record<string, unknown>>;

  /**
   * Issue #25 — the text-measurement receipt.
   *
   * `required` counts the final compiled `createText` operations (every label
   * the screen will draw, whatever primitive emitted it); `measured` counts
   * what the plugin actually measured. When the two disagree the layout stands
   * on estimates, and the payload carries a fail-closed acceptance marker
   * rather than letting a plan-mode run read as a verified pass.
   */
  const textRequired = operations.filter((op) => op["type"] === "createText").length;
  const textMeasured = measured.metrics.size;
  const applicabilityBasis = textRequired === 0 ? "none-needed" : textMeasured >= textRequired ? "measured" : "estimates";
  const textUnmeasured = applicabilityBasis === "estimates";
  trace.operations = operations.map((op) => ({
    type: String(op["type"] ?? "?"),
    ...(typeof op["id"] === "string" ? { id: op["id"] } : {}),
    ...(typeof op["parent"] === "string" ? { parent: op["parent"] } : {}),
  }));
  stage(
    trace,
    "program",
    `Compiled ${operations.length} operation(s) from ${program.regions.length} region(s); ${refined.measured} text width(s) set from the resolved layout; ${measured.measured} text height(s) measured by the plugin.`,
  );
  if (measured.failed.length > 0) {
    stage(trace, "measure", `${measured.failed.length} text measurement(s) failed: ${measured.failed.slice(0, 3).map((f) => `${f.id} (${f.reason})`).join("; ")}`);
  }

  const structure = verifyPlan(plan, brief, compiled, programLabels(program));

  // Repeated surfaces are the visible symptom of a component that should have
  // been a component. The runtime does not create instances, so the pipeline
  // reports the duplication instead of quietly shipping drifting copies.
  const reuse = reuseAdvisory(operations as Array<Record<string, unknown>>);
  // Response dedup: the offline checks appear ONCE, canonically, at
  // `structure.checks` on this payload. They are not pushed into
  // `trace.checks` as well — that field carries the LIVE checks only (below),
  // so the two arrays partition the full check set instead of repeating it.
  // Trace stages keep one-line summaries ("N check(s)"), never the array.
  trace.findings.push(...structure.findings);
  stage(trace, "verify-structure", `Structure verified: ${structure.status} (${structure.checks.length} check(s)).`);

  /* --- stage 4.5: the declared type/spacing criteria, on compiled evidence --- */

  /**
   * Phase 2 (issue #22 §4), deterministic half: the `type-and-space` skill's
   * declared criteria are checked against the *compiled* program and the
   * resolved plan before a node exists — an 11px label compiles before it
   * ever renders. Criterion failures ride the findings flow for the caller;
   * line-length stays with the rendered half of the loop, as the skill's own
   * output records.
   */
  const typeCriteria = auditTypeCriteria({
    ops: operations as Array<Record<string, unknown>>,
    // The regions' reasons ride along (issue #25 Phase B): a region whose why
    // states a spacing rationale is the one-rhythm rule's documented
    // exception, so the audit must see it — one rhythm rule, one definition
    // of "documented".
    regions: plan.regions.map((r) => ({ id: r.id, gap: r.gap, why: r.why })),
  });
  if (typeCriteria.findings.length > 0) {
    trace.findings.push(...typeCriteria.findings);
    stage(
      trace,
      "type-criteria",
      `Declared type/spacing criteria on compiled evidence: ${typeCriteria.findings.length} finding(s) — ${[...new Set(typeCriteria.findings.map((f) => f.rule ?? f.id))].join(", ")}. Recorded for the caller, not auto-repaired.`,
    );
  } else {
    stage(trace, "type-criteria", `Declared type/spacing criteria audited on compiled evidence (pre-render): all clear.`);
  }

  /**
   * The composition-hint receipt: did the plan carry a composition hint, and
   * from where. Computed from the same two sources plan_screen records, with
   * the same shared resolver — the requested composition (desiredComposition
   * naming a descriptor or its plain words) has priority over the direction's
   * descriptor words — so the pipeline's report cannot disagree with
   * plan_screen's. A negated direction word and a composition name outside
   * the vocabulary contribute nothing, keeping the receipt honest.
   */
  const hintSources = resolveCompositionHintSources({
    desiredComposition: brief.desiredComposition ?? null,
    visualDirection: brief.visualDirection,
  });
  const compositionHintApplied = hintSources.applied.length > 0;

  /**
   * Issue #25 — the composition receipt: requested vs selected vs applied.
   *
   * `compositionHintApplied: true` only ever meant "a hint source was found";
   * it said nothing about what the runtime actually built. `applied` here is
   * the runtime's own `inferComposition` over the resolved regions, compared
   * against both the requested composition and the plan's selected one, with
   * the region-level evidence so the comparison is auditable rather than a
   * boolean nobody can check.
   */
  const appliedComposition = inferComposition(
    // The pipeline's CompiledProgram view narrows the IR region shape; the
    // value underneath is the interpreter's full result whose regions carry
    // the role/composition the program declared.
    (compiled as unknown as {
      ir: { regions: Array<{ id: string; role: string; composition: string; width: unknown; grow: number }> };
    }).ir.regions as unknown as Parameters<typeof inferComposition>[0],
  );
  const compositionReceipt = {
    requested: brief.desiredComposition ?? null,
    selected: plan.composition,
    ...(alternatives.steeredComposition !== null ? { steered: alternatives.steeredComposition } : {}),
    applied: appliedComposition,
    mismatch: {
      requested: brief.desiredComposition != null && !compositionMatches(brief.desiredComposition, appliedComposition),
      selected: plan.composition != null && !compositionMatches(plan.composition, appliedComposition),
    },
    evidence: {
      hintApplied: compositionHintApplied,
      ...(compositionHintApplied ? { hintWhy: hintSources.why } : {}),
      regions: plan.regions.map((r) => ({ id: r.id, role: r.role, composition: r.composition, layout: r.layoutMode })),
      algorithms: (compiled as unknown as { algorithms?: Record<string, string> }).algorithms ?? {},
    },
  };

  const common = {
    brief,
    plan,
    program,
    programNotes: built.notes,
    /** The file's discovered design system, when one could be read (also carried on `program.designSystem`). */
    ...(discoveredDesignSystem !== undefined ? { designSystem: discoveredDesignSystem } : {}),
    /**
     * Design-intelligence provenance (issue #24): the pipeline is the
     * enforced-intelligence path — brief signals always select skills, the
     * alternatives engine always proposes genuinely different compositions,
     * and the build-time product guard (effectiveRules) always runs inside
     * executeRuntime above. `applied` is unconditionally true here; a raw
     * bypass cannot reach this payload without passing those stages.
     *
     * `compositionHintApplied` is computed from the same two sources
     * plan_screen records — the requested composition and the direction's
     * descriptor words — with the same shared resolver, so the pipeline's
     * report cannot disagree with plan_screen's.
     */
    intelligence: {
      applied: true,
      basis: "design-pipeline",
      skillsSelected: intelligence.selection.selected,
      skillsSkipped: intelligence.selection.skipped.length,
      decisions: intelligence.decisions.length,
      steeredComposition: alternatives.steeredComposition,
      compositionHintApplied,
      ...(compositionHintApplied ? { compositionHintWhy: hintSources.why } : {}),
    },
    /** The skill layer's full output: selection, decisions, compiled intent, the anti-generic review, and the composition alternatives (issue #22). */
    visualIntelligence: {
      signals: intelligence.signals,
      selection: intelligence.selection,
      decisions: intelligence.decisions,
      intent: intelligence.intent,
      notes: intelligence.notes,
      review: visualReview,
      alternatives: {
        taskKind: alternatives.taskKind,
        taskCategoryForWeights: alternatives.taskCategoryForWeights,
        candidateCount: alternatives.selection.considered.length,
        distinct: alternatives.selection.audit.distinct,
        selectedFamily: alternatives.selectedFamily,
        userOverride: alternatives.userOverride,
        steeredComposition: alternatives.steeredComposition,
        ranked: alternatives.considered.map((s) => ({ family: s.candidate.family, total: s.total, disqualifiedBy: s.disqualifiedBy })),
        rejected: alternatives.selection.rejected.map((r) => ({ id: r.id, family: r.family, total: r.total, reason: r.reason })),
        tradeoffs: alternatives.selection.tradeoffs,
        auditWarnings: alternatives.selection.audit.warnings,
        provenance: alternatives.provenance,
      },
    },
    /** The declared type/spacing criteria audit, on compiled evidence (issue #22 phase 2). */
    typeCriteria: { criteria: typeCriteria.criteria, findings: typeCriteria.findings },
    /**
     * Issue #25 — the measurement receipt and the fail-closed acceptance
     * marker: text required vs measured, with the same basis semantics
     * design_runtime reports. Additive to every existing field.
     */
    textMeasurements: textMeasured,
    applicabilityBasis,
    measurement: {
      required: textRequired,
      measured: textMeasured,
      verdict: textUnmeasured ? ("BLOCKED" as const) : ("ok" as const),
    },
    ...(textUnmeasured
      ? {
          acceptance: "BLOCKED" as const,
          acceptanceReasons: [
            `text measurement unavailable: ${textMeasured} of ${textRequired} text nodes measured (applicabilityBasis: "estimates") — the geometry stands on estimates, so acceptance is BLOCKED until the plugin measures the text.`,
          ],
        }
      : {}),
    /** Issue #25 — requested vs selected vs applied composition, with evidence. */
    compositionReceipt,
    /**
     * Issue #28 — the composition handoff: the plan's composition model
     * measured against the resolved geometry.
     *
     * `status: "fail"` means the build resolved a different composition from
     * the one that was planned, and the build is refused. `status:
     * "unchecked"` means there was no composition model to check against —
     * which is not a pass.
     */
    ...((compiled as unknown as { compositionHandoff?: unknown }).compositionHandoff !== undefined
      ? { compositionHandoff: (compiled as unknown as { compositionHandoff: unknown }).compositionHandoff }
      : {}),
    ...(reuse.length > 0 ? { reuse } : {}),
    assumptions,
    clarifications,
    blockers,
    /**
     * The canonical offline check set — the one enumerable copy on the wire.
     * Live checks ride `trace.checks`; the report references both instead of
     * repeating them (see report.ts).
     */
    structure: {
      status: structure.status,
      checks: structure.checks,
      findings: structure.findings,
    },
    /**
     * Issue #30 — the decision record read back from disk at entry, with the
     * resume-drift check when the record and the compiled intent describe
     * the same screen. Additive: the record is context for the caller's
     * repair/resume decision, never a gate on this run.
     */
    ...decisionReadback,
    ...(decisionRecordDrift !== null ? { decisionRecordDrift } : {}),
  };

  // Nothing was built on a refused/blocked return below, so the full
  // plan/program/visual-intelligence (art direction, alternatives, skill
  // trace) does not travel — problems/findings/summary carry the refusal.
  // The slim payload keeps what a caller needs to fix and retry: the brief
  // and its assumptions/clarifications/blockers, the builder notes, a
  // one-line-per-region plan summary, check statuses (not their detail),
  // finding id/severity/summary/fix/nodeIds, and the measurement basis.
  const slimCommon = {
    brief,
    assumptions,
    clarifications,
    blockers,
    programNotes: built.notes,
    intelligence: common.intelligence,
    planSummary: {
      id: plan.id,
      composition: plan.composition,
      canvas: plan.canvas,
      regions: plan.regions.map((r) => ({ id: r.id, role: r.role })),
      notPlaced: plan.notPlaced,
    },
    structure: {
      status: structure.status,
      checks: structure.checks.map((c) => ({ id: c.id, status: c.status })),
      findings: structure.findings.map((f) => ({ id: f.id, severity: f.severity, summary: f.summary, fix: f.fix, nodeIds: f.nodeIds })),
    },
    applicabilityBasis,
    measurement: common.measurement,
    ...decisionReadback,
    ...(decisionRecordDrift !== null ? { decisionRecordDrift } : {}),
  };

  /**
   * Issue #30 — the record evidence both final report stages share: the
   * brief and its constraints, the compiled intent, the skills and their
   * reasons, the alternatives and their rejections, the discoveries. The
   * stage-specific pieces (what still stands, repair attempts) are attached
   * at the persist call sites.
   */
  const recordBaseInput = {
    /**
     * Issue #30 (phase-3 close-out): the record stops hardcoding `caseId:
     * null`. A caller running the pipeline against a named case (a benchmark,
     * a regression replay, a workspace evaluation) can pass `caseId` and the
     * record carries it — the same identity shape the issue-22 benchmark
     * runner freezes into its `<caseId>.json` fixtures. Still null without
     * one: an identity nobody gave is not invented.
     */
    caseId: args.caseId ?? null,
    brief: {
      screen: brief.screen,
      product: brief.product,
      purpose: brief.purpose,
      primaryDecision: brief.primaryDecision,
      primaryAction: brief.primaryAction,
      requiredInformation: brief.requiredInformation,
      optionalInformation: brief.optionalInformation,
      viewport: brief.viewport,
      visualDirection: brief.visualDirection,
      antiGoals: brief.antiGoals,
    },
    intent: intelligence.intent ?? null,
    steeredComposition: alternatives.steeredComposition,
    // The provenance the alternatives engine recorded, joined — the same
    // shape the issue-22 benchmark runner freezes into its records.
    directionRationale: alternatives.provenance.length > 0 ? alternatives.provenance.join(" | ") : null,
    decisions: intelligence.decisions,
    discoveries: [
      ...intelligence.notes,
      ...assumptions.map((a) => (typeof a?.statement === "string" ? a.statement : "")).filter((s) => s.length > 0),
    ],
    rejectedAlternatives: alternatives.selection.rejected.map((r) => ({
      family: r.family ?? r.id,
      reason: r.reason,
      ...(typeof r.total === "number" ? { total: r.total } : {}),
    })),
  } satisfies Omit<DecisionRecordInput, "repairs" | "outstandingIssues">;

  if (mode === "plan" || dryRun) {
    // Issue #25: a plan-mode run whose required text was not measured stands
    // on estimates — it is named in `blocked`, not folded into the status.
    const blocked: Array<{ check: string; why: string }> = [{ check: "live-structure", why: "Nothing was applied to Figma." }];
    if (textUnmeasured) {
      blocked.push({
        check: "text-measurement",
        why: `Text measurement unavailable: ${textMeasured} of ${textRequired} text nodes measured (applicabilityBasis: "estimates"). The layout stands on estimates, so this run is INDETERMINATE for acceptance until a live plugin measures the text.`,
      });
    }
    const report = buildReport({
      planned: true,
      applied: false,
      operations: operations.length,
      nodeIds: [],
      transactionId: null,
      structure: { status: structure.status, checks: structure.checks, detail: `${structure.checks.length} structural check(s) ran against the resolved geometry.` },
      live: null,
      visual: { status: "not-run", detail: "No render was produced: nothing was built.", renderRevision: null },
      repairs: [],
      findings: structure.findings,
      blocked,
      // The plan carried the enforced-intelligence provenance and — where the
      // requested composition or the direction named a descriptor — the
      // composition-hint receipt, recorded for the contract counters.
      intelligence: { applied: true, compositionHintApplied },
      trace,
    });

    /* --- stage 8.II: persist the decision record (issue #30) ----------------- */

    /**
     * The plan-mode report is where this run's record context is complete:
     * the brief and its constraints, the compiled intent, the skills and
     * their reasons, the alternatives and their rejections, the discoveries
     * and the structural findings. Best effort (issue #30): a failed write
     * is a note on the payload, never a failure of the run.
     */
    const decisionPersist = await persistPipelineDecisionRecord(recordFileKey, {
      ...recordBaseInput,
      outstandingIssues: [
        ...structure.findings.map((f) => recordIssue(f, "structure")),
        ...typeCriteria.findings.map((f) => recordIssue(f, "type-criteria")),
        ...visualReview.findings.map((f) => recordIssue(f, "anti-generic")),
      ],
    });

    return {
      ...common,
      status: "planned",
      dryRun: true,
      report,
      decisionRecordPersisted: decisionPersist.file,
      decisionRecordPersistNote: decisionPersist.note,
      note: "Nothing was created in Figma. The plan, the program and the structural verification are ready to review.",
      trace,
    };
  }

  if (!session) {
    throw new Error(
      "A live Figma plugin is required to build. Open the Design Agent plugin in Figma, or use mode:'plan' to produce and verify the composition without connecting.",
    );
  }

  /* --- stage 4.55: the empty-shell gate ------------------------------------ */

  /**
   * The pre-build gate for the empty-shell defect, on the verifier's own
   * evidence: after `buildProgram` (which fills every region it can from the
   * brief), any region still built empty in the compiled program — or any
   * placeholder copy still on the screen — refuses the build before dispatch.
   * The findings themselves live in `verifyPlan` (region-empty /
   * placeholder-copy, critical/high); this gate is what stops them riding the
   * apply as advisories, the same pattern as the completeness gate below.
   * Returned as payload, never thrown, like every pipeline refusal.
   */
  const emptyShellFindings = structure.findings.filter(
    (f) => f.id.startsWith("region-empty") || f.id.startsWith("placeholder-copy"),
  );
  if (emptyShellFindings.length > 0) {
    const emptyRegions = [...new Set(emptyShellFindings.filter((f) => f.id.startsWith("region-empty")).flatMap((f) => f.nodeIds))];
    const problems = emptyShellFindings.map((f) => `${f.summary} Fix: ${f.fix}`);
    stage(
      trace,
      "empty-shell-refused",
      `The empty-shell gate refused the build: ${emptyShellFindings.length} blocking finding(s) (${emptyShellFindings.map((f) => f.id).join(", ")}); nothing was created.`,
      emptyRegions,
    );
    return {
      ...slimCommon,
      status: "refused",
      stage: "empty-shell",
      emptyShell: { blocking: true, emptyRegions, findings: emptyShellFindings.map((f) => f.id) },
      problems,
      note: "Nothing was created: the compiled program still contains an empty region or placeholder copy after filling, so building it would dispatch an empty shell. Fill the named regions from the brief (purpose/primary decision headline, primary action button, stated values/states/optional information) or remove them from the plan, then build again.",
      trace,
    };
  }

  /* --- stage 4.6: the genericity intake gate (issue #22 live gap) --------- */

  /**
   * The anti-generic review (stage 2.5) records findings for the caller, and
   * the offline benchmark scores genericity after the fact — but the live
   * apply path consulted neither, so a contradictory brief (the negative
   * control: a generic SaaS dashboard for a specific product) was committed
   * as a screen instead of being refused. Two signatures refuse here, before
   * anything is created:
   *
   * 1. The compiled screen scores past the blocking genericity threshold —
   *    the full card-wall shape the product truths forbid.
   * 2. The brief's inventory is entirely template metric furniture (every
   *    required item is a metric, stat or settings link) AND the genericity
   *    pass found any template signature (e.g. repeated-metric bands). A
   *    metric wall is the one shape the anti-generic contract names
   *    ("must NOT look like this"), and stacking the same metrics as rows
   *    instead of cards does not stop it being that shape.
   */
  const intakeGenericity = evaluateGenericity({
    boxes: compiled.boxes,
    operations: operations as Array<Record<string, unknown>>,
    regions: compiled.ir.regions.map((r) => ({ id: r.id, role: r.role })),
  });
  const METRICISH_ITEM = /\b(metric|metrics|total|count|percentage|percent|growth|rate|average|avg|revenue|sessions|users|kpi|stats?|stat\b|usage|latency|p\d+|trend|sparkline|settings|changelog|feed)\b/i;
  const required = brief.requiredInformation ?? [];
  const allMetricInventory = required.length >= 4 && required.every((item) => METRICISH_ITEM.test(item));
  const genericityRefusal =
    intakeGenericity.blocking || (allMetricInventory && intakeGenericity.findings.length > 0);
  if (genericityRefusal) {
    const reasons = allMetricInventory && !intakeGenericity.blocking
      ? [`every required item is template metric furniture (${required.join(", ")}) and the compiled screen repeats it (${intakeGenericity.findings.map((f) => f.id).join(", ")})`]
      : intakeGenericity.findings.map((f) => `${f.id}: ${f.evidence}`);
    stage(
      trace,
      "genericity-refused",
      `The compiled screen is a generic template; nothing was created. ${reasons.join("; ")}`,
      intakeGenericity.findings.map((f) => f.id),
    );
    return {
      ...slimCommon,
      status: "refused",
      stage: "genericity",
      genericity: { score: intakeGenericity.score, blocking: true, findings: intakeGenericity.findings },
      problems: reasons,
      note: "Nothing was created: the compiled screen is a generic template (the anti-generic gate). Rework the brief — name the product's own decision, inventory and visual direction — rather than asking for a metric wall.",
      trace,
    };
  }

  /* --- stage 4.7: the first-build completeness gate (issue #26) ------------ */

  /**
   * A first build missing required information, its primary action, room on
   * the canvas, or readable type is refused before anything is created —
   * the same pattern as the transaction-edge brief gate. The findings
   * themselves are unchanged (still recorded with evidence); what changes
   * is that critical/high findings in these classes stop the apply instead
   * of accompanying it. Medium/low stay advisory.
   */
  const completenessBlockers = firstBuildBlockers(structure, typeCriteria);
  if (completenessBlockers.length > 0) {
    const problems = completenessBlockers.map((f) => `${f.summary} Fix: ${f.fix}`);
    stage(
      trace,
      "completeness-refused",
      `First-build completeness refused the build: ${completenessBlockers.length} blocking finding(s) (${completenessBlockers.map((f) => f.id).join(", ")}); nothing was created.`,
      completenessBlockers.flatMap((f) => f.nodeIds),
    );
    return {
      ...slimCommon,
      status: "refused",
      stage: "completeness",
      completeness: { blocking: true, findings: completenessBlockers.map((f) => f.id) },
      problems,
      note: "Nothing was created: the plan is missing information the brief requires, the action the task needs, room on the canvas, or readable type. Fix the problems and build again — a first build that ships without them is a screen that works without what the brief says it cannot work without.",
      trace,
    };
  }

  /* --- stage 5: apply ---------------------------------------------------- */

  const existing = await resolveExistingResources(session, operations);
  const gate = guardMutation({
    operations,
    approved: args.approved,
    reason: args.reason,
    dryRun,
    ...(existing !== undefined ? { existing } : {}),
  });
  if (gate) {
    stage(trace, "apply-refused", "The checkpoint gate refused the build; nothing was created.");
    return { ...slimCommon, status: "refused", gate, report: null, trace };
  }

  if (!compiled.applicable) {
    stage(
      trace,
      "apply-refused",
      (compiled as unknown as { compositionHandoff?: { status?: string } }).compositionHandoff?.status === "fail"
        ? "The build resolved a different composition from the plan; nothing was created."
        : "The program does not resolve to a buildable screen; nothing was created.",
    );
    return {
      ...slimCommon,
      status: "blocked",
      problems: compiled.inapplicableReasons,
      applicabilityBasis,
      ...(textUnmeasured ? { applicabilityWarning: "The geometry was resolved from text ESTIMATES (the measure_text round trip answered empty or failed), so these refusal reasons can move once real text heights arrive — fix the named causes and re-run rather than compensating for exact numbers." } : {}),
      note: "Nothing was created: the resolved geometry is not what the program asked for.",
      trace,
    };
  }

  // The compiler puts the root at the origin, so a screen built twice lands
  // on top of the first one. Ask the file where there is room.
  const placement = await placeRootInFreeCanvas(session, operations, {
    width: plan.canvas.width,
    height: plan.canvas.height,
  });
  if (placement !== null) stage(trace, "placement", `Placed the screen at (${placement.x}, ${placement.y}).`);

  const transactionId = args.transactionId ?? `pipe_${Date.now().toString(36)}`;

  // Issue #23: the transaction edge runs the blocking preflight classes with
  // the pipeline's own deterministic evidence — resolved geometry, overflow
  // permissions, text measurements, sizing intents and brief blockers — so a
  // duplicate id, an out-of-bounds child, unusable text bounds, a drifting
  // connector or a contradictory brief is refused before any document write.
  const boxes = Object.fromEntries([...compiled.boxes].map(([id, box]) => [id, box]));
  const preflightContext: PreflightContext = {
    planBoxes: boxes,
    overflow: Object.fromEntries(plan.regions.map((r) => [r.id, r.constraints.overflow])),
    sizing: Object.fromEntries(plan.regions.map((r) => [r.id, { width: r.sizing.width, height: r.sizing.height }])),
    ...((measured.metrics.size > 0 ? { textMeasurements: Object.fromEntries(measured.metrics) } : {}) as Pick<PreflightContext, "textMeasurements">),
    // Issue #26: the pipeline's compiled routes are the connector evidence
    // `checkConnectors` needs — without them the blocking connector class
    // silently no-ops on this path. Same shape `runtimePreflightContext`
    // already threads on the runtime path.
    ...(compiled.connectorRoutes !== undefined && compiled.connectorRoutes.length > 0 ? { connectors: compiled.connectorRoutes } : {}),
    briefBlockers: blockers.map((b) => ({ ...(b.id !== undefined ? { id: b.id } : {}), severity: b.severity, message: b.message, ...(b.fix !== undefined ? { fix: b.fix } : {}) })),
  };
  stage(trace, "preflight-context", `Blocking preflight evidence gathered: ${Object.keys(boxes).length} resolved box(es), ${blockers.length} brief blocker(s), ${measured.metrics.size} text measurement(s).`);

  const transaction = (await dispatchTransaction(registry, session, "create_design", {
    description: args.description ?? `Design pipeline: ${brief.screen}`,
    operations,
    transactionId,
    preflight: preflightContext,
  })) as TransactionResult;

  const createdNodes = transaction.status === "success" ? transaction.createdNodes : [];
  const nodeIds = createdNodes.map((n) => n.figmaNodeId).filter((id): id is string => typeof id === "string");
  trace.nodeIds = nodeIds;
  stage(trace, "apply", `Applied ${operations.length} operation(s); ${nodeIds.length} node(s) created.`, nodeIds);

  /* --- stage 6: verify the live screen ----------------------------------- */

  const rootNodeId = createdNodes.find((n) => n.temporaryId === "root")?.figmaNodeId ?? nodeIds[0] ?? null;
  const live = await verifyLiveScreen(session, plan, {
    createdNodes,
    rootNodeId,
    render: args.render !== false,
    promisedConnectors: compiled.connectorRoutes ?? [],
  });
  trace.checks.push(...live.checks);
  trace.findings.push(...live.findings);
  if (live.render !== null) trace.render = live.render;
  stage(trace, "verify-live", `Live verification: ${live.status} (${live.checks.length} check(s)).`);

  /* --- stage 7: targeted repairs, bounded and self-verifying --------------- */

  const repairs: PipelineTrace["repairs"] = [];
  const budget = args.repairBudget ?? 2;
  const maxRounds = args.maxRounds ?? 1;

  // The findings as they were *before* any repair, so the pass can be checked
  // against them afterwards.
  const liveBeforeRepair = live.findings;
  /**
   * The repair loop.
   *
   * `maxRounds` was advertised in the schema but never implemented (issue #20):
   * only one build → verify → repair → re-check pass ever ran, so unresolved
   * findings ended in `incomplete` with no retry — and the tool promised a
   * loop it did not have. Now the loop is real, and bounded from every side:
   *
   *  - a total repair budget across all rounds (`repairBudget`);
   *  - a round cap (`maxRounds`);
   *  - an anti-repeat guard: after two attempts that leave a finding in place,
   *    the loop refuses to apply the same mutation again and asks for a new
   *    diagnosis, instead of burning budget on a mutation that does not work;
   *  - a stop condition on a verified pass, and an inventoried stop on a
   *    re-check that could not run (no blind retries after a plugin failure).
   */
  const attempted = new Map<string, number>();
  let budgetLeft = budget;
  let repairVerification: ReturnType<typeof verifyRepairs> | null = null;
  let roundFindings = live.findings;
  let repairsSubsumed = false;

  const asVerifiable = (findings: PipelineFinding[]) =>
    findings.map((f) => ({
      key: `${f.rule ?? f.id}::${[...f.nodeIds].sort().join(",")}`,
      rule: f.rule ?? f.id,
      severity: f.severity,
      confidence: String(f.confidence),
      title: f.summary,
      nodeIds: [...f.nodeIds],
      evidence: { detail: f.evidence.detail },
    }));

  for (let round = 1; round <= maxRounds && budgetLeft > 0 && !repairsSubsumed; round++) {
    const appliedBeforeRound = repairs.filter((r) => r.result === "applied").length;
    const roundPlan = planRepairs(roundFindings, { budget: budgetLeft });
    for (const skipped of roundPlan.skipped) {
      if (!repairs.some((r) => r.findingId === skipped.findingId)) {
        repairs.push({ findingId: skipped.findingId, operations: 0, result: "skipped", detail: skipped.why });
      }
    }
    for (const instruction of roundPlan.instructions) {
      if (!instruction.automatable) {
        repairs.push({ findingId: instruction.findingId, operations: instruction.operations.length, result: "skipped", detail: "The repair needs a human decision." });
        continue;
      }
      const tries = attempted.get(instruction.findingId) ?? 0;
      if (tries >= 2) {
        repairs.push({
          findingId: instruction.findingId,
          operations: instruction.operations.length,
          result: "skipped",
          detail: "Two repair attempts already left this finding in place. Applying the same mutation a third time is not a fix; the diagnosis needs to be revised.",
        });
        continue;
      }
      try {
        // Issue #30 (phase-3 close-out): repairs dispatch under the same gate
        // every other repairing path now uses — containment-only, because the
        // repair ops were planned from measured evidence rather than a plan;
        // structural classes still run, and a refusal surfaces as a recorded
        // repair failure through the catch below, never as a crash.
        await dispatchTransaction(registry, session, "modify_design", {
          description: `Design pipeline repair: ${instruction.title}`,
          // A repaired finding that survives is planned again from the new
          // measurement; the deduplication drops operations that set values
          // the node already has, so a re-planned retry cannot re-apply what
          // already happened.
          operations: deduplicateOperations(instruction.operations),
          // Round 1 keeps the historical id; a later round repairing the same
          // finding must NOT reuse it — the ledger short-circuits a known
          // transaction id with its cached success, which would report the
          // retry as applied without touching the file.
          transactionId: tries === 0 ? `${transactionId}_fix_${instruction.findingId}` : `${transactionId}_fix_${instruction.findingId}_${tries + 1}`,
          targets: instruction.targetIds,
          preflight: containmentOnlyPreflightContext(),
          approved: args.approved,
          reason: args.reason,
        });
        repairs.push({ findingId: instruction.findingId, operations: instruction.operations.length, result: "applied", detail: instruction.expectedEffect });
      } catch (err) {
        repairs.push({
          findingId: instruction.findingId,
          operations: instruction.operations.length,
          result: "failed",
          detail: err instanceof Error ? err.message : String(err),
        });
        attempted.set(instruction.findingId, tries + 1);
      }
    }

    budgetLeft -= Math.max(0, repairs.filter((r) => r.result === "applied").length - appliedBeforeRound);
    const appliedThisRound = repairs.filter((r) => r.result === "applied").length > appliedBeforeRound;
    if (!appliedThisRound) {
      stage(trace, "repair", `Round ${round}: no repair was applied; the loop stops here.`);
      break;
    }
    stage(
      trace,
      "repair",
      `Round ${round}: ${repairs.filter((r) => r.result === "applied").length - appliedBeforeRound} repair(s) applied, ${repairs.filter((r) => r.result !== "applied").length} not.`,
    );

    // A repair changes the screen, so the render taken before it no longer
    // certifies it. The screen is measured and rendered again, and the new
    // revision is what the visual bucket is bound to — a render of the screen
    // as it was *before* the fix is not evidence that the fix held.
    let after: Awaited<ReturnType<typeof verifyLiveScreen>> | null = null;
    let recheckError: string | null = null;
    try {
      after = await verifyLiveScreen(session, plan, {
        createdNodes,
        rootNodeId,
        render: args.render !== false,
        promisedConnectors: compiled.connectorRoutes ?? [],
      });
    } catch (err) {
      recheckError = err instanceof Error ? err.message : String(err);
    }

    if (after === null) {
      /**
       * The re-check could not run, so nothing below this line is verified.
       *
       * The applied repairs are in the file; their effects are unknown. The
       * loop stops and reports INDETERMINATE rather than either glossing over
       * the repairs or blindly retrying against a plugin that just failed.
       * Last known good: the pre-repair state is whatever the transaction
       * history can restore, so the report names the ledger path to it.
       */
      const blockedCheck: PipelineCheck = {
        id: "repair-recheck",
        question: "Were the repairs re-checked?",
        status: "indeterminate",
        detail: `The post-repair measurement could not run: ${recheckError}. The repairs are applied but unverified.`,
        nodeIds: [],
      };
      live.checks.push(blockedCheck);
      trace.checks.push(blockedCheck);
      live.blocked.push({ check: "repair-recheck", why: recheckError ?? "the re-check failed" });
      const appliedNow = repairs.filter((r) => r.result === "applied");
      repairVerification = verifyRepairs({
        before: asVerifiable(liveBeforeRepair),
        after: [],
        applied: appliedNow.map((r) => {
          const finding = liveBeforeRepair.find((f) => f.id === r.findingId);
          return {
            key: `${finding?.rule ?? finding?.id ?? r.findingId}::${[...(finding?.nodeIds ?? [])].sort().join(",")}`,
            rule: finding?.rule ?? r.findingId,
            targets: [...(finding?.nodeIds ?? [])],
          };
        }),
        recheck: "failed",
        recheckReason: recheckError ?? "unknown error",
        notAutoFixable: repairs.filter((r) => r.result === "skipped").length,
        blocked: repairs.filter((r) => r.result === "failed").length,
      });
      stage(trace, "verify-repaired", `The repair re-check could not run: ${repairVerification.verdict}.`);
      break;
    }

    live.checks = [
      ...live.checks.filter((c) =>
        !["render-freshness", "connector-endpoint-visible", "nodes-created", "live-structure", "live-regions-nonempty", "live-no-placeholder-copy", "planned-content-present", "review-rules", "live-scan-complete", "geometry-agreement"].includes(c.id),
      ),
      ...after.checks,
    ];
    live.findings = [...live.findings, ...after.findings];
    live.status = after.status;
    live.detail = `${after.checks.length} live check(s) ran against the repaired screen (round ${round}).`;
    live.visual = after.visual;
    live.blocked = [...live.blocked, ...after.blocked];
    if (after.render !== null) trace.render = after.render;

    /**
     * The repair pass verifies itself.
     *
     * A committed repair is not a fixed defect: the operation may have hit
     * the wrong node, the measurement may not have changed, and a repair can
     * introduce a new finding. So the pass is compared against the re-measure
     * and given a verdict of its own.
     */
    const beforeFindings = asVerifiable(liveBeforeRepair);
    const afterFindings = asVerifiable(after.findings);
    const applied = repairs
      .filter((r) => r.result === "applied")
      .map((r) => {
        const finding = liveBeforeRepair.find((f) => f.id === r.findingId);
        return {
          key: `${finding?.rule ?? finding?.id ?? r.findingId}::${[...(finding?.nodeIds ?? [])].sort().join(",")}`,
          rule: finding?.rule ?? r.findingId,
          targets: [...(finding?.nodeIds ?? [])],
        };
      });
    repairVerification = verifyRepairs({
      before: beforeFindings,
      after: afterFindings,
      applied,
      recheck: "ran",
      notAutoFixable: repairs.filter((r) => r.result === "skipped").length,
      blocked: repairs.filter((r) => r.result === "failed").length,
    });
    stage(trace, "verify-repaired", `Round ${round}: the repair pass verified itself with ${repairVerification.verdict}.`);

    // Bookkeeping for the anti-repeat guard: a finding whose repair was
    // applied but is still reported has had one attempt that did not work.
    // The pairing is by rule+nodes key, so the finding id is recovered from
    // the applied repairs before the attempt is counted.
    for (const u of repairVerification.unresolved) {
      const appliedEntry = repairs
        .filter((r) => r.result === "applied")
        .find((r) => {
          const f = liveBeforeRepair.find((bf) => bf.id === r.findingId);
          return !f ? false : `${f.rule ?? f.id}::${[...f.nodeIds].sort().join(",")}` === u.key;
        });
      const id = appliedEntry?.findingId ?? u.key;
      attempted.set(id, (attempted.get(id) ?? 0) + 1);
    }

    if (repairVerification.verdict === "PASS") {
      // Verified: the retries have done their job, and another round would
      // measure the same clean screen for nothing.
      repairsSubsumed = true;
      break;
    }
    // A FAIL verdict with budget and rounds left goes around again, planning
    // from the post-repair measurements; the loop's own bounds (rounds,
    // budget, anti-repeat cap) stop it honestly when those run out.
    roundFindings = after.findings;
  }
  trace.repairs.push(...repairs);

  /**
   * Issue #26 (GitHub) — the composition-escalation gate.
   *
   * Two focused repair passes that leave a composition-level finding
   * unresolved are the boundary between repairing and re-composing: the
   * defect is the SHAPE of the screen, and no spacing or typography patch
   * addresses a shape. When the bounded loop ends with composition-scope
   * findings outstanding (the same scope `diagnose()` calls structural:
   * genericity, template, distinctiveness, composition, card-wall), the
   * result demands a return to composition exploration instead of more
   * cosmetic patching.
   */
  const outstandingAfterLoop = live.findings.filter(
    (f) => !repairs.some((r) => r.findingId === f.id && r.result === "applied"),
  );
  const STRUCTURAL_SCOPE = /genericity|template|distinctiv|composition|card-wall|authentic|even-card|no-focal|uniform-sectioning/i;
  const compositionOutstanding = outstandingAfterLoop.filter((f) => STRUCTURAL_SCOPE.test(f.rule ?? f.id));
  const compositionReviewRequired =
    compositionOutstanding.length > 0
      ? {
          required: true,
          findings: compositionOutstanding.map((f) => ({ id: f.id, rule: f.rule ?? f.id, summary: f.summary })),
          instruction:
            "The remaining finding(s) are composition-level: the shape is the defect, so further cosmetic repairs will not resolve them. " +
            "Return to composition exploration — re-run plan_screen (or design_pipeline) for this screen and compare structural variants before rebuilding.",
        }
      : null;
  if (compositionReviewRequired !== null) {
    stage(trace, "report", `Composition escalation: ${compositionOutstanding.length} composition-level finding(s) outstanding after the repair loop.`);
  }

  /* --- the guard, after the final repair ---------------------------------- */

  // The guard's verdict is about the screen as it *is*, not as it was planned.
  // So it runs last: a repair can move a screen off a product truth, and a
  // guard verdict recorded before the repair is a verdict about a screen that
  // no longer exists.
  let finalGuard: { verdict: string; rulesChecked: number; failures: number; warnings: number; manual: number } | null = null;
  const finalMetrics = live.metrics ?? null;
  if (finalMetrics !== null) {
    try {
      const snapshot = snapshotFromMetrics(finalMetrics, rootNodeId ?? undefined);
      // Checklist #14: the applied set is the merge — the active profile's
      // truths plus the rules recorded for THIS project via project_memory —
      // so a rule the user recorded is enforced during generation, not only at
      // final review. The brief's profile channel resolves it (issue #27).
      const guarded = runGuard(effectiveRules(memory, resolvedPipelineProduct), snapshot);
      // The capability-truth stage runs beside the design rules: what the
      // screen claims would be checked even when how it behaves checks
      // clean. No capability-claim registry is configured in this build,
      // so the stage reports NOT EVALUATED with the reason rather than
      // applying another product's claims.
      const capability: {
        verdict: "PASS" | "WARNING" | "FAIL" | "INDETERMINATE" | "NOT EVALUATED";
        findings: Array<{ id: string }>;
        source: "none";
        reason: string;
      } = {
        verdict: "NOT EVALUATED",
        findings: [] as Array<{ id: string }>,
        source: "none" as const,
        reason:
          "No capability-claim registry is configured for this project, so claim integrity was not evaluated here. Record the project's own capability claims to enable this check.",
      };
      finalGuard = {
        verdict: capability.verdict === "FAIL" && guarded.verdict !== "FAIL" ? "FAIL" : capability.verdict !== "PASS" && guarded.verdict === "PASS" ? "WARNING" : guarded.verdict,
        rulesChecked: guarded.stats?.rulesChecked ?? 0,
        failures: guarded.stats?.failures ?? 0,
        warnings: guarded.stats?.warnings ?? 0,
        manual: guarded.stats?.manual ?? 0,
        ...(capability.verdict !== "PASS" ? { capabilityTruth: { verdict: capability.verdict, reason: capability.reason, findings: capability.findings.map((f) => f.id) } } : {}),
      };
    } catch (err) {
      stage(trace, "guard", `The final guard could not run: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (finalGuard !== null) {
    const guardCheck = {
      id: "product-guard-final",
      question: "Does the repaired screen pass the product's own rules?",
      status: (finalGuard.verdict === "PASS" ? "pass" : finalGuard.verdict === "FAIL" ? "fail" : finalGuard.verdict === "INDETERMINATE" ? "indeterminate" : "review") as PipelineCheck["status"],
      detail: `${finalGuard.verdict}: ${finalGuard.rulesChecked} rule(s) checked, ${finalGuard.failures} failure(s), ${finalGuard.manual} needing judgement.`,
      nodeIds: [],
    };
    live.checks.push(guardCheck);
    trace.checks.push(guardCheck);
    stage(trace, "guard", `The final guard: ${finalGuard.verdict} over ${finalGuard.rulesChecked} rule(s).`);
  }

  /* --- stage 8: the report ----------------------------------------------- */

  const remaining = live.findings.filter(
    (f) => !repairs.some((r) => r.findingId === f.id && r.result === "applied"),
  );
  const report = buildReport({
    planned: true,
    applied: transaction.status === "success",
    operations: operations.length,
    nodeIds,
    transactionId,
    structure: { status: structure.status, checks: structure.checks, detail: `${structure.checks.length} structural check(s) ran against the resolved geometry.` },
    live: { status: live.status, checks: live.checks, detail: live.detail },
    visual: live.visual,
    repairs,
    ...(repairVerification !== null
      ? {
          repairVerification: {
            verdict: repairVerification.verdict,
            reason: repairVerification.reason,
            fixed: repairVerification.fixed,
            unresolved: repairVerification.unresolved,
            regressions: repairVerification.regressions,
          },
        }
      : {}),
    findings: remaining,
    blocked: live.blocked,
    // The build ran the enforced-intelligence path; the composition-hint
    // receipt (requested composition / direction descriptors, shared resolver)
    // is recorded for the contract counters exactly as plan_screen states it.
    intelligence: { applied: true, compositionHintApplied },
    trace,
  });

  /* --- stage 8.II: persist the decision record (issue #30) ------------------- */

  /**
   * The build's report stage is where the record context is complete: the
   * brief and its constraints, the intent the direction committed to, the
   * skills and their reasons, the alternatives and their rejections, the
   * discoveries, what still stands after the bounded repair loop, and every
   * repair attempt. Best effort (issue #30): a failed write is a note on the
   * payload; it must never fail the build that produced the screen.
   */
  const decisionPersist = await persistPipelineDecisionRecord(recordFileKey, {
    ...recordBaseInput,
    outstandingIssues: remaining.map((f) => recordIssue(f, "live")),
    // Every repair pass, resolved or not — attempts are never erased from
    // the record, so a resume knows what was already tried.
    repairs: trace.repairs.map((r) => ({
      findingIds: [r.findingId],
      result: r.result,
      mutations: r.result === "applied" ? [{ kind: "pipeline-repair", description: r.detail }] : [],
      notes: r.result === "applied" ? [] : [r.detail],
    })),
  });

  return {
    ...common,
    status: report.status,
    applied: transaction.status === "success",
    transactionId,
    nodeIds,
    report,
    decisionRecordPersisted: decisionPersist.file,
    decisionRecordPersistNote: decisionPersist.note,
    // Issue #26 (GitHub): set when the bounded repair loop left composition-
    // scope findings outstanding — the caller must re-plan the screen, not
    // keep patching it.
    ...(compositionReviewRequired !== null ? { compositionReviewRequired } : {}),
    note:
      "Generated and applied is not the same as verified: read report.structurallyVerified, report.visuallyReviewed and report.remainingFindings before calling this screen done.",
    trace,
  };
}

/**
 * Reads the built screen back and checks it.
 *
 * Three sources, in increasing cost: the metrics of the built frame, the
 * review rules over those metrics, and a render. Each one can fail on its
 * own, and each failure is reported as its own state.
 */
async function verifyLiveScreen(
  session: Session,
  plan: ReturnType<typeof buildCompositionPlan>,
  evidence: { createdNodes: Array<{ temporaryId?: string; figmaNodeId?: string }>; rootNodeId: string | null; render: boolean; promisedConnectors?: Array<{ id: string; from: string; to: string }> },
): Promise<{
  checks: PipelineCheck[];
  findings: PipelineFinding[];
  status: "pass" | "fail" | "review" | "indeterminate";
  detail: string;
  visual: { status: "pass" | "fail" | "review" | "indeterminate" | "not-run"; detail: string; renderRevision: string | null };
  blocked: Array<{ check: string; why: string }>;
  render: { revisionId: string | null; nodeId: string | null; detail: "low" | "high" | null; at: number } | null;
  renderError: string | null;
  metrics: MetricsReport | null;
}> {
  const checks: PipelineCheck[] = [];
  const findings: PipelineFinding[] = [];
  const blocked: Array<{ check: string; why: string }> = [];

  let metrics: MetricsReport | null = null;
  if (evidence.rootNodeId !== null) {
    try {
      metrics = (await session.request("collect_metrics", { target: evidence.rootNodeId })) as MetricsReport;
    } catch {
      metrics = null;
    }
  }

  let ruleFindings: LiveEvidence["ruleFindings"];
  if (metrics !== null) {
    try {
      ruleFindings = runRules(metrics, "review").map((f) => ({
        rule: f.rule,
        confidence: f.confidence,
        severity: f.severity,
        message: f.title,
        nodeIds: f.nodeIds,
        ...(f.guidance !== undefined ? { fix: f.guidance } : {}),
        ...(f.suggestedOperations !== undefined && f.suggestedOperations.length > 0 ? { suggestedOperations: f.suggestedOperations } : {}),
      }));
    } catch {
      ruleFindings = undefined;
    }
  }

  let render: { revisionId: string | null; nodeId: string | null; detail: "low" | "high" | null; at: number } | null = null;
  let renderError: string | null = null;
  let screenshotAnalysis: ScreenshotAnalysis | null = null;
  // The render is bound to the revision of the screen it was taken of. The
  // plugin's render result carries no revision of its own, so the pipeline
  // fingerprints the measured state and binds the render to that. A render
  // that is not of the current revision cannot certify the current revision.
  const currentRevision =
    metrics !== null
      ? contentRevision(
          {
            target: evidence.rootNodeId,
            nodes: metrics.nodes.map((n) => [n.id, n.x, n.y, n.w, n.h, n.fill, n.name]),
          },
          "rev",
        )
      : null;
  if (evidence.render && evidence.rootNodeId !== null) {
    try {
      const result = (await session.request("render_node", { nodeId: evidence.rootNodeId, maxWidth: 768, detail: "low" })) as {
        data?: string;
        nodeId?: string;
      };
      if (typeof result?.data === "string" && result.data.length > 0) {
        render = {
          revisionId: currentRevision,
          nodeId: typeof result.nodeId === "string" ? result.nodeId : evidence.rootNodeId,
          detail: "low",
          at: Date.now(),
        };
        // Issue #26 (GitHub): the render is sanity-checked before it can count
        // as visual evidence. An image that decodes to a blank canvas or a
        // plain fill means the screen was never really seen — that inspection
        // failed, and the visual verdict treats it as a finding, not a pass.
        try {
          screenshotAnalysis = analyzeScreenshot(new Uint8Array(Buffer.from(result.data, "base64")));
        } catch {
          screenshotAnalysis = null; // decode failure is reported as a warning, never a crash
        }
      } else {
        renderError = "render returned no image data";
      }
    } catch (err) {
      render = null;
      renderError = err instanceof Error ? err.message : String(err);
    }
  }

  const live = verifyLive(plan, {
    createdNodes: evidence.createdNodes,
    rootNodeId: evidence.rootNodeId,
    metrics,
    render,
    currentRevision,
    ruleFindings,
    promisedConnectors: evidence.promisedConnectors ?? [],
  });

  /**
   * Does the created screen have the size the plan promised?
   *
   * The dry run and the screen Figma builds are two different claims about the
   * same thing, and the difference between them is invisible until somebody
   * looks. So they are compared: the root frame's size in the file against the
   * canvas the plan asked for.
   */
  if (metrics !== null && metrics.nodes.length > 0) {
    const root = metrics.nodes[0]!;
    const expected = plan.canvas;
    const dw = Math.abs(Math.round(root.w) - expected.width);
    const dh = Math.abs(Math.round(root.h) - expected.height);
    const agrees = dw <= 1 && dh <= 1;
    live.checks.push({
      id: "geometry-agreement",
      question: "Is the created screen the size the plan promised?",
      status: agrees ? "pass" : "fail",
      detail: agrees
        ? `The frame in the file is ${Math.round(root.w)}x${Math.round(root.h)}, as planned.`
        : `The frame in the file is ${Math.round(root.w)}x${Math.round(root.h)}; the plan asked for ${expected.width}x${expected.height}.`,
      nodeIds: [root.id],
    });
    if (!agrees) {
      live.findings.push({
        id: "geometry-disagreement",
        stage: "live",
        severity: "high",
        confidence: 0.9,
        nodeIds: [root.id],
        summary: `The created screen is ${Math.round(root.w)}x${Math.round(root.h)}, not the ${expected.width}x${expected.height} the plan promised.`,
        why: "A dry run and the screen that was built are two claims about the same screen. When they disagree, one of them is describing something that was never built.",
        evidence: { kind: "geometry", detail: `file ${Math.round(root.w)}x${Math.round(root.h)} vs plan ${expected.width}x${expected.height}` },
        fix: "Measure the text with the plugin before compiling, so the layout is resolved from real numbers.",
        automatable: false,
      });
    }
  }
  checks.push(...live.checks);
  findings.push(...live.findings);

  // Issue #26 (GitHub): a render that decodes to a blank canvas or a plain
  // fill is not a screen that was reviewed — the inspection failed, and the
  // visual verdict carries the finding instead of a pass.
  if (screenshotAnalysis !== null && (screenshotAnalysis.renderStatus === "suspect-blank" || screenshotAnalysis.renderStatus === "suspect-uniform")) {
    const blank = screenshotAnalysis.renderStatus === "suspect-blank";
    const sanityFinding = {
      id: `render-sanity.${screenshotAnalysis.renderStatus}`,
      stage: "visual" as const,
      severity: (blank ? "high" : "medium") as "high" | "medium",
      confidence: 0.8,
      nodeIds: evidence.rootNodeId !== null ? [evidence.rootNodeId] : [],
      summary: blank
        ? "The render decodes to a blank canvas: the built frame is empty, or the render captured nothing of it."
        : "The render decodes to a single flat colour: the screen reads as a plain fill, not a composed screen.",
      why: "A render the automated checks cannot see content in has not been looked at. Treating it as visual evidence would approve a screen nobody observed.",
      evidence: { kind: "screenshot" as const, detail: screenshotAnalysis.warnings.map((w) => w.message).join("; ") },
      fix: "Re-render the frame; if the frame is genuinely empty, the build emitted nothing and the build — not the QA — is the defect.",
      automatable: false,
    };
    live.findings.push(sanityFinding);
    findings.push(sanityFinding);
  }

  if (metrics === null) {
    blocked.push({ check: "live-structure", why: "The built frame could not be measured." });
  }
  if (render === null) {
    blocked.push({
      check: "visual-review",
      why: renderError !== null ? `The built frame could not be rendered (${renderError}).` : "The built frame could not be rendered.",
    });
  }

  /**
   * The visual verdict is a verdict, not a permanent "review".
   *
   * "pass" was unreachable here: any fresh render reported "review" forever,
   * so buildReport's `verified` status could never be reached even for a clean
   * run (issue #20). Now: a fresh render with no visual findings of note is a
   * pass; anything the automated visual checks cannot judge is still "review"
   * — because a low-detail render has not been *looked at* by a human, and the
   * report says exactly that in its detail line.
   */
  const visualNotable = live.findings.filter((f) => f.stage === "visual" && (f.severity === "critical" || f.severity === "high" || f.severity === "medium"));
  const visualStatus: "pass" | "fail" | "review" | "indeterminate" | "not-run" =
    render === null ? "indeterminate" : visualNotable.length > 0 ? "fail" : "pass";

  return {
    checks,
    findings,
    status: live.status,
    detail: `${live.checks.length} live check(s) ran against the built screen.`,
    visual: {
      status: visualStatus,
      detail:
        render === null
          ? "The screen was not rendered, so it was never looked at."
          : visualStatus === "fail"
            ? `A low-detail render of the built frame was produced, and ${visualNotable.length} visual finding(s) of note were raised against it.`
            : screenshotAnalysis !== null && screenshotAnalysis.warnings.length > 0
              ? `A low-detail render was produced (sanity ${screenshotAnalysis.renderStatus}); ${screenshotAnalysis.warnings.map((w) => w.message).join("; ")}`
              : "A low-detail render of the built frame was produced (sanity passed) and returned with the pipeline result for review; the automated visual checks raised nothing above the bar.",
      renderRevision: render?.revisionId ?? null,
    },
    blocked,
    render,
    renderError,
    metrics,
  };
}
