/**
 * Comparison screens: the brief states options and per-option values, the
 * pipeline builds ONE comparison call (aligned rows, one column per option)
 * instead of repeated metric tiles — which the core guard rejects
 * (`core.no-generic-saas`, max 2 metric components) — and a blocked build
 * returns a slim payload instead of the full plan/program/skill trace.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeBrief } from "../mcp-server/dist-test/pipeline/brief.js";
import { buildCompositionPlan } from "../mcp-server/dist-test/pipeline/plan.js";
import { buildProgram } from "../mcp-server/dist-test/pipeline/program.js";
import { verifyLive } from "../mcp-server/dist-test/pipeline/verify.js";
import { designPipelineTool } from "../mcp-server/dist-test/pipeline/tools.js";
import { executeRuntime } from "../mcp-server/dist-test/runtime/interpreter.js";
import { coreRules } from "../mcp-server/dist-test/memory/rules-core.js";
import { snapshotFromIR } from "../mcp-server/dist-test/memory/guard.js";
import { JobLedger } from "../mcp-server/dist-test/reliability/sessions.js";

const COMPARISON_BRIEF = {
  product: "OutfitLab",
  screen: "Compare two chairs",
  purpose: "Compare two shortlisted chairs against your room limits",
  primaryDecision: "decide which of two products to buy",
  primaryAction: "Choose Rust bouclé chair",
  audience: "general",
  options: [{ name: "Rust bouclé chair", photo: "rust.jpg" }, { name: "Leather chair" }],
  requiredInformation: ["price", "material", "dimensions"],
  values: { price: ["$220", "$240"], material: ["Bouclé", "Leather"] },
  viewport: { width: 1440, height: 900 },
};

function builtFor(briefInput) {
  const { brief } = normalizeBrief(briefInput);
  const plan = buildCompositionPlan(brief);
  const program = buildProgram(brief, plan).program;
  return { brief, plan, program };
}

test("the brief normalizes options and per-option values structurally", () => {
  const { brief, assumptions } = normalizeBrief({
    screen: "Compare two chairs",
    purpose: "Compare two shortlisted chairs",
    options: ["Rust chair", { name: "Leather chair", photo: "leather.jpg" }, "Rust chair"],
    availableInformation: ["price", "material"],
    values: { price: ["$220", "$240"], material: "Bouclé · Leather" },
  });
  assert.deepEqual(brief.options, [{ name: "Rust chair" }, { name: "Leather chair", photo: "leather.jpg" }]);
  assert.equal(brief.values.price, "$220 · $240", "values keeps the joined string for existing consumers");
  assert.deepEqual(brief.optionValues.price, ["$220", "$240"]);
  assert.equal(brief.optionValues.material, undefined, "only array-stated items record optionValues");
  assert.ok(assumptions.some((a) => a.id === "stated-options" && a.source === "stated"));
});

test("explicit options group valued attributes into one comparison call", () => {
  const { program } = builtFor(COMPARISON_BRIEF);
  const comparison = program.content.find((c) => c.fn === "comparison");
  assert.ok(comparison, "a comparison call must be built");
  assert.deepEqual(comparison.args.options, [
    { name: "Rust bouclé chair", photo: "rust.jpg" },
    { name: "Leather chair" },
  ]);
  assert.deepEqual(comparison.args.rows, [
    { label: "price", v0: "$220", v1: "$240" },
    { label: "material", v0: "Bouclé", v1: "Leather" },
  ]);
  assert.ok(
    !program.content.some((c) => c.fn === "metric" && ["price", "material"].includes(c.args.label)),
    "grouped attributes must not also build as metric tiles",
  );
  const dims = program.content.find((c) => c.id.endsWith("dimensions"));
  assert.equal(dims.fn, "panel", "a value-less attribute stays a titled panel, outside the rows");
});

test("the guarded build accepts the planner's comparison output", () => {
  const { program } = builtFor(COMPARISON_BRIEF);
  const result = executeRuntime(program, { rules: coreRules() });
  assert.ok(
    !result.violations.some((v) => v.rule === "product"),
    `no product-guard violation may fire, got: ${JSON.stringify(result.violations)}`,
  );
  const snapshot = snapshotFromIR(result.ir, { composition: "comparison" });
  const metricCount = snapshot.components?.find((c) => c.type === "metric")?.count ?? 0;
  const comparisonCount = snapshot.components?.find((c) => c.type === "comparison")?.count ?? 0;
  assert.ok(metricCount <= 2, `metric components stay within the guard limit, got ${metricCount}`);
  assert.equal(comparisonCount, 1, "exactly one comparison component carries the attributes");
});

test("the comparison primitive draws option columns and aligned rows", () => {
  const result = executeRuntime({
    regions: [{ fn: "frame", id: "r", args: {} }],
    content: [
      {
        fn: "comparison",
        id: "cmp",
        parent: "r",
        args: {
          options: [
            { name: "Rust bouclé chair", photo: "rust.jpg" },
            { name: "Leather chair" },
          ],
          rows: [
            { label: "price", v0: "$220", v1: "$240" },
            { label: "material", v0: "Bouclé", v1: "Leather" },
          ],
        },
      },
    ],
  });
  const texts = result.operations.filter((o) => o.type === "createText").map((o) => o.content);
  for (const expected of ["Rust bouclé chair", "Leather chair", "rust.jpg", "price", "$220", "$240", "material", "Bouclé", "Leather"]) {
    assert.ok(texts.includes(expected), `missing drawn text '${expected}', got: ${JSON.stringify(texts)}`);
  }
  assert.ok(result.operations.some((o) => o.type === "createFrame" && o.id === "cmp"), "the comparison frame is emitted");
  assert.equal(result.applicable, true, `the comparison must compile applicable, violations: ${JSON.stringify(result.violations)}`);
});

const humanize = (id) =>
  id
    .replace(/[-_]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();

function liveEvidenceWithTexts(plan, texts) {
  const nodes = [{ id: "1:1", type: "FRAME", name: plan.canvas.name, parentId: null }];
  plan.regions.forEach((region, i) => {
    nodes.push({ id: `r${i}`, type: "FRAME", name: humanize(region.id), parentId: "1:1" });
  });
  texts.forEach((content, i) => {
    nodes.push({ id: `t${i}`, type: "TEXT", name: content, parentId: "r0", text: { content } });
  });
  return {
    createdNodes: [{ temporaryId: "root", figmaNodeId: "1:1" }],
    metrics: {
      target: "1:1",
      scope: "live",
      nodes,
      nodeCount: nodes.length,
      truncated: false,
      scanBudget: 1000,
      scan: { pageLoads: 0, pagesCached: true },
    },
  };
}

test("the live visual pass fails a built screen with no product columns", () => {
  const { plan } = builtFor(COMPARISON_BRIEF);
  const labelsOnly = plan.content.map((s) => s.label);

  const noColumns = verifyLive(plan, liveEvidenceWithTexts(plan, labelsOnly));
  const badCheck = noColumns.checks.find((c) => c.id === "planned-content-present");
  assert.notEqual(badCheck.status, "pass", "row labels with no option values are not a comparison");
  assert.ok(
    noColumns.findings.some((f) => f.id.startsWith("planned-content-missing") && f.summary.includes("price")),
    `the missing column values must be named, got: ${JSON.stringify(noColumns.findings.map((f) => f.summary))}`,
  );

  const columns = [...labelsOnly, "Rust bouclé chair", "Leather chair", "$220", "$240", "Bouclé", "Leather"];
  const withColumns = verifyLive(plan, liveEvidenceWithTexts(plan, columns));
  const okCheck = withColumns.checks.find((c) => c.id === "planned-content-present");
  assert.equal(okCheck.status, "pass", `per-option column texts must pass, got: ${okCheck.detail}`);
});

test("a guard-blocked build returns a slim payload (no plan/program/skill trace)", async () => {
  const touched = [];
  const session = {
    async request(tool) {
      touched.push(tool);
      if (tool === "measure_text") return { measurements: [] };
      return {};
    },
  };
  const registry = { jobs: new JobLedger() };
  // Six single-valued attributes on a plain review screen: six metric tiles,
  // which core.no-generic-saas rejects — and nothing may be built.
  const result = await designPipelineTool(session, registry, {
    brief: {
      product: "OutfitLab",
      screen: "Chair details",
      purpose: "Review one shortlisted chair against your room limits",
      primaryDecision: "decide whether this chair fits the room",
      primaryAction: "Choose this chair",
      requiredInformation: ["price", "material", "dimensions", "weight", "warranty", "delivery"],
      values: {
        price: "$220",
        material: "Bouclé",
        dimensions: "80 × 75 × 90 cm",
        weight: "14 kg",
        warranty: "2 years",
        delivery: "3 days",
      },
      audience: "general",
      viewport: { width: 1440, height: 900 },
    },
  });
  assert.equal(result.status, "blocked", `expected a guard block, got ${result.status}: ${JSON.stringify(result.problems ?? [])}`);
  assert.ok(
    (result.problems ?? []).some((p) => /no-generic-saas|maxComponents/.test(p)),
    `the block must name the guard rule, got: ${JSON.stringify(result.problems)}`,
  );
  const bytes = Buffer.byteLength(JSON.stringify(result), "utf8");
  assert.ok(bytes < 16000, `a blocked build must stay slim, got ${bytes} bytes`);
  assert.equal(result.plan, undefined, "the full plan does not travel on a blocked build");
  assert.equal(result.program, undefined, "the program does not travel on a blocked build");
  assert.equal(result.visualIntelligence, undefined, "the skill trace does not travel on a blocked build");
  assert.ok(result.planSummary, "a plan summary replaces the full plan");
  assert.ok(!JSON.stringify(result).includes("artDirection"), "no art direction on a blocked build");
  assert.ok(!touched.includes("create_design"), "nothing was created");
});
