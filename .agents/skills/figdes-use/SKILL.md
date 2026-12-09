---
name: figdes-use
description: Native Figma execution for FigDes — how to build fast without tripping safety rails.
---

# figdes-use

Native execution: which execution mode to use, how the transaction and the
`figdes` builder behave, and how to recover from failures. Read this before
calling `figdes_use_figma`.

## Execution modes (pick one per pass)

1. **Semantic** (`design_runtime`) — standard product UI from primitives.
   One call compiles to one transaction. Always the fastest path for screens.
2. **Native** (`figdes_use_figma`) — composition-led / creative work: logos,
   vectors, custom geometry, topology maps, slides. Prefer the `figdes`
   builder for construction; reach for raw `figma.*` only for API work the
   builder does not cover.
3. **Inspect** (`figdes_use_figma` with `readonly: true`, or
   `figdes_read_context`) — reads only. Mutations are refused, never silently
   unprotected.

## What the script receives

`figma` (the real Plugin API — never proxy it), `Math`, `JSON`, `Date`,
`console`, and `figdes`: the builder. `figdes` answers Figma's pushing-order
footguns — font loading, auto-layout ordering, sizing (`widthSizing` /
`heightSizing` FILL/HUG checked against the context), named colours — and the
composition helpers `label`, `button`, `titledFrame`, `icon` (16px filled
paths: dot, check, close, plus, minus, arrowRight/Left/Up/Down,
caretUp/Down/Left/Right, warning), `dotGrid`.

`figdes.issues()` returns every repair the builder made (sizing fallbacks,
unusable vector data) instead of swallowing them. Vector paths are normalised
(relative commands, H/V h/v shorthands, implicit repeats, arcs flattened to
cubics) before Figma sees them. Return `rootId` / `createdNodeIds` — they are
what the automatic render and later repairs key on.

## The performance contract

- One logical pass per script; related creation in straight-line builder
  calls the transaction wraps. Construction happens on the Figma main thread,
  so per-node RPC is not the cost structure any more — but never interleave
  `await` round-trips you could avoid.
- **Never render per operation.** Mutating scripts default to
  `renderAfter: "auto"` — the built node is rendered once with the result.
  Pass `"none"` to defer, or `"explicit"` with `renderNodeId`.
- **Context is lightweight first**: `figdes_read_context` defaults to an
  800-node, depth-2 design-system snapshot. Escalate `maxNodes`/`depth` only
  when the summary reports truncation.

## Transactions, failures, partial work

- Mutating scripts are transactional: a failing script is rolled back and the
  failure reports `error.line` / `error.lineText` / `error.column` when the
  engine's own location reaches into the script (syntax errors name the line
  at compile time in `FIGMA_SCRIPT_SYNTAX`). Not every engine frame maps —
  locations are reported raw rather than guessed when they cannot.
- `partialCommit: true` keeps the completed prefix as committed work labelled
  `transaction-partial` (never "committed"): the result carries the failure,
  exact `createdNodes` ids and `figdesIssues`, so a fix loop resumes instead
  of rebuilding from zero.
- The timeout is a watchdog that waits for the in-flight script to settle
  before rolling back, so late mutations cannot land after a restore.

## Recovery

| Situation | Meaning | Fix |
|---|---|---|
| `FIGMA_SCRIPT_SYNTAX` | script did not compile | fix the named line; nothing was created |
| `FIGMA_SCRIPT_TIMEOUT` | watchdog fired | split into smaller phases; partial work was rolled back |
| `FIGMA_API_ERROR` | runtime failure | read `error.line`/`lineText`; work rolled back unless `partialCommit` |
| `FONT_UNAVAILABLE` | missing font name | use an installed family |
| `NODE_NOT_FOUND` | stale id | re-inspect, use fresh ids |
| `transaction-partial` | kept prefix | resume from exact returned node ids |

## Workflow (Diamond loop)

`inspect (readonly) → plan_screen → figdes_use_figma → (auto render) →
critique → small revise script → review_design + design_guard`. Never one
giant transaction for the whole creative decision; never a render between
every operation.
