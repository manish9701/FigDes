# Reliability fix pass · 2026-12-09

What was fixed from `figdes Reliability Fix Doc.md` (audit of commit `d5df0a9`),
and what is still open. Status is per item, not per paragraph: "Fixed" means the
named defect has code and a regression test; "Partial" means one leg landed and
the other is named below; "Open" means nothing changed.

## Part 1 · Reliability

| # | Item | Status | Where |
| --- | --- | --- | --- |
| 1 | Job ledger does not survive | Fixed | `mcp-server/src/index.ts` defaults `DESIGN_AGENT_JOB_DIR` to `./.figdes`; `plan/registry.ts` resolves it lazily so the plan registry persists too; `README.md`/`.env.example` document it. An external store is not implemented — point the variable at a persistent disk on hosted deploys. |
| 2 | Retries cannot be idempotent | Fixed | `figdes_use_figma` accepts `transactionId`; a terminal success/partial result is returned verbatim, in-flight and timed-out ids are refused, and every run is recorded in the job ledger (`native/use-figma.ts`, `tools.ts`). |
| 3 | Session identity fragile | Fixed (file key excepted) | `Session.stableKey` (file+page), lineage matching on it, `JobLedger.rebindSession` on reconnect, and `resume_job` now resolves the live session by transaction and refuses a cross-file retarget (`sessions.ts`, `tools.ts`). `fileKey` stays null for local files: Figma only exposes it to private plugins. |
| 4 | Stale/mismatched plugin build | Fixed (warning) | Register-time warning in `index.ts` (including a `-dirty` stamp, which `buildCompatibility` deliberately treats as the same commit), plus dirty-build warnings in both build scripts. Builds are still produced from a dirty tree; the warning says to commit and rebuild. |
| Metrics | `toolCalls` reads 0, no timings | Fixed | Every MCP tool call records milliseconds and bytes at the one choke point (`mcp.ts`), counters gained `toolBytes`, and the activity feed carries `ms`/`bytes` per call (`clients/registry.ts`). Native builds also write ledger rows now. |
| 5 | `inspect_file` stale geometry | Fixed | TEXT nodes report their live layout box (ink bounds were the 66.96×9), every walk is stamped `capturedAt`, and `documentchange` clears the page/style caches (`inspector.ts`, `code.ts`, `cache.ts`). |
| 6 | Output size not bounded | Fixed | Character ledger (`maxChars`), vector path data opt-in, `omittedChildren`, and a resumable `nextCursor`; `inspect_file` splits one ceiling between its two walks (`inspector.ts`, `code.ts`, schemas). |
| 7 | `inspect_design_system` wrong system | Fixed | File scope scans the current page first and gives every page its own budget; `pageCoverage` says which page truncated (`design-system.ts`). |
| 8 | Variable alpha dropped | Fixed | Alpha-preserving hex (`#RRGGBBAA`), value on each variable entry, and 8-digit parsing in the shared contrast helper (`design-system.ts`, `protocol.ts`, `contrast.ts`). |
| 9 | New frames land on top of old | Fixed | The native builder packs unpositioned roots into free canvas space (right, below, then walk right) and every successful build reports `placementOverlaps` for root frames that still intersect (`builder.ts`, `script.ts`). Raw `figma.createFrame` scripts remain the caller's responsibility but are caught by the report. |
| 10 | Primary builder bypasses guard | Fixed | A successful mutating native build now runs `design_guard` on its root and returns a compact `buildGuard`; every provenance waiver logs its reason (`tools.ts`). |
| 11 | Unnamed/untokenized output | Partial | Builder names text from its content and accepts a `role` name, and creates/binds one local text style per font signature on first use (`builder.ts`). The semantic path now does the same: `operations.ts` derives names (Row/Stack/text content/humanized id) instead of leaving Figma defaults and ensures/binds a `FigDes/<Family>/<Style>/<size>` text style on createText. Automatic variable binding and component-instance reuse are not done, and existing files are not migrated. |
| 12 | `seed_design_system` project-specific | Fixed | The tool resolves the active project: a registered product pack → that pack, otherwise the neutral `core` pack. No product profile ships registered. |

## General agent pass (product profile removal)

- **No product profile ships registered.** `PRODUCT_PROFILES` is empty and no key implies a profile (`memory/profiles.ts`). A profile recorded by an older build degrades to general instead of failing the project's every call.
- **Core rules always run.** `memory/rules-core.ts` holds nine product-neutral truths (no generic SaaS wall, chat not primary, restrained cards, technical typography, topology explains relationships, labelled states, one primary action, unambiguous selection, restrained accent). `effectiveRules` merges them with any profile rules and the project's stored rules (`memory/store.ts`).
- **No product defaults in general paths:** the token resolver falls back to neutral `color/*` values (`design/system/token-intelligence.ts`), the composition planner no longer defaults to `technical-instrument` (`design/composition/planner.ts`), runtime masters are `core/*` (`runtime/components.ts`), the logo lockup has no brand wordmark by default (`runtime/compile.ts`), and sample values are generic (`runtime/primitive-schema.ts`).
- **Still present deliberately:** the compute-flavoured primitives (`deviceNode`, `topologyMap`, …) remain part of the general runtime vocabulary, and the `model-fit` archetype remains an example archetype. They are vocabulary, not defaults.
- **EXO fully removed (follow-up):** the EXO token pack (`tokens/exo.ts` → neutral `tokens/core.ts`), EXO rule set and capability-claim registry (`memory/rules-exo.ts`, `memory/capability-truth.ts` deleted; the stage now reports NOT EVALUATED generically), EXO design context, benchmark case ids, live-shot filenames, EXO skill packs and the capability-pinning script are gone. `git grep -i exo` over `src/`, `shared/`, `tests/`, `scripts/` and the plugin returns nothing (historical issue reports and old generated artifacts under `artifacts/` still mention it as history).
- **Issue found in the leftover EXO defaults:** the composition planner's hardcoded `technical-instrument` direction and EXO-default token fallbacks made even a general consumer page plan/read as an instrument product. Both now default neutral; `seed_design_system` creates the general `core` pack.

## Part 2 · Design quality

| Item | Status | Note |
| --- | --- | --- |
| D1 render-first critics | Fixed | Both `critique_visual` paths (live node and compiled program) now use the fixed six-question rubric answered from the render; answers become tracked findings localized to measured/region node ids, and a PASS requires the rubric plus `renderReviewed` on either path. Regions are detected from containers/auto-layout, not every shape. The quality gate reports advisory observations separately (`advisoryIssues`) and never promotes a WATCH to a blocking FAIL. |
| D2 one gate, two severities | Fixed | `design/quality/gate-policy.ts` is one policy: blocking = overflow, clipping, overlap, contrast, missing fonts, unresolved refs, explicit critical; everything else is advisory and never FAILs. Every quality tool now returns a `unifiedGate` (verdict, blocking, advisory, notVerified, checked), `reviewVerdict` fails on blocking findings only, and `evaluateQualityGate` routes WATCH/advisory dimensions to `advisoryIssues` while keeping hard FAIL dimensions blocking. Legacy per-tool verdicts remain for compatibility. |
| D3 context-aware rules | Fixed | Tap targets are platform-aware (desktop/web 24px AA floor with 44 advisory, touch 44px) in both the rules and the accessibility evaluator; the file's own radius scale is adopted when it is a 4px multiple; labelled toggles are recognised in both critics; default layer names are detected by name or the measured flag; `score_design` uses the shared contrast function. |
| D4 geometry-based roles | Fixed | Live region roles/composition come from position, relative size and layout mode; structural rules now infer controls (`looksInteractive`: compact body plus at least two of label/auto-layout/stroke-or-radius/name-tiebreak), state indicators (small saturated solid fill), card-wall exemptions (mixed sizes/drawing children), and fake primitives (geometric line/frame shape) from geometry first — names are a tiebreak, never the sole signal. The builder names unnamed auto-layout containers `Row`/`Stack` and accepts a `role` name. |
| D5 planner app shell | Fixed | Product surface is inferred (settings, onboarding, pricing, marketing, dashboard, form, mobile) and shapes the shell; a nav rail is planned only for an app workspace or an explicit request; list-detail regions band side by side; visual directions are ordered for the audience; the primary action ranks top-two and an unstated direction stays neutral. The planner also reuses the shell existing screens share (top nav + step bars inferred from the file's frames) over a side rail when the evidence is strong. |
| D6 core pack always runs | Fixed | Nine core rules run with no profile; no product profile is registered. |
| D7 thin vocabulary | Partial | Added avatar, chip, progressBar, listRow, stepper, toast, bottomSheet, accordion, breadcrumb and pagination; native auto-layout now supports horizontal and wrap. Drop shadows and layer blur work through `setEffect`. Gradient fills are accepted but degrade to their first stop with a named `gradient` violation: the operation paint schema is solid-only. |
| D8 outputs too large | Fixed | `plan_screen` returns a compact plan by default (`detail:"full"` for the whole model) and `runtime_primitives` hoists shared arguments. |
| D9 schema consistency | Partial | `runtime_primitives` registers the same exported schema its handler parses (no duplicate inline copy), `get_job_status` declares one schema, and the two MANDATORY FIRST STEP descriptions are now recommendations. The instruction block is still long. |

## Part 3 · Speed and tokens

| Item | Status | Note |
| --- | --- | --- |
| E1 pretty-printed twice | Fixed | Default follows the MCP recommendation: the same compact JSON is sent as text content AND structuredContent, so text-only clients keep working. Clients that read structured output can opt into structured-only (one-line text summary) via `FIGDES_STRUCTURED_ONLY=1` or the `x-figdes-structured-only` header. |
| E2 `runtime_primitives` largest payload | Partial | `names`/`kind` filters and `commonArgs` landed; moving the compute-flavoured primitives into a profile pack did not. |
| E3 tool listing cost | Fixed | Registered schemas for create_design/modify_design/update_component carry a compact operations schema (strict validation still runs in handlers) and compile_ir registers a compact IR schema; descriptions are capped at 700 chars at registration and plan_screen/design_pipeline/critique_visual/figdes_use_figma/project_memory register compact schema mirrors. Measured 64.6 KB compact for 45 tools (was ~77 KB). `FIGDES_TOOLSET=lite` registers the loop set. |
| E4 plan answer repeats itself | Fixed | `plan_screen` defaults to compact (program, planId, decision, template, execution, 3-line rationale); `detail:"full"` returns the whole model. |
| E5 too many round trips | Partial | Server instructions now lead with `design_pipeline`; its response no longer repeats itself (offline checks once at `structure.checks`, live checks only in `trace.checks`, the report references instead of repeating, trace stages are one-line summaries). Full response compaction is still open. |
| E6 reads scan whole pages | Fixed | Per-page count memo invalidated on `documentchange`, `findAllWithCriteria` for type searches. Target-frame scoping is not applied everywhere. |
| E7 heavy renders | Partial | QA call sites now render JPG at 768 where the image is not decoded; the plugin's own defaults are unchanged. |
| E8 no cost per call | Fixed | Milliseconds and bytes per call in metrics and the activity feed, with an 8 KB warning. Render counting still happens only in `render_design`. |

## Live-retest follow-ups (2026-12-10)

- **Stated information is placed.** `availableInformation` items a brief states but does not mark required are promoted to optional information (`pipeline/brief.ts`), so the planner has six real things to show instead of a derivation warning and a purpose sentence pasted everywhere (`tests/pipeline-information.test.mjs`).
- **Empty regions are dropped, not filled with copies.** Navigation, inspector, status-rail, secondary/support and footer regions may only carry brief-derived substantive content (states, unused information, stated values, product identity for nav, actions for footer/header). A restricted region with nothing substantive is dropped from the plan/program instead of repeating the purpose sentence; header/content/action are never dropped this way, so the empty-shell refusal still guards a contentless screen (`pipeline/plan.ts`, `pipeline/program.ts`).
- **The visual pass checks planned content.** `planned-content-present` compares the plan's content slots against live text: a missing required item fails the check with a critical finding (so `verified` is unreachable), a missing optional/supporting item is review-level (`pipeline/verify.ts`, `pipeline/tools.ts`).
- **Icons wired through buttons.** The Phosphor regular registry moved to `shared/icons.ts` (102 glyphs, adding chair, sofa, ruler, truck, camera, bag, package and image). Semantic `button`/`iconButton` draw the glyph vector (pre-scaled via `shared/path.ts` `scalePathData`, since the plugin does not resize createVector paths); unknown or missing names record a named `icon` violation and draw no placeholder rectangle — the white "Icon slot" box is gone from the inline path, the library fallback and the masters (button/iconButton `asComponent` now instances a per-icon master). The native builder `button` gained an `icon` option.
- **Hosted persistence unified.** Decision records now follow `DESIGN_AGENT_JOB_DIR` (the specific `DESIGN_AGENT_DECISION_RECORD_DIR` override still wins), so the job ledger, plan registry and decision records share one durable directory; `render.yaml` mounts a persistent disk at `/var/data` for hosted deploys. External stores (Redis/S3) are not implemented — persistence is that filesystem path only.
- **Shell reuse skips the pipeline's own outputs.** `plan_screen`'s existing-shell inference excludes frames named after the screen being planned (earlier builds of the same screen) before applying the majority rule, and reports `framesUsed`/`framesSkippedSelfGenerated` (`plan/tools.ts`, `plan/planner.ts`).
- **`inspect_file` is summary-only by default.** Omitting `depth` returns frame summaries with omitted-child counts; explicit `depth >= 1` behaves as before (shell inference passes it explicitly).

## Verification

`npm test` passes in full on the combined tree (see the run log), including the
new `tests/issue-31-defect-fixes.test.mjs` and the existing reliability,
review, runtime, plan, native, plugin and end-to-end suites. The suites outside
the main chain (`test:issue25`, `test:issue26`, `test:issue28`, `test:issue29`,
`test:issue30`, `issue-27-topology-inspector`, `issue-31-defect-fixes`) also
pass, and the cross-domain benchmark passes all 11 fixtures.
