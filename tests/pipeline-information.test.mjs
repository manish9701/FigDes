/**
 * Pipeline information mapping — stated `availableInformation` is plan material.
 *
 * A caller who names the data they actually have via `availableInformation`
 * (and does not repeat it in required/optional lists) used to have those items
 * recorded only as stated assumptions: the planner received an empty
 * information list, fell back to a kind shell with a "No available information
 * was listed" warning, and the content placement never placed the items.
 *
 * The fix under test: `normalizeBrief` folds stated items that are not already
 * required into `optionalInformation`, so they flow into the plan intent
 * (`availableInformation: [...required, ...optional]` in plan.ts) and into
 * content placement like any other optional information.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeBrief } from "../mcp-server/dist-test/pipeline/brief.js";
import { buildCompositionPlan } from "../mcp-server/dist-test/pipeline/plan.js";

const AVAILABLE = [
  "model name",
  "provider",
  "endpoint",
  "candidate variant",
  "memory",
  "benchmark score",
];

function statedOnlyBrief() {
  return {
    screen: "Model choice",
    purpose: "Compare the running models and choose one to run",
    primaryDecision: "choose which model should run",
    primaryAction: "Run selected model",
    availableInformation: [...AVAILABLE],
  };
}

test("stated availableInformation maps into optionalInformation", () => {
  const { brief, assumptions } = normalizeBrief(statedOnlyBrief());
  assert.deepEqual(brief.requiredInformation, []);
  assert.deepEqual(brief.optionalInformation, AVAILABLE);
  // The stated provenance is kept: the items are still recorded verbatim as
  // stated assumptions, they are just no longer ONLY assumptions.
  for (const item of AVAILABLE) {
    assert.ok(
      assumptions.some((a) => a.source === "stated" && a.statement === item),
      `'${item}' is no longer recorded as stated provenance`,
    );
  }
});

test("stated items duplicating required information are not duplicated into optional", () => {
  const { brief, blockers } = normalizeBrief({
    screen: "Model choice",
    purpose: "Compare the running models and choose one to run",
    primaryDecision: "choose which model should run",
    primaryAction: "Run selected model",
    requiredInformation: ["model name"],
    optionalInformation: ["provider"],
    availableInformation: ["Model Name", "benchmark score"],
  });
  assert.deepEqual(brief.requiredInformation, ["model name"]);
  // Explicit optional first, then the stated items that are not required
  // (compared case-insensitively): "Model Name" is already required.
  assert.deepEqual(brief.optionalInformation, ["provider", "benchmark score"]);
  const requiredKeys = new Set(brief.requiredInformation.map((s) => s.toLowerCase()));
  assert.ok(
    brief.optionalInformation.every((s) => !requiredKeys.has(s.toLowerCase())),
    "no optional item duplicates a required item",
  );
  assert.ok(
    !blockers.some((b) => b.id === "information-conflict"),
    "the stated duplicate must not trip the required/optional conflict blocker",
  );
});

test("stated information derives the plan instead of shell-falling back", () => {
  const { brief } = normalizeBrief(statedOnlyBrief());
  const plan = buildCompositionPlan(brief);
  assert.equal(
    plan.derivation?.strategy,
    "task-derived",
    `expected a task-derived composition, got ${JSON.stringify(plan.derivation)}`,
  );
  assert.ok(
    !plan.warnings.some((w) => w.includes("No available information was listed")),
    `the planner must not warn that no information was listed: ${plan.warnings.join(" | ")}`,
  );
});

test("every stated item is placed, with all six in the content region", () => {
  const { brief } = normalizeBrief(statedOnlyBrief());
  const plan = buildCompositionPlan(brief);
  for (const item of AVAILABLE) {
    const slot = plan.content.find((s) => s.label === item);
    assert.ok(slot !== undefined, `'${item}' was not placed anywhere in the plan`);
    assert.equal(
      slot.regionId,
      "content",
      `'${item}' is in region '${slot.regionId}', expected 'content'`,
    );
    assert.ok(
      !plan.notPlaced.some((n) => n.label === item),
      `'${item}' is reported as not placed`,
    );
  }
  assert.equal(plan.content.filter((s) => s.regionId === "content" && AVAILABLE.includes(s.label)).length, 6);
});
