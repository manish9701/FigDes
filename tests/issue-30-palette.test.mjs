/**
 * The core restrained-accent rule (issue #30, phase 2).
 *
 * ## What was missing
 *
 * The rule set already blocked *external* colours, so the palette discipline
 * only ever gated what came in from outside. Nothing measured what the program
 * itself resolved: a screen could carry red, green, blue and orange accents it
 * authored by hand, and the guard saw nothing to count. "A screen reads as one
 * system" was a taste, not a checkable fact.
 *
 * This pins down:
 *   1. the `hueFamilies` metric the snapshot now carries (distinct non-neutral
 *      hue families across the resolved style colours)
 *   2. `core.restrained-accent` fires as a WARNING — advice, not a hard FAIL —
 *      with the measured count in its evidence, when the screen spans more
 *      than three hue families
 *   3. what must not count: near-greys in any quantity, repeats of one family,
 *      and colours the snapshot cannot resolve (token names, semantic words)
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { runGuard, snapshotFromIR } from "../mcp-server/dist-test/memory/guard.js";
import { CORE_RULES } from "../mcp-server/dist-test/memory/rules-core.js";

const snapshotOf = (content, extra = {}) =>
  snapshotFromIR({
    regions: [{ id: "main", role: "primary-visual", composition: "spatial" }],
    content,
    links: [],
    ...extra,
  }, { composition: "spatial" });

const guardOf = (content) => runGuard(CORE_RULES, snapshotOf(content));

/** The finding a rule id left, whatever its verdict. */
const findingOf = (result, id) => result.findings.find((f) => f.rule === id);

/** One text node keeps the fixture screen-shaped (and forbiddenText-benign). */
const NODE = { kind: "text", id: "t", text: "Cluster — llama3 70B" };

/* panels: not in the labelled-set nor card-wall counts, so the rest of the
   core rules stay quiet and the palette is the only thing under test */
const panel = (id, colours) => ({ kind: "component", id, type: "panel", props: { label: id, ...colours } });

/* -------------------------------------------------------------------------- */
/* the rule does not fire on a restrained palette                              */
/* -------------------------------------------------------------------------- */

test("three distinct hue families (with repeats) do not fire the rule", () => {
  const content = [
    NODE,
    panel("a", { color: "#E5484D" }), //  red
    panel("b", { color: "#1C7ED6" }), //  blue
    panel("c", { color: "#2EA043" }), //  green
    panel("d", { color: "#B3261E" }), //  red again — same family, darker
    panel("e", { surface: "#2FA350" }), // green again — same family, lighter
  ];
  const snap = snapshotOf(content);
  assert.equal(snap.metrics?.hueFamilies, 3, "red+blue+green is three families, repeats not counted");

  const f = findingOf(guardOf(content), "core.restrained-accent");
  assert.ok(f, "the rule is evaluated");
  assert.equal(f.verdict, "PASS", "three families is within the core restraint");
});

/* -------------------------------------------------------------------------- */
/* the rule fires as advice, not as a build failure                            */
/* -------------------------------------------------------------------------- */

test("four distinct hue families fire core.restrained-accent as a WARNING with the measured count", () => {
  const content = [
    NODE,
    panel("a", { color: "#FF0000" }), //  h≈0     red
    panel("b", { color: "#FF7A00" }), //  h≈29    orange
    panel("c", { color: "#009F00" }), //  h≈120   green
    panel("d", { color: "#0033CC" }), //  h≈225   blue
  ];
  const snap = snapshotOf(content);
  assert.equal(snap.metrics?.hueFamilies, 4);

  const result = guardOf(content);
  const f = findingOf(result, "core.restrained-accent");
  assert.ok(f, "the fourth family trips the rule");
  assert.equal(f.verdict, "WARNING", "severity is warn: advice, never a hard FAIL");
  assert.match(f.evidence ?? "", /hueFamilies=4\b/, "the finding shows the measured hueFamilies count");
  assert.match(f.message, /accent hue families/, "the message states the restraint being crossed");

  assert.equal(result.stats.failures, 0, "a warn rule must not turn the run into a FAIL");
  assert.notEqual(result.verdict, "FAIL");
});

/* -------------------------------------------------------------------------- */
/* neutrals never count, exactly as the rule says                              */
/* -------------------------------------------------------------------------- */

test("a screen of greys plus one accent counts exactly one family", () => {
  const content = [
    NODE,
    panel("g1", { color: "#F4F4F5", surface: "#18181B", background: "#E4E4E7" }),
    panel("g2", { color: "#71717A", surface: "#FAFAFA" }),
    panel("g3", { color: "#000000" }),
    panel("a1", { color: "#E5484D" }), //  the one accent
  ];
  const snap = snapshotOf(content);
  assert.equal(snap.metrics?.hueFamilies, 1, "near-greys in any quantity contribute nothing");

  const f = findingOf(guardOf(content), "core.restrained-accent");
  assert.equal(f?.verdict, "PASS", "neutrals plus one accent is exactly what the core surface aspires to");
});

/* -------------------------------------------------------------------------- */
/* the unevaluated state, explicit (issue #30 phase-3 close-out)               */
/* -------------------------------------------------------------------------- */

test("a live snapshot without hueFamilies leaves the rule INDETERMINATE — and the finding names why", () => {
  // The live (inspect) path's metric set — what `metricsFromLiveNodes`
  // produces: no colour data, because colour props do not survive
  // measurement. Deliberately NOT a program snapshot: this is what the
  // guard sees when it runs over live nodes.
  const liveish = {
    source: "live",
    resolved: true,
    composition: "spatial",
    components: [],
    nodeNames: [],
    texts: [],
    metrics: { unlabeledComponents: 0, dominantActions: 1, machineDataInProportionalFace: 0, ambiguousSelections: 0 },
  };
  const result = runGuard(CORE_RULES, liveish);
  assert.equal(result.verdict, "INDETERMINATE", "an unevaluated colour rule keeps the run honest at the top too");

  const f = findingOf(result, "core.restrained-accent");
  assert.ok(f, "the palette rule ran");
  assert.equal(f.verdict, "INDETERMINATE", "it is not smothered into a pass");
  assert.match(f.message, /1 of its own checks need a human judgement/);
  assert.ok(f.evidence, "the finding explains itself");
  assert.match(String(f.evidence), /metric 'hueFamilies' was not collected/, "the missing metric is named");
  assert.match(String(f.evidence), /unevaluated, neither pass nor fail/, "the state is labelled, never a bare verdict");
  assert.match(String(f.evidence), /program to evaluate it/, "the caller is told where the evidence actually lives");
});

/* -------------------------------------------------------------------------- */
/* family repeats are not families                                             */
/* -------------------------------------------------------------------------- */

test("every shade and duplicate of one hue is still one family", () => {
  const content = [
    NODE,
    panel("r1", { color: "#FF0000" }),
    panel("r2", { color: "#CC0000" }),
    panel("r3", { color: "#990000" }),
    panel("r4", { color: "#FF4D4D" }),
    panel("r5", { surface: "#FF0000", background: "#B30000" }), // literal repeat prop-side
  ];
  const snap = snapshotOf(content);
  assert.equal(snap.metrics?.hueFamilies, 1);

  const f = findingOf(guardOf(content), "core.restrained-accent");
  assert.equal(f?.verdict, "PASS");
});

/* -------------------------------------------------------------------------- */
/* the metric has a name in the snapshot, and honesty about the unmeasurable   */
/* -------------------------------------------------------------------------- */

test("the snapshot's metrics expose hueFamilies as a number (0 with nothing resolvable)", () => {
  const snap = snapshotOf([NODE, panel("plain", { label: "plain" })]);
  assert.ok(Object.hasOwn(snap.metrics ?? {}, "hueFamilies"), "the metric is named hueFamilies");
  assert.equal(typeof snap.metrics?.hueFamilies, "number");
  assert.equal(snap.metrics?.hueFamilies, 0, "no resolvable colour counts as zero families, not absence");
});

test("a value the snapshot cannot resolve as a colour is not counted as a family", () => {
  const content = [
    NODE,
    panel("tok", { accent: "color/action", color: "error" }), //   token name / semantic word
    panel("grad", { surface: "linear-gradient(90deg, red, blue)" }), // not a flat colour
  ];
  const snap = snapshotOf(content);
  assert.equal(snap.metrics?.hueFamilies, 0, "unmeasurable colour strings are skipped, never guessed");
  const f = findingOf(guardOf(content), "core.restrained-accent");
  assert.equal(f?.verdict, "PASS");
});
