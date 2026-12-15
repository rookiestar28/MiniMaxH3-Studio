// What the planning section tells the user about the reference route, in each locale: why a film
// runs without a reference picture, and why the picture could not be made.
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NlePlanningSection } from "../src/components/nle/NlePlanningSection";
import { nleCopy } from "../src/components/nle/nleCopy";
import { plainReason } from "../src/components/plainReasons";
import type { ReferenceRouteReason } from "../src/host/referenceRouteReason";
import { SUPPORTED_LOCALES, type Locale } from "../src/i18n/catalog";
import {
  initialNlePlanningState,
  initialNleReadinessState,
  type NlePlanningState,
} from "../src/state/nleWorkspaceState";
import { fp, proposedProjection } from "./support/nleSequenceFixture";
import { spyActions } from "./support/nleWorkspaceBinding";

afterEach(cleanup);

const REASONS: readonly ReferenceRouteReason[] = [
  "continuation_unavailable",
  "still_node_missing",
  "still_assets_missing",
  "r2v_template_missing",
  "ref2va_model_missing",
  "ref2va_lora_missing",
  "reference_prompt_too_long",
];
const STILL_CODES = [
  "reference_still_assets_changed",
  "reference_still_queue_rejected",
  "reference_still_submission_unknown",
  "reference_still_generation_failed",
  "reference_still_output_missing",
  "reference_still_history_unavailable",
  "reference_still_prompt_refused",
];

describe.each(SUPPORTED_LOCALES)("the reference route copy in %s", (locale) => {
  function section(planning: Partial<NlePlanningState>) {
    return render(
      <NlePlanningSection
        locale={locale as Locale}
        planning={{ ...initialNlePlanningState, ...planning }}
        readiness={initialNleReadinessState}
        workspaceFingerprint={fp("a")}
        enabled
        actions={{ ...spyActions(), setSegmentJoins: vi.fn() } as never}
      />,
    ).container;
  }
  const note = (container: HTMLElement) =>
    container.querySelector('[data-h3-nle-status="planning-reference-route"]');

  it("shows nothing when the route was taken or never asked for", () => {
    expect(note(section({}))).toBeNull();
    expect(note(section({ referenceRouteNotice: null }))).toBeNull();
  });

  it.each(REASONS)("tells the reason %s in its own words", (reason) => {
    const element = note(section({ referenceRouteNotice: reason }))!;
    expect(element.getAttribute("data-code")).toBe(reason);
    expect(element.textContent).toBe(
      plainReason(locale, "planning", `reference_route_${reason}`),
    );
  });

  it("has a sentence for every reason and failure, never an internal code", () => {
    const fallback = plainReason(locale, "planning", "an_unknown_code");
    const codes = [
      ...REASONS.map((reason) => `reference_route_${reason}`),
      ...STILL_CODES,
    ];
    for (const code of codes) {
      const sentence = plainReason(locale, "planning", code);
      expect(sentence, code).not.toBe(fallback);
      expect(sentence, code).not.toContain("_");
      if (locale !== "en")
        expect(sentence, code).not.toBe(plainReason("en", "planning", code));
    }
  });

  it("shows a failed still through the planning error line", () => {
    const container = section({
      status: "error",
      error: "reference_still_generation_failed",
    });
    const line = container.querySelector(
      '[data-h3-nle-status="planning-error"]',
    )!;
    expect(line.textContent).toBe(
      plainReason(locale, "planning", "reference_still_generation_failed"),
    );
  });
});

describe.each(SUPPORTED_LOCALES)("the reference card note in %s", (locale) => {
  const copy = nleCopy(locale as Locale).sequence.referenceCard;
  const proposalWith = (state: "pending" | "ready") => {
    const base = proposedProjection();
    return {
      ...base,
      proposal: {
        ...(base.proposal as unknown as object),
        execution: {
          schema: "h3.context.sequence_execution_descriptor.v1",
          execution_mode: "ref2va",
          origin: "text_only",
          card: {
            state,
            recipe_key: fp("c"),
            receipt_fingerprint: state === "ready" ? fp("d") : null,
          },
        },
      },
    } as never;
  };
  function note(projection: unknown) {
    return render(
      <NlePlanningSection
        locale={locale as Locale}
        planning={{ ...initialNlePlanningState, projection } as never}
        readiness={initialNleReadinessState}
        workspaceFingerprint={fp("a")}
        enabled
        actions={{ ...spyActions(), setSegmentJoins: vi.fn() } as never}
      />,
    ).container.querySelector('[data-h3-nle-status="planning-reference-card"]');
  }

  it.each([
    ["pending", copy.pending],
    ["ready", copy.ready],
  ] as const)("says what a %s card means", (state, sentence) => {
    const element = note(proposalWith(state))!;
    expect(element.getAttribute("data-code")).toBe(state);
    expect(element.textContent).toBe(sentence);
  });

  it("says nothing for a plan with no card", () => {
    expect(note(proposedProjection())).toBeNull();
  });
});
