/**
 * Native Figma Plugin API executor.
 *
 * The raw API is available for maximum expressiveness, while the injected
 * \`figdes\` builder provides a safer, higher-level composition layer.
 *
 * Important: JavaScript promises cannot be forcibly cancelled in the Figma
 * plugin main thread. The timeout below is therefore a watchdog: on expiry we
 * wait for the in-flight script to settle before rolling back. That prevents
 * the old "timeout -> rollback -> late mutation" race.
 */
import {
  beginNativeTransaction,
  commitNativeTransaction,
  commitPartialNativeTransaction,
  noteMutation,
  rollbackNativeTransaction,
} from "./transaction";
import { createFigdesBuilder, type BuilderHooks } from "./builder";

const MAX_SCRIPT_SIZE = 160_000;
const MAX_EXECUTION_MS = 300_000;
interface ScriptPayload {
  script?: unknown;
  transactionId?: unknown;
  readonly?: unknown;
  timeoutMs?: unknown;
  /** Opt-in: when true, a FAILING mutating script keeps the work it completed
   * (commit instead of rollback) and reports status "transaction-partial". */
  partialCommit?: unknown;
}

function serializable(value: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
  if (value === undefined || value === null) return value;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (depth > 8) return "[truncated]";
  if (Array.isArray(value)) {
    let items: unknown[];
    try {
      items = (value as unknown[]).slice(0, 500);
    } catch {
      // Proxy-backed Figma arrays can refuse slicing; report instead of throw.
      return "[unserializable array]";
    }
    return items.map((item) => serializable(item, seen, depth + 1));
  }
  if (typeof value === "object") {
    if (seen.has(value as object)) return "[circular]";
    seen.add(value as object);

    const object = value as Record<string, unknown>;
    if (typeof object.id === "string" && typeof object.type === "string") {
      const node = value as {
        id: string; type: string; name?: string; x?: number; y?: number; width?: number; height?: number;
      };
      return {
        id: node.id,
        type: node.type,
        ...(node.name !== undefined ? { name: node.name } : {}),
        ...(node.x !== undefined ? { x: node.x } : {}),
        ...(node.y !== undefined ? { y: node.y } : {}),
        ...(node.width !== undefined ? { width: node.width } : {}),
        ...(node.height !== undefined ? { height: node.height } : {}),
      };
    }

    let entries: [string, unknown][];
    try {
      // Object.entries on Figma's dynamic-page proxy throws
      // "cannot convert to object" for some live values — guard it.
      entries = Object.entries(object).slice(0, 500);
    } catch {
      return "[unserializable object]";
    }
    const out: Record<string, unknown> = {};
    for (const [key, child] of entries) {
      out[key] = serializable(child, seen, depth + 1);
    }
    return out;
  }
  return String(value);
}

function rollbackResult(transactionId: string, error: unknown): Record<string, unknown> {
  const message = error instanceof Error ? error.message : String(error);
  try {
    const rollback = rollbackNativeTransaction(transactionId);
    return {
      status: "failed",
      transactionId,
      rolledBack: rollback.rolledBack === true,
      error: {
        code: "FIGMA_API_ERROR",
        message,
        recovery: "Inspect the returned error, fix the script, and retry. Failed mutating scripts are rolled back.",
      },
      rollback,
    };
  } catch (rollbackError) {
    return {
      status: "failed",
      transactionId,
      rolledBack: false,
      error: {
        code: "FIGMA_API_ERROR",
        message,
        recovery: "Rollback failed. Inspect the current canvas before retrying.",
      },
      rollbackError: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
    };
  }
}

function clampTimeout(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return MAX_EXECUTION_MS;
  return Math.max(5_000, Math.min(MAX_EXECUTION_MS, Math.floor(value)));
}

/**
 * Observes raw-API mutations without ever proxying Figma's API.
 *
 * The `figdes` builder reports exact counts through noteMutation, but a raw
 * `figma.*` script bypasses it — so a script creating 25 nodes reported
 * mutations:0, which reads as "did nothing" next to a success status (and made
 * the rollback gate a no-op for raw scripts).
 *
 * A JS Proxy wrapper around `figma` was tried to close that gap and removed:
 * under Figma's sandbox (QuickJS) the called object is itself a proxy under
 * `documentAccess: "dynamic-page"`, and wrapping it in another JS Proxy trips
 * QuickJS's proxy invariants (`proxy: inconsistent get`) no matter how the
 * traps forward — live-measured on 2026-10-29 against the fixed receiver and
 * identity-preserving variant. Meanwhile the SAME calls succeed untouched —
 * the builder path (raw `figma`, direct calls) commits cleanly, and a script
 * speaking only the builder built, loaded fonts, and read back node state.
 *
 * So scripts now receive the raw `figma` they would have in any normal
 * plugin, and mutations are observed through Figma's own `documentchange`
 * events instead. documentchange is batched asynchronously: it fires after
 * the mutation, on a later task — so the observer is disposed on a delay
 * (LATE_DISPOSE_MS) and the failure path of the script runner waits one short
 * turn of the event loop before making the rollback decision, letting events
 * for changes made just before a throw land in the ledger first.
 */
const LATE_DISPOSE_MS = 750;

function mutationObserver(raw: typeof figma): {
  mutations: () => number;
  dispose: () => void;
} {
  let count = 0;
  const onDocumentChange = (..._args: unknown[]): void => {
    count += 1;
    // Separately guarded: once the owning transaction commits or rolls back,
    // noteMutation throws (ledger closed) — the count itself must survive so
    // the report still says how many changes the script made.
    try {
      noteMutation();
    } catch {
      /* ledger closed already — nothing to count on */
    }
  };
  try {
    raw.on("documentchange", onDocumentChange);
  } catch {
    /* host without documentchange support: the ledger stays on the builder */
  }
  return {
    mutations: () => count,
    dispose() {
      try {
        raw.off("documentchange", onDocumentChange);
      } catch {
        /* ignore — disposal is best-effort */
      }
    },
  };
}

/** Disposes the observer on a delay, unlike `finally` disposal which races the
 * batched documentchange dispatch itself. Never throws. */
function lateDispose(observer: ReturnType<typeof mutationObserver> | null): void {
  if (observer === null) return;
  const self = observer;
  setTimeout(() => {
    try {
      self.dispose();
    } catch {
      /* ignore — disposal is best-effort */
    }
  }, LATE_DISPOSE_MS);
}

/**
 * Where inside the wrapper the script body starts, in the interpreter's own
 * line numbering.
 *
 * The script is compiled with the AsyncFunction constructor, so the
 * interpreter reports locations as `<anonymous>:LINE:COL` where LINE counts
 * the wrapper's parameter block, not just the script — a throw on script line 1
 * reports as 2:8 on one engine shape and 3:9 on another. Rather than bake that
 * offset in per V8 formatting churn, it is measured once with a one-line probe
 * failing at a known body line, and re-derived from every difference. A probe
 * that cannot run (engine without usable stacks) leaves the offset undefined:
 * locations are then reported raw and *labelled* as unmapped, never silently
 * mis-mapped.
 */
let measuredBodyOffset: number | null | undefined;

const LINE_PROBE_ARGS = ["figma", "Math", "JSON", "Date", "console", "figdes"] as const;
const LINE_PROBE_BODY = ";throw new Error('figdes_line_probe');";
const LINE_PROBE_LOCATION_RE = /,\s*<anonymous>:(\d+):(\d+)\)/;

async function lineBodyOffset(): Promise<number | null> {
  if (measuredBodyOffset !== undefined) return measuredBodyOffset;
  measuredBodyOffset = null;
  let stack: string | undefined;
  try {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as
      new (...args: string[]) => () => Promise<unknown>;
    const probe = new AsyncFunction(...LINE_PROBE_ARGS, LINE_PROBE_BODY);
    // The probe body throws before touching its parameters, so empty values
    // are safe — the goal is the engine's line numbers, not its execution.
    await probe().then(undefined, (err: unknown) => {
      stack = err instanceof Error ? err.stack : String(err);
    });
  } catch (err) {
    // Construction itself failed — the engine gives nothing to map from; leave
    // the measured offset unset so locations stay raw.
    stack = err instanceof Error ? err.stack : String(err);
  }
  if (typeof stack === "string") {
    const match = LINE_PROBE_LOCATION_RE.exec(stack);
    if (match && match[1] !== undefined && Number.isFinite(Number(match[1]))) {
      // The probe throws from body line 1 → engine line = 1 + offset.
      measuredBodyOffset = Math.max(0, Number(match[1]) - 1);
    }
  }
  return measuredBodyOffset ?? null;
}

/**
 * Turn a script error into evidence: message, 1-based script line, column and
 * the offending line's text.
 *
 * The script body is the AsyncFunction body verbatim, so the measured wrapper
 * offset converts the engine's location into a real script line, clamped into
 * the script's own range (nested-function frames can report inside the body's
 * own line anyway; anything outside the range is kept raw, not clamped into a
 * plausible-looking lie). Without a known offset the fields are simply not
 * claimed. Errors thrown directly by figdes helpers or Figma itself often have
 * no location at all — those come back message-only.
 */
function scriptErrorFrom(error: unknown, script: string, bodyOffset: number | null): Record<string, unknown> {
  const message = error instanceof Error ? error.message : String(error);
  const out: Record<string, unknown> = { message };
  const lines = script.split("\n");

  let reportedLine: number | undefined;
  let reportedColumn: number | undefined;
  if (error instanceof Error) {
    // Some engines expose eager properties on SyntaxError; the source may name
    // `<anonymous>` too. A stack containing an AsyncFunction frame is the
    // general case.
    const direct = error as { lineNumber?: unknown; columnNumber?: unknown };
    if (typeof direct.lineNumber === "number" && Number.isFinite(direct.lineNumber)) {
      reportedLine = direct.lineNumber;
      if (typeof direct.columnNumber === "number") reportedColumn = direct.columnNumber;
    } else if (typeof error.stack === "string") {
      const match = LINE_PROBE_LOCATION_RE.exec(error.stack);
      if (match) {
        reportedLine = Number(match[1]);
        if (match[2] !== undefined) reportedColumn = Number(match[2]);
      }
    }
  }

  if (typeof reportedLine === "number" && reportedLine > 0) {
    if (bodyOffset === null) {
      out.reportedLine = reportedLine;
      if (typeof reportedColumn === "number") out.reportedColumn = reportedColumn;
    } else {
      const line = reportedLine - bodyOffset;
      if (line >= 1 && line <= lines.length) {
        out.line = line;
        if (typeof reportedColumn === "number" && reportedColumn >= 1) out.column = reportedColumn;
        out.lineText = (lines[line - 1] ?? "").slice(0, 400);
      } else {
        // The location points outside the script (native frames, the wrapper's
        // own trailing lines). Report it unmapped rather than inventing a line.
        out.reportedLine = reportedLine;
      }
    }
  }
  return out;
}

/**
 * Post-build overlap check for root frames (issue 9).
 *
 * Placement is best-effort while the script runs (a frame can grow after its
 * children arrive), so the build ends with a measurement instead of a hope:
 * every created top-level node is tested against every other page child, and
 * an intersection thicker than a pixel is reported. Advisory evidence, never a
 * rollback trigger.
 */
function overlapReport(
  figmaApi: { currentPage: { children?: readonly unknown[] } },
  createdIds: readonly string[],
): Array<{ id: string; name: string; overlaps: Array<{ id: string; name: string; width: number; height: number }> }> {
  if (createdIds.length === 0) return [];
  const kids = (figmaApi.currentPage.children ?? []) as Array<Record<string, unknown>>;
  const created = new Set(createdIds);
  const rectOf = (n: Record<string, unknown>) => ({
    x: Number(n["x"]) || 0,
    y: Number(n["y"]) || 0,
    w: Number(n["width"]) || 0,
    h: Number(n["height"]) || 0,
  });
  const out: Array<{ id: string; name: string; overlaps: Array<{ id: string; name: string; width: number; height: number }> }> = [];
  for (const n of kids) {
    const id = String(n["id"] ?? "");
    if (!created.has(id)) continue;
    const a = rectOf(n);
    if (a.w <= 0 || a.h <= 0) continue;
    const overlaps: Array<{ id: string; name: string; width: number; height: number }> = [];
    for (const m of kids) {
      if (m === n) continue;
      const b = rectOf(m);
      if (b.w <= 0 || b.h <= 0) continue;
      const ow = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const oh = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      if (ow > 1 && oh > 1) overlaps.push({ id: String(m["id"] ?? ""), name: String(m["name"] ?? ""), width: Math.round(ow), height: Math.round(oh) });
    }
    if (overlaps.length > 0) out.push({ id, name: String(n["name"] ?? ""), overlaps: overlaps.slice(0, 5) });
  }
  return out;
}

export async function executeFigmaScript(payload: unknown): Promise<Record<string, unknown>> {
  const input = (payload ?? {}) as ScriptPayload;
  const script = input.script;
  if (typeof script !== "string" || script.trim().length === 0) {
    throw new Error("execute_figma_script needs a non-empty script.");
  }
  if (script.length > MAX_SCRIPT_SIZE) {
    throw new Error("execute_figma_script script exceeds " + MAX_SCRIPT_SIZE + " characters.");
  }

  const transactionId =
    typeof input.transactionId === "string" && input.transactionId.length > 0
      ? input.transactionId
      : "plugin_tx_" + Date.now();
  const readonlyMode = input.readonly === true;
  const partialCommitAllowed = input.partialCommit === true && !readonlyMode;
  const timeoutMs = clampTimeout(input.timeoutMs);

  // Compile BEFORE opening a transaction: a script that cannot parse has made
  // no changes, so there is nothing to begin, commit, or roll back.
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as
    new (...args: string[]) => (...args: unknown[]) => Promise<unknown>;

  let execute: (...args: unknown[]) => Promise<unknown>;
  try {
    execute = new AsyncFunction(
      "figma",
      "Math",
      "JSON",
      "Date",
      "console",
      "figdes",
      script,
    );
  } catch (error) {
    // Syntax errors never had a transaction, an observer, or a document to
    // restore. What they DO leave behind is a location: the engine reports it
    // on construction. Return the full evidence here, since the executing
    // catch paths below never see this shape.
    return {
      status: "failed",
      transactionId,
      rolledBack: false,
      error: {
        code: "FIGMA_SCRIPT_SYNTAX",
        ...scriptErrorFrom(error, script, await lineBodyOffset()),
        recovery: "The script was not compiled, so the canvas is unchanged. Fix the syntax where the line points and resend.",
      },
    };
  }

  if (!readonlyMode) beginNativeTransaction(transactionId);

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let observer: ReturnType<typeof mutationObserver> | null = null;

  // Partial-progress evidence: every node the figdes builder created carries
  // its id into this list (capped), so a failed script can say exactly what
  // kept (partialCommit) or was unmade (rollback), instead of leaving the
  // canvas state undocumented.
  const createdIds: string[] = [];
  let createdCount = 0;
  const builderHooks: BuilderHooks = {
    readonlyMode,
    noteMutation(nodeId?: string) {
      noteMutation();
      if (typeof nodeId === "string") {
        createdCount += 1;
        if (createdIds.length < 100) createdIds.push(nodeId);
      }
    },
  };

  try {
    // Scripts run against the RAW `figma` object — proxies around it are
    // unsound under Figma's QuickJS sandbox (see mutationObserver). Raw
    // `figma.*` mutations bypass the builder's noteMutation, so a
    // documentchange observer fills the ledger instead (documented in
    // mutationObserver); the builder keeps its exact count. The two can
    // overlap: the ledger treats the total as a presence indicator, not an
    // audit.
    observer = mutationObserver(figma);
    const builder = createFigdesBuilder(figma, builderHooks);
    const issues = (): unknown[] => builder.issues();

    const execution = Promise.resolve(execute(
      figma,
      Math,
      JSON,
      Date,
      console,
      builder,
    ));

    // Warm the common text styles while the script runs: its first text call
    // then shares this load instead of paying it synchronously. Fire-and-forget
    // — the warmup must never delay or fail the script itself.
    if (!readonlyMode) void builder.preloadFonts();

    const timeout = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        reject(new Error("Figma script exceeded " + timeoutMs + "ms. Waiting for the in-flight script to settle before rollback."));
      }, timeoutMs);
    });

    let result: unknown;
    try {
      result = await Promise.race([execution, timeout]);
    } catch (error) {
      if (!timedOut) throw error;
      // Promise.race cannot cancel the script. Await it before rollback so a
      // late Figma mutation can never land after the document is restored.
      try { await execution; } catch { /* rollback below records the original timeout */ }
      throw error;
    }

    if (!readonlyMode) {
      // documentchange is batched asynchronously; without this wait the
      // commit lands before the events for the script's own changes do, so
      // the ledger reports mutations:0 next to a successful build. One short
      // let of the event loop is enough for the batched dispatch, and keeps
      // the gate honest for both success reports and later rollbacks.
      await new Promise((resolve) => setTimeout(resolve, 150));
      const committed = commitNativeTransaction(transactionId);
      const overlaps = overlapReport(figma, createdIds);
      return {
        status: "success",
        transactionId,
        result: serializable(result),
        transaction: committed,
        // Builder-driven builds now count exactly (noteMutation hooks); the
        // observer's count stays as raw-API corroboration.
        rawApiMutations: { count: observer.mutations(), heuristic: true, source: "documentchange" },
        figdesIssues: [
          ...issues(),
          // Issue 9: an overlap that survived placement is named with both
          // sides and the measured intersection, so it is fixed instead of
          // discovered later under another frame.
          ...overlaps.map(
            (o) => `placement: "${o.name}" (${o.id}) overlaps ${o.overlaps.map((x) => `"${x.name}" (${x.id}) by ${x.width}x${x.height}px`).join(", ")}`,
          ),
        ],
        ...(overlaps.length > 0 ? { placementOverlaps: overlaps } : {}),
      };
    }

    return {
      status: "success",
      readonly: true,
      result: serializable(result),
      // Readonly is a promise the script could break (a stray figma.createX
      // inside a read-only run would look identical to a clean one). Report
      // what documentchange actually saw instead of asserting cleanliness.
      observedChanges: { count: observer.mutations(), heuristic: true, source: "documentchange" },
    };
  } catch (error) {
    const evidence = scriptErrorFrom(error, script, await lineBodyOffset());
    const created = (): Record<string, unknown> => ({
      count: createdCount,
      ids: createdIds.length >= 100 ? createdIds.slice(0, 100) : createdIds,
      idsTruncated: createdCount > 100,
    });

    if (readonlyMode) {
      return {
        status: "failed",
        readonly: true,
        error: {
          code: timedOut ? "FIGMA_SCRIPT_TIMEOUT" : "FIGMA_API_ERROR",
          ...evidence,
          recovery: timedOut
            ? "The script was allowed to settle before returning. Reduce the script size or split the work into safe phases."
            : "Fix the Plugin API script and retry.",
        },
        observedChanges: { count: observer?.mutations() ?? 0, heuristic: true, source: "documentchange" },
      };
    }

    if (partialCommitAllowed && !timedOut) {
      try {
        // The caller explicitly asked to keep resumable progress. The status
        // stays "transaction-partial" — never "committed" — and the error
        // travels beside the evidence so no client can read this as success.
        await new Promise((resolve) => setTimeout(resolve, 150));
        const committed = commitPartialNativeTransaction(transactionId);
        return {
          status: "transaction-partial",
          transactionId,
          error: {
            code: "FIGMA_API_ERROR",
            ...evidence,
            recovery: "The script failed part-way but partialCommit was requested, so the completed prefix was kept. Fix the failure and resume from the returned createdNodes ids.",
          },
          createdNodes: created(),
          transaction: committed,
          rawApiMutations: { count: observer?.mutations() ?? 0, heuristic: true, source: "documentchange" },
          result: null,
        };
      } catch {
        // Nothing was open to keep (the script failed before any transaction
        // work, or the ledger already served another caller). Fall through to
        // the honest rollback path — a partialCommit that cannot keep work is
        // a normal failure, not an error of its own.
      }
    }

    // documentchange is batched asynchronously — events for changes made just
    // before the throw have not been dispatched yet. One short turn of the
    // event loop lets them land in the ledger first, so the rollback gate
    // sees them and actually undoes instead of reporting a no-op for work
    // the script did do.
    await new Promise((resolve) => setTimeout(resolve, 150));
    const rolled = rollbackResult(transactionId, error);
    // Extend the rollback report in place: the failure error gains line
    // evidence, and createdNodes documents exactly what was created (and so
    // rolled back) for the caller's fix loop.
    if (rolled.error && typeof rolled.error === "object") {
      Object.assign(rolled.error as Record<string, unknown>, evidence);
    }
    rolled.createdNodes = created();
    return rolled;
  } finally {
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    // Late disposal: an immediate unsubscribe races the batched
    // documentchange dispatch, which lands after this call returns. The
    // observer stays ≤750ms and is then removed by lateDispose.
    lateDispose(observer);
  }
}
