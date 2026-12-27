/**
 * `figdes_use_figma` — controlled native execution (spec §4, §17, §18, §36, §37).
 *
 * Native execution is split into two layers: the MCP server owns routing, session\n * locking and transaction policy; the Figma plugin owns the actual Plugin API execution.\n * The script therefore runs against the real `figma` object in the document context.\n * The server still enforces the timeout, lock and transaction guarantees below:
 *
 * 1. A **hard wall-clock timeout that covers async work**. `vm`'s own timeout
 *    only stops synchronous execution, so a script that awaits RPCs could run
 *    forever. The script now races a wall-clock timer, and every RPC is capped
 *    to the remaining budget.
 *
 * 2. A **per-session lock**, so two native scripts can never interleave their
 *    transactions on the same document (see lock.ts).
 *
 * 3. An **explicit transaction id** carried on every call. After a timeout the
 *    transaction is rolled back and closed; a late in-flight RPC from the
 *    aborted script is then rejected by the plugin instead of mutating a
 *    document that was just restored.
 *
 * Failures return a structured, classified error with a recovery step, never a
 * bare string.
 */
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { type Session, type JobLedger } from "../sessions";
import { withSessionLock, withDocumentLock } from "./lock";
import { notePlanBuild } from "../plan/registry";
import { recordDuplicateRetry } from "../metrics";

const MAX_SCRIPT_SIZE = 160_000;
/** Native builds can legitimately take minutes when fonts, components and many nodes are involved. */
const DEFAULT_SCRIPT_TIMEOUT_MS = 300_000;

/**
 * The script budget. Overridable so tests can prove the timeout path without
 * waiting thirty seconds; production always uses the default.
 */
function scriptTimeoutMs(): number {
  const raw = Number(process.env.DESIGN_AGENT_NATIVE_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_SCRIPT_TIMEOUT_MS;
}

/** The RPC budget, also overridable for tests. */
export const UseFigmaArgs = z
  .object({
    sessionId: z.string().max(200).optional(),
    script: z
      .string()
      .max(MAX_SCRIPT_SIZE)
      .describe(
        "Use figdes.frame or figdes.stack for structural containers. The builder uses native Auto Layout by default; use layout: 'free' only for intentionally spatial compositions. " +
        "Use figdes.animateSequence(layers, {preset, durationMs, staggerMs, reducedMotion}) for native fade-in, rise-in or scale-in sequences on layers inside a single top-level frame. " +
        "For a product demo, plan timed beats, then use figdes.animateTimeline({durationMs, beats: [{timeMs, label}], tracks: [{node, property, keyframes, replaceExisting?}]}) to edit all involved layers in one transaction. " +
        "Use figdes.animate(node, {property, keyframes: [{timeMs, value, easing}], replaceExisting?: boolean}) for editable Figma Motion tracks inside a frame. Supported properties are OPACITY, TRANSLATION_X, TRANSLATION_Y, ROTATION, SCALE_X and SCALE_Y. Easing is LINEAR, EASE_IN, EASE_OUT, EASE_IN_AND_OUT or HOLD. For motion-only edits use renderAfter: 'none' and return the track verification result. " +
        "JavaScript executed in the Figma plugin main thread. The real `figma` Plugin API is available, plus the high-level `figdes` native composition builder. Prefer `figdes.stack/frame/text/rect/ellipse/vector/connect/instance` for construction because it handles font loading, auto-layout ordering and native geometry; use raw `figma.*` when the builder is insufficient. Build composition first, then information, refinement and states. Always return created/mutated node IDs (prefer `{rootId, createdNodeIds, mutatedNodeIds}`). Avoid hand-written x/y for relationships that belong in auto-layout. Use renderAfter for composition-led screens.",
      ),
    /**
     * Read-only inspection scripts skip the session lock and the native
     * transaction entirely, so they run concurrently with nothing to roll
     * back. The plugin refuses any mutating action in a readonly script rather
     * than landing it unprotected.
     */
    readonly: z.boolean().optional().describe("Inspection only: skip the lock and transaction so reads run concurrently. Mutations are refused."),
    timeoutMs: z.number().int().min(5000).max(300000).optional().describe("Execution watchdog in milliseconds. Default 300000. The plugin waits for an in-flight script to settle before rollback, so timeout never causes a late mutation after rollback."),
    renderAfter: z.enum(["none", "first-created", "explicit", "auto"]).optional().default("none").describe("Render one result after a mutating script. 'auto' (the default for mutating scripts when omitted) renders the node the script named in rootId/createdNodeIds, falling back through created ids if the first candidate cannot be rendered directly. 'first-created' and 'explicit' behave as before; 'none' skips the render entirely."),
    renderNodeId: z.string().max(200).optional().describe("Node id to render when renderAfter=explicit. A page or document id is refused by the renderer; with fallback on, created ids are tried instead of leaving the build blind."),
    renderMaxWidth: z.number().int().min(256).max(2048).optional().default(1024),
    renderDetail: z.enum(["low", "high"]).optional().default("low"),
    /**
     * Opt-in: a FAILING mutating script can keep its completed prefix as
     * committed work instead of rolling it back. The result is labelled
     * "transaction-partial" (never "committed") and reports the failure, the
     * created node ids and the issues, so a fix-loop can resume from evidence.
     */
    partialCommit: z.boolean().optional().describe("When the script fails, keep the completed prefix (status transaction-partial, exact created ids reported) instead of rolling everything back. Default is full rollback."),
    /**
     * Idempotency key (issue 2): the primary builder used to mint its own id,
     * so a client told to "retry with the SAME transactionId" had no way to do
     * it. Re-sending a terminal transaction returns the original result
     * instead of creating the same nodes twice.
     */
    transactionId: z.string().max(200).optional().describe("Idempotency key for this build. Re-sending after a timeout or disconnect returns the recorded outcome instead of duplicating nodes. Reuse the id the server reported; never mint a new one for a retry."),
    /**
     * Issue #26 channels, declared so strict clients stop stripping them
     * before the provenance gate can read them. The handlers still read the
     * same markers off the raw args, so both spellings work.
     */
    dryRun: z.boolean().optional().describe("Inspection-only run: the script executes mutation-protected, nothing is created, and the provenance gate stays open. Apply for real without dryRun."),
    approved: z.boolean().optional().describe("Explicit approval for a provenance-less mutating script. Covers this one call only; pair with reason."),
    reason: z.string().max(400).optional().describe("Short justification recorded with an explicit approval."),
    plan: z.unknown().optional(),
    planId: z.string().max(200).optional(),
    planRef: z.string().max(200).optional(),
  })
  .strict();

export const InspectVisualArgs = z
  .object({
    sessionId: z.string().max(200).optional(),
    target: z.string().max(200).optional().describe("Figma node id to inspect visually. Omit to use a single selected scene node."),
  })
  .strict();

/**
 * The read/context layer (spec §18–§21).
 *
 * One tool, several scopes, so the agent can understand an existing file before
 * touching it: file metadata, a bounded design context, library collections,
 * local components, or one node's full state.
 */
export const ReadContextArgs = z
  .object({
    sessionId: z.string().max(200).optional(),
    scope: z
      .enum(["file", "design-system", "libraries", "components", "node"])
      .default("file")
      .describe("What to read: file metadata, design context, library collections, local components, or one node."),
    target: z.string().max(200).optional().describe("Node id. Required for scope 'node'."),
    maxNodes: z.number().int().min(50).max(6000).optional().describe("Scan budget for scope 'design-system'. Defaults to a lightweight 800; escalate only when the summary shows truncation."),
    depth: z.number().int().min(1).max(6).optional().describe("Frame depth for scope 'design-system'. Defaults to 2; deeper scans cost time."),
  })
  .strict();

const CONTEXT_SCOPE_ACTION: Record<string, string> = {
  file: "getFileInfo",
  "design-system": "getDesignContext",
  libraries: "listLibraryCollections",
  components: "listComponents",
  node: "getProperties",
};

export async function figdesReadContextHandler(session: Session, args: unknown): Promise<unknown> {
  const parsed = ReadContextArgs.parse(args ?? {});
  if (parsed.scope === "node" && !parsed.target) {
    throw new Error("figdes_read_context(scope:'node') needs a target node id.");
  }
  const action = CONTEXT_SCOPE_ACTION[parsed.scope]!;
  // Lightweight summaries by default: a bounded design-system snapshot first,
  // the full scan only when the caller names a bigger budget. Deep scans on
  // every pass are what make the agent feel slow before it draws anything.
  const data = await session.request("native_design", {
    action,
    ...(parsed.target !== undefined ? { target: parsed.target } : {}),
    ...(parsed.maxNodes !== undefined ? { maxNodes: parsed.maxNodes } : parsed.scope === "design-system" ? { maxNodes: 800 } : {}),
    ...(parsed.depth !== undefined ? { depth: parsed.depth } : parsed.scope === "design-system" ? { depth: 2 } : {}),
  });
  return { status: "ok", scope: parsed.scope, data };
}

/* -------------------------------------------------------------------------- */
/* Native script execution                                                     */
/* -------------------------------------------------------------------------- */

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

type FigmaScriptResult = Record<string, unknown>;

function firstString(values: unknown[]): string | undefined {
  return values.find((v): v is string => typeof v === "string" && v.length > 0);
}

function candidateRenderNode(result: FigmaScriptResult): string | undefined {
  const root = result.result;
  if (root && typeof root === "object") {
    const r = root as Record<string, unknown>;
    if (typeof r.rootId === "string") return r.rootId;
    if (Array.isArray(r.createdNodeIds)) return firstString(r.createdNodeIds);
    if (Array.isArray(r.affectedNodeIds)) return firstString(r.affectedNodeIds);
  }
  if (Array.isArray(result.createdNodeIds)) return firstString(result.createdNodeIds);
  return undefined;
}

/** Execute model-authored JavaScript against the real Figma Plugin API in the plugin main thread. */
async function runNativeScript(session: Session, script: string, opts: { readonly?: boolean; timeoutMs?: number; partialCommit?: boolean; transactionId?: string } = {}): Promise<FigmaScriptResult> {
  const readonlyMode = opts.readonly === true;
  const transactionId = opts.transactionId ?? "ntx_" + randomUUID();
  const startedAt = Date.now();
  const budgetMs = opts.timeoutMs ?? scriptTimeoutMs();
  try {
    const result = await session.request(
      "execute_figma_script",
      { script, transactionId, readonly: readonlyMode, timeoutMs: budgetMs, ...(opts.partialCommit === true ? { partialCommit: true } : {}) },
      budgetMs + 5_000,
    );
    if (result && typeof result === "object") return { ...(result as Record<string, unknown>), transactionId, durationMs: Date.now() - startedAt };
    return { status: "success", transactionId, result, durationMs: Date.now() - startedAt };
  } catch (err) {
    return { status: "failed", transactionId, durationMs: Date.now() - startedAt, error: { code: "FIGMA_SCRIPT_ERROR", message: message(err), recovery: "Inspect the error, fix the script, and retry. Do not repeat an unchanged script." } };
  }
}

/**
 * Ordered render candidates for a script result (defect fix: an explicit
 * renderNodeId of 0:0 — the page — used to end the render attempt with
 * "A page cannot be rendered directly", leaving even a successful build with
 * no visual evidence).
 *
 * Candidates are tried in order; a target the renderer refuses as
 * page/document/unrenderable falls through to the next one, and build-returned
 * created ids back up whatever the caller passed.
 */
function renderCandidates(result: FigmaScriptResult, mode: string, explicitNodeId: string | undefined): string[] {
  const ids: string[] = [];
  const push = (v?: string): void => {
    if (typeof v === "string" && v.length > 0 && !ids.includes(v)) ids.push(v);
  };
  if (mode === "explicit") push(explicitNodeId);
  push(candidateRenderNode(result));
  const nested = result.result;
  if (nested && typeof nested === "object") {
    for (const key of ["createdNodeIds", "affectedNodeIds", "mutatedNodeIds"]) {
      const list = (nested as Record<string, unknown>)[key];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (typeof item === "string") push(item);
        else if (item && typeof item === "object") push((item as Record<string, unknown>).id as string);
      }
    }
  }
  for (const key of ["createdNodeIds", "createdNodes"]) {
    const list = (result as Record<string, unknown>)[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === "string") push(item);
      else if (item && typeof item === "object") push((item as Record<string, unknown>).id as string);
    }
  }
  return ids;
}

async function renderNativeResult(
  session: Session,
  result: FigmaScriptResult,
  mode: "none" | "first-created" | "explicit" | "auto",
  explicitNodeId: string | undefined,
  maxWidth: number,
  detail: "low" | "high",
): Promise<unknown> {
  if (mode === "none") return result;
  const candidates = renderCandidates(result, mode, explicitNodeId);
  if (candidates.length === 0) {
    return { ...result, renderStatus: "not-rendered", renderError: "No render target returned. Return rootId or createdNodeIds, or pass renderNodeId." };
  }
  let lastNodeId = candidates[0]!;
  let lastError = "";
  for (const nodeId of candidates) {
    lastNodeId = nodeId;
    try {
      const render = (await session.request("render_node", { nodeId, maxWidth, detail, format: "jpg" }, 120_000)) as { data?: string; width?: number; height?: number; estimatedTokens?: number };
      if (render?.data) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ ...result, renderStatus: "ok", renderTarget: nodeId, imageSize: { width: render.width, height: render.height }, estimatedImageTokens: render.estimatedTokens }) },
            { type: "image", data: render.data, mimeType: "image/jpeg" },
          ],
        };
      }
      lastError = "render_node returned no image data.";
    } catch (err) {
      lastError = message(err);
      // The renderer's own rejections ("A page cannot be rendered directly",
      // "does not support rendering", "Node not found") mean one target is
      // unusable, not that the build failed — try the next candidate.
      if (!/cannot be rendered|does not support rendering|Node not found/i.test(lastError)) break;
    }
  }
  return { ...result, renderStatus: "failed", renderError: lastError, renderTarget: lastNodeId };
}

export async function figdesUseFigmaHandler(session: Session, args: unknown, planIdWire?: string | null, jobs?: JobLedger): Promise<unknown> {
  const parsed = UseFigmaArgs.parse(args ?? {});
  const timeoutMs = parsed.timeoutMs ?? scriptTimeoutMs();
  if (parsed.readonly === true) return runNativeScript(session, parsed.script, { readonly: true, timeoutMs });

  /**
   * Idempotent retry (issue 2).
   *
   * The server's own timeout text tells callers to retry with the SAME
   * transactionId, but this tool had no transactionId input, so it minted a
   * fresh id every call and a retry could only ever duplicate the build. With
   * a caller-supplied id, a terminal success (or a kept partial prefix) is
   * returned verbatim; an in-flight or unreconciled id is refused exactly the
   * way the semantic dispatcher refuses it.
   */
  const transactionId = parsed.transactionId ?? "ntx_" + randomUUID();
  const ledgered = jobs !== undefined && parsed.transactionId !== undefined;
  if (ledgered) {
    const prior = jobs.priorResult(transactionId) as Record<string, unknown> | undefined;
    const priorStatus = typeof prior?.status === "string" ? prior.status : undefined;
    if (priorStatus === "success" || priorStatus === "transaction-partial") {
      recordDuplicateRetry();
      return {
        ...prior,
        duplicateRetry: true,
        note: `transactionId ${transactionId} already completed; its recorded result is returned unchanged instead of rebuilding (idempotent retry).`,
      };
    }
    const existing = jobs.get(transactionId);
    if (existing && (existing.state === "queued" || existing.state === "preflight" || existing.state === "applying" || existing.state === "verifying")) {
      throw new Error(
        `Transaction ${transactionId} is already ${existing.state}. Do not dispatch a duplicate: wait for progress, then call get_job_status with this transactionId.`,
      );
    }
    if (existing && existing.state === "timed-out") {
      throw new Error(
        `Transaction ${transactionId} timed out with an unknown outcome and has not reconciled yet. Do NOT retry blindly: call get_job_status with this transactionId first, inspect the target subtree, and retry with the SAME id only once the ledger settles.`,
      );
    }
  }

  // A dry run executes mutation-protected: the plugin refuses writes, so
  // nothing is created and the provenance gate stays open for free. Real
  // writes still need a plan channel or an approved+reason justification.
  if (parsed.dryRun === true) {
    const out = await runNativeScript(session, parsed.script, { readonly: true, timeoutMs });
    return {
      ...out,
      dryRun: true,
      note: "Dry run: the script ran mutation-protected, so nothing was created. Apply for real without dryRun — with a plan channel or approved:true plus a reason.",
    };
  }
  if (ledgered) {
    jobs.begin({ transactionId, tool: "native_design", session, operationCount: 1, ...(planIdWire ? { planId: planIdWire } : {}) });
    jobs.update(transactionId, { state: "applying", label: "native script applying" });
  }
  // Session lock serialises this session's own scripts (spec §36); the
  // document lock above it refuses a *different* session already mutating the
  // same Figma document, which the session lock cannot see (checklist #21).
  // Readonly scripts skipped both from the start and still do.
  const result = await withSessionLock(session.id, () =>
    withDocumentLock(session, () => runNativeScript(session, parsed.script, { timeoutMs, partialCommit: parsed.partialCommit === true, transactionId })),
  );
  if (ledgered) {
    const status = typeof result.status === "string" ? result.status : "failed";
    const errorMessage =
      result.error && typeof result.error === "object" && typeof (result.error as { message?: unknown }).message === "string"
        ? String((result.error as { message: string }).message)
        : undefined;
    const root = candidateRenderNode(result);
    if (status === "success") {
      jobs.complete(transactionId, "committed", { done: 1, label: "native script committed", ...(root ? { createdIds: [root] } : {}) }, result);
    } else if (status === "transaction-partial") {
      jobs.complete(transactionId, "partial-rollback", { label: "native script kept a partial prefix (partialCommit)", ...(root ? { createdIds: [root] } : {}) }, result);
    } else if (/timeout|timed out/i.test(errorMessage ?? "")) {
      jobs.complete(transactionId, "timed-out", { error: errorMessage, label: "awaiting late-result reconciliation" }, result);
    } else {
      jobs.complete(transactionId, "rolled-back", { error: errorMessage, label: "native script rolled back; safe to retry with the same id" }, result);
    }
  }
  // A failed run stays failed. "transaction-partial" is a kept prefix, not a
  // success: it flows to the render step so the caller can SEE what survived,
  // while the status label carries the failure itself.
  if (result.status === "failed") return result;
  // A plan-carrying native build that landed binds the plan (same channel as
  // the semantic commit path) so later renders, repairs and rebuilds re-resolve
  // it. Native scripts never record job-ledger rows, so the note here is the
  // only place the native path marks provenance builds.
  if (planIdWire) {
    const root = candidateRenderNode(result) ?? (typeof parsed.renderNodeId === "string" ? parsed.renderNodeId : null);
    if (root) notePlanBuild(planIdWire, root);
  }
  // Mutating scripts render their result by default ('auto'): a
  // composition-led build that lands is not actually done until it has been
  // seen, so the default follows the caller returning ids — 'none' is still
  // honoured when the caller wants to defer the render.
  const effectiveMode = parsed.renderAfter ?? "auto";
  return renderNativeResult(session, result, effectiveMode, parsed.renderNodeId, parsed.renderMaxWidth ?? 768, parsed.renderDetail ?? "low");
}
/* -------------------------------------------------------------------------- */
/* Visual inspection                                                           */
/* -------------------------------------------------------------------------- */

/**
 * The subset of `NodeMetrics` this inspector reads.
 *
 * Mirrors the real plugin payload (fill is a hex string, text carries its own
 * object); an earlier version read `scan` and `style.fontSize`, neither of which
 * exists on the payload, so the focal and text analysis was silently empty.
 */
interface MetricsNode {
  id: string;
  name: string;
  type: string;
  x: number;
  y: number;
  w: number;
  h: number;
  fill?: string;
  background?: string;
  radius?: number;
  text?: {
    content?: string;
    size?: number | null;
    family?: string | null;
    style?: string | null;
    color?: string | null;
  };
}

export async function figdesInspectVisualHandler(session: Session, args: unknown): Promise<unknown> {
  const parsed = InspectVisualArgs.parse(args ?? {});

  // Resolve a render target: explicit, else a single selected scene node.
  let renderTarget = parsed.target;
  if (!renderTarget) {
    const selection = (await session.request("inspect_selection", { depth: 1, budget: 20 })) as {
      selection?: Array<{ id?: string }>;
    };
    const selected = selection?.selection ?? [];
    if (selected.length === 1 && selected[0]?.id) renderTarget = selected[0].id;
  }

  const render = async (nodeId: string): Promise<{ ok: boolean; image?: { data: string; mimeType: string }; error?: string; width?: number; height?: number; estimatedTokens?: number }> => {
    try {
      const res = (await session.request("render_node", { nodeId, maxWidth: 768, detail: "low", format: "jpg" })) as {
        data?: string;
        width?: number;
        height?: number;
        estimatedTokens?: number;
      };
      if (!res?.data) return { ok: false, error: "Render returned no image data." };
      return { ok: true, image: { data: res.data, mimeType: "image/jpeg" }, width: res.width, height: res.height, estimatedTokens: res.estimatedTokens };
    } catch (err) {
      return { ok: false, error: message(err) };
    }
  };

  let metrics: { nodes?: MetricsNode[]; nodeCount?: number; truncated?: boolean; error?: string } | null = null;
  try {
    metrics = (await session.request("collect_metrics", parsed.target ? { target: parsed.target } : {})) as typeof metrics;
  } catch (err) {
    metrics = { error: message(err) };
  }

  // `scan` on a MetricsReport is a stats object ({pageLoads, pagesCached}),
  // not the node list. Reading nodes from it produced nothing useful.
  const nodes: MetricsNode[] = metrics?.nodes ?? [];
  const root = nodes[0] ?? ({ width: 1, height: 1, id: "unknown", name: "unknown", type: "FRAME", x: 0, y: 0, w: 1, h: 1 } as MetricsNode);
  const canvasWidth = Math.max(1, Number(root.w || 1));
  const canvasHeight = Math.max(1, Number(root.h || 1));

  const structure = summarizeVisual(nodes, root, canvasWidth, canvasHeight);

  const renderResult = renderTarget ? await render(renderTarget) : { ok: false, error: "No render target: pass a target id or select one node." };

  // Failure states are explicit. A missing screenshot is not a silent success.
  const failureState = !renderTarget
    ? "no-target"
    : renderResult.ok
      ? null
      : "render-failed";

  const payload: Record<string, unknown> = {
    ...structure,
    renderStatus: renderResult.ok ? "ok" : failureState,
    renderError: renderResult.ok ? undefined : renderResult.error,
    renderTarget: renderTarget ?? null,
    imageSize: renderResult.ok ? { width: renderResult.width, height: renderResult.height } : null,
    estimatedImageTokens: renderResult.ok ? renderResult.estimatedTokens : null,
    metricsError: metrics?.error ?? null,
    metricsTruncated: metrics?.truncated ?? null,
    nextActions: buildInspectNextActions(structure, failureState),
    note: renderResult.ok
      ? "Structural candidates are heuristics. Judge the image yourself: what you see first vs what should be first."
      : "No screenshot available. Treat structural evidence as provisional and fix the render failure before judging visual quality.",
  };

  const content: Array<Record<string, unknown>> = [{ type: "text", text: JSON.stringify(payload) }];
  if (renderResult.ok && renderResult.image) {
    content.push({ type: "text", text: "SCREENSHOT" });
    content.push({ type: "image", data: renderResult.image.data, mimeType: renderResult.image.mimeType });
  }
  return { content };
}

interface VisualSummary {
  canvas: { width: number; height: number };
  nodeCount: number;
  focalCandidates: Array<{ id: string; name: string; type: string; score: number; areaRatio: number; reason: string }>;
  textHierarchy: Array<{ id: string; text?: string; size: number | null; style: string | null }>;
  surfaceCount: number;
  cardLikeSurfaces: number;
  whitespaceRatio: number;
  componentUsage: number;
  colorCount: number;
}

function summarizeVisual(nodes: MetricsNode[], root: MetricsNode, canvasWidth: number, canvasHeight: number): VisualSummary {
  const centerX = canvasWidth / 2;
  const centerY = canvasHeight / 2;
  const diag = Math.hypot(centerX, centerY) || 1;

  const focalCandidates = nodes
    .filter((n) => n.id !== root.id && n.w > 0 && n.h > 0)
    .map((n) => {
      const areaRatio = (n.w * n.h) / Math.max(1, canvasWidth * canvasHeight);
      const textScale = n.type === "TEXT" ? Math.min(1.5, (n.text?.size ?? 12) / 48) : 0;
      const name = String(n.name ?? "").toLowerCase();
      const semanticPriority = /primary|hero|focus|main|action|title|model|runtime|topology/.test(name) ? 1 : n.type === "INSTANCE" ? 0.7 : 0.3;
      const contrast = n.fill && n.background && n.fill !== n.background ? 0.9 : n.fill ? 0.5 : 0.2;
      const distance = Math.hypot(n.x + n.w / 2 - centerX, n.y + n.h / 2 - centerY);
      const positionFocus = 1 - Math.min(1, distance / diag);
      const score = areaRatio * 0.15 + contrast * 0.2 + semanticPriority * 0.25 + textScale * 0.1 + positionFocus * 0.1;
      const reasons: string[] = [];
      if (areaRatio > 0.15) reasons.push(`${Math.round(areaRatio * 100)}% of the canvas`);
      if (semanticPriority === 1) reasons.push("name reads as a primary object");
      if (textScale > 0.4) reasons.push("large type");
      return {
        id: n.id,
        name: n.name,
        type: n.type,
        score: Number(score.toFixed(4)),
        areaRatio: Number(areaRatio.toFixed(4)),
        reason: reasons.join("; ") || "measured area, contrast and position",
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 7);

  const textHierarchy = nodes
    .filter((n) => n.type === "TEXT")
    .sort((a, b) => (b.text?.size ?? 0) - (a.text?.size ?? 0))
    .slice(0, 12)
    .map((n) => ({ id: n.id, text: n.text?.content, size: n.text?.size ?? null, style: n.text?.style ?? null }));

  const surfaces = nodes.filter((n) => (n.type === "FRAME" || n.type === "RECTANGLE") && Boolean(n.fill));
  const filledArea = surfaces.reduce((sum, n) => sum + n.w * n.h, 0);
  const whitespaceRatio = Math.max(0, 1 - filledArea / Math.max(1, canvasWidth * canvasHeight));
  const colors = new Set(nodes.map((n) => n.fill).filter((c): c is string => typeof c === "string"));

  return {
    canvas: { width: canvasWidth, height: canvasHeight },
    nodeCount: nodes.length,
    focalCandidates,
    textHierarchy,
    surfaceCount: surfaces.length,
    cardLikeSurfaces: surfaces.filter((n) => (n.radius ?? 0) > 0).length,
    whitespaceRatio: Number(whitespaceRatio.toFixed(3)),
    componentUsage: nodes.filter((n) => n.type === "INSTANCE").length,
    colorCount: colors.size,
  };
}

function buildInspectNextActions(summary: VisualSummary, failureState: string | null): string[] {
  const actions: string[] = [];
  if (failureState === "no-target") {
    actions.push("Pass a `target` node id (a frame), or select exactly one node in Figma, then inspect again.");
  } else if (failureState === "render-failed") {
    actions.push("The screenshot failed. Check the node still exists and is a frame/component/instance, then retry.");
  }
  if (summary.cardLikeSurfaces >= 3 && summary.cardLikeSurfaces >= summary.surfaceCount - 1) {
    actions.push("Many equal card-like surfaces: consider whether the content wants a spatial or instrument composition instead of a card grid.");
  }
  if (summary.whitespaceRatio < 0.25) {
    actions.push(`Whitespace is low (${Math.round(summary.whitespaceRatio * 100)}%): check for density without relief.`);
  }
  if (summary.colorCount > 8) {
    actions.push(`${summary.colorCount} distinct fills: check whether a palette has drifted.`);
  }
  if (summary.focalCandidates.length > 1 && summary.focalCandidates[0]!.score - summary.focalCandidates[1]!.score < 0.05) {
    actions.push("The top two focal candidates are nearly tied: the eye has no single entry point.");
  }
  if (actions.length === 0) actions.push("Inspect the image, then run a targeted change and compare with compare_visuals.");
  return actions;
}
