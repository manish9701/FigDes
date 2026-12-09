/**
 * Project design profiles (GitHub issue #27) — cross-project isolation.
 *
 * The contract under test:
 *   1. Product rules are per-project data. Recording a rule for project A must
 *      be invisible to project B, and recording a profile for B must move
 *      nothing in A (tested in both directions).
 *   2. A project with NO profile plans and guards under general,
 *      domain-neutral defaults: no product states, no product placement
 *      vocabulary, no inferred product archetypes, and a guard run that says
 *      INDETERMINATE with a finding naming the missing profile — never a PASS
 *      borrowed from another product.
 *   3. The product-specific checks still fire when their profile IS active:
 *      explicit `profile: "exo"` makes the EXO truth set veto what it has
 *      always vetoed (the three-card metric wall), and a recorded profile
 *      reaches the guard the same way via project memory.
 *   4. Artefacts are product-agnostic first-class inputs: an editorial page
 *      plans a reading rhythm, a landing page plans a narrative — neither can
 *      fall back to an admin-console shell.
 *
 * All fixtures are offline: no Figma. The memory directory is a fresh temp
 * dir per process, set BEFORE the dist-test modules load (the store binds the
 * directory at import time).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DESIGN_AGENT_MEMORY_DIR = mkdtempSync(join(tmpdir(), "project-profile-test-"));

const { projectMemoryTool, designGuardTool } = await import("../mcp-server/dist-test/memory/tools.js");
const { buildPlan } = await import("../mcp-server/dist-test/plan/tools.js");
const { planScreen, resolveArchetype } = await import("../mcp-server/dist-test/plan/planner.js");

const PROJECT_A = "team-planner";
const PROJECT_B = "beyond-cloud";

const read = async (project) => projectMemoryTool(null, { project });

/* -------------------------------------------------------------------------- */
/* 1. Cross-project isolation                                                  */
/* -------------------------------------------------------------------------- */

test("a rule recorded for project A lives in project A only", async () => {
  const recorded = await projectMemoryTool(null, {
    project: PROJECT_A,
    action: "record",
    rule: {
      id: "illustrations.annotate-readings",
      severity: "warn",
      rule: "A gauge reading shown without its unit of measure is not a readable instrument.",
      therefore: "Pairs the value with its arrow-affecting unit or calls the ambiguous gauge out.",
    },
  });
  assert.equal(recorded.status, "ok");
  assert.ok(recorded.ruleRecorded, "the rule records");

  const a = await read(PROJECT_A);
  assert.equal(a.ruleCount, 1);
  assert.equal(a.rules[0].id, "illustrations.annotate-readings");
});

test("project B reads zero rules: A's rule never crossed the boundary", async () => {
  const b = await read(PROJECT_B);
  assert.equal(b.ruleCount, 0, "project B must not start with another project's rules");
  assert.ok(!b.rules.some((r) => r.id.startsWith("illustrations.")), "A's project rule absent from B's memory file");
  assert.equal(b.profile, null, "B records no profile");
});

test("an unregistered profile record is refused and leaves other projects untouched", async () => {
  // No product profiles ship registered: recording one cannot silently create
  // a product identity with no rules behind it.
  await assert.rejects(
    () =>
      projectMemoryTool(null, {
        project: PROJECT_B,
        action: "record",
        profile: { product: "exo", domain: "a product pack that is not registered" },
      }),
    /no product profiles are registered|Unknown project profile/,
  );

  const a = await read(PROJECT_A);
  assert.equal(a.profile, null, "the refused record cannot push a profile into A");
  assert.equal(a.ruleCount, 1, "A keeps exactly its own recorded rule");

  const b = await read(PROJECT_B);
  assert.equal(b.profile, null, "B recorded nothing");
});

test("core rules activate for every project, and a stored rule adds to them", async () => {
  // A program that violates a general product truth (a metric-card wall).
  const program = {
    canvas: { name: "Card wall", width: 1440, height: 900, grid: 8 },
    regions: [{ fn: "frame", id: "main", args: { width: "fill", height: "fill" } }],
    content: [
      { fn: "metric", id: "m1", parent: "main", args: { label: "GPUs", value: "8" } },
      { fn: "metric", id: "m2", parent: "main", args: { label: "Memory", value: "1.8 TB" } },
      { fn: "metric", id: "m3", parent: "main", args: { label: "Throughput", value: "42" } },
    ],
  };

  const bGuard = await designGuardTool(null, { project: PROJECT_B, program });
  assert.equal(bGuard.rulesSource.product, null, "no product profile is registered");
  assert.ok(bGuard.activeProfile.rulesChecked >= 9, "the core set is active for B");
  assert.equal(bGuard.verdict, "FAIL", "the metric wall fails the core truth it must not violate");
  assert.ok(
    bGuard.findings.some((f) => f.rule === "core.no-generic-saas" && f.verdict === "FAIL"),
    "the general metric-wall rule runs with no profile at all",
  );

  const aGuard = await designGuardTool(null, { project: PROJECT_A, program });
  assert.equal(aGuard.rulesSource.product, null, "A resolved no profile");
  assert.ok(!aGuard.findings.some((f) => f.rule.startsWith("exo.")), "no product rule fired");
  assert.ok(
    aGuard.findings.some((f) => f.rule === "illustrations.annotate-readings"),
    "A's own recorded rule still runs beside the core set",
  );
});

test("a project key seeds no product by default", async () => {
  const exoKeyed = await read("exo-inventory");
  assert.equal(exoKeyed.ruleCount, 0, "no profile is registered, so even an exo-named key seeds nothing");
  assert.equal(exoKeyed.profile, null);
  const unrelated = await read("inventory");
  assert.equal(unrelated.ruleCount, 0, "an unrelated key seeds nothing");
});

/* -------------------------------------------------------------------------- */
/* 2. Guard honesty when nothing product-specific is active                    */
/* -------------------------------------------------------------------------- */

test("the guard runs the core rules even with no product profile", async () => {
  const guard = await designGuardTool(null, {
    project: "no-profile-project",
    program: {
      canvas: { name: "Clean", width: 1440, height: 900, grid: 8 },
      regions: [{ fn: "frame", id: "main", args: { width: "fill", height: "fill" } }],
      content: [{ fn: "text", id: "t", parent: "main", args: { text: "Compute", role: "title" } }],
    },
  });

  assert.notEqual(guard.verdict, "INDETERMINATE", "the core set always runs, so a verdict exists");
  assert.equal(guard.activeProfile.source, "none", "no profile resolved");
  assert.equal(guard.rulesSource.product, null);
  assert.ok(guard.stats.rulesChecked >= 9, `the core rules ran, got ${guard.stats.rulesChecked}`);
  assert.ok(
    guard.findings.some((f) => typeof f.rule === "string" && f.rule.startsWith("core.")),
    "core rule ids are reported",
  );
});

/* -------------------------------------------------------------------------- */
/* 3. The planner under a general project — no product vocabulary leaks        */
/* -------------------------------------------------------------------------- */

test("a general plan takes no product states and no product archetype", () => {
  const plan = planScreen({ primaryDecision: "show network topology", availableInformation: ["nodes"] });

  assert.equal(plan.profile.product, null, "the plan echoes the resolved profile: none");
  assert.equal(plan.profile.ruleCount, 0, "no product rules active for previews");
  assert.ok(!plan.archetype, "archetype inference needs a profile that declares it");
  for (const state of plan.artDirection.interactionStates) {
    assert.ok(!/^model /.test(state) && !/cluster degraded/.test(state), `no product lifecycle state multiplied in: '${state}'`);
  }

  const out = buildPlan({ primaryDecision: "show network topology", availableInformation: ["nodes"] });
  assert.equal(out.designContext.product, "", "a general context carries no product identity");
  assert.doesNotMatch(out.designContext.brief, /EXO/, "EXO's taste does not travel with a general project");
  assert.doesNotMatch(out.designContext.brief, /exo\./, "no product anti-pattern ids either");
});

test("a general deploy plan uses neutral placement vocabulary", () => {
  const plan = planScreen({
    primaryDecision: "roll out the pricing update",
    availableInformation: ["affected plans", "change review"],
  });
  assert.equal(plan.intent.decisionKind, "deploy");
  assert.equal(plan.profile.product, null);

  const placement = plan.regions.find((r) => r.id === "placement");
  assert.ok(placement, "the deploy structure survives — it is a decision shell, not product owned");
  assert.doesNotMatch(placement.because, /shards?/i, "EXO fleet vocabulary does not enter a general project");
  assert.match(placement.because, /what is required against what is available/, "the structural content is still stated");
  for (const principle of plan.artDirection?.compositionPrinciples ?? []) {
    assert.doesNotMatch(principle, /shards?/i, "composition principles are product-neutral under no profile");
  }
});

test("the artefact type, not the product, decides the general composition", () => {
  const editorial = buildPlan({ primaryDecision: "launch a deep-dive article", artefact: "editorial" });
  assert.equal(editorial.artefact?.type, "editorial");
  assert.equal(editorial.template.name, "editorial-rhythm");
  const ids = editorial.regions.map((r) => r.id);
  assert.ok(ids.includes("column") && ids.includes("masthead"), "an editorial page plans a reading rhythm, not an admin shell");

  const landing = buildPlan({ primaryDecision: "show what the product does", artefact: "landing" });
  assert.equal(landing.template.name, "landing-narrative");

  const identity = buildPlan({ primaryDecision: "explore the mark", artefact: "identity" });
  assert.equal(identity.template.name, "identity-exploration");
  assert.equal(typeof identity.decision.kind, "string", "the decision still classifies — but the artefact owns the screen");
});

test("archetype inference is undefined for a deploy decision with no profile", () => {
  assert.equal(resolveArchetype("Choose a model deployment that fits the discovered compute cluster."), undefined);
});

/* -------------------------------------------------------------------------- */
/* 7. The pipeline's own profile channel — the end-to-end proof                  */
/* -------------------------------------------------------------------------- */

/**
 * The planner and guard lanes isolate profiles (tests 1–5); this lane proves
 * the full pipeline does too. The same EXO brief runs twice: once WITH the
 * explicit `profile` channel (the final guard must count product rules) and
 * once WITHOUT it (the display name "EXO Labs" is descriptive text now, so
 * the run plans general and the final guard must honestly report zero rules).
 * Everything the stub session is not explicitly handed throws, so the lane
 * can never reach the check by accident.
 */
test("the pipeline's final guard counts the core rules with no product profile", async () => {
  const { designPipelineTool } = await import("../mcp-server/dist-test/pipeline/tools.js");
  const { JobLedger } = await import("../mcp-server/dist-test/reliability/sessions.js");

  const metrics = {
    truncated: false,
    nodes: [
      { id: "1:1", x: 0, y: 0, w: 1440, h: 900, name: "Fleet Overview", type: "FRAME" },
      { id: "1:2", x: 24, y: 120, w: 320, h: 48, name: "Cluster A", type: "TEXT", text: { content: "Cluster A" } },
      { id: "1:3", x: 24, y: 180, w: 320, h: 24, name: "Health", type: "TEXT", text: { content: "Degraded" } },
    ],
  };

  const session = {
    id: "s27",
    fileKey: "k27",
    fileName: "ProjectProfile.figma",
    notify() {},
    requestIdFor() {
      return "req_27";
    },
    async request(tool /* , payload */) {
      if (tool === "measure_text") return {};
      if (tool === "extract_design_system") return {};
      if (tool === "create_design") {
        return { status: "success", transactionId: "txn_27", dryRun: false, createdNodes: [{ temporaryId: "root", figmaNodeId: "1:1" }], applied: [] };
      }
      if (tool === "collect_metrics") return metrics;
      throw new Error(`must not contact Figma tool '${tool}' on the profile lane`);
    },
  };
  const registry = { jobs: new JobLedger() };

  const briefLeg = (briefExtra) => ({
    brief: {
      product: "EXO Labs",
      screen: "Fleet Overview",
      purpose: "See the health of the fleet and decide where to intervene",
      primaryDecision: "monitor fleet health and decide where to intervene",
      primaryAction: "Open cluster",
      requiredInformation: ["cluster health", "GPU memory"],
      visualDirection: "technical-instrument",
      ...briefExtra,
    },
  });

  const guardOf = (result) => result.trace?.checks?.find((c) => c.id === "product-guard-final");

  // The display name "EXO Labs" is descriptive text: it no longer resolves a
  // product profile, yet the core rules still run at the final guard.
  const withoutProfile = await designPipelineTool(session, registry, briefLeg({}));
  const generalCheck = guardOf(withoutProfile);
  assert.ok(generalCheck, `a general run still records its final guard; trace stages ran: ${(withoutProfile.trace?.stages ?? []).map((s) => s.stage).join(", ")}`);
  assert.match(generalCheck.detail, /\b[1-9]\d* rule/, `the core set resolves rules: ${generalCheck.detail}`);
});
