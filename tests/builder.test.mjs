/**
 * figdes builder tests (quality-reliability P0).
 *
 * `connect()` computed absolute centers but positioned the line before
 * appending it, so absolute values were reinterpreted as parent-local and
 * every connector parked far outside its field — invisible edges reported as
 * overflow on a correct-looking screen. These tests pin append-then-position
 * with a faithful fake Figma API.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFigdesBuilder } from "../mcp-server/dist-test/builder/builder.js";

test("animate writes and verifies editable keyframes without rewriting on a retry", () => {
  const figma = fakeFigma();
  const root = node({ parent: figma.currentPage });
  let timeline = { id: "timeline", duration: 0.1 };
  let mutations = 0;
  const layer = node({
    parent: root,
    manualKeyframeTracks: { ROTATION: { id: "keep-me" } },
    setTimelineDuration(id, duration) { timeline = { id, duration }; },
    applyManualKeyframeTrack({ name }, track) {
      this.manualKeyframeTracks[name] = {
        id: track.id ?? "opacity-track",
        baseValue: track.baseValue ?? { type: "FLOAT", value: 1 },
        keyframes: track.keyframes.map((keyframe, index) => ({ id: `frame-${index}`, ...keyframe })),
      };
    },
  });
  Object.defineProperty(layer, "timelines", { get: () => [timeline] });
  const builder = createFigdesBuilder(figma, { noteMutation: () => mutations++ });
  const opts = {
    property: "OPACITY",
    keyframes: [{ timeMs: 0, value: 0 }, { timeMs: 240, value: 1, easing: "EASE_OUT" }],
  };
  const firstRun = builder.animate(layer, opts);
  assert.deepEqual(firstRun.mutatedNodeIds, [layer.id]);
  assert.equal(firstRun.timelineDurationMs, 240);
  assert.deepEqual(layer.manualKeyframeTracks.OPACITY.keyframes[1], {
    id: "frame-1", timelinePosition: 0.24, value: { type: "FLOAT", value: 1 }, easing: { type: "EASE_OUT" },
  });
  assert.equal(layer.manualKeyframeTracks.ROTATION.id, "keep-me");
  assert.deepEqual(builder.animate(layer, opts).mutatedNodeIds, []);
  assert.equal(mutations, 2);

  const update = { ...opts, keyframes: [{ timeMs: 0, value: 0.25 }, opts.keyframes[1]] };
  assert.throws(() => builder.animate(layer, update), /already has an? OPACITY track/);
  builder.animate(layer, { ...update, replaceExisting: true });
  assert.equal(layer.manualKeyframeTracks.OPACITY.id, "opacity-track");
  assert.equal(layer.manualKeyframeTracks.OPACITY.keyframes[0].value.value, 0.25);
});

test("animate rejects unsupported hosts, invalid values and read-only writes", () => {
  const figma = fakeFigma();
  const layer = node({ parent: node({ parent: figma.currentPage }) });
  const builder = createFigdesBuilder(figma);
  const opts = { property: "OPACITY", keyframes: [{ timeMs: 0, value: 0 }, { timeMs: 150, value: 1 }] };
  assert.throws(() => builder.animate(layer, opts), /Figma Motion is unavailable/);
  assert.throws(() => builder.animate(layer, { ...opts, keyframes: [{ timeMs: 0, value: -1 }, opts.keyframes[1]] }), /Opacity must/);
  assert.throws(() => builder.animate(node({ parent: figma.currentPage }), opts), /inside a top-level frame/);
  assert.throws(() => createFigdesBuilder(figma, { readonlyMode: true }).animate(layer, opts), /readonly/);
});

test("motion sequences preflight the whole batch and write staggered native tracks", () => {
  const figma = fakeFigma();
  const root = node({ parent: figma.currentPage });
  let timeline = { id: "motion", duration: 0.05 };
  const trackLayer = () => {
    const layer = node({
      parent: root,
      opacity: 0.8,
      manualKeyframeTracks: {},
      setTimelineDuration(id, duration) { timeline = { id, duration }; },
      applyManualKeyframeTrack({ name }, track) {
        this.manualKeyframeTracks[name] = { id: name, baseValue: { type: "FLOAT", value: 0 }, keyframes: track.keyframes };
      },
    });
    Object.defineProperty(layer, "timelines", { get: () => [timeline] });
    return layer;
  };
  const builder = createFigdesBuilder(figma);
  const a = trackLayer();
  const b = trackLayer();
  const options = { preset: "rise-in", durationMs: 200, staggerMs: 60 };
  builder.animate(b, { property: "TRANSLATION_Y", keyframes: [{ timeMs: 0, value: 25 }, { timeMs: 100, value: 0 }] });
  assert.throws(() => builder.animateSequence([a, b], options), /already has a TRANSLATION_Y track/);
  assert.deepEqual(a.manualKeyframeTracks, {}, "the first layer was untouched when a later layer had a conflict");

  const sequence = builder.animateSequence([a, b], { ...options, replaceExisting: true });
  assert.deepEqual(sequence.mutatedNodeIds, [a.id, b.id]);
  assert.equal(sequence.trackCount, 4);
  assert.equal(sequence.timelineDurationMs, 260);
  assert.equal(b.manualKeyframeTracks.OPACITY.keyframes[0].timelinePosition, 0.06);
  assert.equal(b.manualKeyframeTracks.OPACITY.keyframes[1].value.value, 0.8);
  assert.deepEqual(builder.animateSequence([a, b], options).mutatedNodeIds, []);

  const reduced = trackLayer();
  builder.animateSequence([reduced], { ...options, reducedMotion: true });
  assert.deepEqual(Object.keys(reduced.manualKeyframeTracks), ["OPACITY"]);
  assert.equal(reduced.manualKeyframeTracks.OPACITY.keyframes[1].timelinePosition, 0.12);
});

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
    resize(w, h) { n.width = w; n.height = h; },
    ...over,
  };
  Object.defineProperty(n, "absoluteBoundingBox", {
    configurable: true,
    get() {
      let x = n.x ?? 0, y = n.y ?? 0;
      let p = n.parent;
      while (p) { x += p.x ?? 0; y += p.y ?? 0; p = p.parent; }
      return { x, y, width: n.width ?? 0, height: n.height ?? 0 };
    },
  });
  return n;
}

function fakeFigma() {
  const page = node({ id: "PAGE", type: "PAGE", name: "Page", width: 3000, height: 2000 });
  return {
    currentPage: page,
    createFrame: () => node({ type: "FRAME", name: "Frame" }),
    createComponent: () => node({ type: "COMPONENT", name: "Component" }),
    createLine: () => node({ type: "LINE", name: "Line", width: 1, height: 0 }),
    loadFontAsync: async () => {},
  };
}

test("native frames and components flow by default while explicit positions stay absolute", () => {
  const figma = fakeFigma();
  const builder = createFigdesBuilder(figma);
  const root = builder.frame({ width: 400, gap: 16, padding: 24 });
  const card = builder.component({ parent: root, widthSizing: "FILL" });
  const overlay = builder.frame({ parent: root, x: 10, y: 20, layout: "free" });
  assert.equal(root.layoutMode, "VERTICAL");
  assert.equal(root.primaryAxisSizingMode, "AUTO");
  assert.equal(root.itemSpacing, 16);
  assert.equal(root.paddingTop, 24);
  assert.equal(card.layoutMode, "VERTICAL");
  assert.equal(card.layoutSizingHorizontal, "FILL");
  assert.notEqual(card.layoutPositioning, "ABSOLUTE");
  assert.equal(overlay.layoutPositioning, "ABSOLUTE");
  assert.equal(overlay.x, 10);
  assert.equal(overlay.y, 20);
  assert.equal(overlay.layoutMode, undefined);
});

test("connect lands the line at parent-local coordinates inside its field", () => {
  const figma = fakeFigma();
  const figdes = createFigdesBuilder(figma);
  // Root far from the page origin, like a real file with prior screens.
  const root = figdes.frame({ name: "Root", x: 1560, y: 0, width: 1440, height: 900 });
  figma.currentPage.appendChild(root);
  const map = figdes.frame({ name: "Map", parent: root, x: 256, y: 112, width: 824, height: 600 });
  const a = figdes.frame({ name: "A", parent: map, x: 44, y: 254, width: 150, height: 92 });
  const b = figdes.frame({ name: "B", parent: map, x: 304, y: 100, width: 160, height: 92 });

  const line = figdes.connect(a, b, { parent: map });

  assert.equal(line.parent, map, "line is parented to the field");
  // Hub center rel-to-map: (44+75, 254+46) = (119, 300). Absolute would be 1935.
  assert.ok(Math.abs(line.x - 119) < 1, `line x is parent-local, got ${line.x}`);
  assert.ok(Math.abs(line.y - 300) < 1, `line y is parent-local, got ${line.y}`);
  const inside =
    line.x >= -0.5 && line.y >= -0.5 &&
    line.x <= map.width && line.y <= map.height;
  assert.ok(inside, "connector starts inside its field");
});

test("connect without an explicit parent uses page coordinates", () => {
  const figma = fakeFigma();
  const figdes = createFigdesBuilder(figma);
  const a = figdes.frame({ name: "A", x: 100, y: 100, width: 50, height: 50 });
  figma.currentPage.appendChild(a);
  const b = figdes.frame({ name: "B", x: 300, y: 100, width: 50, height: 50 });
  figma.currentPage.appendChild(b);
  const line = figdes.connect(a, b);
  assert.equal(line.parent, figma.currentPage);
  assert.ok(Math.abs(line.x - 125) < 1 && Math.abs(line.y - 125) < 1, `page-level line starts at the midpoint origin, got ${line.x},${line.y}`);
});
