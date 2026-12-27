/**
 * Figma UI bundle invariants.
 *
 * The iframe script looks its elements up at module top level, so one wrong id
 * throws before anything runs and the panel sits on "Loading..." with only the
 * watchdog message to show for it. That is exactly what happened with #chips:
 * the script asked for an id the HTML never defined.
 *
 * These checks run against sources, not dist, so they work without a Figma
 * build and fail with the missing id named.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";

const uiTs = readFileSync(new URL("../figma-plugin/ui/ui.ts", import.meta.url), "utf8");
const html = readFileSync(new URL("../figma-plugin/ui/index.html", import.meta.url), "utf8");

function idsInJs(source) {
  const found = new Set();
  for (const match of source.matchAll(/\bel\s*<\s*[^>]*>\s*\(\s*"([^"]+)"\s*\)/g)) found.add(match[1]);
  for (const match of source.matchAll(/getElementById\(\s*"([^"]+)"\s*\)/g)) found.add(match[1]);
  return found;
}

function idsInHtml(source) {
  const found = new Set();
  for (const match of source.matchAll(/\sid="([^"]+)"/g)) found.add(match[1]);
  return found;
}

test("every element the UI script addresses exists in the HTML", () => {
  const wanted = idsInJs(uiTs);
  const present = idsInHtml(html);

  assert.ok(wanted.size > 0, "expected to find at least one element lookup in ui.ts");
  for (const id of wanted) {
    assert.equal(present.has(id), true, `ui.ts addresses #${id}, but index.html has no element with that id`);
  }
});

test("the HTML keeps the single bundle placeholder the build inlines", () => {
  const placeholders = html.match(/<script\s+src="\.\/ui\.js"><\/script>/g) ?? [];
  assert.equal(placeholders.length, 1, "index.html must contain exactly one <script src=\"./ui.js\"></script> placeholder");
});

test("the panel stays minimal: no agent-action widgets", () => {
  // The panel is a status light, not a workbench. Selection readouts, context
  // copy buttons and design-system dashboards were tried and removed: ChatGPT
  // already has that data through its tools, so duplicating it here only added
  // code paths that could break the one thing the panel must do - connect.
  for (const id of ["copy-context", "copy-ids", "context", "context-line", "actions-note", "selection", "swatches", "contrast", "refresh", "session"]) {
    assert.equal(html.includes(`id="${id}"`), false, `index.html must not define #${id}`);
    assert.equal(uiTs.includes(`"${id}"`), false, `ui.ts must not reference #${id}`);
  }
});

test("the progress indicator is wired end to end", () => {
  // The one exception to minimalism: a slim bar that narrates a landing build.
  // Without it a large program applies silently and the screen appears all at
  // once; these three ids are the whole feature.
  for (const id of ["progress", "progress-bar", "progress-label"]) {
    assert.equal(html.includes(`id="${id}"`), true, `index.html must define #${id}`);
    assert.equal(uiTs.includes(`"${id}"`), true, `ui.ts must address #${id}`);
  }
});

test("the live stream is wired: activity line plus preview thumbnail", () => {
  // Agent activity and render previews stream into the panel as they happen.
  // Text is assigned, never interpolated: activity lines describe tool calls,
  // and tool output is untrusted the same way layer names are.
  for (const id of ["activity", "preview"]) {
    assert.equal(html.includes(`id="${id}"`), true, `index.html must define #${id}`);
    assert.equal(uiTs.includes(`"${id}"`), true, `ui.ts must address #${id}`);
  }
  assert.equal(uiTs.includes("renderNotify"), true, "notifications need a dedicated renderer");
  assert.equal(uiTs.includes("textContent = msg.text"), true, "activity text must be assigned, not interpolated");
});

test("the build stamp travels in the panel's handshake frames", () => {
  // The server records the plugin build from register/state frames
  // (sessions.ts). figma_status probes the stamp live for its own display,
  // but the per-transaction build-compatibility annotation reads only the
  // session record — a register without `build` left every per-tx response
  // "unverifiable" while figma_status showed same-commit (measured live on
  // the issue-22 loop). ui/transport.ts already did this; the panel must
  // match it in all three frames: register, cached heartbeat state, fresh
  // state.
  assert.equal(
    uiTs.includes("...(status.build ? { build: status.build } : {})"),
    true,
    "register must carry the build stamp",
  );
  assert.equal(
    uiTs.includes("...(cached.build ? { build: cached.build } : {})"),
    true,
    "the cached heartbeat state must carry the stamp",
  );
  assert.equal(
    uiTs.includes("...(s.build ? { build: s.build } : {})"),
    true,
    "the fresh state frame must carry the stamp",
  );
});

test("the iframe uses the saved secret and reconnects after deploys", async () => {
  const sockets = [];
  const timers = new Map();
  const listeners = new Map();
  const posted = [];
  const elements = new Map();
  const makeElement = () => ({ addEventListener() {}, prepend() {}, childElementCount: 0 });
  let nextTimer = 0;

  class Socket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    readyState = Socket.CONNECTING;
    sent = [];

    constructor(url) {
      this.url = new URL(url);
      sockets.push(this);
    }

    send(message) {
      this.sent.push(JSON.parse(message));
    }

    close(code, reason) {
      this.readyState = Socket.CLOSED;
      this.onclose({ code, reason });
    }
  }

  runInNewContext(transformSync(uiTs, { loader: "ts", format: "iife" }).code, {
    WebSocket: Socket,
    URLSearchParams,
    parent: { postMessage: ({ pluginMessage }) => posted.push(pluginMessage) },
    document: {
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, makeElement());
        return elements.get(id);
      },
      createElement: makeElement,
      addEventListener() {},
    },
    window: {
      addEventListener: (type, callback) => listeners.set(type, callback),
      requestAnimationFrame() {},
      setTimeout(callback, delay) {
        timers.set(++nextTimer, { callback, delay });
        return nextTimer;
      },
      clearTimeout: (id) => timers.delete(id),
      setInterval() {},
    },
  });

  const fromMain = (pluginMessage) => listeners.get("message")({ data: { pluginMessage } });
  const secret = "saved & encoded+secret";
  fromMain({ kind: "server-config", url: "https://figdes.onrender.com", secret, pluginVersion: "test" });

  async function register(socket) {
    assert.equal(socket.url.protocol, "wss:");
    assert.equal(socket.url.pathname, "/ws");
    assert.equal(socket.url.searchParams.get("secret"), secret);
    socket.readyState = Socket.OPEN;
    socket.onopen();
    const request = posted.at(-1);
    assert.equal(request.tool, "figma_status");
    fromMain({ kind: "response", requestId: request.requestId, ok: true, data: { fileName: "Test file" } });
    await Promise.resolve();
    assert.equal(socket.sent[0].type, "register");
    assert.equal(socket.sent[0].secret, secret);
    socket.onmessage({ data: JSON.stringify({ type: "welcome", sessionId: "test-session" }) });
    assert.equal(elements.get("conn-text").textContent, "Connected");
  }

  function retry() {
    const timer = [...timers].find(([, entry]) => entry.delay === 1000);
    assert.ok(timer, "a registered connection should retry after one second");
    timers.delete(timer[0]);
    timer[1].callback();
    return sockets.at(-1);
  }

  const first = sockets[0];
  await register(first);
  first.close(1001, "server shutdown");
  const second = retry();
  assert.notEqual(second, first);
  await register(second);

  // A panel can be rebuilt before the server receives the fix.
  second.onmessage({ data: JSON.stringify({ type: "disconnect", reason: "The Design Agent server is shutting down." }) });
  const third = retry();
  assert.notEqual(third, second);
  await register(third);
});
