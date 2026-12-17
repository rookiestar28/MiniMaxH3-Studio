import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { NleSequencePanel } from "../src/components/nle/NleSequencePanel";
import { nleCopy } from "../src/components/nle/nleCopy";
import { plainReason } from "../src/components/plainReasons";
import { SUPPORTED_LOCALES, sidebarCopy } from "../src/i18n/catalog";
import {
  initialNleSequenceState,
  type NleSequenceUiState,
} from "../src/state/nleWorkspaceState";
import { bindingFixture, expandedState } from "./support/nleWorkspaceBinding";
import { liveMedia, readyStatus } from "./support/mediaRuntimeLive";
import { productionProjection } from "./support/nleSequenceFixture";
import { emptySequenceDiagnostics } from "../src/host/managedSequenceDiagnostics";
import {
  parseSequenceDiagnosticAttributes,
  sequenceDiagnosticAttributes,
} from "./e2e/host/frameSequenceDiagnostics";

afterEach(cleanup);

it("projects the exact closed hidden diagnostic contract without adding visible copy", () => {
  const base = bindingFixture({
    state: expandedState({
      sequence: { ...initialNleSequenceState, ui: "detach_ready" },
    }),
  });
  const rendered = render(<NleSequencePanel binding={base} />);
  const text = rendered.container.textContent;
  const diagnostic = {
    ...emptySequenceDiagnostics(),
    failureAttribution: {
      origin: "compiled-locator" as const,
      boundary: "source-observe" as const,
      managedAction: "unattributed" as const,
      httpStatusClass: "unattributed" as const,
    },
    parentState: "active" as const,
    gate: {
      childOrdinal: 2 as const,
      artifactRecorded: true,
      terminalKindKnown: true,
      terminalFingerprintPresent: true,
      released: true,
      parentTerminalRecorded: true,
    },
    successor: { ordinal: 3 as const, prepared: false },
  };
  const next = bindingFixture({
    state: expandedState({
      sequence: {
        ...initialNleSequenceState,
        ui: "detach_ready",
        diagnostics: diagnostic,
      },
    }),
  });
  rendered.rerender(<NleSequencePanel binding={next} />);
  const panel = rendered.container.querySelector("[data-h3-nle-sequence-ui]")!;
  const values = Object.fromEntries(
    sequenceDiagnosticAttributes.map((key) => [
      key,
      panel.getAttribute(`data-h3-nle-${key}`),
    ]),
  );
  expect(parseSequenceDiagnosticAttributes(values)).toEqual({
    ...diagnostic,
    failureCode: null,
    uiState: "detach_ready",
  });
  expect(rendered.container.textContent).toBe(text);
  expect(next.actions.startSequence).not.toHaveBeenCalled();
});

it("reads the projection exactly once after a start-up assembly refusal and assembles nothing", async () => {
  const live = liveMedia([readyStatus()]);
  const binding = bindingFixture({
    production: { status: "ready", projection: productionProjection() },
    mediaTools: live.media.mediaToolsBinding(),
  });
  const first = render(<NleSequencePanel binding={binding} />);
  await waitFor(() =>
    expect(live.actions.runProductionIntent).toHaveBeenCalledTimes(1),
  );
  expect(live.actions.runProductionIntent).toHaveBeenCalledWith({
    action: "read_projection",
  });
  first.unmount();
  render(<NleSequencePanel binding={binding} />);
  await act(async () => {});
  expect(live.actions.runProductionIntent).toHaveBeenCalledTimes(1);
  expect(live.client.send).not.toHaveBeenCalled();
});

it("announces the fixed recovery deadline after detach without extending it on remount", () => {
  const expiresAt = Date.UTC(2026, 8, 8, 12);
  const binding = bindingFixture({
    state: expandedState({
      sequence: {
        ...initialNleSequenceState,
        ui: "safe_to_leave",
        recoveryExpiresAtEpochMs: expiresAt,
      },
    }),
  });
  const first = render(<NleSequencePanel binding={binding} />);
  expect(screen.getByText(/2026-09-08T12:00:00.000Z/)).toBeTruthy();
  const original = first.container.querySelector(
    '[data-h3-nle-status="recovery-deadline"]',
  )!.textContent;
  first.unmount();
  const second = render(<NleSequencePanel binding={binding} />);
  expect(
    second.container.querySelector('[data-h3-nle-status="recovery-deadline"]')!
      .textContent,
  ).toBe(original);
  expect(binding.actions.startSequence).not.toHaveBeenCalled();
  expect(binding.actions.detachSequence).not.toHaveBeenCalled();
  expect(binding.actions.reattachSequence).not.toHaveBeenCalled();
});

// . The sequence pane shows what Start decided for the whole sequence, in the same words as
// the sidebar's status line, and nothing before a decision exists. The line is information only.
describe.each(SUPPORTED_LOCALES)(
  "the generation acceleration line in %s",
  (locale) => {
    const copy = sidebarCopy(locale).fastGeneration;
    const lineFor = (
      fastGeneration: NonNullable<
        (typeof initialNleSequenceState)["fastGeneration"]
      > | null,
    ) => {
      const binding = bindingFixture({
        locale,
        state: expandedState({
          sequence: { ...initialNleSequenceState, fastGeneration },
        }),
      });
      const rendered = render(<NleSequencePanel binding={binding} />);
      const line = rendered.container.querySelector(
        '[data-h3-nle-status="fast-generation"]',
      );
      const notice = rendered.container.querySelector(
        '[data-h3-nle-status="fast-generation-notice"]',
      );
      const startButton = rendered.container.querySelector(
        '[data-h3-nle-control="sequence.start"]',
      ) as HTMLButtonElement;
      return { rendered, line, notice, startButton, binding };
    };

    it("shows nothing before Start has decided", () => {
      const { line, notice } = lineFor(null);
      expect(line).toBeNull();
      expect(notice).toBeNull();
    });

    const lightning = { mode: "lightning", steps: 5 } as const;
    const normal = { mode: "standard", steps: 20 } as const;
    const all = (rendered: ReturnType<typeof lineFor>["rendered"]) => [
      ...rendered.container.querySelectorAll(
        '[data-h3-nle-status="fast-generation"]',
      ),
    ];

    it("shows the decided step count for a lightning sequence", () => {
      const { line, notice } = lineFor({
        acceleration: { image_to_video: lightning },
        notices: {},
      });
      expect(line!.textContent).toBe(copy.on.replace("{steps}", "5"));
      expect(line!.getAttribute("data-h3-fast-generation")).toBe("on");
      expect(line!.getAttribute("data-h3-steps")).toBe("5");
      expect(line!.hasAttribute("data-h3-group")).toBe(false);
      expect(notice).toBeNull();
    });

    it("shows off, with no notice, when the setting was off", () => {
      const { line, notice } = lineFor({
        acceleration: { image_to_video: normal },
        notices: {},
      });
      expect(line!.textContent).toBe(copy.off.replace("{steps}", "20"));
      expect(line!.getAttribute("data-h3-fast-generation")).toBe("off");
      expect(line!.getAttribute("data-h3-steps")).toBe("20");
      expect(notice).toBeNull();
    });

    it("shows unavailable, its count and the notice for a missing LoRA", () => {
      const { line, notice } = lineFor({
        acceleration: { image_to_video: normal },
        notices: { image_to_video: "fast_generation_lora_missing" },
      });
      expect(line!.textContent).toBe(copy.unavailable.replace("{steps}", "20"));
      expect(line!.getAttribute("data-h3-fast-generation")).toBe("unavailable");
      expect(line!.getAttribute("data-h3-steps")).toBe("20");
      expect(notice!.textContent).toBe(
        plainReason(
          locale,
          "fastGenerationNotice",
          "fast_generation_lora_missing",
        ),
      );
      expect(notice!.getAttribute("data-code")).toBe(
        "fast_generation_lora_missing",
      );
    });

    // Such a group runs the template's own count, which the sidebar does not know.
    it("states no count for a template without the switch, and no second notice", () => {
      const { line, notice } = lineFor({
        acceleration: { image_to_video: normal },
        notices: { image_to_video: "fast_generation_unavailable" },
      });
      expect(line!.textContent).toBe(copy.unavailableTemplate);
      expect(line!.textContent).not.toMatch(/\d/);
      expect(line!.getAttribute("data-h3-fast-generation")).toBe("unavailable");
      expect(line!.hasAttribute("data-h3-steps")).toBe(false);
      expect(notice).toBeNull();
    });

    it("shows one unnamed line when both groups read the same", () => {
      const { rendered } = lineFor({
        acceleration: {
          image_to_video: lightning,
          reference_to_video: lightning,
        },
        notices: {},
      });
      const lines = all(rendered);
      expect(lines).toHaveLength(1);
      expect(lines[0]!.textContent).toBe(copy.on.replace("{steps}", "5"));
      expect(lines[0]!.hasAttribute("data-h3-group")).toBe(false);
    });

    it("names each group when their counts differ", () => {
      const { rendered } = lineFor({
        acceleration: {
          image_to_video: lightning,
          reference_to_video: { mode: "lightning", steps: 12 },
        },
        notices: {},
      });
      expect(
        all(rendered).map((row) => [
          row.getAttribute("data-h3-group"),
          row.getAttribute("data-h3-steps"),
          row.textContent,
        ]),
      ).toEqual([
        [
          "image_to_video",
          "5",
          `${copy.groupName.image_to_video} · ${copy.on.replace("{steps}", "5")}`,
        ],
        [
          "reference_to_video",
          "12",
          `${copy.groupName.reference_to_video} · ${copy.on.replace("{steps}", "12")}`,
        ],
      ]);
    });

    it("separates a missing LoRA from a missing switch at the same count", () => {
      const { rendered } = lineFor({
        acceleration: {
          image_to_video: normal,
          reference_to_video: normal,
        },
        notices: {
          image_to_video: "fast_generation_lora_missing",
          reference_to_video: "fast_generation_unavailable",
        },
      });
      expect(
        all(rendered).map((row) => row.getAttribute("data-h3-steps")),
      ).toEqual(["20", null]);
      expect(
        [
          ...rendered.container.querySelectorAll(
            '[data-h3-nle-status="fast-generation-notice"]',
          ),
        ].map((row) => row.getAttribute("data-code")),
      ).toEqual(["fast_generation_lora_missing"]);
    });

    it("never gates Start: the same decision leaves the button state unchanged", () => {
      const without = lineFor(null);
      const withoutDisabled = without.startButton.disabled;
      cleanup();
      const fallback = lineFor({
        acceleration: { image_to_video: normal },
        notices: { image_to_video: "fast_generation_lora_missing" },
      });
      expect(fallback.startButton.disabled).toBe(withoutDisabled);
    });
  },
);

// . A cancelled sequence says so. It is as terminal as a finished one, so its controls are
// the same; only the words and the chip's tone differ.
describe.each([
  ["en", "Sequence cancelled"],
  ["zh-TW", "序列已取消"],
  ["zh-CN", "序列已取消"],
] as const)("a cancelled sequence in %s", (locale, label) => {
  const paneFor = (ui: "cancelled" | "finished") =>
    render(
      <NleSequencePanel
        binding={bindingFixture({
          locale,
          state: expandedState({
            sequence: { ...initialNleSequenceState, ui },
          }),
        })}
      />,
    ).container;
  const controls = (container: HTMLElement) =>
    Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        'button[data-h3-nle-control^="sequence."]',
      ),
      (button) => [button.dataset.h3NleControl, button.disabled] as const,
    );

  it("names the cancellation and keeps the controls of a finished sequence", () => {
    const cancelled = paneFor("cancelled");
    const chip = cancelled.querySelector('[data-h3-nle-status="sequence"]')!;
    expect(chip.textContent).toBe(label);
    expect(chip.getAttribute("data-state")).toBe("cancelled");
    expect(chip.getAttribute("data-tone")).toBe("danger");
    const offered = controls(cancelled);
    cleanup();
    expect(offered).toEqual(controls(paneFor("finished")));
    expect(offered).toContainEqual(["sequence.cancel", true]);
    expect(offered).toContainEqual(["sequence.resume", true]);
  });

  it("is a state the host diagnostics read", () => {
    const panel = paneFor("cancelled").querySelector(
      "[data-h3-nle-sequence-ui]",
    )!;
    const values = Object.fromEntries(
      sequenceDiagnosticAttributes.map((key) => [
        key,
        panel.getAttribute(`data-h3-nle-${key}`),
      ]),
    );
    expect(parseSequenceDiagnosticAttributes(values)).toMatchObject({
      uiState: "cancelled",
    });
  });
});

// The slot rows are the last the server returned. A sequence that is over while they are not its
// final rows is marked as such; no row is ever drawn from the chip.
describe.each(SUPPORTED_LOCALES)(
  "the rows of an ended sequence in %s",
  (locale) => {
    const projectionOf = (
      state: "active" | "succeeded" | "cancelled",
      slots: readonly string[],
    ) =>
      ({
        parentSequenceId: "parent.1",
        state,
        activeSegmentId: null,
        slots: slots.map((slotState, index) => ({
          segmentId: `segment.${index + 1}`,
          ordinal: index + 1,
          state: slotState,
        })),
      }) as never;
    const paneFor = (
      ui: NleSequenceUiState,
      projection: ReturnType<typeof projectionOf> | null,
    ) =>
      render(
        <NleSequencePanel
          binding={bindingFixture({
            locale,
            state: expandedState({
              sequence: { ...initialNleSequenceState, ui, projection },
            }),
          })}
        />,
      ).container;
    const note = (container: HTMLElement) =>
      container.querySelector('[data-h3-nle-status="rows-not-current"]');
    const rows = (container: HTMLElement) =>
      Array.from(container.querySelectorAll("[data-h3-nle-segment]"), (row) =>
        row.getAttribute("data-state"),
      );
    const running = ["running", "pending", "pending"];

    it.each(["finished", "cancelled"] as const)(
      "marks the rows as not current when a %s sequence still shows a running parent, and draws them as read",
      (ui) => {
        const pane = paneFor(ui, projectionOf("active", running));
        expect(note(pane)?.textContent).toBe(
          nleCopy(locale).sequence.rowsNotCurrent,
        );
        expect(rows(pane)).toEqual(running);
        if (locale !== "en")
          expect(nleCopy(locale).sequence.rowsNotCurrent).not.toBe(
            nleCopy("en").sequence.rowsNotCurrent,
          );
      },
    );

    it("marks the rows of a cancelled sequence whose segment is still running, under a chip that says cancelled", () => {
      const inFlight = ["running", "cancelled", "cancelled"];
      const pane = paneFor("cancelled", projectionOf("cancelled", inFlight));
      expect(note(pane)?.textContent).toBe(
        nleCopy(locale).sequence.rowsNotCurrent,
      );
      expect(rows(pane)).toEqual(inFlight);
      expect(
        pane
          .querySelector("[data-h3-nle-sequence-ui]")
          ?.getAttribute("data-h3-nle-sequence-ui"),
      ).toBe("cancelled");
    });

    it("marks nothing over a cancelled sequence once its segment has ended", () => {
      const settled = ["succeeded", "cancelled", "cancelled"];
      const pane = paneFor("cancelled", projectionOf("cancelled", settled));
      expect(note(pane)).toBeNull();
      expect(rows(pane)).toEqual(settled);
    });

    it("marks nothing over the rows the server ended with", () => {
      const pane = paneFor(
        "finished",
        projectionOf("succeeded", ["succeeded", "succeeded", "succeeded"]),
      );
      expect(note(pane)).toBeNull();
      expect(rows(pane)).toEqual(["succeeded", "succeeded", "succeeded"]);
    });

    it.each(["detach_ready", "failed", "safe_to_leave"] as const)(
      "marks nothing over the rows of a sequence that is %s, which are the server's current word",
      (ui) => {
        expect(note(paneFor(ui, projectionOf("active", running)))).toBeNull();
      },
    );

    it("marks the rows of a failed run only when its last read failed, in words that state no outcome", () => {
      const pane = (lastReadFailed: boolean) =>
        render(
          <NleSequencePanel
            binding={bindingFixture({
              locale,
              state: expandedState({
                sequence: {
                  ...initialNleSequenceState,
                  ui: "failed",
                  projection: projectionOf("active", running),
                  lastReadFailed,
                },
              }),
            })}
          />,
        ).container;
      const marked = pane(true);
      expect(note(marked)?.textContent).toBe(
        nleCopy(locale).sequence.rowsNotCurrent,
      );
      expect(rows(marked)).toEqual(running);
      cleanup();
      expect(note(pane(false))).toBeNull();
      // The note speaks of freshness only, never of how the run went.
      expect(nleCopy(locale).sequence.rowsNotCurrent).not.toMatch(
        /fail|succe|finish|complet|cancel|done|error|失敗|失败|成功|完成|取消|錯誤|错误/iu,
      );
    });

    it("marks nothing when there are no rows to be out of date", () => {
      expect(note(paneFor("finished", null))).toBeNull();
    });
  },
);
