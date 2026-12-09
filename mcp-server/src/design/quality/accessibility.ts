/**
 * Accessibility evaluator (blueprint §7.4).
 *
 * Accessibility was previously a 0–10 number derived from font size alone,
 * produced by a scorer that had just measured text contrast and then ignored
 * it. This module replaces that with an explicit checklist and — critically —
 * a record of what could **not** be checked.
 *
 * The blueprint is blunt about the limit: *"do not claim full accessibility
 * conformance from screenshot checks alone. Report what was and was not
 * tested."* So `notChecked` is a first-class output, not an afterthought, and
 * this module never reports a conformance verdict — only findings and coverage.
 */
import { makeFinding, type DesignFinding } from "./finding";
import { evaluateTextContrast, requiredRatio } from "../../../../shared/contrast";
import type { MetricsReport, NodeMetrics } from "../../../../shared/protocol";

/** WCAG AA for normal text. Large text (≥18pt / 24px bold) relaxes to 3:1. */
export const CONTRAST_MIN_NORMAL = 4.5;
export const CONTRAST_MIN_LARGE = 3;
/** WCAG 1.4.11 non-text contrast for UI components and state indicators. */
export const CONTRAST_MIN_NON_TEXT = 3;
/** WCAG 2.5.8 target size, with the AA floor of 2.5.8 respected at 24px. */
export const TARGET_MIN_PX = 24;
export const TARGET_RECOMMENDED_PX = 44;
export const LINE_LENGTH_MAX_CHARS = 95;
/** Body text floor (issue #23 §4): below this blocks without a documented exception. */
export const MIN_BODY_TEXT_PX = 12;
/** Dense-technical / supporting text floor: the type-and-space skill's 11px label floor. */
export const MIN_DENSE_TEXT_PX = 11;

export interface AccessibilityText {
  id: string;
  content?: string;
  /** Rendered font size in px. */
  size?: number;
  /** Characters per rendered line. */
  lineLength?: number;
  /** Measured contrast ratio against its actual background. */
  contrastRatio?: number;
  isBold?: boolean;
  /** True when this text encodes a state the user must notice. */
  encodesState?: boolean;
  /**
   * Purpose of the text, which sets its legibility floor (issue #23 §4):
   * body text holds the 12px floor; dense-technical/supporting text holds
   * the 11px floor the type-and-space skill declares. Defaults to body.
   */
  role?: "body" | "dense-technical" | "supporting";
  /**
   * The explicit exception path (issue #23 §4): the ONLY way text below the
   * floor stops blocking. A missing or empty `reason` is no exception — the
   * size blocks. A documented reason (e.g. a caption role with its
   * justification) records the size as an accepted exception instead of a
   * blocking finding.
   */
  exception?: { role?: string; reason: string };
}

export interface AccessibilityTarget {
  id: string;
  label?: string;
  width: number;
  height: number;
  /** Gap in px to the nearest other interactive target. */
  nearestGap?: number;
}

export interface AccessibilityStateIndicator {
  id: string;
  label: string;
  /** True when colour is the *only* carrier of the state. */
  colorOnly: boolean;
  /** Text, icon or shape that also carries it. */
  hasRedundantCue?: boolean;
}

export interface AccessibilityControl {
  id: string;
  label: string;
  /** True when the control has an accessible name (label, not just an icon). */
  hasAccessibleName: boolean;
  keyboardReachable?: boolean;
}

export interface AccessibilityErrorMessage {
  id: string;
  message: string;
  /** True when the message names the control and what to do. */
  identifiesControlAndFix?: boolean;
}

export type Platform = "web" | "desktop" | "ios" | "android";

export interface AccessibilityInput {
  revisionId: string;
  platform?: Platform;
  texts?: AccessibilityText[];
  /** Non-text elements that must be distinguishable from their background. */
  nonText?: Array<{ id: string; label: string; contrastRatio: number }>;
  stateIndicators?: AccessibilityStateIndicator[];
  targets?: AccessibilityTarget[];
  controls?: AccessibilityControl[];
  errors?: AccessibilityErrorMessage[];
  focusIndicators?: Array<{ id: string; label: string; visible: boolean }>;
  /** Whether the design declares a reduced-motion behaviour. */
  reducedMotion?: { requested: boolean; respected: boolean };
}

/** A documented exception: tiny text that carries a stated justification. */
export interface AccessibilityException {
  ruleId: "a11y.text-too-small";
  nodeId: string;
  /** The measured size. */
  size: number;
  /** The floor the role holds, for the record. */
  threshold: number;
  /** The stated justification attached to the text itself. */
  reason: string;
}

export interface AccessibilityReport {
  findings: DesignFinding[];
  checked: string[];
  /** Explicitly not verified — reported, never implied. */
  notChecked: string[];
  /** Sub-threshold text that carries a documented intentional reason. */
  exceptions: AccessibilityException[];
  summary: string;
}

function ev(revisionId: string, reference: string, details: string) {
  return [{ type: "geometry" as const, revisionId, reference, details }];
}

export function evaluateAccessibility(input: AccessibilityInput): AccessibilityReport {
  const findings: DesignFinding[] = [];
  const checked: string[] = [];
  const notChecked: string[] = [];
  const exceptions: AccessibilityException[] = [];
  const rev = input.revisionId;

  /* -- Text contrast ------------------------------------------------------- */
  if (!input.texts) {
    notChecked.push("text-contrast: no text measurements supplied");
  } else {
    checked.push("text-contrast");
    for (const text of input.texts) {
      if (typeof text.contrastRatio !== "number") continue;
      // One contrast authority (D3): the shared WCAG threshold decides large
      // text, so this critic and review_design can never disagree about it.
      const min = requiredRatio(text.size ?? 0, text.isBold === true);
      if (text.contrastRatio < min) {
        findings.push(
          makeFinding({
            ruleId: "a11y.text-contrast",
            category: "accessibility",
            // Issue #23 §4: below-WCAG-AA text contrast blocks, it does not
            // advise. There is no exception path at this layer — the accepted-
            // risk lifecycle in finding.ts is the formal route for a reviewer.
            severity: "critical",
            confidence: 0.9,
            summary: `Text contrast ${text.contrastRatio.toFixed(2)}:1 below ${min}:1`,
            rationale: `WCAG AA requires ${min}:1 for this text size. Measured ${text.contrastRatio.toFixed(2)}:1, so the content is hard or impossible to read for low-vision users.`,
            evidence: ev(rev, text.id, `contrast=${text.contrastRatio.toFixed(2)} required=${min} size=${text.size ?? "?"}`),
            affectedNodeIds: [text.id],
            suggestedFix: "Move the text to a semantic token with sufficient contrast (foreground/surface pair), not a raw hex value.",
            verification: "Re-measure contrast on the rendered result and confirm it meets the threshold for that size.",
          }),
        );
      }
    }
  }

  /* -- Non-text contrast ---------------------------------------------------- */
  if (!input.nonText) {
    notChecked.push("non-text-contrast: no non-text measurements supplied");
  } else {
    checked.push("non-text-contrast");
    for (const element of input.nonText) {
      if (element.contrastRatio < CONTRAST_MIN_NON_TEXT) {
        findings.push(
          makeFinding({
            ruleId: "a11y.non-text-contrast",
            category: "accessibility",
            severity: "medium",
            confidence: 0.85,
            summary: `Non-text contrast ${element.contrastRatio.toFixed(2)}:1 below ${CONTRAST_MIN_NON_TEXT}:1 for "${element.label}"`,
            rationale: "Control boundaries, focus rings and state indicators need 3:1 against their background to be perceivable without colour perception.",
            evidence: ev(rev, element.id, `contrast=${element.contrastRatio.toFixed(2)} label=${element.label}`),
            affectedNodeIds: [element.id],
            suggestedFix: "Use a semantic border/state token that clears 3:1 against both the surface and the canvas.",
            verification: "Re-measure the boundary against its actual rendered background.",
          }),
        );
      }
    }
  }

  /* -- Legible sizes and line lengths -------------------------------------- */
  if (!input.texts) {
    notChecked.push("text-legibility: no text measurements supplied");
  } else {
    checked.push("text-legibility");
    for (const text of input.texts) {
      if (typeof text.size === "number" && text.size > 0) {
        // Issue #23 §4: two floors by role — body at 12px, dense-technical and
        // supporting text at the skill's 11px floor. Both block by default;
        // the only escape is a documented intentional reason attached to the
        // text itself, which downgrades the size to a recorded exception.
        const floor = text.role === "dense-technical" || text.role === "supporting" ? MIN_DENSE_TEXT_PX : MIN_BODY_TEXT_PX;
        const reason = text.exception?.reason?.trim() ?? "";
        if (text.size < floor) {
          if (reason.length > 0) {
            exceptions.push({ ruleId: "a11y.text-too-small", nodeId: text.id, size: text.size, threshold: floor, reason });
          } else {
            findings.push(
              makeFinding({
                ruleId: "a11y.text-too-small",
                category: "accessibility",
                severity: "critical",
                confidence: 0.85,
                summary: `Text at ${text.size}px below the ${floor}px ${text.role ?? "body"} floor`,
                rationale: `Below ${floor}px this text role becomes unreadable for many users and unreadable for all users on low-density displays. It blocks, and it stops blocking only through a documented exception ({ exception: { reason } } on the text) or a reviewer's accepted-risk ruling — neither is present.`,
                evidence: ev(rev, text.id, `size=${text.size}px floor=${floor} role=${text.role ?? "body"}`),
                affectedNodeIds: [text.id],
                suggestedFix: `Move the label up to at least the ${floor}px ${text.role ?? "body"} floor (ramp role) rather than inventing an off-scale size — or attach exception: { reason } naming why this specific text must sit below it.`,
                verification: "Confirm the rendered font size comes from the type scale, or read the stated exception and judge it.",
              }),
            );
          }
        }
      }
      if (typeof text.lineLength === "number" && text.lineLength > LINE_LENGTH_MAX_CHARS) {
        findings.push(
          makeFinding({
            ruleId: "a11y.line-too-long",
            category: "accessibility",
            severity: "low",
            confidence: 0.7,
            summary: `Line length ${text.lineLength} characters exceeds ${LINE_LENGTH_MAX_CHARS}`,
            rationale: "Long measures make return sweeps error-prone, especially in dense data screens where the reader already scans horizontally.",
            evidence: ev(rev, text.id, `lineLength=${text.lineLength}`),
            affectedNodeIds: [text.id],
            suggestedFix: "Constrain the text region or switch the content to a table/list form.",
            verification: "Confirm the rendered line length is within the comfortable range.",
          }),
        );
      }
    }
  }

  /* -- Colour alone conveying state ----------------------------------------- */
  if (!input.stateIndicators) {
    notChecked.push("colour-only-state: no state indicators supplied");
  } else {
    checked.push("colour-only-state");
    for (const indicator of input.stateIndicators) {
      if (indicator.colorOnly && indicator.hasRedundantCue !== true) {
        findings.push(
          makeFinding({
            ruleId: "a11y.color-only-state",
            category: "accessibility",
            severity: indicator.label === "" ? "medium" : "high",
            confidence: 0.85,
            summary: `State "${indicator.label || "(unnamed)"}" is conveyed by colour alone`,
            rationale: "Roughly 1 in 12 men cannot separate these hues. If the state is also carried by text, icon or shape, it survives; otherwise it does not exist for them.",
            evidence: ev(rev, indicator.id, `label=${indicator.label} colorOnly=true redundantCue=${indicator.hasRedundantCue ?? false}`),
            affectedNodeIds: [indicator.id],
            suggestedFix: "Add a redundant cue — severity text, an icon, or a distinct shape — alongside the colour.",
            verification: "Confirm the state is readable in greyscale.",
          }),
        );
      }
    }
  }

  /* -- Focus / selection visibility ---------------------------------------- */
  if (!input.focusIndicators) {
    notChecked.push("focus-visibility: focus indicators were not measured (requires the interactive prototype, not the static frame)");
  } else {
    checked.push("focus-visibility");
    for (const focus of input.focusIndicators) {
      if (!focus.visible) {
        findings.push(
          makeFinding({
            ruleId: "a11y.focus-invisible",
            category: "accessibility",
            severity: "high",
            confidence: 0.8,
            summary: `No visible focus indicator on "${focus.label}"`,
            rationale: "Keyboard users cannot tell where they are. A focus ring is also the cheapest proof the design intends keyboard operation at all.",
            evidence: ev(rev, focus.id, `label=${focus.label} visible=false`),
            affectedNodeIds: [focus.id],
            suggestedFix: "Define a focus variant on the component with a ring that clears 3:1 non-text contrast.",
            verification: "Tab through the implemented prototype and confirm a visible ring on every interactive element.",
          }),
        );
      }
    }
  }

  /* -- Hit targets ---------------------------------------------------------- */
  if (!input.targets) {
    notChecked.push("target-size: no hit-target geometry supplied");
  } else {
    checked.push("target-size");
    // The same platform split as the structural critic (D3): touch platforms
    // hold the 44px floor, web/desktop only require WCAG's 24px and recommend
    // 44. The evidence names which floor was applied.
    const targetPlatform = input.platform ?? "web";
    const touch = targetPlatform === "ios" || targetPlatform === "android";
    const targetFloor = touch ? TARGET_RECOMMENDED_PX : TARGET_MIN_PX;
    for (const target of input.targets) {
      const smallest = Math.min(target.width, target.height);
      if (smallest < targetFloor) {
        findings.push(
          makeFinding({
            ruleId: "a11y.target-too-small",
            category: "accessibility",
            severity: smallest < targetFloor - 8 ? "high" : "medium",
            confidence: 0.9,
            summary: `Target "${target.label ?? target.id}" is ${Math.round(target.width)}×${Math.round(target.height)}, below the ${targetFloor}px floor for ${targetPlatform}`,
            rationale: `${touch ? "Touch platforms require" : "WCAG 2.2 requires"} a ${targetFloor}px minimum target on ${targetPlatform}. ${smallest.toFixed(0)}px forces precise aiming and excludes users with motor impairments.`,
            evidence: ev(rev, target.id, `${Math.round(target.width)}x${Math.round(target.height)} min=${targetFloor} platform=${targetPlatform}`),
            affectedNodeIds: [target.id],
            suggestedFix: `Grow the hit area to at least ${TARGET_RECOMMENDED_PX}px (the ${targetFloor}px floor is the minimum) — padding, not a bigger visual box.`,
            verification: "Confirm the interactive bounds in the built prototype.",
          }),
        );
      } else if (!touch && smallest < TARGET_RECOMMENDED_PX) {
        findings.push(
          makeFinding({
            ruleId: "a11y.target-under-recommended",
            category: "accessibility",
            severity: "low",
            confidence: 0.7,
            summary: `Target "${target.label ?? target.id}" is ${Math.round(target.width)}×${Math.round(target.height)}, under the ${TARGET_RECOMMENDED_PX}px recommendation`,
            rationale: `It clears the ${TARGET_MIN_PX}px AA minimum on ${targetPlatform} but not the comfortable size for a dense control-heavy screen.`,
            evidence: ev(rev, target.id, `${Math.round(target.width)}x${Math.round(target.height)} floor=${TARGET_MIN_PX} recommended=${TARGET_RECOMMENDED_PX} platform=${targetPlatform}`),
            affectedNodeIds: [target.id],
            suggestedFix: `Consider ${TARGET_RECOMMENDED_PX}px where spacing allows.`,
            verification: "Confirm the interactive bounds in the built prototype.",
          }),
        );
      }
      if (typeof target.nearestGap === "number" && target.nearestGap < 8) {
        findings.push(
          makeFinding({
            ruleId: "a11y.targets-adjacent",
            category: "accessibility",
            severity: "low",
            confidence: 0.65,
            summary: `Only ${target.nearestGap.toFixed(0)}px between targets near "${target.label ?? target.id}"`,
            rationale: "Closely spaced targets are missable, and the spacing exception in WCAG 2.2 is easy to lose track of.",
            evidence: ev(rev, target.id, `nearestGap=${target.nearestGap}`),
            affectedNodeIds: [target.id],
            suggestedFix: "Increase spacing or group related targets under one hit area.",
            verification: "Confirm spacing in the built prototype.",
          }),
        );
      }
    }
  }

  /* -- Labels and control identification ------------------------------------ */
  if (!input.controls) {
    notChecked.push("control-labels: no control inventory supplied");
  } else {
    checked.push("control-labels");
    for (const control of input.controls) {
      if (!control.hasAccessibleName) {
        findings.push(
          makeFinding({
            ruleId: "a11y.unlabelled-control",
            category: "accessibility",
            severity: "high",
            confidence: 0.8,
            summary: `Control "${control.label}" has no accessible name`,
            rationale: "An icon-only or unlabelled control is announced as an unlabelled button by a screen reader, leaving the user with no way to know what it does.",
            evidence: ev(rev, control.id, `label=${control.label} accessibleName=false`),
            affectedNodeIds: [control.id],
            suggestedFix: "Add a visible label, or an accessible name on the component variant.",
            verification: "Confirm the control exposes a name in the accessibility tree.",
          }),
        );
      }
      const platform = input.platform ?? "web";
      if (control.keyboardReachable === false && (platform === "web" || platform === "desktop")) {
        findings.push(
          makeFinding({
            ruleId: "a11y.not-keyboard-reachable",
            category: "accessibility",
            severity: "high",
            confidence: 0.75,
            summary: `Control "${control.label}" is not keyboard reachable on ${platform}`,
            rationale: "Keyboard operation is an expectation, not an enhancement, for web and desktop targets.",
            evidence: ev(rev, control.id, `label=${control.label} platform=${platform} keyboardReachable=false`),
            affectedNodeIds: [control.id],
            suggestedFix: "Make the control focusable and operable with the platform's standard keys.",
            verification: "Tab to the control and operate it with the keyboard in the prototype.",
          }),
        );
      }
    }
  }

  /* -- Error-message clarity ------------------------------------------------ */
  if (!input.errors) {
    notChecked.push("error-clarity: no error states supplied");
  } else {
    checked.push("error-clarity");
    for (const error of input.errors) {
      if (error.message.trim().length === 0) {
        findings.push(
          makeFinding({
            ruleId: "a11y.empty-error-message",
            category: "accessibility",
            severity: "high",
            confidence: 0.85,
            summary: "An error state has no message",
            rationale: "A red panel with no text tells the user something is wrong and nothing about what to do next.",
            evidence: ev(rev, error.id, "empty error message"),
            affectedNodeIds: [error.id],
            suggestedFix: "State what failed, which control caused it, and what to do next.",
            verification: "Confirm the error copy names the cause and the next step.",
          }),
        );
      } else if (error.identifiesControlAndFix !== true) {
        findings.push(
          makeFinding({
            ruleId: "a11y.error-unclear",
            category: "accessibility",
            severity: "medium",
            confidence: 0.65,
            summary: `Error message "${error.message.slice(0, 60)}" does not identify the control or the fix`,
            rationale: "Errors that name neither the offending field nor the next action force the user to guess.",
            evidence: ev(rev, error.id, `message="${error.message.slice(0, 80)}"`),
            affectedNodeIds: [error.id],
            suggestedFix: "Name the field and the corrective action.",
            verification: "Confirm the copy reads as cause + fix.",
          }),
        );
      }
    }
  }

  /* -- Reduced motion ------------------------------------------------------- */
  if (!input.reducedMotion) {
    notChecked.push("reduced-motion: not declared; motion behaviour is unverifiable in a static frame");
  } else if (input.reducedMotion.requested && !input.reducedMotion.respected) {
    checked.push("reduced-motion");
    findings.push(
      makeFinding({
        ruleId: "a11y.reduced-motion-ignored",
        category: "accessibility",
        severity: "medium",
        confidence: 0.75,
        summary: "Reduced-motion preference is not respected",
        rationale: "Motion triggers migraines and vestibular disorders. Declaring a preference and ignoring it is worse than not declaring one.",
        evidence: ev(rev, "reduced-motion", "requested=true respected=false"),
        suggestedFix: "Specify the reduced-motion variant for any animated transition.",
        verification: "Confirm the reduced variant exists as a component variant.",
      }),
    );
  } else {
    checked.push("reduced-motion");
  }

  const critical = findings.filter((f) => f.severity === "critical").length;
  const summary =
    findings.length === 0
      ? exceptions.length > 0
        ? `${checked.length} accessibility check(s) passed with ${exceptions.length} documented exception(s); ${notChecked.length} could not be verified from a static frame. This is not a conformance claim.`
        : `${checked.length} accessibility check(s) passed; ${notChecked.length} could not be verified from a static frame. This is not a conformance claim.`
      : `${findings.length} accessibility finding(s) (${critical} critical) plus ${exceptions.length} documented exception(s); ${notChecked.length} check(s) could not be verified from a static frame. This is not a conformance claim.`;

  return { findings, checked, notChecked, exceptions, summary };
}

/* -------------------------------------------------------------------------- */
/* Live-material adapter                                                       */
/* -------------------------------------------------------------------------- */

/** Interactive-looking node shapes the target-size check applies to. */
const INTERACTIVE_TYPES = new Set(["FRAME", "INSTANCE", "COMPONENT", "COMPONENT_SET"]);
const INTERACTIVE_NAME = /\b(button|btn|icon|tab|link|control|toggle|checkbox|radio|input|field|menu|dropdown|select|chip|cta|action)\b/i;

/**
 * Words that name a state the user must notice (issue #23 §5: disabled,
 * error, success, selected cues). A text whose content carries one of these
 * encodes its state textually — the redundant cue the colour-only-state
 * check looks for.
 */
const STATE_WORD = /\b(offline|online|error|fail|pass|ready|queued|connected|disconnected|disabled|selected|success|warning)\b/i;

/** Control kinds that are commonly labelled above or below themselves. */
const TOGGLE_NAME = /toggle|switch|checkbox|radio/i;

/**
 * Whether a control carries a name, inside it or beside it.
 *
 * A direct child TEXT is the obvious case. But a toggle/switch/checkbox is
 * usually labelled ABOVE or BELOW itself inside the same row component, so
 * that label is a sibling, not a child. This mirrors the geometry rules.ts
 * uses for the same problem: adjacent text within a short vertical distance
 * names the control.
 */
function hasAccessibleName(n: NodeMetrics, nodes: readonly NodeMetrics[]): boolean {
  if (nodes.some((s) => s.parentId === n.id && s.type === "TEXT" && (s.text?.content ?? "").trim().length > 0)) return true;
  if (!TOGGLE_NAME.test(n.name ?? "") || !n.parentId) return false;

  for (const s of nodes) {
    if (s.id === n.id || s.parentId !== n.parentId) continue;
    if (s.type !== "TEXT" || (s.text?.content ?? "").trim().length === 0) continue;
    const verticalGap = Math.max(0, Math.max(n.y - (s.y + s.h), s.y - (n.y + n.h)));
    if (verticalGap <= Math.max(n.h, s.h) * 1.5) return true;
  }
  return false;
}

/**
 * Builds the evaluator's input from the plugin's measured node tree.
 *
 * Only what the measurement can honestly supply enters the input: text with a
 * resolved colour pair and size, targets that look interactive by name and
 * shape, unlabelled icon controls, and colour-only state text. Everything
 * else is omitted on purpose, so the evaluator's `notChecked` list says what
 * could not be verified rather than silently evaluating nothing.
 */
export function accessibilityInputFromMetrics(report: MetricsReport, revisionId: string, platform?: Platform): AccessibilityInput {
  const nodes = report.nodes.filter((n) => n.visible);
  const typeById = new Map(nodes.map((n) => [n.id, n.type] as const));

  const texts: AccessibilityText[] = [];
  const nonText: Array<{ id: string; label: string; contrastRatio: number }> = [];
  const targets: AccessibilityTarget[] = [];
  const controls: AccessibilityControl[] = [];
  const stateIndicators: AccessibilityStateIndicator[] = [];
  /** One indicator per node, whoever derives it first. */
  const seenStateIds = new Set<string>();
  const pushState = (indicator: AccessibilityStateIndicator): void => {
    if (seenStateIds.has(indicator.id)) return;
    seenStateIds.add(indicator.id);
    stateIndicators.push(indicator);
  };

  for (const n of nodes) {
    if (n.type === "TEXT" && n.text) {
      // The live critic's measurement discipline: the text's own fill is the
      // foreground; the composited background behind it is what contrast is
      // measured against. Variable-bound fills carry no hex, and evaluating
      // one guessed colour would be worse than skipping the text — those go
      // to the adapter's blind spot and the report says so.
      if (typeof n.text.color === "string" && typeof n.background === "string") {
        const measured = evaluateTextContrast({ color: n.text.color, background: n.background, fontSize: n.text.size, bold: false });
        if (!("unmeasurable" in measured)) {
          const perLine = estimateLineLength(n);
          texts.push({
            id: n.id,
            content: n.text.content.slice(0, 120),
            size: n.text.size ?? undefined,
            lineLength: perLine,
            contrastRatio: measured.ratio,
            isBold: false,
            encodesState: STATE_WORD.test(n.text.content),
          });
        }
      }
    } else if (INTERACTIVE_TYPES.has(n.type) && INTERACTIVE_NAME.test(n.name ?? "") && n.w >= 8 && n.h >= 8) {
      const hasLabel = hasAccessibleName(n, nodes);
      targets.push({ id: n.id, label: n.name, width: n.w, height: n.h });
      controls.push({ id: n.id, label: n.name, hasAccessibleName: hasLabel });
    }
    // Non-text contrast: filled shapes that visibly carry meaning (indicators)
    if (n.type !== "TEXT" && INTERACTIVE_TYPES.has(n.type) === false && typeof n.fill === "string" && INDICATOR_VS_SHAPE.test(n.name ?? "")) {
      const measured = evaluateTextContrast({ color: n.fill, background: n.background ?? null, fontSize: null, bold: false });
      if (!("unmeasurable" in measured) && (n.background ?? null)) {
        nonText.push({ id: n.id, label: n.name, contrastRatio: measured.ratio });
      }
    }
  }

  // Colour-only state, comparative form (issue #23 §5): when identical text
  // content appears in two or more resolved colours ON THE SAME COMPOSITED
  // SURFACE, the difference between those elements is carried by colour
  // alone — the shared content cannot distinguish them. A different surface
  // per element is decorative tone inversion (nav on dark, footer on light),
  // not state, so the rule stays silent there. Which side of encodesState
  // semantics the content lands on decides the verdict: content that names a
  // state ("Ready") carries a redundant textual cue and passes; neutral
  // content ("Status") leaves the colour as the only state carrier, which
  // the evaluator blocks on.
  const byContent = new Map<string, NodeMetrics[]>();
  for (const n of nodes) {
    if (n.type !== "TEXT" || !n.text || typeof n.text.color !== "string") continue;
    const key = n.text.content.trim();
    if (key.length === 0) continue;
    const group = byContent.get(key) ?? [];
    group.push(n);
    byContent.set(key, group);
  }
  for (const [content, group] of byContent) {
    if (group.length < 2) continue;
    const colours = new Set(group.map((n) => (n.text!.color as string).toUpperCase()));
    const surfaces = new Set(group.map((n) => n.background ?? "").filter(Boolean));
    if (colours.size < 2 || surfaces.size !== 1) continue;
    const hasRedundantCue = STATE_WORD.test(content);
    for (const n of group) {
      pushState({ id: n.id, label: content.slice(0, 40), colorOnly: true, hasRedundantCue });
    }
  }

  // Nearest-gap for targets is computable from the boxes: same-parent
  // neighbours only, so a gap measurement names what it measured.
  for (const t of targets) {
    const own = nodes.find((n) => n.id === t.id);
    let nearestGap: number | undefined;
    if (own?.parentId) {
      for (const s of nodes) {
        if (s.id === t.id || s.parentId !== own.parentId) continue;
        if (!INTERACTIVE_TYPES.has(s.type) || !INTERACTIVE_NAME.test(s.name ?? "")) continue;
        const gap = gapBetween(own, s);
        if (nearestGap === undefined || gap < nearestGap) nearestGap = gap;
      }
    }
    if (nearestGap !== undefined) t.nearestGap = nearestGap;
  }

  return {
    revisionId,
    ...(platform !== undefined ? { platform } : {}),
    texts: texts.length > 0 ? texts : undefined,
    nonText: nonText.length > 0 ? nonText : undefined,
    stateIndicators: stateIndicators.length > 0 ? stateIndicators : undefined,
    targets: targets.length > 0 ? targets : undefined,
    controls: controls.length > 0 ? controls : undefined,
  };
}

const INDICATOR_VS_SHAPE = /\b(dot|indicator|badge|led|status)\b/i;

/** Rough characters-per-line for the 95-char limit check. */
function estimateLineLength(n: NodeMetrics): number | undefined {
  if (!n.text) return undefined;
  const content = n.text.content;
  if (content.includes("\n")) return Math.round(content.length / Math.max(1, content.split("\n").length));
  // Single-line text: the measured fill width against the font size gives the
  // characters that fit one line; a narrower box than the content means wrap.
  if (n.w <= 0 || !n.text.size) return undefined;
  return Math.round(n.w / (n.text.size * 0.5));
}

/** Horizontal/vertical gap between two boxes that do not overlap. */
function gapBetween(a: NodeMetrics, b: NodeMetrics): number {
  const dx = Math.max(b.x - (a.x + a.w), a.x - (b.x + b.w), 0);
  const dy = Math.max(b.y - (a.y + a.h), a.y - (b.y + b.h), 0);
  return Math.round(Math.max(dx, dy));
}
