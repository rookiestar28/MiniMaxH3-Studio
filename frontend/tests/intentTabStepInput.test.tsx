import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { H3Sidebar, initialAppModeDraft } from "../src/components/H3Sidebar";
import { sidebarCopy } from "../src/i18n/catalog";
import { initialShellState, reduceShellState } from "../src/state/shellState";

afterEach(cleanup);

const interactive = (
  existingGraph: boolean,
  reason: "canvas_ready" | "incompatible_graph" = "canvas_ready",
) =>
  reduceShellState(initialShellState, {
    type: "interactive",
    reason,
    existingGraph,
  });

type Turbo = "present" | "relocated" | "absent" | undefined;

function view(options: {
  enabled?: boolean;
  turboLora?: Turbo;
  normalSteps?: number;
  pending?: boolean;
  available?: boolean;
  writeSteps?: (change: unknown) => Promise<boolean>;
}) {
  return {
    enabled: options.enabled ?? true,
    steps: 8,
    turboLora:
      "turboLora" in options ? options.turboLora : ("present" as const),
    normalSteps: options.normalSteps ?? 22,
    lightningSteps: { image_to_video: 6, reference_to_video: 4 },
    pending: options.pending ?? false,
    available: options.available ?? true,
    writeSteps: options.writeSteps ?? vi.fn(async () => true),
  };
}

const base = {
  capability: { status: "ready" as const },
  durationResolution: {
    status: "resolved" as const,
    resolution: {
      schema: "h3.context.duration_resolution.v1" as const,
      requested_seconds: 5,
      requested_milliseconds: 5000,
      effective_milliseconds: 5167,
      frame_count: 124,
      snapped: true,
    },
  },
  imageSources: [],
  mediaSources: [],
  onCancel: vi.fn(),
};

function mount(options: {
  fastGeneration?: ReturnType<typeof view> | Record<string, unknown>;
  taskMode?: "t2va" | "i2va" | "fl2va" | "l2va" | "ref2va";
  existingGraph?: boolean;
  reason?: "canvas_ready" | "incompatible_graph";
  connect?: boolean;
  onStart?: ReturnType<typeof vi.fn>;
}) {
  const onStart = options.onStart ?? vi.fn();
  const appMode = {
    ...base,
    onStart,
    fastGeneration: options.fastGeneration ?? view({}),
    ...(options.connect
      ? {
          connect: {
            tier: "connect" as const,
            anchors: [
              {
                nodeId: 20,
                anchorType: "MiniMaxH3ImageToVideo",
                nested: false,
                taskMode: "t2va",
              },
            ],
          },
        }
      : {}),
  };
  const panel = (existingGraph: boolean) => (
    <H3Sidebar
      state={interactive(existingGraph, options.reason)}
      appMode={appMode as never}
      appModeDraft={{
        ...initialAppModeDraft,
        activeStage: "intent",
        taskMode: options.taskMode ?? "t2va",
        userIntent: "A synthetic sculpture rotates.",
      }}
    />
  );
  const { rerender } = render(panel(options.existingGraph ?? false));
  const show = (existingGraph: boolean) => rerender(panel(existingGraph));
  return { onStart, show };
}

const field = () =>
  document.querySelector<HTMLInputElement>(
    '[data-h3-focus-key="app-generation-steps"]',
  );
const submit = () =>
  fireEvent.submit(document.querySelector(".h3-app-mode-form")!);
const copy = sidebarCopy("en") as unknown as {
  stepsAccelerated: string;
  stepsNormal: string;
  canvasSteps: string;
  canvasStepsHow: string;
  stepsSaveFailed: string;
};

describe("intent tab step count", () => {
  const modes = ["t2va", "i2va", "fl2va", "l2va", "ref2va"] as const;
  const states = [
    ["LoRA present", "present", true, true],
    ["LoRA absent", "absent", true, false],
    ["fast generation off", "present", false, false],
    ["profile unread", undefined, true, true],
  ] as const;

  describe.each(states)("with %s", (_name, turboLora, enabled, accelerated) => {
    it.each(modes)("shows the next run's count for %s", (taskMode) => {
      mount({ taskMode, fastGeneration: view({ turboLora, enabled }) });
      const group = taskMode === "ref2va" ? "4" : "6";
      expect(field()?.value).toBe(accelerated ? group : "22");
      expect(field()?.closest("label")?.textContent).toContain(
        copy[accelerated ? "stepsAccelerated" : "stepsNormal"],
      );
    });
  });

  it.each([
    [
      "t2va",
      "present",
      { lightningSteps: { family: "image_to_video", value: 12 } },
    ],
    [
      "ref2va",
      "present",
      { lightningSteps: { family: "reference_to_video", value: 12 } },
    ],
    ["t2va", "absent", { normalSteps: 12 }],
  ] as const)(
    "writes one field once on blur for %s, LoRA %s",
    async (taskMode, turboLora, change) => {
      const writeSteps = vi.fn(async () => true);
      mount({ taskMode, fastGeneration: view({ turboLora, writeSteps }) });
      fireEvent.change(field()!, { target: { value: "1" } });
      fireEvent.change(field()!, { target: { value: "12" } });
      expect(writeSteps).not.toHaveBeenCalled();
      await act(async () => void fireEvent.blur(field()!));
      expect(writeSteps).toHaveBeenCalledExactlyOnceWith(change);
    },
  );

  it("commits on Enter without submitting the form, and writes nothing for an unchanged value", async () => {
    const writeSteps = vi.fn(async () => true);
    const { onStart } = mount({ fastGeneration: view({ writeSteps }) });
    await act(async () => void fireEvent.blur(field()!));
    fireEvent.change(field()!, { target: { value: "12" } });
    fireEvent.change(field()!, { target: { value: "6" } });
    await act(async () => void fireEvent.blur(field()!));
    expect(writeSteps).not.toHaveBeenCalled();
    fireEvent.change(field()!, { target: { value: "12" } });
    let notPrevented = true;
    await act(async () => {
      notPrevented = fireEvent.keyDown(field()!, { key: "Enter" });
    });
    expect(notPrevented).toBe(false);
    expect(writeSteps).toHaveBeenCalledTimes(1);
    expect(onStart).not.toHaveBeenCalled();
  });

  it.each(["", "0", "51", "2.5", "1e1.5"])(
    "refuses %j without a write and restores the stored value",
    async (typed) => {
      const writeSteps = vi.fn(async () => true);
      mount({ fastGeneration: view({ writeSteps }) });
      fireEvent.change(field()!, { target: { value: typed } });
      await act(async () => void fireEvent.blur(field()!));
      expect(writeSteps).not.toHaveBeenCalled();
      expect(field()!.value).toBe("6");
    },
  );

  it("starts only after a pending write confirms", async () => {
    let settle!: (saved: boolean) => void;
    const writeSteps = vi.fn(
      () => new Promise<boolean>((resolve) => (settle = resolve)),
    );
    const { onStart } = mount({ fastGeneration: view({ writeSteps }) });
    fireEvent.change(field()!, { target: { value: "12" } });
    fireEvent.blur(field()!);
    await act(async () => void submit());
    expect(onStart).not.toHaveBeenCalled();
    await act(async () => settle(true));
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  it("starts nothing when that write fails, restores the value and says so; the next submit starts", async () => {
    let settle!: (saved: boolean) => void;
    const writeSteps = vi.fn(
      () => new Promise<boolean>((resolve) => (settle = resolve)),
    );
    const { onStart } = mount({ fastGeneration: view({ writeSteps }) });
    fireEvent.change(field()!, { target: { value: "12" } });
    fireEvent.blur(field()!);
    await act(async () => void submit());
    await act(async () => settle(false));
    expect(onStart).not.toHaveBeenCalled();
    expect(field()!.value).toBe("6");
    expect(screen.getByText(copy.stepsSaveFailed)).toBeTruthy();
    await act(async () => void submit());
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  it("shows no input and both notice sentences when the run uses the user's canvas", () => {
    const writeSteps = vi.fn(async () => true);
    mount({ existingGraph: true, fastGeneration: view({ writeSteps }) });
    expect(field()).toBeNull();
    expect(screen.getByText(copy.canvasSteps, { exact: false })).toBeTruthy();
    expect(
      screen.getByText(copy.canvasStepsHow, { exact: false }),
    ).toBeTruthy();
    expect(writeSteps).not.toHaveBeenCalled();
  });

  it("keeps the input and shows no notice while the graph still needs a decision", () => {
    const writeSteps = vi.fn(async () => true);
    mount({
      existingGraph: true,
      reason: "incompatible_graph",
      fastGeneration: view({ writeSteps }),
    });
    expect(field()).not.toBeNull();
    expect(screen.queryByText(copy.canvasSteps, { exact: false })).toBeNull();
    expect(writeSteps).not.toHaveBeenCalled();
  });

  it("brings the input back in the same panel once the graph is empty", () => {
    const { show } = mount({ existingGraph: true });
    expect(field()).toBeNull();
    show(false);
    expect(field()).not.toBeNull();
    expect(screen.queryByText(copy.canvasSteps, { exact: false })).toBeNull();
  });

  it("keeps the input for the replace route and puts the notice in the connect section", () => {
    mount({ existingGraph: true, reason: "incompatible_graph", connect: true });
    expect(field()).not.toBeNull();
    const notice = screen.getByText(copy.canvasSteps, { exact: false });
    expect(notice.closest(".h3-app-mode-connect")).not.toBeNull();
  });

  it("shows the input and no notice without an existing graph", () => {
    mount({});
    expect(field()).not.toBeNull();
    expect(screen.queryByText(copy.canvasSteps, { exact: false })).toBeNull();
  });

  it("is read-only when the settings cannot be stored, and does not block a run", async () => {
    const writeSteps = vi.fn(async () => true);
    const { onStart } = mount({
      fastGeneration: view({ available: false, writeSteps }),
    });
    expect(field()!.readOnly).toBe(true);
    expect(screen.getByText(copy.stepsSaveFailed)).toBeTruthy();
    await act(async () => void submit());
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(writeSteps).not.toHaveBeenCalled();
  });

  it("offers no input when the view carries no write", () => {
    mount({
      fastGeneration: { enabled: true, steps: 8, turboLora: "present" },
    });
    expect(field()).toBeNull();
  });

  it.each(["en", "zh-TW", "zh-CN"] as const)(
    "has the step strings in %s with no file name or group term",
    (locale) => {
      const texts = sidebarCopy(locale) as unknown as Record<string, string>;
      for (const key of [
        "stepsAccelerated",
        "stepsNormal",
        "canvasSteps",
        "canvasStepsHow",
        "stepsSaveFailed",
      ]) {
        expect(texts[key], key).toBeTruthy();
        expect(texts[key]).not.toMatch(/family|safetensors|\\|_/i);
      }
      expect(`${texts.canvasSteps} ${texts.canvasStepsHow}`).not.toMatch(
        /(updat|rewrit|chang)\w* (your|the) canvas|改寫畫布|改写画布|更新畫布|更新画布/i,
      );
    },
  );
});
