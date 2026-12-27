/**
 * Defect-fix regressions (reported as issue batch #31).
 *
 * Twelve defects reported against the live loop, and the tests that keep each
 * one from coming back:
 *
 *  1. build-mismatch warning once (then compact repeats) — sessions + mcp
 *  2. vector normalisation (relative/shorthand/arcs) before Figma sees them — builder
 *  3. plans stay valid across rebuilds/restarts — plan registry persistence
 *  4. client tool-name aliasing accepted; runtime_primitives pageable — mcp/tools
 *  5. reliable mutation counts + createdIds evidence — builder hooks + script
 *  6. script errors carry line/column/lineText; syntax errors caught early — script
 *  7. FILL/HUG outside auto-layout repairs instead of throwing — builder
 *  8. text-on-text collisions across subtrees — review rules
 * 10. render byte/height caps — render
 * 11. builder helper library (label/button/titledFrame/icon/dotGrid) — builder
 * 12. radius rule flags lone/homogeneous off-scale values — review rules
 *
 * Imports point at the standard dist-test families; the plugin-side module
 * (script.ts) runs in Node with a minimal fake `figma` global, mirroring how
 * the plugin harness stubs it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/* -------------------------------------------------------------------------- */
/* Fake Figma — big enough for the builder, the transaction ledger and the      */
/* mutation observer, small enough to read in one place.                        */
/* -------------------------------------------------------------------------- */

let seq = 0;
function node(over = {}) {
  const n = {
    id: `n${++seq}`,
    type: "FRAME",
    name: "Node",
    x: 0, y: 0, width: 100, height: 100,
    children: [],
    parent: null,
    rotation: 0,
    strokes: [],
    strokeWeight: 1,
    fills: [],
    appendChild(c) { c.parent = n; n.children.push(c); return c; },
    removeChild(c) { const i = n.children.indexOf(c); if (i >= 0) n.children.splice(i, 1); c.parent = null; },
    resize(w, h) { n.width = w; n.height = h; },
    ...over,
  };
  Object.defineProperty(n, "absoluteBoundingBox", {
    configurable: true,
    get() {
      let x = n.x ?? 0, y = n.y ?? 0, p = n.parent;
      while (p) { x += p.x ?? 0; y += p.y ?? 0; p = p.parent; }
      return { x, y, width: n.width ?? 0, height: n.height ?? 0 };
    },
  });
  return n;
}

function scriptFigma(over = {}) {
  const page = node({ id: "PAGE", type: "PAGE", name: "Page", width: 3000, height: 2000 });
  const listeners = new Map();
  return {
    currentPage: page,
    root: { id: "0:0", type: "DOCUMENT", name: "Doc", children: [page], parent: null },
    createFrame: () => node({ type: "FRAME", name: "Frame" }),
    createComponent: () => node({ type: "COMPONENT", name: "Component" }),
    createRectangle: () => node({ type: "RECTANGLE", name: "Rectangle" }),
    createEllipse: () => node({ type: "ELLIPSE", name: "Ellipse" }),
    createLine: () => node({ type: "LINE", name: "Line", width: 1, height: 0 }),
    createVector: () => node({ type: "VECTOR", name: "Vector", vectorPaths: [], width: 100, height: 100 }),
    createText: () => node({ type: "TEXT", name: "Text", characters: "" }),
    loadFontAsync: async () => {},
    commitUndo: () => {},
    triggerUndo: () => {},
    viewport: { scrollAndZoomIntoView: () => {} },
    getNodeByIdAsync: async (id) => (allNodes.get(id) ?? null),
    on: (evt, cb) => { listeners.set(evt, cb); },
    off: (evt, cb) => { if (listeners.get(evt) === cb) listeners.delete(evt); },
    ...over,
  };
}

// Track every fake node for getNodeByIdAsync (instances aside).
const allNodes = new Map();

/* -------------------------------------------------------------------------- */
/* Defects 5 & 6 — script machinery: line evidence, partial commit, counts      */
/* -------------------------------------------------------------------------- */

globalThis.figma = scriptFigma();
const { executeFigmaScript } = await import("../mcp-server/dist-test/native/script.js");

test("script failures report the real script line, column and line text", async () => {
  const out = await executeFigmaScript({
    transactionId: "t31a",
    // Body line 4 throws; the wrapper offset must be measured, not guessed.
    script: [
      "// warm-up line so the throwing line is not the first body line",
      "// second comment line",
      "const x = 1;",
      "throw new Error('boom inside the script');",
    ].join("\n"),
  });
  assert.equal(out.status, "failed");
  assert.equal(out.error.code, "FIGMA_API_ERROR");
  // The mapping is engine-derived (probe-measured offset), so line 4 must be
  // reconstructed exactly — not "4-ish", and not raw wrapper numbering.
  assert.equal(out.error.line, 4);
  assert.ok(String(out.error.lineText).includes("boom inside the script"));
  if (out.error.column !== undefined) assert.ok(out.error.column >= 1);
  assert.ok(String(out.error.recovery ?? out.rollback?.reason ?? "").length > 0);
});

test("a script that cannot compile fails before any transaction and reports the syntax error", async () => {
  const out = await executeFigmaScript({ transactionId: "t31b", script: "const (" });
  assert.equal(out.status, "failed");
  assert.equal(out.error.code, "FIGMA_SCRIPT_SYNTAX");
  assert.equal(out.rolledBack, false);
  assert.ok(typeof out.error.message === "string" && out.error.message.length > 0);
  // Nothing was opened, so nothing could have been rolled back.
  assert.equal(out.rollback, undefined);
});

test("a failing mutating script rolls back and documents exactly what it created", async () => {
  const out = await executeFigmaScript({
    transactionId: "t31c",
    script: [
      "figdes.frame({ name: 'Ghost', x: 0, y: 0, width: 120, height: 40 });",
      "throw new Error('step 2 missing');",
    ].join("\n"),
  });
  assert.equal(out.status, "failed");
  assert.equal(out.rolledBack, true);
  // The evidence exists even though the work itself was unmade: createdNodes
  // tells the caller what the rollback covered.
  assert.equal(out.createdNodes.count, 1);
  assert.ok(String(out.createdNodes.ids[0]).length > 0);
  assert.equal(out.createdNodes.idsTruncated, false);
});

test("partialCommit keeps the completed prefix as transaction-partial work", async () => {
  const out = await executeFigmaScript({
    transactionId: "t31d",
    partialCommit: true,
    script: [
      "figdes.frame({ name: 'Kept', x: 0, y: 0, width: 120, height: 40 });",
      "throw new Error('later step fails');",
    ].join("\n"),
  });
  assert.equal(out.status, "transaction-partial");
  assert.equal(out.transaction.status, "transaction-partial");
  assert.equal(out.createdNodes.count, 1);
  assert.ok(out.createdNodes.ids.length === 1);
  // The failure is beside the evidence, never swallowed.
  assert.equal(out.error.code, "FIGMA_API_ERROR");
  assert.ok(String(out.error.message).includes("later step fails"));
  assert.equal(out.result, null);
});

test("a successful script commits with mutation counts and no fabricated issues", async () => {
  const out = await executeFigmaScript({
    transactionId: "t31e",
    script: "figdes.frame({ name: 'Kept' });\nreturn 'done';",
  });
  assert.equal(out.status, "success");
  assert.equal(out.result, "done");
  assert.equal(out.transaction.status, "transaction-committed");
  // Builder-driven creates are counted exactly through the hooks.
  assert.ok(out.transaction.mutations >= 1);
  assert.deepEqual(out.figdesIssues, []);
});

/* -------------------------------------------------------------------------- */
/* Defects 2, 5, 7, 11 — builder: sizing repair, issues, vector, helpers        */
/* -------------------------------------------------------------------------- */

const { createFigdesBuilder } = await import("../mcp-server/dist-test/builder/builder.js");

test("FILL outside an auto-layout parent is repaired to the parent extent and named in issues", () => {
  const figma = scriptFigma();
  const figdes = createFigdesBuilder(figma);
  const root = figdes.frame({ name: "Root", width: 400, height: 300, layout: "free" });
  figma.currentPage.appendChild(root);
  const child = figdes.stack({
    parent: root,
    name: "Filler",
    width: 100, height: 40,
    widthSizing: "FILL",
  });
  // The script kept running: the child was repaired to the parent's width
  // instead of a Figma throw ending the build.
  assert.equal(child.width, 400);
  const issues = figdes.issues();
  assert.equal(issues.some((i) => i.rule === "sizing" && i.nodeId === child.id), true, JSON.stringify(issues));
  assert.ok(String(issues.find((i) => i.rule === "sizing").message).includes("not an auto-layout"));
});

test("FILL under a real auto-layout parent applies directly with no issue", () => {
  const figma = scriptFigma();
  const figdes = createFigdesBuilder(figma);
  const root = figdes.stack({ name: "Row", direction: "HORIZONTAL", width: 400 });
  const child = figdes.stack({
    parent: root,
    name: "Cell",
    width: 100, height: 40,
    widthSizing: "FILL",
  });
  assert.equal(child.layoutSizingHorizontal, "FILL");
  assert.equal(figdes.issues().length, 0);
});

test("unknown sizing values are skipped and reported", () => {
  const figma = scriptFigma();
  const figdes = createFigdesBuilder(figma);
  const root = figdes.frame({ name: "Root", width: 400, height: 300 });
  figma.currentPage.appendChild(root);
  const child = figdes.rect({ parent: root, name: "R", width: 10, height: 10, widthSizing: "STRETCH" });
  assert.equal(child.width, 10);
  assert.equal(figdes.issues().some((i) => i.rule === "sizing" && String(i.message).includes("unknown sizing value")), true);
});

test("helper library: label, button, titledFrame, icon, dotGrid", async () => {
  const figma = scriptFigma();
  const figdes = createFigdesBuilder(figma);
  const root = figdes.frame({ name: "Root", width: 400, height: 300 });
  figma.currentPage.appendChild(root);

  const label = await figdes.label({ parent: root, text: "Supporting copy" });
  assert.equal(label.characters, "Supporting copy");
  assert.equal(label.fontSize, 13);

  const button = await figdes.button({ parent: root, text: "Ship it", x: 8, y: 8 });
  assert.equal(button.name, "Button");
  assert.equal(button.children.some((c) => c.name === "Label" && c.characters === "Ship it"), true);

  const card = await figdes.titledFrame({ parent: root, title: "Cluster", x: 8, y: 60, width: 200, height: 120 });
  // titledFrame returns the parts: { frame, title, body }, with title and body
  // already in the frame in header order.
  assert.equal(card.frame.children[0].name, "Title");
  assert.equal(card.frame.children[1].name, "Body");
  assert.equal(card.title.characters, "Cluster");

  const icon = figdes.icon("warning", { parent: root, x: 220, y: 8 });
  assert.equal(icon.name, "warning");
  assert.match(icon.vectorPaths[0].data, /^M[\d .,\-]+Z?/);

  // Phosphor bold library: relative/arc SVG data arrives normalised to
  // Figma's absolute-cubic grammar, scaled to the requested box.
  for (const name of ["search", "settings", "star", "home", "bell"]) {
    const glyph = figdes.icon(name, { parent: root, x: 8, y: 8, size: 24 });
    assert.equal(glyph.name, name);
    assert.equal(glyph.width, 24);
    const cmds = (glyph.vectorPaths[0].data.match(/[A-Za-z]/g) ?? []).join("");
    assert.match(cmds, /^[MLCQZ]+$/, `${name}: only absolute M/L/C/Q/Z survive, got ${cmds.slice(0, 40)}`);
  }

  const grid = figdes.dotGrid({ parent: root, x: 8, y: 200, columns: 4, rows: 3 });
  assert.equal(grid.children.length, 12);

  assert.throws(() => figdes.icon("starburst"), /Known icons/);
});

test("vector data is normalised before Figma sees it, and unusable data becomes an issue, not a crash", () => {
  const figma = scriptFigma();
  const figdes = createFigdesBuilder(figma);
  const v1 = figdes.vector("m 0 0 h 10 v 10 h -10 Z", { name: "Box" });
  // Only absolute M/L/C/Q/Z commands survive: relative forms, H/V/S/T
  // shorthand and arcs are all resolved or flattened before the assignment.
  const data = v1.vectorPaths[0].data;
  const commands = (data.match(/[A-Za-z]/g) ?? []).join("");
  assert.ok(commands.length > 0, `path data produced no commands: ${data}`);
  assert.ok([...commands].every((c) => "MLCQZ".includes(c)), data);
  assert.match(data, /^M/);

  const v2 = figdes.vector("M nonsense garbage", { name: "Broken" });
  assert.equal(v2.type, "VECTOR");
  assert.equal(figdes.issues().some((i) => i.rule === "vector"), true);
});

/* -------------------------------------------------------------------------- */
/* Defect 10 — render caps                                                      */
/* -------------------------------------------------------------------------- */

function renderScene(width, height, exportFn) {
  const scene = node({
    id: "nscene",
    type: "FRAME",
    name: "Screen",
    width,
    height,
    exportAsync: exportFn,
  });
  allNodes.set(scene.id, scene);
  return scene;
}

const { renderNode, renderBudget } = await import("../mcp-server/dist-test/render/render.js");

test("a tall node is clamped by the height cap, with the width shrunk to match", async () => {
  renderBudget.reset();
  renderScene(800, 9000, async ({ constraint }) => {
    const w = constraint.value;
    return new Uint8Array(Math.max(64, Math.round(w * (2048 / 9000) * 0.3)));
  });
  const result = await renderNode({ nodeId: "nscene", maxWidth: 1024, detail: "low" });
  assert.equal(result.height, 2048);
  assert.ok(result.width < 800, `width should shrink with height: ${result.width}`);
  assert.ok(result.capped.includes("height"), JSON.stringify(result.capped));
});

test("a measured byte overshoot triggers a sqrt-shrink retry that fits the cap", async () => {
  renderBudget.reset();
  renderScene(1200, 800, async ({ constraint }) => {
    // Dense content: bytes grow with the square of the requested width, so the
    // first export at 1024px lands above the 3MB cap and the retry must fit.
    const w = constraint.value;
    return new Uint8Array(Math.round(w * w * 4));
  });
  const result = await renderNode({ nodeId: "nscene", maxWidth: 1024, detail: "low" });
  assert.ok(result.byteLength <= 3_000_000, `byteLength ${result.byteLength} should fit the cap`);
  assert.ok(result.capped.includes("byte"), JSON.stringify(result.capped));
  assert.ok(result.width < 1024, `width should have shrunk: ${result.width}`);
});

test("an ordinary render reports no caps", async () => {
  renderBudget.reset();
  renderScene(600, 400, async ({ constraint }) => new Uint8Array(Math.round(constraint.value * 120)));
  const result = await renderNode({ nodeId: "nscene", maxWidth: 1024, detail: "low" });
  assert.equal(result.capped, undefined);
  assert.equal(result.height, 400);
});

/* -------------------------------------------------------------------------- */
/* Defects 8 & 12 — review rules: text-collision + radius off-scale             */
/* -------------------------------------------------------------------------- */

const { runRules } = await import("../mcp-server/dist-test/review/rules.js");

function textNode(id, parentId, x, y, w, h, content) {
  return {
    id, parentId, type: "TEXT", name: content, depth: 2,
    x, y, w, h, visible: true, defaultNamed: false, zIndex: 0,
    text: { content, length: content.length, truncated: false, size: 14, family: "Inter", style: "Regular", color: "#242521", styled: true },
  };
}

function rulesMetrics(nodes) {
  return {
    scope: `Frame 'Root' (${nodes.length} nodes)`,
    target: "root",
    nodeCount: nodes.length,
    truncated: false,
    scanBudget: 500,
    scan: { pageLoads: 0, pagesCached: true },
    nodes,
  };
}

test("text over text in different subtrees is reported as a collision", () => {
  const nodes = [
    { id: "root", parentId: null, type: "FRAME", name: "Root", depth: 0, x: 0, y: 0, w: 400, h: 300, visible: true, defaultNamed: false, zIndex: 0 },
    { id: "cardA", parentId: "root", type: "FRAME", name: "Card A", depth: 1, x: 0, y: 0, w: 200, h: 100, visible: true, defaultNamed: false, zIndex: 0 },
    { id: "cardB", parentId: "root", type: "FRAME", name: "Card B", depth: 1, x: 40, y: -10, w: 200, h: 100, visible: true, defaultNamed: false, zIndex: 1 },
    textNode("labelA", "cardA", 0, 0, 100, 60, "CPU Temperature"),
    textNode("valueB", "cardB", 10, 67, 100, 20, "MEMORY TOO LOW"),
  ];
  const findings = runRules(rulesMetrics(nodes), "review").filter((f) => f.rule === "text-collision");
  assert.equal(findings.length, 1, JSON.stringify(runRules(rulesMetrics(nodes), "review").map((f) => f.rule)));
  const f = findings[0];
  // Composed boxes: labelA at root(0,0,100,60); valueB at cardB(40,-10)+(10,67) = (50,57,100,20).
  // Overlap 50x3px, both axes past the 1px graze floor → 150px² over the covered
  // box's 2000px² = coverage 0.075 → below the 0.15 serious bar → minor.
  assert.equal(f.severity, "minor");
  assert.ok(f.nodeIds.includes("labelA") && f.nodeIds.includes("valueB"));
  assert.equal(f.evidenceType, "geometry");
  // Guidance-only: the rule advises, it never auto-fixes.
  assert.equal(f.suggestedOperations, undefined);
  assert.ok(String(f.guidance).length > 0);
});

test("a collision that swallows the covered text is serious; no overlap means no finding", () => {
  // cardB at (0, 0), valueB local (50, 10) → valueB at root (50, 10, 100, 20):
  // overlap 50x10 over 2000 = 0.25 → serious.
  const seriousNodes = [
    { id: "root", parentId: null, type: "FRAME", name: "Root", depth: 0, x: 0, y: 0, w: 400, h: 300, visible: true, defaultNamed: false, zIndex: 0 },
    { id: "cardA", parentId: "root", type: "FRAME", name: "Card A", depth: 1, x: 0, y: 0, w: 280, h: 140, visible: true, defaultNamed: false, zIndex: 0 },
    { id: "cardB", parentId: "root", type: "FRAME", name: "Card B", depth: 1, x: 0, y: 0, w: 260, h: 120, visible: true, defaultNamed: false, zIndex: 1 },
    textNode("labelA2", "cardA", 0, 0, 100, 20, "Host name"),
    textNode("valueB2", "cardB", 50, 10, 100, 20, "Rack 47 storage"),
  ];
  const serious = runRules(rulesMetrics(seriousNodes), "review").filter((f) => f.rule === "text-collision");
  assert.equal(serious.length, 1);
  assert.equal(serious[0].severity, "serious");

  // Same layers but cardB moved clear → no pixel overlap → nothing.
  const apartNodes = seriousNodes.map((n) =>
    n.id === "cardB" ? { ...n, x: 300 } : n,
  );
  const apart = runRules(rulesMetrics(apartNodes), "review").filter((f) => f.rule === "text-collision");
  assert.equal(apart.length, 0);
});

test("same-parent text overlap stays with the sibling rule; different frames are not compared", () => {
  // Two overlapping TEXT nodes sharing a parent: sibling-region-overlap's case.
  const nodes = [
    { id: "root", parentId: null, type: "FRAME", name: "Root", depth: 0, x: 0, y: 0, w: 400, h: 300, visible: true, defaultNamed: false, zIndex: 0 },
    { id: "cardA", parentId: "root", type: "FRAME", name: "Card A", depth: 1, x: 0, y: 0, w: 280, h: 140, visible: true, defaultNamed: false, zIndex: 0 },
    { id: "cardB", parentId: "root", type: "FRAME", name: "Card B", depth: 1, x: 0, y: 0, w: 260, h: 120, visible: true, defaultNamed: false, zIndex: 1 },
    textNode("labelS", "cardA", 0, 0, 100, 20, "First"),
    textNode("valueS", "cardB", 50, 10, 100, 20, "Second"),
  ];
  const findings = runRules(rulesMetrics(nodes), "review");
  // Different parents (cardA vs cardB) — the text-collision rule's job, kept.
  assert.equal(findings.some((f) => f.rule === "text-collision"), true);
  // Same-parent pair in one family:
  const sameParent = [
    { id: "root", parentId: null, type: "FRAME", name: "Root", depth: 0, x: 0, y: 0, w: 400, h: 300, visible: true, defaultNamed: false, zIndex: 0 },
    textNode("t1", "root", 0, 0, 100, 20, "One"),
    textNode("t2", "root", 50, 10, 100, 20, "Two"),
  ];
  const out = runRules(rulesMetrics(sameParent), "review");
  assert.equal(out.some((f) => f.rule === "text-collision"), false);
  assert.equal(out.some((f) => f.rule === "sibling-region-overlap"), true);
});

test("chains cut at the same scan root are comparable; the real overlap is caught", () => {
  // Both text chains climb outer1/outer2 then root, and are cut at the scan
  // root's parent (the same unknown ancestor), so the composed boxes share one
  // reference frame and the genuine 60x15px overlap must be caught.
  const nodes = [
    { id: "outer1", parentId: "root", type: "FRAME", name: "Outer One", depth: 1, x: 0, y: 0, w: 300, h: 300, visible: true, defaultNamed: false, zIndex: 0 },
    { id: "outer2", parentId: "root", type: "FRAME", name: "Outer Two", depth: 1, x: 0, y: 0, w: 300, h: 300, visible: true, defaultNamed: false, zIndex: 1 },
    { id: "root", parentId: null, type: "FRAME", name: "Root", depth: 0, x: 0, y: 0, w: 400, h: 300, visible: true, defaultNamed: false, zIndex: 0 },
    textNode("aX", "outer1", 0, 0, 100, 20, "Alpha"),
    textNode("aY", "outer2", 40, 5, 100, 20, "Beta"),
  ];
  const out = runRules(rulesMetrics(nodes), "review");
  assert.equal(out.some((f) => f.rule === "text-collision"), true);
});

test("radius: a lone radius-bearing child among siblings is now flagged", () => {
  // Two children, only one of them radius-bearing: the old comparison gates
  // needed two differing values before they would run, so this stayed silent.
  const nodes = [
    { id: "card", parentId: null, type: "FRAME", name: "Card", depth: 0, x: 0, y: 0, w: 300, h: 200, visible: true, defaultNamed: false, zIndex: 0 },
    { id: "kid", parentId: "card", type: "FRAME", name: "Avatar", depth: 1, x: 0, y: 0, w: 100, h: 50, visible: true, defaultNamed: false, zIndex: 0, radius: 13 },
    { id: "body", parentId: "card", type: "FRAME", name: "Body", depth: 1, x: 0, y: 60, w: 100, h: 80, visible: true, defaultNamed: false, zIndex: 1 },
  ];
  const out = runRules(rulesMetrics(nodes), "review").filter((f) => f.rule === "radius-inconsistency");
  assert.equal(out.length, 1, JSON.stringify(out.map((f) => f.rule)));
  assert.equal(out[0].evidence.kind, "off-scale");
  assert.ok(out[0].title.includes("13px"));
  assert.ok(out[0].title.includes("scale"));
  // The fix lands on the scale: nearest step to 13 is 12.
  assert.equal(out[0].suggestedOperations[0]?.radius, 12);
});

test("radius: a homogeneous group that is entirely off-scale is flagged", () => {
  const nodes = [
    { id: "deck", parentId: null, type: "FRAME", name: "Deck", depth: 0, x: 0, y: 0, w: 400, h: 300, visible: true, defaultNamed: false, zIndex: 0 },
    ...["a", "b", "c"].map((id, i) => ({ id, parentId: "deck", type: "FRAME", name: `Card ${i}`, depth: 1, x: i * 20, y: 0, w: 100, h: 60, visible: true, defaultNamed: false, zIndex: i, radius: 7 })),
  ];
  const out = runRules(rulesMetrics(nodes), "review").filter((f) => f.rule === "radius-inconsistency");
  assert.equal(out.length, 1);
  assert.equal(out[0].evidence.kind, "off-scale");
  assert.ok(out[0].title.includes("7px"));
  // Left alone, snapping to 8 keeps the whole group on the scale.
  assert.ok(out[0].suggestedOperations.every((op) => op.radius === 8));
});

test("radius: circles keep their exemption; on-scale sibling divergence still behaves as before", () => {
  const circles = [
    { id: "row", parentId: null, type: "FRAME", name: "Row", depth: 0, x: 0, y: 0, w: 300, h: 60, visible: true, defaultNamed: false, zIndex: 0 },
    { id: "d1", parentId: "row", type: "ELLIPSE", name: "Dot 1", depth: 1, x: 0, y: 0, w: 10, h: 10, visible: true, defaultNamed: false, zIndex: 0, radius: 5 },
    { id: "d2", parentId: "row", type: "ELLIPSE", name: "Dot 2", depth: 1, x: 20, y: 0, w: 10, h: 10, visible: true, defaultNamed: false, zIndex: 1, radius: 5 },
  ];
  assert.equal(runRules(rulesMetrics(circles), "review").some((f) => f.rule === "radius-inconsistency"), false);

  // One circle among a group that otherwise diverges: the circle stays exempt.
  const withCircle = [
    ...circles.map((n) => ({ ...n })),
    { id: "d3", parentId: "row", type: "FRAME", name: "Pill Card", depth: 1, x: 40, y: 0, w: 100, h: 20, visible: true, defaultNamed: false, zIndex: 2, radius: 999 },
    { id: "d4", parentId: "row", type: "FRAME", name: "Card", depth: 1, x: 60, y: 0, w: 100, h: 40, visible: true, defaultNamed: false, zIndex: 3, radius: 12 },
  ];
  // 999 (>= full) and 12 are both on the scale → no finding.
  assert.equal(runRules(rulesMetrics(withCircle), "review").some((f) => f.rule === "radius-inconsistency"), false);

  // Legacy sibling-divergence case, all values on the scale: 4px majority + one
  // 12px card — a hierarchy decision, reported as minor, proposed to the majority.
  const divergent = [
    { id: "panel", parentId: null, type: "FRAME", name: "Panel", depth: 0, x: 0, y: 0, w: 300, h: 200, visible: true, defaultNamed: false, zIndex: 0 },
    { id: "s1", parentId: "panel", type: "FRAME", name: "S1", depth: 1, x: 0, y: 0, w: 60, h: 40, visible: true, defaultNamed: false, zIndex: 0, radius: 4 },
    { id: "s2", parentId: "panel", type: "FRAME", name: "S2", depth: 1, x: 80, y: 0, w: 60, h: 40, visible: true, defaultNamed: false, zIndex: 1, radius: 4 },
    { id: "s3", parentId: "panel", type: "FRAME", name: "S3", depth: 1, x: 160, y: 0, w: 60, h: 40, visible: true, defaultNamed: false, zIndex: 2, radius: 12 },
  ];
  const out = runRules(rulesMetrics(divergent), "review").filter((f) => f.rule === "radius-inconsistency");
  assert.equal(out.length, 1);
  assert.equal(out[0].evidence.kind, "sibling-divergence");
  assert.equal(out[0].severity, "minor");
  assert.ok(out[0].suggestedOperations.every((op) => op.radius === 4));
});

/* -------------------------------------------------------------------------- */
/* Defect 1 — build gates: refusal over different-commit evidence               */
/* -------------------------------------------------------------------------- */

const { TOOLS } = await import("../mcp-server/dist-test/tools/tools.js");

function fakeRegistry(session) {
  return { resolve: () => session, resolveForAnnotation: () => session };
}

test("review_design refuses INDETERMINATE on a different-commit plugin pair without touching it", async () => {
  let contacted = false;
  const session = {
    id: "s31r", build: "deadbeef-dirty", fileKey: "FK", fileName: "F",
    request: async () => { contacted = true; return {}; },
  };
  const def = TOOLS.find((t) => t.name === "review_design");
  const out = await def.handler({ sessionId: "s31r", target: "12:3" }, fakeRegistry(session));
  assert.equal(contacted, false, "the plugin must not be contacted for a refused review");
  assert.equal(out.verdict, "INDETERMINATE");
  assert.equal(out.findings.length, 0);
  assert.equal(out.reviewedNodes, 0);
  assert.match(out.evidence.reason, /^Refused, not failed:/);
  assert.match(out.evidence.reason, /Build mismatch/);
  assert.ok(typeof out.howToProceed === "string" && out.howToProceed.length > 0);
});

test("critique_visual's live path refuses on a different-commit pair", async () => {
  const session = {
    id: "s31c", build: "deadbeef-dirty", fileKey: "FK", fileName: "F",
    request: async () => { throw new Error("must not be contacted"); },
  };
  const def = TOOLS.find((t) => t.name === "critique_visual");
  const out = await def.handler({ sessionId: "s31c", nodeId: "12:3", renderReviewed: true }, fakeRegistry(session));
  assert.equal(out.status, "refused");
  assert.equal(out.refusedBy, "build-compatibility");
  assert.equal(out.compatibility, "different-commit");
  assert.match(out.reason, /Build mismatch/);
  assert.ok(typeof out.howToProceed === "string" && out.howToProceed.length > 0);
});

/* -------------------------------------------------------------------------- */
/* Defect 1 — the warn-once state machine on Session                            */
/* -------------------------------------------------------------------------- */

const { Session } = await import("../mcp-server/dist-test/reliability/sessions.js");
import { buildCompatibility } from "../mcp-server/dist-test/tools/tools.js";

test("the notified-compatibility memo resets when the plugin build changes", () => {
  const s = new Session({ readyState: 1, OPEN: 1, on: () => {}, send: () => {} });
  assert.equal(s.buildCompatibilityNotified, null);
  s.register({ type: "register", fileKey: "FK", fileName: "F", pageId: "P", pageName: "P", selection: [], pluginVersion: "1", build: "abc123" });
  s.buildCompatibilityNotified = "different-commit";
  // Same stamp re-applied → the memo survives (the value did not change).
  s.applyState({ type: "state", pageId: "P", pageName: "P", selection: [], editorType: "figma", build: "abc123", at: Date.now() });
  assert.equal(s.buildCompatibilityNotified, "different-commit");
  // A changed stamp is a changed plugin → warn again in full.
  s.applyState({ type: "state", pageId: "P", pageName: "P", selection: [], editorType: "figma", build: "def456", at: Date.now() });
  assert.equal(s.buildCompatibilityNotified, null);
});

test("buildCompatibility compares stamps with the dirty suffix stripped", () => {
  assert.equal(buildCompatibility("d5df0a9", "d5df0a9"), "same-commit");
  assert.equal(buildCompatibility("d5df0a9", "d5df0a9-dirty"), "same-commit");
  assert.equal(buildCompatibility("d5df0a9", "badbuild"), "different-commit");
  assert.equal(buildCompatibility("d5df0a9", "unknown"), "unverifiable");
  assert.equal(buildCompatibility("d5df0a9", undefined), "unverifiable");
});

/* -------------------------------------------------------------------------- */
/* Defect 4 — aliasing + pagination                                             */
/* -------------------------------------------------------------------------- */

const { normalizeAliasedToolCall, structuredOnlyForRequest } = await import("../mcp-server/dist-test/mcp/mcp.js");

test("prefixed client tool names are remapped; unknown suffixes are left alone", () => {
  const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mcp__figma-design-agent__render_design", arguments: {} } };
  normalizeAliasedToolCall(body);
  assert.equal(body.params.name, "render_design");

  const body2 = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "mcp__my-server__figdes_use_figma", arguments: {} } };
  normalizeAliasedToolCall(body2);
  assert.equal(body2.params.name, "figdes_use_figma");

  const typo = { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "mcp__x__not_a_real_tool", arguments: {} } };
  normalizeAliasedToolCall(typo);
  assert.equal(typo.params.name, "mcp__x__not_a_real_tool");

  const bare = { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "figma_status", arguments: {} } };
  normalizeAliasedToolCall(bare);
  assert.equal(bare.params.name, "figma_status");

  const init = { jsonrpc: "2.0", id: 5, method: "initialize", params: {} };
  normalizeAliasedToolCall(init);
  assert.equal(init.method, "initialize");
});

test("structured-only output is opt-in (header wins over env), default off", () => {
  const saved = process.env.FIGDES_STRUCTURED_ONLY;
  try {
    delete process.env.FIGDES_STRUCTURED_ONLY;
    assert.equal(structuredOnlyForRequest({}), false, "default: full JSON in text content (text-only clients keep working)");
    assert.equal(structuredOnlyForRequest({ "x-figdes-structured-only": "true" }), true);
    assert.equal(structuredOnlyForRequest({ "x-figdes-structured-only": "false" }), false);
    process.env.FIGDES_STRUCTURED_ONLY = "1";
    assert.equal(structuredOnlyForRequest({}), true, "env opts the whole deployment in");
    assert.equal(structuredOnlyForRequest({ "x-figdes-structured-only": "false" }), false, "explicit per-request false wins over env");
    assert.equal(structuredOnlyForRequest({ "x-figdes-structured-only": ["1"] }), true);
  } finally {
    if (saved === undefined) delete process.env.FIGDES_STRUCTURED_ONLY;
    else process.env.FIGDES_STRUCTURED_ONLY = saved;
  }
});

const { runtimeCatalogue } = await import("../mcp-server/dist-test/runtime/tools.js");

test("runtime_primitives: bare call stays the full array; opts return a paged object", () => {
  const all = runtimeCatalogue();
  assert.ok(Array.isArray(all));
  assert.ok(all.length > 40);

  const paged = runtimeCatalogue({ limit: 5, offset: 0 });
  assert.equal(paged.total, all.length);
  assert.equal(paged.primitives.length, 5);
  assert.deepEqual(paged.next, { offset: 5 });

  const last = runtimeCatalogue({ limit: 5, offset: 40 });
  assert.equal(last.primitives.length, Math.max(0, Math.min(5, all.length - 40)));
  if (40 + last.primitives.length < all.length) {
    assert.deepEqual(last.next, { offset: 40 + last.primitives.length });
  } else {
    assert.equal(last.next, null);
  }

  const kind = all[0].kind;
  const filtered = runtimeCatalogue({ category: kind });
  assert.ok(filtered.primitives.length > 0);
  assert.equal(filtered.total, all.filter((p) => p.kind === kind).length);
});

/* -------------------------------------------------------------------------- */
/* Defect 3 — plan registry: rebuilds valid, builds noted, persisted            */
/* -------------------------------------------------------------------------- */

const { registerPlan, resolvePlan, notePlanBuild, resetPlanRegistry } = await import("../mcp-server/dist-test/plan/registry.js");
const { pickResolvedPlanId } = await import("../mcp-server/dist-test/tools/tools.js");

test("a plan stays valid across rebuilds; builds are noted, never consumed", () => {
  resetPlanRegistry();
  const plan = registerPlan({ fileKey: "FK31", primaryDecision: "device roster" });
  assert.ok(plan.planId.length > 0);
  assert.ok(resolvePlan(plan.planId, "FK31"));
  // A wrong file fails closed, resolved plans never do.
  assert.equal(resolvePlan(plan.planId, "OTHER"), null);

  assert.equal(notePlanBuild(plan.planId, "frame:1"), 1);
  // The plan is NOT invalidated by use — the second build re-resolves it.
  assert.ok(resolvePlan(plan.planId, "FK31"));
  assert.equal(notePlanBuild(plan.planId, "frame:1"), 2);
  const after = resolvePlan(plan.planId, "FK31");
  assert.equal(after.builds.length, 2);
  assert.deepEqual(after.builds.map((b) => b.rootFrameId), ["frame:1", "frame:1"]);
});

test("pickResolvedPlanId resolves only server-issued plan references", () => {
  resetPlanRegistry();
  const plan = registerPlan({ fileKey: "PK", primaryDecision: "x" });
  assert.equal(pickResolvedPlanId({ planId: plan.planId }, "PK"), plan.planId);
  assert.equal(pickResolvedPlanId({ planId: "plan-invented" }, "PK"), null);
  assert.equal(pickResolvedPlanId({ plan: { planId: plan.planId } }, "PK"), plan.planId);
  assert.equal(pickResolvedPlanId({ program: { planId: plan.planId } }, "PK"), plan.planId);
  assert.equal(pickResolvedPlanId({ planId: plan.planId }, "OTHER"), null);
  assert.equal(pickResolvedPlanId({}, "PK"), null);
});

test("a plan registry written under DESIGN_AGENT_JOB_DIR survives a restart (child processes)", () => {
  const dir = mkdtempSync(join(tmpdir(), "figdes-plan-registry-"));
  const registryUrl = pathToFileURL(join(process.cwd(), "mcp-server", "dist-test", "plan", "registry.js")).href;

  // 1st process: register under the env-configured dir, print the planId.
  const childA = [
    "import { registerPlan } from " + JSON.stringify(registryUrl) + ";",
    "const plan = registerPlan({ fileKey: 'FKEY', primaryDecision: 'persistence-probe' });",
    "process.stdout.write(plan.planId);",
  ].join("\n");

  try {
    const planId = execFileSync(process.execPath, ["--input-type=module", "-e", childA], {
      env: { ...process.env, DESIGN_AGENT_JOB_DIR: dir },
      encoding: "utf8",
    });
    assert.match(planId, /^plan-/);

    const file = join(dir, "plan-registry.json");
    assert.equal(existsSync(file), true);
    const snapshot = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(snapshot.version, 1);
    assert.equal(snapshot.plans.length, 1);
    assert.equal(snapshot.plans[0].planId, planId);

    // 2nd process: fresh boot reads the file, notes a build, flushes.
    const childB = [
      "import { resolvePlan, notePlanBuild } from " + JSON.stringify(registryUrl) + ";",
      "const found = resolvePlan(process.env.PLAN_ID, 'FKEY');",
      "if (!found) { process.stdout.write('NOT RESOLVED'); process.exit(1); }",
      "notePlanBuild(process.env.PLAN_ID, 'frame:root-1');",
      "process.stdout.write('boot:' + found.primaryDecision);",
    ].join("\n");
    const boot = execFileSync(process.execPath, ["--input-type=module", "-e", childB], {
      env: { ...process.env, DESIGN_AGENT_JOB_DIR: dir, PLAN_ID: planId },
      encoding: "utf8",
    });
    assert.equal(boot, "boot:persistence-probe");

    // 3rd process: the noted build survived the flush of the second.
    const childC = [
      "import { resolvePlan } from " + JSON.stringify(registryUrl) + ";",
      "const p = resolvePlan(process.env.PLAN_ID, 'FKEY');",
      "process.stdout.write(JSON.stringify({ builds: p.builds.length, frame: p.builds[0].rootFrameId }));",
    ].join("\n");
    const final = execFileSync(process.execPath, ["--input-type=module", "-e", childC], {
      env: { ...process.env, DESIGN_AGENT_JOB_DIR: dir, PLAN_ID: planId },
      encoding: "utf8",
    });
    const parsed = JSON.parse(final);
    assert.equal(parsed.builds, 1);
    assert.equal(parsed.frame, "frame:root-1");

    // The flush was atomic: no temp file left behind.
    assert.equal(existsSync(file + ".tmp"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
