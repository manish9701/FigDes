/**
 * Live-retest batch regressions:
 *  1. A phone screen where you type a request planned as table/list-detail.
 *  2. A planId passed with a script ignoring the plan's layout was accepted.
 *  3. An automatic fix marked high-confidence pill-shaped (radius 999) the
 *     composer and image blocks.
 *  4. False alarms: adjacent headline line boxes "overlapping"; a passive
 *     eyebrow label treated as tappable.
 *  5. Scoring contradiction: "no focal region" 4/10 beside an 8/10 focus
 *     leader on the same screen.
 *  7. design_runtime builds returned the frame id but never rendered it.
 * (Item 6, find_node search, lives in plugin-runtime.test.mjs.)
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { planScreen, classifyDecision } from "../mcp-server/dist-test/plan/planner.js";
import { normalizeBrief } from "../mcp-server/dist-test/pipeline/brief.js";
import { buildCompositionPlan } from "../mcp-server/dist-test/pipeline/plan.js";
import { runRuntimeTool } from "../mcp-server/dist-test/runtime/tools.js";
import { registerPlan, resetPlanRegistry } from "../mcp-server/dist-test/plan/registry.js";
import { runRules } from "../mcp-server/dist-test/review/rules.js";
import { scoreDesign } from "../mcp-server/dist-test/review/score.js";
import { JobLedger } from "../mcp-server/dist-test/reliability/sessions.js";

/* -------------------------------------------------------------------------- */
/* 1. Planner: phone composer is a mobile flow, not a table                    */
/* -------------------------------------------------------------------------- */

test("typing a request classifies as authoring, not selecting or exploring", () => {
  assert.equal(classifyDecision("type a request describing what you want"), "author");
  assert.equal(classifyDecision("ask for anything and send it"), "author");
});

test("a phone-sized composer screen plans as a single-column mobile flow", () => {
  const plan = planScreen({
    primaryDecision: "type a request describing what you want",
    name: "Home",
    canvas: { width: 390, height: 844, grid: 8 },
    availableInformation: ["request text", "send action"],
  });
  const ids = plan.regions.map((r) => r.id);
  assert.deepEqual(ids, ["header", "steps", "submit"], `mobile flow regions, got: ${ids.join(", ")}`);
  assert.ok(plan.regions.every((r) => r.composition !== "table"), "no table region on a phone");
  assert.ok(plan.regions.every((r) => r.role !== "navigation"), "no rail on a phone");
});

test("the pipeline plans a phone viewport as one column, never table/list-detail", () => {
  const { brief } = normalizeBrief({
    screen: "Home",
    purpose: "Type a request and send it",
    primaryDecision: "type a request",
    primaryAction: "Send",
    viewport: { width: 390, height: 844 },
    availableInformation: ["request field", "recent requests"],
  });
  const plan = buildCompositionPlan(brief);
  assert.ok(plan.regions.every((r) => r.composition !== "table"), `no table region, got: ${plan.regions.map((r) => `${r.id}:${r.composition}`).join(", ")}`);
  assert.ok(plan.regions.every((r) => r.role !== "navigation"), "no navigation rail on a phone");
  assert.ok(plan.regions.every((r) => r.role !== "inspector"), "no inspector pane on a phone");
});

/* -------------------------------------------------------------------------- */
/* 2. planId divergence is refused                                             */
/* -------------------------------------------------------------------------- */

test("a build carrying a planId but diverging from the issued layout is refused", async () => {
  resetPlanRegistry();
  try {
    const { planId } = registerPlan({
      fileKey: "k1",
      primaryDecision: "x",
      plan: { regions: [{ id: "main", role: "content", width: 800, height: 600, grow: 0 }] },
      program: {
        canvas: { name: "S", width: 1440, height: 900 },
        regions: [{ fn: "frame", id: "main", args: { width: 800, height: 600, role: "content" } }],
        content: [],
      },
    });
    const diverged = await runRuntimeTool(null, {
      dryRun: true,
      program: {
        planId,
        canvas: { name: "S", width: 1440, height: 900 },
        regions: [{ fn: "frame", id: "main", args: { width: 400, height: 600, role: "content" } }],
        content: [{ fn: "text", id: "t", parent: "main", args: { text: "hi" } }],
      },
    }, undefined);
    assert.equal(diverged.status, "refused");
    assert.equal(diverged.refusedBy, "plan-divergence");
    assert.ok(diverged.problems.some((p) => /width/.test(p)), `the divergence names the field: ${JSON.stringify(diverged.problems)}`);

    const consistent = await runRuntimeTool(null, {
      dryRun: true,
      program: {
        planId,
        canvas: { name: "S", width: 1440, height: 900 },
        regions: [{ fn: "frame", id: "main", args: { width: 800, height: 600, role: "content" } }],
        content: [{ fn: "text", id: "t", parent: "main", args: { text: "hi" } }],
      },
    }, undefined);
    assert.notEqual(consistent.refusedBy, "plan-divergence", "the issued geometry builds");
  } finally {
    resetPlanRegistry();
  }
});

/* -------------------------------------------------------------------------- */
/* 3–5. Review: radius damage, headline lines, eyebrow, focal scoring          */
/* -------------------------------------------------------------------------- */

function node(over = {}) {
  return {
    id: "1:1",
    parentId: null,
    type: "FRAME",
    name: "Frame",
    depth: 0,
    x: 0,
    y: 0,
    w: 100,
    h: 100,
    visible: true,
    defaultNamed: false,
    zIndex: 0,
    ...over,
  };
}

function metrics(nodes) {
  return { target: null, scope: "test", nodes, nodeCount: nodes.length, truncated: false, scan: { pageLoads: 0, pagesCached: true } };
}

const byRule = (findings, rule) => findings.filter((f) => f.rule === rule);

test("a pill-radius majority is never proposed as the fix target", () => {
  const findings = runRules(
    metrics([
      node({ id: "1:1", name: "Row", w: 700, h: 220 }),
      node({ id: "1:2", parentId: "1:1", depth: 1, name: "Button A", x: 0, y: 0, w: 140, h: 40, radius: 999 }),
      node({ id: "1:3", parentId: "1:1", depth: 1, name: "Button B", x: 150, y: 0, w: 140, h: 40, radius: 999 }),
      node({ id: "1:4", parentId: "1:1", depth: 1, name: "Composer", x: 0, y: 60, w: 340, h: 64, radius: 16 }),
      node({ id: "1:5", parentId: "1:1", depth: 1, name: "Photo", x: 350, y: 60, w: 200, h: 160, radius: 24 }),
    ]),
    "review",
  );
  const radii = byRule(findings, "radius-inconsistency");
  assert.ok(radii.length > 0, "the off-scale composer radius is still flagged");
  for (const finding of radii) {
    for (const op of finding.suggestedOperations ?? []) {
      assert.ok(!(op.type === "setCornerRadius" && op.radius >= 999), `never propose the pill sentinel, got radius ${op.radius}`);
    }
  }
  const composerOp = radii.flatMap((f) => f.suggestedOperations ?? []).find((o) => o.target === "1:4");
  assert.ok(composerOp, "the composer still gets a fix");
  assert.equal(composerOp.radius, 12, "the composer snaps to the nearest scale step, not to pill");
});

test("adjacent headline lines whose boxes graze are not an overlap failure", () => {
  const line = (id, y, content) =>
    node({
      id,
      parentId: "1:1",
      depth: 1,
      type: "TEXT",
      name: content,
      x: 0,
      y,
      w: 340,
      h: 42,
      text: { content, length: content.length, truncated: false, size: 34, family: "Inter", style: "Bold", color: "#111111", styled: true },
    });
  const parent = node({ id: "1:1", name: "Headline", w: 360, h: 100 });

  // Line boxes overlap by 6px of line-height slack (34px type) — glyphs don't touch.
  const grazed = runRules(metrics([parent, line("1:2", 0, "Shopping,"), line("1:3", 36, "but honest.")]), "review");
  assert.equal(byRule(grazed, "sibling-region-overlap").length, 0, "adjacent lines are not a collision");
  assert.equal(byRule(grazed, "text-collision").length, 0);

  // A genuine pile-up (28px of the 42px line covered) still fires.
  const crashed = runRules(metrics([parent, line("1:2", 0, "Shopping,"), line("1:3", 14, "but honest.")]), "review");
  const hits = [...byRule(crashed, "sibling-region-overlap"), ...byRule(crashed, "text-collision")];
  assert.ok(hits.length > 0, "a real text-on-text pile-up still fires");
});

test("a passive eyebrow label is not tappable; a named button still is", () => {
  const label = (id, parentId, content) =>
    node({
      id,
      parentId,
      depth: 2,
      type: "TEXT",
      name: content,
      x: 8,
      y: 4,
      w: 160,
      h: 16,
      text: { content, length: content.length, truncated: false, size: 13, family: "Inter", style: "Regular", color: "#111111", styled: true },
    });
  const findings = runRules(
    metrics([
      node({ id: "1:1", name: "Screen", w: 390, h: 844 }),
      node({ id: "2:1", parentId: "1:1", depth: 1, name: "Eyebrow", x: 16, y: 16, w: 180, h: 24, layoutMode: "HORIZONTAL" }),
      label("2:2", "2:1", "Shopping, but honest"),
      node({ id: "3:1", parentId: "1:1", depth: 1, name: "Send button", x: 16, y: 300, w: 64, h: 24, radius: 8, layoutMode: "HORIZONTAL" }),
      label("3:2", "3:1", "Send"),
    ]),
    "review",
  );
  const tapTargets = byRule(findings, "tap-target-size");
  assert.ok(!tapTargets.some((f) => f.nodeIds.includes("2:1")), "the eyebrow wrapper is not a control");
  assert.ok(tapTargets.some((f) => f.nodeIds.includes("3:1")), "the named, bordered Send button still reads interactive");
});

test("composition and focus agree when a dominant region leads without a hero role", () => {
  const report = scoreDesign({
    boxes: new Map([
      ["header", { id: "header", x: 0, y: 0, w: 1440, h: 64 }],
      ["main", { id: "main", x: 120, y: 140, w: 1160, h: 640 }],
    ]),
    regions: [
      { id: "header", role: "header" },
      { id: "main", role: "content" },
    ],
    composition: "editorial",
    canvasW: 1440,
    canvasH: 900,
    operations: [
      { type: "createText", id: "h", parent: "main", content: "Shopping, but honest", fontSize: 56, fill: "#111111" },
      { type: "createText", id: "s", parent: "main", content: "small print", fontSize: 12, fill: "#111111" },
    ],
  });
  const composition = report.dimensions.find((d) => d.dimension === "Composition");
  const focus = report.dimensions.find((d) => d.dimension === "Focus");
  assert.ok(!/no focal region/.test(composition.evidence), `composition must not deny the leader: ${composition.evidence}`);
  assert.ok(composition.score >= 7, `composition credits the leader: ${composition.score} (${composition.evidence})`);
  assert.ok(focus.score >= 7, `focus credits the same leader: ${focus.score} (${focus.evidence})`);
});

/* -------------------------------------------------------------------------- */
/* 7. Auto-render after design_runtime builds                                  */
/* -------------------------------------------------------------------------- */

function stubSession(renderImpl) {
  return {
    id: "s1",
    fileKey: "k1",
    fileName: "render-test.fig",
    notify() {},
    requestIdFor() {
      return undefined;
    },
    async request(tool) {
      if (tool === "create_design") {
        return {
          status: "success",
          createdNodes: [{ temporaryId: "root", figmaNodeId: "9:9" }],
          timings: { apply: 1, total: 2 },
          rollbackStatus: "none",
        };
      }
      if (tool === "render_node") return renderImpl();
      if (tool === "measure_text") return { measurements: [] };
      if (tool === "inspect_file") return { topLevelFrames: [] };
      return {};
    },
  };
}

const TINY_PROGRAM = {
  canvas: { name: "Tiny", width: 390, height: 600 },
  regions: [{ fn: "frame", id: "main", args: { width: "fill", height: "fill" } }],
  content: [{ fn: "text", id: "t", parent: "main", args: { text: "hello" } }],
};

test("a successful design_runtime build renders the new frame and attaches it", async () => {
  const session = stubSession(async () => ({ data: "Zm9v", format: "jpg", width: 100, height: 50 }));
  const registry = { jobs: new JobLedger(), resolve: () => session };
  const result = await runRuntimeTool(session, { program: TINY_PROGRAM, approved: true, reason: "test" }, registry);
  assert.equal(result.render?.data, "Zm9v", `render attached: ${JSON.stringify(result.render)}`);
  assert.equal(result.render?.nodeId, "9:9");
});

test("a failed auto-render is named on the payload, never silent, and never fails the build", async () => {
  const session = stubSession(async () => {
    throw new Error("render_node: plugin busy");
  });
  const registry = { jobs: new JobLedger(), resolve: () => session };
  const result = await runRuntimeTool(session, { program: TINY_PROGRAM, approved: true, reason: "test" }, registry);
  assert.notEqual(result.status, "refused", `the build itself stands: ${JSON.stringify(result.problems ?? [])}`);
  assert.match(result.render?.error ?? "", /plugin busy/, `the render failure is named: ${JSON.stringify(result.render)}`);
});

/* -------------------------------------------------------------------------- */
/* Mobile platform inference + tappable-detection refinements                  */
/* -------------------------------------------------------------------------- */

test("a phone-sized scan root is judged by touch tap-target rules", () => {
  const nodes = [
    node({ id: "1:1", name: "Home", w: 390, h: 844 }),
    node({ id: "2:1", parentId: "1:1", depth: 1, name: "Send button", x: 16, y: 700, w: 358, h: 32, radius: 8, layoutMode: "HORIZONTAL" }),
    node({
      id: "2:2", parentId: "2:1", depth: 2, type: "TEXT", name: "Send", x: 8, y: 8, w: 60, h: 16,
      text: { content: "Send", length: 4, truncated: false, size: 14, family: "Inter", style: "Regular", color: "#111111", styled: true },
    }),
  ];
  const inferred = byRule(runRules(metrics(nodes), "review"), "tap-target-size");
  const hit = inferred.find((f) => f.nodeIds.includes("2:1"));
  assert.ok(hit, "a 32px tall button on a phone screen is a touch finding");
  assert.equal(hit.severity, "serious", "32px is below the 44px touch floor (desktop would only advise)");
  assert.equal(hit.evidence.platform, "touch");

  const explicit = byRule(runRules(metrics(nodes), "review", { platform: "desktop" }), "tap-target-size").find((f) => f.nodeIds.includes("2:1"));
  assert.equal(explicit?.evidence.platform, "desktop", "an explicit platform still wins over inference");
});

test("a wordless logo mark is decoration, not an icon-only button", () => {
  const findings = runRules(
    metrics([
      node({ id: "1:1", name: "Screen", w: 800, h: 600 }),
      node({ id: "2:1", parentId: "1:1", depth: 1, name: "Logo", x: 16, y: 16, w: 40, h: 40, radius: 12, layoutMode: "HORIZONTAL" }),
      node({ id: "2:2", parentId: "2:1", depth: 2, type: "VECTOR", name: "Mark", x: 4, y: 4, w: 32, h: 32 }),
      node({ id: "3:1", parentId: "1:1", depth: 1, name: "Icon button", x: 16, y: 100, w: 40, h: 40, radius: 8, layoutMode: "HORIZONTAL" }),
      node({ id: "3:2", parentId: "3:1", depth: 2, type: "VECTOR", name: "Plus glyph", x: 12, y: 12, w: 16, h: 16 }),
    ]),
    "review",
  );
  const iconOnly = byRule(findings, "icon-only-control");
  assert.ok(!iconOnly.some((f) => f.nodeIds.includes("2:1")), "the logo mark carries no control signal");
  assert.ok(iconOnly.some((f) => f.nodeIds.includes("3:1")), "a named icon button with no label still fires");
});

test("a pill eyebrow carrying a sentence is copy, not a tappable chip", () => {
  const findings = runRules(
    metrics([
      node({ id: "1:1", name: "Screen", w: 390, h: 844 }),
      node({ id: "2:1", parentId: "1:1", depth: 1, name: "Eyebrow", x: 16, y: 16, w: 190, h: 28, radius: 999, layoutMode: "HORIZONTAL" }),
      node({
        id: "2:2", parentId: "2:1", depth: 2, type: "TEXT", name: "Shopping, but honest", x: 12, y: 6, w: 170, h: 16,
        text: { content: "Shopping, but honest", length: 20, truncated: false, size: 13, family: "Inter", style: "Regular", color: "#111111", styled: true },
      }),
    ]),
    "review",
  );
  assert.ok(!byRule(findings, "tap-target-size").some((f) => f.nodeIds.includes("2:1")), "the sentence pill is a tagline, not a target");
});

/* -------------------------------------------------------------------------- */
/* Two open sessions: most-recent default + supersede-on-register              */
/* -------------------------------------------------------------------------- */

const fakeSocket = () => {
  const handlers = {};
  const sent = [];
  const sock = {
    handlers,
    sent,
    closed: false,
    on: (event, cb) => {
      handlers[event] = cb;
    },
    readyState: 1,
    OPEN: 1,
    send: (msg) => sent.push(JSON.parse(msg)),
    close: () => {
      sock.closed = true;
    },
  };
  return sock;
};

test("status resolution defaults to the most recent panel; same-screen duplicates resolve to the newest", async () => {
  const { SessionRegistry: Registry } = await import("../mcp-server/dist-test/reliability/sessions.js");
  const registry = new Registry();
  const s1 = registry.add(fakeSocket());
  Object.assign(s1, { fileKey: "k1", fileName: "One.fig", pageId: "p1", pageName: "Home" });
  const s2 = registry.add(fakeSocket());
  Object.assign(s2, { fileKey: "k2", fileName: "Two.fig", pageId: "p2", pageName: "Dash" });

  assert.equal(registry.resolveForStatus(), s2, "status defaults to the most recently connected panel");
  assert.equal(registry.resolveForStatus(s1.id), s1, "an explicit id still wins");
  assert.throws(() => registry.resolve(), /ambiguous/, "mutating resolution still never guesses across files");

  const s3 = registry.add(fakeSocket());
  Object.assign(s3, { fileKey: "k2", fileName: "Two.fig", pageId: "p2", pageName: "Dash" });
  // Two panels on the SAME file+page: resolve() returns the newest of that
  // screen once the other file's panel is gone from the live set... with
  // k1 also live it stays ambiguous across files, so drop k1 first.
  s1.socket.readyState = 3; // CLOSED-ish: no longer reachable
  assert.equal(registry.resolve(), s3, "same-screen duplicates resolve to the newest registration");
});

test("registering a second panel on the same screen closes the older one", async () => {
  const { SessionRegistry: Registry } = await import("../mcp-server/dist-test/reliability/sessions.js");
  const registry = new Registry();
  const sock1 = fakeSocket();
  const s1 = registry.add(sock1);
  Object.assign(s1, { fileKey: "k1", fileName: "Home.fig", pageId: "p1", pageName: "Home" });

  const sock2 = fakeSocket();
  const s2 = registry.add(sock2);
  Object.assign(s2, { fileKey: "k1", fileName: "Home.fig", pageId: "p1", pageName: "Home" });
  const linked = registry.linkGeneration(s2);

  assert.deepEqual(linked.superseded, [s1.id], "the older duplicate is reported superseded");
  assert.ok(sock1.sent.some((m) => m.type === "disconnect"), "the old panel is told it was superseded");
  assert.equal(sock1.closed, true, "the old socket is closed by the server");
  assert.equal(registry.get(s1.id), undefined, "the old session leaves the registry");
  assert.equal(registry.resolve(), s2, "the newest panel is the unambiguous target now");
});
