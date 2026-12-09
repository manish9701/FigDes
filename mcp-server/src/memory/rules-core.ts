/**
 * The built-in CORE rule set: product truths that hold for any interface.
 *
 * These are the general layer the guard always runs, product-neutral on
 * purpose. A product profile (a client pack) adds its own rules on top; the
 * core set never assumes one product's vocabulary, capability claims or
 * screen archetypes. Before this split, one product's rules were the
 * engine's only default, so a general project was either guarded by
 * another product's truths or (after #27) guarded by nothing at all.
 *
 * Every entry pairs the truth with the thing it forbids. Evidence kinds are
 * limited to what `guard.ts` can actually measure; anything requiring
 * judgement is declared `manual`, which surfaces the question to a human
 * instead of guessing.
 */
import type { ProductRule } from "../../../shared/memory";

export const CORE_RULES: ProductRule[] = [
  {
    id: "core.no-generic-saas",
    rule: "An interface is a tool for its product, not a generic SaaS dashboard.",
    therefore: "Avoid generic SaaS dashboard composition, especially repeated three-card metric rows and chatbot framing.",
    severity: "fail",
    evidence: [
      { kind: "maxComponents", component: "metric", max: 2 },
      { kind: "forbidComposition", composition: "card-grid" },
      { kind: "forbiddenText", pattern: "\\b(ask ai|chat with|assistant|gpt)\\b" },
    ],
    passesWhen: ["The product's own subject is the largest object on screen", "Metrics are instrument readouts, not a card wall"],
  },
  {
    id: "core.no-chat-as-primary",
    rule: "Chat is not the primary interaction.",
    therefore: "Do not make a prompt box the dominant element of a screen.",
    severity: "fail",
    evidence: [{ kind: "forbiddenText", pattern: "^(ask|tell|chat|message)\\b" }],
    passesWhen: ["The screen's primary object is the work itself, not a conversation"],
  },
  {
    id: "core.no-excessive-cards",
    rule: "The interface should read as an instrument, not a stack of rounded containers.",
    therefore: "Prefer whitespace, rules and alignment over excessive rounded cards.",
    severity: "warn",
    evidence: [{ kind: "maxInstances", component: "panel", max: 6 }],
    passesWhen: ["Panels are visually distinct from their background", "Whitespace is doing the separating"],
  },
  {
    id: "core.technical-typography",
    rule: "Machine data should read as machine data.",
    therefore: "Use a monospaced face for identifiers, latencies, hashes and addresses.",
    severity: "warn",
    evidence: [{ kind: "assert", metric: "machineDataInProportionalFace", op: "==", value: 0 }],
    passesWhen: ["Technical values are monospaced and right-aligned where compared"],
  },
  {
    id: "core.topology-explains-relationships",
    rule: "A topology must explain its relationships, not just show nodes.",
    therefore: "Every edge that exists in the layout must be drawn as a connector, and drawn connectors should carry labels.",
    severity: "warn",
    evidence: [
      { kind: "implies", ifMetric: "topologyNodes", ifOp: ">", ifValue: 1, thenMetric: "topologyEdges", thenOp: ">", thenValue: 0 },
      { kind: "implies", ifMetric: "topologyEdges", ifOp: ">", ifValue: 0, thenMetric: "labeledEdges", thenOp: ">", thenValue: 0 },
    ],
    passesWhen: ["Nodes are connected by routed, labelled edges", "A lone node is the exception, visibly so"],
  },
  {
    id: "core.critical-states-labeled",
    rule: "Critical states must have text labels, never colour alone.",
    therefore: "Every button, pill, row and control carries its state in words, and no interactive component is anonymous.",
    severity: "fail",
    evidence: [{ kind: "assert", metric: "unlabeledComponents", op: "==", value: 0 }],
    passesWhen: ["Every control names itself", "Status is readable with colour removed"],
  },
  {
    id: "core.primary-action-dominant",
    rule: "The primary action must be visually dominant.",
    therefore: "One commit control leads; secondary actions retreat. Two equal primaries is not a hierarchy.",
    severity: "warn",
    evidence: [{ kind: "assert", metric: "dominantActions", op: "<=", value: 1 }],
    passesWhen: ["The eye finds the commit control without reading"],
  },
  {
    id: "core.selected-unambiguous",
    rule: "Selected state must be unambiguous.",
    therefore: "The focused node, row or nav item must read as selected at a glance, not on close inspection.",
    severity: "warn",
    evidence: [{ kind: "assert", metric: "ambiguousSelections", op: "==", value: 0 }],
    passesWhen: ["Selection survives a squint test"],
  },
  {
    id: "core.restrained-accent",
    rule: "Colour reads as one system through restrained accents.",
    therefore: "Stay within three accent hue families so the surface reads as one instrument, not a palette showcase.",
    severity: "warn",
    evidence: [{ kind: "assert", metric: "hueFamilies", op: "<", value: 4 }],
    passesWhen: ["Accents come from no more than three hue families", "Neutrals carry the structure; colour carries state and emphasis"],
  },
];

/** A fresh copy, so a caller cannot mutate the shared rule table. */
export function coreRules(): ProductRule[] {
  return CORE_RULES.map((r) => ({ ...r, evidence: [...r.evidence], passesWhen: [...r.passesWhen] }));
}
