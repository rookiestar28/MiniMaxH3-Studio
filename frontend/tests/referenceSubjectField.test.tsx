// The line about the subject of a text film's reference picture, in the planning section: where it
// is offered, what it says in each locale, and that typing reaches the one action. The control id
// is the one the sibling reference-picture switch is told about, `planning.reference_subject`.
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NlePlanningSection } from "../src/components/nle/NlePlanningSection";
import { nleCopy } from "../src/components/nle/nleCopy";
import { SUPPORTED_LOCALES, type Locale } from "../src/i18n/catalog";
import {
  initialNlePlanningState,
  initialNleReadinessState,
  type NlePlanningState,
} from "../src/state/nleWorkspaceState";
import { fp } from "./support/nleSequenceFixture";
import { spyActions } from "./support/nleWorkspaceBinding";

afterEach(cleanup);

const CONTROL = '[data-h3-nle-control="planning.reference_subject"]';

function section(
  locale: Locale,
  planning: Partial<NlePlanningState>,
  options: {
    contextTaskMode?: string;
    setter?: boolean;
    enabled?: boolean;
  } = {},
) {
  const setReferenceSubject = vi.fn();
  const view = render(
    <NlePlanningSection
      locale={locale}
      planning={{ ...initialNlePlanningState, ...planning }}
      readiness={initialNleReadinessState}
      workspaceFingerprint={fp("a")}
      enabled={options.enabled ?? true}
      actions={
        {
          ...spyActions(),
          setSegmentJoins: vi.fn(),
          ...(options.setter === false ? {} : { setReferenceSubject }),
        } as never
      }
      contextTaskMode={
        "contextTaskMode" in options ? options.contextTaskMode : "t2va"
      }
    />,
  );
  return {
    container: view.container,
    control: view.container.querySelector<HTMLInputElement>(CONTROL),
    setReferenceSubject,
  };
}

describe("where the subject line is offered", () => {
  it("is offered for a Text to Video plan that joins continuously on a host that can continue", () => {
    const { control } = section("en", { segmentJoins: "continuous" });
    expect(control).not.toBeNull();
    expect(control!.type).toBe("text");
  });

  it.each(["ref2va", "i2va", "fl2va", "l2va", "", undefined])(
    "is never offered for the mode %j",
    (contextTaskMode) => {
      const { control } = section(
        "en",
        { segmentJoins: "continuous" },
        { contextTaskMode },
      );
      expect(control).toBeNull();
    },
  );

  it('is never offered for "Cuts only"', () => {
    expect(section("en", { segmentJoins: "cuts" }).control).toBeNull();
  });

  it.each([
    "host_modules",
    "template_endpoints",
    "grid_constants",
    "guide_node",
    "guide_schema",
    "layout_behaviour",
  ] as const)(
    "is never offered when continuation is unavailable: %s",
    (reason) => {
      expect(
        section("en", {
          segmentJoins: "continuous",
          continuationUnavailable: reason,
        }).control,
      ).toBeNull();
    },
  );

  it("is not offered by a binding that has no action for it", () => {
    expect(
      section("en", { segmentJoins: "continuous" }, { setter: false }).control,
    ).toBeNull();
  });

  it("is a default plan's own state: Text to Video, continuous, nothing written", () => {
    const { control, container } = section("en", {});
    expect(control!.value).toBe("");
    expect(
      container.querySelector(
        '[data-h3-nle-status="planning-reference-subject-count"]',
      )!.textContent,
    ).toBe("0 / 400");
  });

  it("is disabled while the plan works or the surface is not enabled", () => {
    expect(section("en", { status: "proposing" }).control!.disabled).toBe(true);
    expect(section("en", {}, { enabled: false }).control!.disabled).toBe(true);
    expect(section("en", {}).control!.disabled).toBe(false);
  });
});

describe.each(SUPPORTED_LOCALES)("the subject line in %s", (locale) => {
  const copy = nleCopy(locale as Locale).sequence;

  it("has its own label, hint and counter, and no internal code", () => {
    const { container } = section(locale as Locale, {
      referenceSubject: "A tall woman",
    });
    const label = container.querySelector(`label:has(${CONTROL}) span`)!;
    expect(label.textContent).toBe(copy.referenceSubject);
    const hint = container.querySelector(
      '[data-h3-nle-status="planning-reference-subject"]',
    )!;
    expect(hint.textContent).toContain(copy.referenceSubjectHint);
    expect(hint.textContent).toContain("12 / 400");
    expect(hint.getAttribute("lang")).toBe(locale);
    for (const word of [copy.referenceSubject, copy.referenceSubjectHint])
      expect(word).not.toMatch(/[a-z]+_[a-z]+/u);
    if (locale !== "en") {
      const english = nleCopy("en").sequence;
      expect(copy.referenceSubject).not.toBe(english.referenceSubject);
      expect(copy.referenceSubjectHint).not.toBe(english.referenceSubjectHint);
    }
  });

  it("counts code points, as the rule does", () => {
    const { container } = section(locale as Locale, {
      referenceSubject: "\u{1f600}\u{1f600}",
    });
    expect(
      container.querySelector(
        '[data-h3-nle-status="planning-reference-subject-count"]',
      )!.textContent,
    ).toBe("2 / 400");
  });
});

describe("typing in the subject line", () => {
  it("gives the typed text to the one action, as typed", () => {
    const { control, setReferenceSubject } = section("en", {});
    fireEvent.change(control!, { target: { value: "A tall woman " } });
    expect(setReferenceSubject).toHaveBeenCalledTimes(1);
    expect(setReferenceSubject).toHaveBeenCalledWith("A tall woman ");
  });

  it("shows what the state holds", () => {
    const { control } = section("en", { referenceSubject: "A tall woman" });
    expect(control!.value).toBe("A tall woman");
  });
});
