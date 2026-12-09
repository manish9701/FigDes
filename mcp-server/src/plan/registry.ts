/**
 * The plan registry (issue #29).
 *
 * ## Why a registry
 *
 * The design-intelligence gates used to trust what the *calling model*
 * asserted about its own provenance: `fromPlan:true` or
 * `intelligenceApplied:true` in the args was accepted as proof that design
 * intelligence ran. That is self-report, not provenance — a weaker client
 * that skipped plan_screen set the flag and sailed through, and every gate
 * downstream saw "applied".
 *
 * This module is the fix: the server itself remembers every plan it issues.
 * `plan_screen` (and any other planning tool) registers the plan here and
 * stamps the returned `planId` on the payload and into its program skeleton,
 * so the id travels with the build even when the model only copies the
 * program across. Build tools then treat provenance as something that must
 * RESOLVE — a `planId` that matches nothing the server issued is precisely
 * what a model invents when it skipped plan_screen, so it fails closed.
 *
 * ## Restart persistence (defect: plans died with the server)
 *
 * The registry was strictly in-memory. A server restart (or the plugin panel
 * reloading) emptied it, and the NEXT build of the same screen then refused
 * its own plan as "issued by an older build / resolves to nothing" — the
 * exact staleness that pushed callers into `approved:true` to bypass the
 * intended-by-us plan gate, plus plan(pointless) re-planning. So, matching the
 * JobLedger pattern (sessions.ts): opt-in plan-registry.json next to the
 * job ledger under `DESIGN_AGENT_JOB_DIR`, version-1 shape, atomic temp+
 * rename flush, loaded on first access, and never boot-fatal — a corrupt or
 * unreadable file degrades to an empty registry and a console warning, not a
 * failed boot. The default (no env var) stays in-memory so test and dev
 * processes leave no durable state behind.
 *
 * A plan stays valid for the whole life of its file: rebuilds of the same
 * screen re-resolve the same planId, and each committed build is noted with
 * `notePlanBuild` (root frame + timestamp) rather than invalidating anything.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export interface RegisteredPlan {
  planId: string;
  /** The file the plan was issued for, when the planning tool had a session. */
  fileKey: string | null;
  fileName: string | null;
  /** The primary decision the plan classified. */
  primaryDecision: string;
  issuedAt: number;
  /** Digest of the issued program skeleton, for audit comparison. */
  programHash: string;
  /**
   * The issued program skeleton itself (issue #30, workflow contract).
   *
   * A planId used to prove only that A plan ran; the build got nothing from it
   * and the caller had to re-state every region, style and constraint — the
   * exact "context loss" the workflow handoff was blamed for. Now the
   * registration retains the issued skeleton, so a build that carries ONLY the
   * planId can inherit the plan for real instead of wearing it as a badge.
   */
  program: unknown;
  /** The whole plan payload the planning tool returned, when it had one. */
  plan: unknown;
  /** Committed builds of this plan: root frame id, when. A plan is not
   * consumed once; the same screen legitimately rebuilds from it. */
  builds: Array<{ rootFrameId: string; at: number }>;
}

const MAX_PLANS = 500;
/** Bounded build history per plan: enough to prove the loop, never a log. */
const MAX_BUILDS_PER_PLAN = 5;

/**
 * The store is process-global, not module-global.
 *
 * The server is built two ways: one bundle from src/index.ts (the real
 * server), and per-area bundles under dist-test for the test suites. A
 * module-level Map would be duplicated per bundle, and then a plan
 * registered by the plan bundle would resolve to nothing in the tools
 * bundle — the gate would fail closed for planned builds, the exact inverse
 * of its purpose. A symbol-keyed global keeps one registry per process
 * whichever bundle imports this module.
 */
const REGISTRY_KEY = Symbol.for("figdes.planRegistry");
const store = globalThis as { [REGISTRY_KEY]?: Map<string, RegisteredPlan> };
const issued: Map<string, RegisteredPlan> = (store[REGISTRY_KEY] ??= new Map());
let seq = 0;

/**
 * Restart persistence, mirroring JobLedger (sessions.ts):
 * `DESIGN_AGENT_JOB_DIR/plan-registry.json`, version 1, temp + rename, loaded
 * lazily on first access, never boot-fatal.
 *
 * The directory is resolved lazily rather than at module load: the production
 * entrypoint installs its local-data default in its own body, and ESM imports
 * evaluate before that body runs. Reading the env at first use is what lets
 * the default reach this registry too (the plan registry used to stay
 * in-memory even when the job ledger persisted).
 */
function persistenceFile(): string | null {
  const dir = process.env.DESIGN_AGENT_JOB_DIR;
  return dir ? resolve(dir, "plan-registry.json") : null;
}

interface PersistedPlanSnapshot {
  version: number;
  savedAt: string;
  seq: number;
  plans: Array<RegisteredPlan>;
}

let loaded = false;

function ensureLoaded(): void {
  const file = persistenceFile();
  if (loaded || file === null) return;
  loaded = true;
  if (!existsSync(file)) return;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<PersistedPlanSnapshot>;
    if (parsed.version !== 1) {
      console.warn(`plan-registry: ${file} has version ${String(parsed.version)}, expected 1 — ignoring it rather than guessing its shape.`);
      return;
    }
    for (const rec of (parsed.plans ?? []).slice(-MAX_PLANS)) {
      if (!rec || typeof rec.planId !== "string" || rec.planId.length === 0) continue;
      const safe: RegisteredPlan = {
        planId: rec.planId,
        fileKey: typeof rec.fileKey === "string" ? rec.fileKey : null,
        fileName: typeof rec.fileName === "string" ? rec.fileName : null,
        primaryDecision: typeof rec.primaryDecision === "string" ? rec.primaryDecision : "",
        issuedAt: typeof rec.issuedAt === "number" ? rec.issuedAt : Date.now(),
        programHash: typeof rec.programHash === "string" ? rec.programHash : hashProgram(rec.program),
        program: rec.program ?? null,
        plan: rec.plan ?? null,
        builds: Array.isArray(rec.builds)
          ? rec.builds.filter((b) => isRecord(b) && typeof b.rootFrameId === "string").slice(-MAX_BUILDS_PER_PLAN).map((b) => ({ rootFrameId: String(b.rootFrameId), at: typeof b.at === "number" ? b.at : Date.now() }))
          : [],
      };
      issued.set(safe.planId, safe);
    }
    if (typeof parsed.seq === "number" && parsed.seq > 0) seq = parsed.seq;
  } catch (err) {
    console.warn(`plan-registry: could not parse ${persistenceFile() ?? "?"}: ${err instanceof Error ? err.message : String(err)}; starting empty.`);
  }
}

function flush(): void {
  const file = persistenceFile();
  if (file === null) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    const snapshot: PersistedPlanSnapshot = {
      version: 1,
      savedAt: new Date().toISOString(),
      seq,
      plans: [...issued.values()].slice(-MAX_PLANS),
    };
    const temp = `${file}.tmp`;
    writeFileSync(temp, `${JSON.stringify(snapshot)}\n`, "utf8");
    renameSync(temp, file);
  } catch (err) {
    console.warn(`plan-registry: could not flush to ${persistenceFile() ?? "?"}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Whether an inlined value has the shape a real `plan_screen` payload has.
 *
 * Every payload buildPlan returns carries a `program` record (the build
 * skeleton) and an `intelligence` record whose `applied` is true (the
 * classification receipt). A bare object like `{ decision: "show status" }`
 * — what a model improvises when it skipped plan_screen — does not pass,
 * so "an inline plan" can no longer stand in for "a plan ran".
 */
export function isPlanShaped(plan: unknown): boolean {
  if (!isRecord(plan)) return false;
  return (
    isRecord(plan["program"]) &&
    isRecord(plan["intelligence"]) &&
    plan["intelligence"]["applied"] === true
  );
}

function hashProgram(program: unknown): string {
  try {
    return createHash("sha1").update(JSON.stringify(program ?? null)).digest("hex");
  } catch {
    return "unhashable";
  }
}

/**
 * Registers a plan the server just issued and returns its registration.
 * The returned `planId` is unguessable and stamped on the plan_screen
 * payload; build tools accept it as the build's provenance.
 */
export function registerPlan(
  payload: { fileKey?: string | null; fileName?: string | null; primaryDecision?: string; program?: unknown; plan?: unknown } = {},
): RegisteredPlan {
  ensureLoaded();
  seq += 1;
  const plan: RegisteredPlan = {
    planId: `plan-${Date.now().toString(36)}-${seq.toString(36).padStart(3, "0")}-${Math.random().toString(36).slice(2, 6)}`,
    fileKey: payload.fileKey ?? null,
    fileName: payload.fileName ?? null,
    primaryDecision: payload.primaryDecision ?? "",
    issuedAt: Date.now(),
    programHash: hashProgram(payload.program),
    program: payload.program ?? null,
    plan: payload.plan ?? null,
    builds: [],
  };
  issued.set(plan.planId, plan);
  // Bounded: drop the oldest quarter when over capacity so a long-lived
  // server cannot grow without bound.
  if (issued.size > MAX_PLANS) {
    const oldest = [...issued.values()]
      .sort((a, b) => a.issuedAt - b.issuedAt)
      .slice(0, Math.floor(MAX_PLANS / 4));
    for (const p of oldest) issued.delete(p.planId);
  }
  flush();
  return plan;
}

/**
 * Resolves a plan reference to a plan the server actually issued.
 *
 * When both sides know the file, they must agree: a plan issued for one
 * file does not prove provenance for a build in another. Returns null for
 * every invented id — fail closed. A REBUILD of the same screen resolves the
 * same plan every time: nothing here is consumed by a build.
 */
export function resolvePlan(planId: string, fileKey?: string | null): RegisteredPlan | null {
  ensureLoaded();
  const plan = issued.get(planId);
  if (!plan) return null;
  if (fileKey !== undefined && fileKey !== null && plan.fileKey !== null && plan.fileKey !== fileKey) {
    return null;
  }
  return plan;
}

/**
 * Notes a committed build of a registered plan (defect fix: plans stay valid
 * for rebuilds of the same screen — the note records the fact, it never
 * invalidates). Called on commit paths that know both the planId and the
 * frame the build produced (the semantic dispatch and the native script
 * runner). Unknown planIds are ignored silently: a build carries whatever
 * provenance the caller sent, and the registry only vouches for plans it
 * issued.
 */
export function notePlanBuild(planId: string | null | undefined, rootFrameId: string | null | undefined): number {
  if (!planId || !rootFrameId) return 0;
  const plan = resolvePlan(planId, null);
  if (!plan) return 0;
  if (!Array.isArray(plan.builds)) plan.builds = [];
  plan.builds.push({ rootFrameId, at: Date.now() });
  if (plan.builds.length > MAX_BUILDS_PER_PLAN) plan.builds = plan.builds.slice(-MAX_BUILDS_PER_PLAN);
  flush();
  return plan.builds.length;
}

/** How many plans the registry currently holds (for figma_status/metrics). */
export function planRegistrySize(): number {
  ensureLoaded();
  return issued.size;
}

/** Exposed so tests can start from a clean registry. */
export function resetPlanRegistry(): void {
  ensureLoaded();
  issued.clear();
  seq = 0;
  flush();
}
