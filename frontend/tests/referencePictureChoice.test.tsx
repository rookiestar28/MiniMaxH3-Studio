/**
 * The reference-picture choice of a Text to Video plan, in the browser.
 *
 * The choice is one boolean of session state, on by default. Only the proposal reads it: off asks
 * for no route, so the plan is the plain plan that runs every segment from its own text. The route
 * request itself is covered in `nleReferenceRoute.test.ts` and the propose payload in
 * `nleWorkspaceSequence.test.ts`; this file covers the state it lives in and the control that sets it.
 */
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NlePlanningSection } from "../src/components/nle/NlePlanningSection";
import { nleCopy } from "../src/components/nle/nleCopy";
import type { ContinuationUnavailableReason } from "../src/contracts/managedQualificationCodec";
import type { PlanningProjection } from "../src/contracts/productionPlanningCodec";
import { SUPPORTED_LOCALES, type Locale } from "../src/i18n/catalog";
import {
  createNleWorkspacePlanning,
  type NlePlanningSessionCore,
} from "../src/lifecycle/nleWorkspacePlanning";
import {
  initialNlePlanningState,
  initialNleReadinessState,
  initialNleWorkspaceState,
  type NlePlanningState,
  type NleWorkspaceState,
} from "../src/state/nleWorkspaceState";
import {
  CONTEXT_HANDLE,
  HANDLE,
  fp,
  planningProjection,
} from "./support/nleSequenceFixture";
import { spyActions } from "./support/nleWorkspaceBinding";

afterEach(cleanup);

/** The real planning slice over a session state held here; the server is a mocked client. */
function planningSlice(planning: Partial<NlePlanningState> = {}) {
  let state: NleWorkspaceState = {
    ...initialNleWorkspaceState,
    planning: Object.freeze({ ...initialNlePlanningState, ...planning }),
  };
  const send = vi.fn(async (..._args: unknown[]): Promise<unknown> =>
    planningProjection(),
  );
  const core = {
    ctx: {
      deps: { productionPlanningClient: { send } },
      actions: { runProductionIntent: vi.fn() },
    },
    state: () => state,
    patch: (next: Partial<NleWorkspaceState>) => {
      state = { ...state, ...next };
    },
    nextRequestId: (prefix: string) => `${prefix}.1`,
    productionProjection: () => ({
      workspaceHandle: HANDLE,
      workspaceRevision: 2,
      workspaceFingerprint: fp("a"),
      segments: [],
    }),
    contextProjection: () => ({
      workspace_id: CONTEXT_HANDLE,
      report_revision: 0,
      report_fingerprint: fp("a"),
    }),
  } as unknown as NlePlanningSessionCore;
  return {
    slice: createNleWorkspacePlanning(core),
    planning: () => state.planning,
    send,
  };
}

const proposed = (): Partial<NlePlanningState> => ({
  status: "proposed",
  projection: planningProjection({
    admission_id: "admission_owned",
  }) as unknown as PlanningProjection,
  boundWorkspaceFingerprint: fp("a"),
  targetSeconds: 30,
  policy: "fixed_10",
  script: "[Shot 1] A blue sphere turns.",
  storyboardRows: Object.freeze([
    {
      shotId: "shot-1",
      ordinal: 1,
      startMilliseconds: 0,
      endMilliseconds: 10_000,
      text: "A blue sphere turns.",
      hardBoundary: false,
    },
  ]),
});

describe("the reference-picture state", () => {
  it("is on by default, so nothing changes for a user who never touches it", () => {
    expect(initialNlePlanningState.referencePicture).toBe(true);
    expect(planningSlice().planning().referencePicture).toBe(true);
  });

  it("stores the choice and asks for a new prepare, keeping everything the user typed", () => {
    const subject = planningSlice(proposed());
    subject.slice.nleSetReferencePicture(false);
    expect(subject.planning()).toMatchObject({
      referencePicture: false,
      status: "idle",
      projection: null,
      targetSeconds: 30,
      policy: "fixed_10",
      script: "[Shot 1] A blue sphere turns.",
      segmentJoins: "continuous",
    });
    expect(subject.planning().storyboardRows).toHaveLength(1);
    // Nothing is sent to the server by the choice itself; the next prepare binds it.
    expect(subject.send).not.toHaveBeenCalled();
  });

  it("keeps the continuation fact through the change", () => {
    const subject = planningSlice({
      ...proposed(),
      continuationUnavailable: "guide_node" as ContinuationUnavailableReason,
      segmentJoins: "cuts",
    });
    subject.slice.nleSetReferencePicture(false);
    expect(subject.planning()).toMatchObject({
      continuationUnavailable: "guide_node",
      segmentJoins: "cuts",
      referencePicture: false,
    });
  });

  it("changes nothing for the value it already holds", () => {
    const subject = planningSlice(proposed());
    const before = subject.planning();
    subject.slice.nleSetReferencePicture(true);
    expect(subject.planning()).toBe(before);
  });

  it("survives every other edit, so the picture never turns itself back on", () => {
    const subject = planningSlice(proposed());
    subject.slice.nleSetReferencePicture(false);
    subject.slice.nleSetTargetSeconds(20);
    expect(subject.planning().referencePicture).toBe(false);
    subject.slice.nleSetSegmentationPolicy("fixed_5");
    expect(subject.planning().referencePicture).toBe(false);
    subject.slice.nleSetSegmentJoins("cuts");
    expect(subject.planning().referencePicture).toBe(false);
    subject.slice.nleSetSegmentJoins("continuous");
    expect(subject.planning().referencePicture).toBe(false);
    subject.slice.nleSetStoryboardRows([]);
    expect(subject.planning().referencePicture).toBe(false);
    subject.slice.nleSetPlanningScript("A new script.");
    expect(subject.planning().referencePicture).toBe(false);
  });
});

describe.each(SUPPORTED_LOCALES)(
  "the reference-picture control in %s",
  (locale) => {
    const text = nleCopy(locale).sequence;

    function section(
      options: {
        planning?: Partial<NlePlanningState>;
        mode?: string | undefined;
        enabled?: boolean;
        withAction?: boolean;
      } = {},
    ) {
      const actions = {
        ...spyActions(),
        setSegmentJoins: vi.fn(),
        ...(options.withAction === false
          ? {}
          : { setReferencePicture: vi.fn() }),
      };
      const rendered = render(
        <NlePlanningSection
          locale={locale as Locale}
          planning={{ ...initialNlePlanningState, ...options.planning }}
          readiness={initialNleReadinessState}
          workspaceFingerprint={fp("a")}
          enabled={options.enabled ?? true}
          actions={actions}
          {...("mode" in options
            ? options.mode === undefined
              ? {}
              : { contextTaskMode: options.mode }
            : { contextTaskMode: "t2va" })}
        />,
      );
      return { actions, container: rendered.container };
    }

    const control = (container: HTMLElement) =>
      container.querySelector<HTMLInputElement>(
        '[data-h3-nle-control="planning.reference_picture"]',
      );

    it("is a switch, on by default, with its label and hint, for a Text to Video plan that joins continuously", () => {
      const { container } = section();
      const found = control(container)!;
      expect(found).not.toBeNull();
      expect(found.type).toBe("checkbox");
      expect(found.getAttribute("role")).toBe("switch");
      expect(found.checked).toBe(true);
      expect(container.textContent).toContain(text.referencePicture);
      const hint = container.querySelector(
        '[data-h3-nle-status="planning-reference-picture"]',
      )!;
      expect(hint.textContent).toBe(text.referencePictureHint);
      expect(hint.getAttribute("lang")).toBe(locale);
    });

    it("shows the choice that was made", () => {
      const { container } = section({ planning: { referencePicture: false } });
      expect(control(container)!.checked).toBe(false);
    });

    it("sends a change as the new value", () => {
      const { actions, container } = section();
      fireEvent.click(control(container)!);
      expect(actions.setReferencePicture).toHaveBeenCalledTimes(1);
      expect(actions.setReferencePicture).toHaveBeenCalledWith(false);
    });

    it.each(["ref2va", "i2va", "fl2va", "l2va", "", undefined])(
      "is not offered for a plan of mode %j",
      (mode) => {
        const { container } = section({ mode });
        expect(control(container)).toBeNull();
        expect(
          container.querySelector(
            '[data-h3-nle-status="planning-reference-picture"]',
          ),
        ).toBeNull();
      },
    );

    it("is not offered for cuts, nor where the host cannot continue a segment", () => {
      expect(
        control(section({ planning: { segmentJoins: "cuts" } }).container),
      ).toBeNull();
      expect(
        control(
          section({
            planning: {
              segmentJoins: "cuts",
              continuationUnavailable: "guide_node",
            },
          }).container,
        ),
      ).toBeNull();
    });

    it("is not offered when the session gives no action for it", () => {
      expect(control(section({ withAction: false }).container)).toBeNull();
    });

    it("is disabled while the plan is being made, and when the section is off", () => {
      for (const status of [
        "preparing",
        "admitting",
        "proposing",
        "importing",
      ] as const)
        expect(
          control(section({ planning: { status } }).container)!.disabled,
        ).toBe(true);
      expect(control(section({ enabled: false }).container)!.disabled).toBe(
        true,
      );
      expect(control(section().container)!.disabled).toBe(false);
    });
  },
);
