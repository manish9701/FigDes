/**
 * A stated value for a panel-type item must reach the built program. The
 * pipeline's panel case used to emit only { title }, so the screen showed
 * "price" with no price while the verifier (which checks label text) passed.
 *
 * The verifier half matters as much as the builder half: planned-content
 * presence now requires the stated value for primitives that render it
 * verbatim, on both the offline (program labels) and live (file text) sides.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeBrief } from "../mcp-server/dist-test/pipeline/brief.js";
import { buildCompositionPlan } from "../mcp-server/dist-test/pipeline/plan.js";
import { buildProgram } from "../mcp-server/dist-test/pipeline/program.js";
import { verifyPlan, verifyLive } from "../mcp-server/dist-test/pipeline/verify.js";
import { executeRuntime } from "../mcp-server/dist-test/runtime/interpreter.js";

const BRIEF = {
  screen: "Compare two products",
  purpose: "Compare two shortlisted chairs against your room limits",
  primaryDecision: "decide which of two products to buy",
  primaryAction: "Choose Rust bouclé chair",
  audience: "general",
  availableInformation: ["two product photos", "price", "fit against room limits", "material", "dimensions", "retailer stock"],
  values: { price: "$220 · $240", material: "Bouclé · Leather" },
  viewport: { width: 1440, height: 900 },
};

/** Same inventory with no comparison intent: valued panels stay readouts. */
const PANEL_BRIEF = {
  ...BRIEF,
  screen: "Shortlisted chairs",
  purpose: "Two shortlisted chairs against your room limits",
  primaryDecision: "decide which chair to buy",
};

function builtFor(brief) {
  const { brief: b } = normalizeBrief(brief);
  const plan = buildCompositionPlan(b);
  const program = buildProgram(b, plan).program;
  return { brief: b, plan, program };
}

function programFor(brief) {
  return builtFor(brief).program;
}

test("finished heading copy reaches the canvas independently of the design objective", () => {
  const headline = PANEL_BRIEF.screen;
  const supportingText = "Check dimensions and delivery before choosing a chair.";
  const { brief, plan, program } = builtFor({ ...PANEL_BRIEF, headline, supportingText });
  const runtime = executeRuntime(program);
  const text = runtime.operations.filter((op) => op.type === "createText");
  assert.ok(text.some((op) => op.id === "slot-heading-title" && op.content === headline));
  assert.ok(text.some((op) => op.id === "slot-heading-description" && op.content === supportingText));
  assert.ok(!text.some((op) => op.content === PANEL_BRIEF.primaryDecision));
  const copyCheck = verifyPlan(plan, brief, runtime, allLabels(program)).checks.find((check) => check.id === "no-placeholder-copy");
  assert.equal(copyCheck.status, "pass");
});

test("an explicit headline can stand alone without a synthesized subline", () => {
  const program = programFor({ ...PANEL_BRIEF, headline: "Pick a chair that fits" });
  assert.equal(program.content.find((call) => call.id === "slot-heading-title")?.args.text, "Pick a chair that fits");
  assert.ok(!program.content.some((call) => call.id === "slot-heading-description"));
});

test("valued panel-type items in a comparison brief build as comparison rows", () => {
  const program = programFor(BRIEF);
  const comparison = program.content.find((c) => c.fn === "comparison");
  assert.ok(comparison, "comparison intent groups valued attributes into one comparison call");
  assert.deepEqual(comparison.args.options, [{ name: "Option 1" }, { name: "Option 2" }]);
  assert.deepEqual(comparison.args.rows, [
    { label: "price", v0: "$220", v1: "$240" },
    { label: "material", v0: "Bouclé", v1: "Leather" },
  ]);
  assert.ok(!program.content.some((c) => c.id.endsWith("price") && c.fn === "metric"), "no per-attribute metric tile remains");
});

test("a valued panel-type item outside a comparison is built as a readout carrying its value", () => {
  const program = programFor(PANEL_BRIEF);
  const byId = (id) => program.content.find((c) => c.id.endsWith(id));
  assert.equal(byId("price").fn, "metric");
  assert.equal(byId("price").args.label, "price");
  assert.equal(byId("price").args.value, "$220 · $240");
  assert.equal(byId("material").args.value, "Bouclé · Leather");
});

test("an item with no stated value stays a titled panel", () => {
  const program = programFor(BRIEF);
  const dims = program.content.find((c) => c.id.endsWith("dimensions"));
  assert.equal(dims.fn, "panel");
  assert.equal(dims.args.title, "dimensions");
});

/** Mirror of tools.ts programLabels: every string arg that can carry copy. */
const allLabels = (program) =>
  program.content.flatMap((c) => {
    const out = ["text", "label", "title", "value", "date", "detail"]
      .map((k) => c.args?.[k])
      .filter((v) => typeof v === "string" && v.length > 0);
    if (Array.isArray(c.args?.options)) for (const o of c.args.options) if (typeof o?.name === "string") out.push(o.name);
    if (Array.isArray(c.args?.rows))
      for (const r of c.args.rows) {
        if (typeof r?.label === "string") out.push(r.label);
        for (const [k, v] of Object.entries(r ?? {})) if (/^v\d+$/.test(k) && typeof v === "string") out.push(v);
      }
    return out;
  });

test("offline verification passes when the stated values reach the program", () => {
  const { brief, plan, program } = builtFor(PANEL_BRIEF);
  const structure = verifyPlan(plan, brief, executeRuntime(program), allLabels(program));
  assert.ok(
    !structure.findings.some((f) => f.summary.includes("without its stated value")),
    `no valued item may be reported value-less, got: ${JSON.stringify(structure.findings.map((f) => f.summary))}`,
  );
});

test("offline verification names a valued item whose value never reached the program", () => {
  const { brief, plan, program } = builtFor(PANEL_BRIEF);
  // Labels only — the old panel behaviour (title shipped, value dropped).
  const labelsOnly = program.content.map((c) => String(c.args.title ?? c.args.label ?? c.args.text ?? ""));
  const structure = verifyPlan(plan, brief, executeRuntime(program), labelsOnly);
  const check = structure.checks.find((c) => c.id === "planned-content-present");
  assert.ok(check, "the planned-content check must run");
  assert.notEqual(check.status, "pass", "a label with no price is missing content, not present content");
  assert.ok(
    structure.findings.some((f) => f.id.startsWith("planned-content-missing") && f.summary.includes("price") && f.summary.includes("$220")),
    `the price finding must name the missing value, got: ${JSON.stringify(structure.findings.map((f) => f.summary))}`,
  );
});

const humanize = (id) =>
  id
    .replace(/[-_]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();

function liveEvidence(plan, { withValues }) {
  const nodes = [{ id: "1:1", type: "FRAME", name: plan.canvas.name, parentId: null }];
  plan.regions.forEach((region, i) => {
    nodes.push({ id: `r${i}`, type: "FRAME", name: humanize(region.id), parentId: "1:1" });
  });
  let n = 0;
  for (const slot of plan.content) {
    const regionIndex = plan.regions.findIndex((r) => r.id === slot.regionId);
    const parentId = regionIndex >= 0 ? `r${regionIndex}` : "1:1";
    n += 1;
    nodes.push({ id: `t${n}`, type: "TEXT", name: slot.label, parentId, text: { content: slot.label } });
    if (withValues && slot.value) {
      n += 1;
      nodes.push({ id: `t${n}`, type: "TEXT", name: slot.label, parentId, text: { content: slot.value } });
    }
  }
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

test("live verification requires the stated value in the file's text, not only the label", () => {
  const { plan } = builtFor(PANEL_BRIEF);

  const withValues = verifyLive(plan, liveEvidence(plan, { withValues: true }));
  const okCheck = withValues.checks.find((c) => c.id === "planned-content-present");
  assert.equal(okCheck.status, "pass", `values present must pass, got: ${okCheck.detail}`);
  assert.ok(!withValues.findings.some((f) => f.summary.includes("without its stated value")));

  const withoutValues = verifyLive(plan, liveEvidence(plan, { withValues: false }));
  const badCheck = withoutValues.checks.find((c) => c.id === "planned-content-present");
  assert.notEqual(badCheck.status, "pass", "labels with no values must not pass");
  assert.ok(
    withoutValues.findings.some((f) => f.id.startsWith("planned-content-missing") && f.summary.includes("price") && f.summary.includes("$220")),
    `the live price finding must name the missing value, got: ${JSON.stringify(withoutValues.findings.map((f) => f.summary))}`,
  );
});
