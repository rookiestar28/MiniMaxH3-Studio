/**
 * The proposed-plan list as the text-surface plan draws it (gates A3, A4, A5 and A9): one card per
 * segment, one join strip per boundary holding the button that switches it, an identical scene said
 * once, a long value clamped to four lines with a disclosure, and a notice for what blocks.
 *
 * jsdom does no layout, so a value is taken to overflow by the clamp's own fallback (a text longer
 * than 240 characters); the real overflow measurement is the browser spec's.
 */
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NlePlanningSection } from "../src/components/nle/NlePlanningSection";
import { fill, nleCopy } from "../src/components/nle/nleCopy";
import type { NleWorkspaceBinding } from "../src/components/nle/nleWorkspaceBinding";
import type { PlanningProjection } from "../src/contracts/productionPlanningCodec";
import { SUPPORTED_LOCALES, type Locale } from "../src/i18n/catalog";
import {
  initialNlePlanningState,
  initialNleReadinessState,
  type NlePlanningState,
  type NleReadinessState,
} from "../src/state/nleWorkspaceState";
import { fp, planningProjection } from "./support/nleSequenceFixture";

afterEach(cleanup);

type Join = "cut" | "continuation_v1";

const SCENE = "integrated_multimodal_description: [Shot 1] The fox runs.";
const LONG = `integrated_multimodal_description: ${"A fox crosses the field. ".repeat(30)}`;

function projection(
  segments: readonly { prompt: string; join: Join }[],
  blockers: string[] = [],
  holds: string[] = [],
): PlanningProjection {
  return planningProjection({
    admission_id: "admission_owned",
    proposal: {
      proposal_id: "proposal_owned",
      revision: 1,
      fingerprint: fp("6"),
      importable: blockers.length === 0,
      blocker_codes: blockers,
      start_hold_codes: holds,
      segments: segments.map((segment, index) => ({
        segment_id: `segment_${index + 1}`,
        ordinal: index + 1,
        task_mode: "t2va",
        duration_seconds: 10,
        join_policy: segment.join,
        local_prompt: segment.prompt,
      })),
    },
  }) as unknown as PlanningProjection;
}

function show(
  segments: readonly { prompt: string; join: Join }[],
  options: {
    locale?: Locale;
    blockers?: string[];
    holds?: string[];
    cutBoundaries?: number[];
    stale?: boolean;
  } = {},
) {
  const switchJoinBoundary = vi.fn(async () => undefined);
  const actions = new Proxy(
    { switchJoinBoundary },
    { get: (target, key) => (target as never)[key] ?? (() => undefined) },
  ) as unknown as NleWorkspaceBinding["actions"];
  const view = render(
    <NlePlanningSection
      locale={options.locale ?? "en"}
      planning={{
        ...initialNlePlanningState,
        status: "proposed",
        projection: projection(segments, options.blockers, options.holds),
        boundWorkspaceFingerprint: fp("a"),
        cutBoundaries: options.cutBoundaries ?? [],
      }}
      readiness={initialNleReadinessState}
      workspaceFingerprint={options.stale ? fp("b") : fp("a")}
      enabled
      actions={actions}
    />,
  );
  return { ...view, switchJoinBoundary };
}

const THREE = [
  { prompt: SCENE, join: "cut" as Join },
  { prompt: SCENE, join: "continuation_v1" as Join },
  {
    prompt: "integrated_multimodal_description: [Shot 2] A hawk.",
    join: "cut" as Join,
  },
];

/** The strip above a segment card: the presentational item just before it. */
function stripOf(container: HTMLElement, segment: string): HTMLElement {
  const card = container.querySelector(`[data-h3-nle-segment="${segment}"]`)!;
  return card.previousElementSibling as HTMLElement;
}

describe("the segment cards and their join strips (A3, A4)", () => {
  it("counts segments only: each strip is a presentational item between two cards", () => {
    const { container } = show(THREE);
    const list = container.querySelector(".h3-seg-list")!;
    expect([...list.children].map((child) => child.className)).toEqual([
      "h3-seg-card",
      "h3-seg-join",
      "h3-seg-card",
      "h3-seg-join",
      "h3-seg-card",
    ]);
    for (const strip of list.querySelectorAll(":scope > .h3-seg-join")) {
      expect(strip.getAttribute("role")).toBe("presentation");
      expect(strip.hasAttribute("data-h3-nle-segment")).toBe(false);
    }
    expect(
      within(list as HTMLElement)
        .getAllByRole("listitem")
        .filter((item) => item.parentElement === list),
    ).toHaveLength(3);
  });

  it("keeps the strip and its button outside both cards", () => {
    const { container } = show(THREE);
    for (const card of container.querySelectorAll(".h3-seg-card")) {
      expect(card.querySelector("[data-h3-nle-join]")).toBeNull();
      expect(
        card.querySelector('[data-h3-nle-control="planning.switch_join"]'),
      ).toBeNull();
    }
  });

  it("puts the switch button in the strip of the boundary it switches", () => {
    const { container, switchJoinBoundary } = show(THREE);
    const text = nleCopy("en").sequence;
    const strip = stripOf(container, "segment_2");
    const button = within(strip).getByRole("button", {
      name: fill(text.switchToCutLabel, { previous: 1, ordinal: 2 }),
    });
    expect(button.textContent).toBe(text.switchToCut);
    expect(strip.getAttribute("data-h3-nle-join")).toBe("continuation_v1");
    expect(strip.querySelector("small")!.textContent).toBe(
      fill(text.boundaryJoin, { previous: 1 }),
    );
    fireEvent.click(button);
    expect(switchJoinBoundary).toHaveBeenCalledTimes(1);
    expect(switchJoinBoundary).toHaveBeenCalledWith(10_000);
  });

  it("keeps the join sentence alone in its element and marks a switched cut", () => {
    const { container } = show(
      [
        { prompt: SCENE, join: "cut" },
        {
          prompt: "integrated_multimodal_description: [Shot 2] A hawk.",
          join: "cut",
        },
      ],
      { cutBoundaries: [10_000] },
    );
    const text = nleCopy("en").sequence;
    const strip = container.querySelector(
      '[data-h3-nle-join-switched="true"]',
    ) as HTMLElement;
    const sentence = strip.querySelector("small")!;
    expect(sentence.textContent).toBe(
      fill(text.boundarySwitched, { previous: 1 }),
    );
    // The sentence stands alone; the restore button is its sibling in the same strip.
    expect(sentence.querySelector("button")).toBeNull();
    const restore = within(strip).getByRole("button", {
      name: fill(text.restoreJoinLabel, { previous: 1, ordinal: 2 }),
    });
    expect(restore.textContent).toBe(text.restoreJoin);
  });

  it("gives an ordinary cut a strip with no button", () => {
    const { container } = show(THREE);
    const third = stripOf(container, "segment_3");
    expect(third.querySelector("button")).toBeNull();
    expect(
      third.querySelector(".h3-join-mark")!.getAttribute("data-kind"),
    ).toBe("cut");
    const second = stripOf(container, "segment_2");
    expect(
      second.querySelector(".h3-join-mark")!.getAttribute("data-kind"),
    ).toBe("joined");
  });

  it("leaves the marks out of the accessibility tree", () => {
    const { container } = show(THREE);
    for (const mark of container.querySelectorAll("svg"))
      expect(mark.getAttribute("aria-hidden")).toBe("true");
  });
});

describe("the same scene, said once (A3, A5)", () => {
  it("collapses a scene equal to the one above and opens on request", () => {
    const { container } = show(THREE);
    const text = nleCopy("en").sequence;
    const second = container.querySelector(
      '[data-h3-nle-segment="segment_2"]',
    )!;
    const plate = second.querySelector(
      "[data-h3-nle-prompt-same]",
    ) as HTMLElement;
    expect(plate.getAttribute("data-h3-nle-prompt-same")).toBe("1");
    expect(plate.textContent).toContain(fill(text.sameScene, { previous: 1 }));
    const toggle = within(plate).getByRole("button", {
      name: text.showFullScene,
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    // The toggle controls the element that holds the full scene. The scene is in the document
    // while collapsed, hidden until it is opened.
    const controlled = document.getElementById(
      toggle.getAttribute("aria-controls")!,
    )!;
    expect(plate.contains(controlled)).toBe(true);
    expect(controlled.hidden).toBe(true);
    const scene = controlled.querySelector("[data-h3-nle-prompt-block]")!;
    expect(scene.textContent).toContain("[Shot 1] The fox runs.");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toBe(text.showLessScene);
    expect(controlled.hidden).toBe(false);
    expect(controlled.querySelector("[data-h3-nle-prompt-block]")).toBe(scene);
  });

  it("shows the first scene in full and a different scene in full", () => {
    const { container } = show(THREE);
    const first = container.querySelector('[data-h3-nle-segment="segment_1"]')!;
    const third = container.querySelector('[data-h3-nle-segment="segment_3"]')!;
    expect(first.querySelector("[data-h3-nle-prompt-same]")).toBeNull();
    expect(third.querySelector("[data-h3-nle-prompt-same]")).toBeNull();
    expect(first.querySelector("[data-h3-nle-prompt-block]")).not.toBeNull();
    expect(third.textContent).toContain("[Shot 2] A hawk.");
  });

  it("compares the exact text: a scene that differs by one character is shown", () => {
    const { container } = show([
      { prompt: SCENE, join: "cut" },
      { prompt: `${SCENE}.`, join: "cut" },
    ]);
    expect(container.querySelector("[data-h3-nle-prompt-same]")).toBeNull();
  });
});

describe("the four-line clamp (A3, A5)", () => {
  it("offers the full text for a long value, and leaves a short one alone", () => {
    const { container } = show([
      { prompt: LONG, join: "cut" },
      {
        prompt: "integrated_multimodal_description: [Shot 2] A hawk.",
        join: "cut",
      },
    ]);
    const text = nleCopy("en").sequence;
    const long = container.querySelector('[data-h3-nle-segment="segment_1"]')!;
    const short = container.querySelector('[data-h3-nle-segment="segment_2"]')!;
    expect(short.querySelector(".h3-disclosure")).toBeNull();
    const clamp = long.querySelector(".h3-clamp") as HTMLElement;
    // The whole text is in the document whether or not it is clamped.
    expect(clamp.textContent).toBe(
      LONG.slice("integrated_multimodal_description: ".length),
    );
    expect(clamp.getAttribute("data-h3-clamp")).toBe("closed");
    const toggle = within(long as HTMLElement).getByRole("button", {
      name: text.showFullScene,
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-controls")).toBe(clamp.id);
    fireEvent.click(toggle);
    expect(clamp.getAttribute("data-h3-clamp")).toBe("open");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toBe(text.showLessScene);
    fireEvent.click(toggle);
    expect(clamp.getAttribute("data-h3-clamp")).toBe("closed");
    expect(toggle.textContent).toBe(text.showFullScene);
  });
});

describe("the notice and the hint (A1, A5)", () => {
  it("shows blockers as a notice, and holds under their own section heading", () => {
    const { container } = show(THREE, {
      blockers: ["hard_content_crosses_boundary"],
      holds: ["managed_execution_qualification_pending"],
    });
    const section = container.querySelector(".h3-text-section")!;
    const blockers = container.querySelector(
      '[data-h3-nle-status="proposal-blockers"]',
    )!;
    const holds = section.querySelector(
      '[data-h3-nle-status="proposal-holds"]',
    )!;
    expect(blockers.getAttribute("data-tone")).toBe("danger");
    expect(holds.getAttribute("data-tone")).toBe("info");
    expect(blockers.getAttribute("data-codes")).toBe(
      "hard_content_crosses_boundary",
    );
    expect(blockers.querySelector("strong")!.textContent).toBe(
      nleCopy("en").sequence.blockers,
    );
    expect(section.contains(blockers)).toBe(false);
    // "Before generating" heads a section; the notice under it does not repeat the words.
    const heading = section.querySelector("h5.h3-text-heading")!;
    expect(heading.textContent).toBe(nleCopy("en").sequence.holds);
    expect(holds.querySelector("strong")).toBeNull();
    expect(section.firstElementChild).toBe(heading);
  });

  it("draws no section when nothing blocks or holds", () => {
    const { container } = show(THREE);
    expect(container.querySelector(".h3-text-section")).toBeNull();
  });

  it("puts the joins hint inside the field group, under the joins control", () => {
    const { container } = show(THREE);
    const group = container.querySelector(".h3-plan-fields")!;
    const hint = group.querySelector('[data-h3-nle-status="planning-joins"]')!;
    expect(hint.className).toBe("h3-hint");
    expect(hint.textContent).toBe(nleCopy("en").sequence.joinsHint);
    const row = (name: string) =>
      group
        .querySelector(`[data-h3-nle-control="planning.${name}"]`)!
        .closest(".h3-plan-field");
    expect(hint.previousElementSibling).toBe(row("segment_joins"));
    expect(hint.nextElementSibling).toBe(row("opening_video"));
  });

  it("groups the plan fields as rows that keep their old hooks", () => {
    const { container } = show(THREE);
    const group = container.querySelector(".h3-plan-fields")!;
    expect(group.classList.contains("h3-field-group")).toBe(true);
    const rows = [...group.querySelectorAll(".h3-plan-field")];
    expect(
      rows.map((row) =>
        row
          .querySelector("[data-h3-nle-control]")!
          .getAttribute("data-h3-nle-control"),
      ),
    ).toEqual([
      "planning.target_seconds",
      "planning.policy",
      "planning.segment_joins",
      "planning.opening_video",
    ]);
    for (const row of rows)
      expect(row.classList.contains("h3-field-row")).toBe(true);
  });

  it("says a stale plan as a notice with the same text and status role", () => {
    const { container } = show(THREE, { stale: true });
    const stale = container.querySelector(
      '[data-h3-nle-status="planning-stale"]',
    )!;
    expect(stale.getAttribute("role")).toBe("status");
    expect(stale.getAttribute("data-tone")).toBe("danger");
    expect(stale.textContent).toBe(nleCopy("en").sequence.stale);
  });

  it("shows the planning context as a plate and keeps its two sentences", () => {
    const { container } = show(THREE);
    const plate = container.querySelector(
      '[data-h3-nle-status="planning-context"]',
    )!;
    expect(plate.classList.contains("h3-readout")).toBe(true);
    expect(plate.textContent).toContain("Planning context prepared (revision");
    expect(plate.textContent).toContain("Source context:");
    expect(plate.textContent).toContain("Production target:");
  });
});

/** The section with a planning and readiness state of the caller's choosing. */
function showState(
  planning: Partial<NlePlanningState>,
  readiness: Partial<NleReadinessState> = {},
) {
  const actions = new Proxy(
    {},
    { get: () => () => undefined },
  ) as unknown as NleWorkspaceBinding["actions"];
  return render(
    <NlePlanningSection
      locale="en"
      planning={{
        ...initialNlePlanningState,
        status: "prepared",
        projection: projection(THREE),
        boundWorkspaceFingerprint: fp("a"),
        ...planning,
      }}
      readiness={{ ...initialNleReadinessState, ...readiness }}
      workspaceFingerprint={fp("a")}
      enabled
      actions={actions}
    />,
  );
}

describe("the storyboard review and the status lines (A3, A5)", () => {
  it("groups the script and each shot as field rows, long fields stacked", () => {
    const { container } = showState({
      storyboardReviewOpen: true,
      storyboardRows: [
        {
          shotId: "shot-1",
          ordinal: 1,
          startMilliseconds: 0,
          endMilliseconds: 10_000,
          text: "A blue sphere turns.",
          hardBoundary: false,
        },
      ],
    });
    const region = container.querySelector(
      '[data-h3-nle-region="storyboard-review"]',
    )!;
    const script = region.querySelector("textarea")!.closest(".h3-field-row")!;
    expect(script.getAttribute("data-h3-row")).toBe("stack");
    const group = script.parentElement!;
    expect(group.classList.contains("h3-field-group")).toBe(true);
    expect(group.querySelector(".h3-hint")!.textContent).toBe(
      nleCopy("en").sequence.scriptHint,
    );
    const shot = region.querySelector(".h3-nle-storyboard > li")!;
    expect(shot.classList.contains("h3-field-group")).toBe(true);
    for (const field of shot.querySelectorAll("input"))
      expect(field.closest(".h3-field-row")).not.toBeNull();
  });

  it("says an imported plan as an ok notice that keeps its fingerprint", () => {
    const { container } = showState({
      status: "imported",
      plan: {
        plan_fingerprint: fp("c"),
        segment_ids: ["segment.one", "segment.two"],
        cut_boundary_receipts: [],
      } as never,
    });
    const notice = container.querySelector('[data-h3-nle-status="plan"]')!;
    expect(notice.getAttribute("data-tone")).toBe("ok");
    expect(notice.getAttribute("data-h3-nle-plan")).toBe(fp("c"));
    expect(notice.textContent).toBe(
      fill(nleCopy("en").sequence.imported, { count: 2 }),
    );
  });

  it("puts the held reason as a sentence under the readiness chip", () => {
    const { container } = showState(
      {},
      {
        status: "held",
        readiness: { reason: "qualification_assets_unresolved" } as never,
      },
    );
    const reason = container.querySelector(
      '[data-h3-nle-status="readiness-reason"]',
    )!;
    expect(reason.className).toBe("h3-text");
    expect(reason.getAttribute("data-code")).toBe(
      "qualification_assets_unresolved",
    );
    expect(
      container.querySelector('[data-h3-nle-status="readiness"]'),
    ).not.toBeNull();
  });
});

describe("the three new strings (A9)", () => {
  it.each(SUPPORTED_LOCALES)(
    "are present, distinct and plain in %s",
    (locale) => {
      const text = nleCopy(locale).sequence;
      for (const value of [
        text.showFullScene,
        text.showLessScene,
        text.sameScene,
      ])
        expect(value.length).toBeGreaterThan(0);
      expect(
        new Set([text.showFullScene, text.showLessScene, text.sameScene]).size,
      ).toBe(3);
      expect(fill(text.sameScene, { previous: 3 })).toContain("3");
      expect(fill(text.sameScene, { previous: 3 })).not.toContain("{");
      expect(text.sameScene).toContain("{previous}");
    },
  );

  it("match the wording the owner confirmed", () => {
    const words = {
      en: ["Show full scene", "Show less", "Same scene as segment {previous}"],
      "zh-TW": ["顯示完整場景", "收合", "與第 {previous} 段場景相同"],
      "zh-CN": ["显示完整场景", "收起", "与第 {previous} 段场景相同"],
    } as const;
    for (const locale of SUPPORTED_LOCALES) {
      const text = nleCopy(locale).sequence;
      expect([text.showFullScene, text.showLessScene, text.sameScene]).toEqual([
        ...words[locale],
      ]);
    }
  });

  it.each(SUPPORTED_LOCALES)("render in the list in %s", (locale) => {
    const { container } = show(THREE, { locale });
    const text = nleCopy(locale).sequence;
    expect(container.textContent).toContain(
      fill(text.sameScene, { previous: 1 }),
    );
  });
});
