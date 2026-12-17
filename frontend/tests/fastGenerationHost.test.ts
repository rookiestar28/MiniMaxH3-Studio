import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { applyFastGeneration } from "../src/host/templateAcceleration";
import type { Json } from "../src/host/templateGraphTopology";
import {
  classifyFastGenerationOutcome,
  FAST_GENERATION_STEPS,
  isGenerationPrompt,
  stepsWithinOwnerCap,
  type FastGenerationInput,
} from "./e2e/host/fastGenerationHost";
import {
  OFFICIAL_TURBO_BASENAMES,
  visualAccelerationFields,
  visualAccelerationHolds,
  visualAccelerationHoldsAt,
  type VisualAccelerationFields,
} from "./e2e/host/visualReferenceSequence";
import { findContextRepositoryRoot } from "./support/findContextRepositoryRoot";
import { hostShapedPrompt } from "./support/hostShapedPrompt";

//  gate A7, the offline half of the supplied-host rows: the reader of a queued prompt, the owner's
// queue guard and the row's outcome, each proved able to fail before a window spends a real generation.

const fields = (
  change: Partial<VisualAccelerationFields> = {},
): VisualAccelerationFields => ({
  guiders: 1,
  schedulers: 1,
  switchValue: true,
  loraOnGuiderPath: true,
  loraWeightOfficial: true,
  loraStrengthOne: true,
  stepsSwitchValue: true,
  steps: FAST_GENERATION_STEPS,
  ...change,
});

describe("the owner's queue guard decides on the steps alone", () => {
  it("lets a readable step count from 1 to 6 through", () => {
    for (const steps of [1, 3, 6])
      expect(stepsWithinOwnerCap(fields({ steps }))).toBe(true);
  });

  it("turns away the template's own 20 steps and every count outside the ceiling", () => {
    for (const steps of [0, 9, 20, -1, 4.5, Number.NaN])
      expect(stepsWithinOwnerCap(fields({ steps }))).toBe(false);
  });

  it("turns away a prompt whose steps cannot be read, or that has no single scheduler", () => {
    expect(stepsWithinOwnerCap(fields({ steps: null }))).toBe(false);
    expect(stepsWithinOwnerCap(fields({ schedulers: 0 }))).toBe(false);
    expect(stepsWithinOwnerCap(fields({ schedulers: 2 }))).toBe(false);
  });

  it("does not ask for the LoRA, so an unreadable switch cannot abort a run the owner allows", () => {
    // The acceptance of the LoRA is read after the run; the guard is a safety ceiling only.
    expect(
      stepsWithinOwnerCap(
        fields({
          switchValue: null,
          loraOnGuiderPath: false,
          loraWeightOfficial: false,
        }),
      ),
    ).toBe(true);
  });
});

describe("a generation prompt is one that carries a sampler", () => {
  const node = (class_type: string) => ({ class_type, inputs: {} });

  it("recognises every sampler the guard must cap", () => {
    for (const type of [
      "BasicScheduler",
      "KSampler",
      "KSamplerAdvanced",
      "SamplerCustom",
      "SamplerCustomAdvanced",
    ])
      expect(isGenerationPrompt({ "1": node("Other"), "2": node(type) })).toBe(
        true,
      );
  });

  it("leaves a model-free closure and a non-prompt alone", () => {
    expect(
      isGenerationPrompt({
        "1": node("comfyui_h3_context.H3Context.ProductShell"),
        "2": node("SaveVideo"),
      }),
    ).toBe(false);
    for (const value of [null, undefined, [], "x", 3, { "1": null }])
      expect(isGenerationPrompt(value)).toBe(false);
  });
});

describe("the outcome of the single-clip row", () => {
  const input = (change: Partial<FastGenerationInput> = {}) =>
    ({
      phase: "generate",
      line: "on",
      captureGap: false,
      accelerationRefused: false,
      generationPrompts: 1,
      accelerationHolds: true,
      executionErrors: 0,
      artifacts: 1,
      shellStatus: "projected",
      queueIdle: true,
      primaryFailed: false,
      ...change,
    }) satisfies FastGenerationInput;
  const outcome = (change?: Partial<FastGenerationInput>) =>
    classifyFastGenerationOutcome(input(change));

  it("passes a run that was accelerated, finished, wrote an output and settled to projected", () => {
    expect(outcome()).toEqual({ category: "generated", disposition: "PASS" });
  });

  it("passes a prepare that reached the form with the line on", () => {
    expect(
      outcome({
        phase: "prepare",
        generationPrompts: 0,
        accelerationHolds: false,
        artifacts: 0,
        shellStatus: null,
      }),
    ).toEqual({ category: "prepared_only", disposition: "PASS" });
  });

  it("calls a lost reading a capture gap before anything else", () => {
    expect(outcome({ captureGap: true, line: "unavailable" })).toEqual({
      category: "capture_gap",
      disposition: "CAPTURE_GAP",
    });
  });

  it("calls a host that cannot accelerate inconclusive, never a product failure", () => {
    for (const phase of ["prepare", "generate"] as const)
      expect(outcome({ phase, line: "unavailable" })).toEqual({
        category: "host_precondition",
        disposition: "INCONCLUSIVE",
      });
  });

  it("fails a line that is off or absent, because the default must be on", () => {
    for (const line of ["off", "absent"] as const)
      expect(outcome({ line })).toEqual({
        category: "failed",
        disposition: "FAIL",
      });
  });

  it("fails a prepare that broke before its end", () => {
    expect(outcome({ phase: "prepare", primaryFailed: true })).toEqual({
      category: "failed",
      disposition: "FAIL",
    });
  });

  it("fails a run the owner's guard turned away", () => {
    expect(outcome({ accelerationRefused: true })).toEqual({
      category: "acceleration_refused",
      disposition: "FAIL",
    });
  });

  it("fails an execution error, a broken row and a host queue that is not idle", () => {
    for (const change of [
      { executionErrors: 1 },
      { primaryFailed: true },
      { queueIdle: false },
    ] as const)
      expect(outcome(change)).toEqual({
        category: "execution_failed",
        disposition: "FAIL",
      });
  });

  it("fails a run whose prompt did not show the acceleration, or that queued more or fewer than one", () => {
    for (const change of [
      { accelerationHolds: false },
      { generationPrompts: 0 },
      { generationPrompts: 2 },
    ] as const)
      expect(outcome(change)).toEqual({
        category: "acceleration_refused",
        disposition: "FAIL",
      });
  });

  it("fails a run that wrote no output or left the shell short of projected", () => {
    for (const change of [
      { artifacts: 0 },
      { shellStatus: "working" },
      { shellStatus: null },
    ] as const)
      expect(outcome(change)).toEqual({
        category: "not_projected",
        disposition: "FAIL",
      });
  });
});

// The pinned latest templates the A2 rows read, with the family each one belongs to. The reader is run over
// a prompt shaped like each one's compile, so its walk through the switches and the promoted primitives is
// proved on the real structure. The lane keeps a local copy of the corpus; a row skips only when a file is
// absent.
const ROOT = findContextRepositoryRoot(dirname(fileURLToPath(import.meta.url)));
const LATEST = join(
  ROOT,
  "reference",
  "workflow_templates-zimage-latest",
  "templates",
);
// Re-pinned 2026-12-16 to Comfy-Org/workflow_templates b78a0d5. Since the earlier pins the
// three templates changed only in MarkdownNote text (1ae3909, ea7faae, e0f5574, ece24f0,
// eabca39) and in the R2V example prompt, which lost a dangling <Audio 1> clause (0831d6d).
const TEMPLATES: ReadonlyArray<
  readonly [string, keyof typeof OFFICIAL_TURBO_BASENAMES, string]
> = [
  [
    "video_minimax_h3_r2v",
    "reference_to_video",
    "b210eaffb9383503324a458091426d8ae913cf7cf8e9389e1e34053c6a2219c0", // pragma: allowlist secret -- pinned template file hash
  ],
  [
    "video_minimax_h3_t2v",
    "image_to_video",
    "e8aa0281dd524fe73a45dcac92bf12d5795be2b499e11f007f773a4ed8dcaf79", // pragma: allowlist secret -- pinned template file hash
  ],
  [
    "video_minimax_h3_i2v",
    "image_to_video",
    "dbe7dcf201fbc66fc48fba13fd0fe824d3cec2b074176c0fc94a986cf4ee76d9", // pragma: allowlist secret -- pinned template file hash
  ],
];

function readPinned(name: string, sha256: string): Json {
  const bytes = readFileSync(join(LATEST, `${name}.json`));
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(sha256);
  return JSON.parse(bytes.toString("utf8")) as Json;
}

describe("the host-side reader over a prompt shaped like each pinned template", () => {
  for (const [name, family, sha256] of TEMPLATES) {
    const present = existsSync(join(LATEST, `${name}.json`));

    it.skipIf(!present)(
      `${name}: the product's fast generation reads as the official LoRA on the guider path at the setting's steps`,
      () => {
        for (const steps of [FAST_GENERATION_STEPS, 3]) {
          const workflow = readPinned(name, sha256);
          expect(
            applyFastGeneration(workflow, { enabled: true, steps }),
          ).toEqual({ applied: true });
          const read = visualAccelerationFields(
            hostShapedPrompt(workflow),
            OFFICIAL_TURBO_BASENAMES[family],
          );
          expect(read).toEqual({
            guiders: 1,
            schedulers: 1,
            switchValue: true,
            loraOnGuiderPath: true,
            loraWeightOfficial: true,
            loraStrengthOne: true,
            stepsSwitchValue: true,
            steps,
          });
          expect(visualAccelerationHoldsAt(read, steps)).toBe(true);
          // Exactly the setting's steps: the same prompt does not hold at any other count.
          expect(visualAccelerationHoldsAt(read, steps === 3 ? 6 : 3)).toBe(
            false,
          );
          expect(stepsWithinOwnerCap(read)).toBe(true);
        }
      },
    );

    it.skipIf(!present)(
      `${name}: the template as shipped reads as no acceleration, and the guard would turn it away`,
      () => {
        const read = visualAccelerationFields(
          hostShapedPrompt(readPinned(name, sha256)),
          OFFICIAL_TURBO_BASENAMES[family],
        );
        expect(read).toMatchObject({
          guiders: 1,
          schedulers: 1,
          switchValue: false,
          loraOnGuiderPath: false,
          stepsSwitchValue: false,
          steps: 20,
        });
        expect(visualAccelerationHolds(read)).toBe(false);
        expect(stepsWithinOwnerCap(read)).toBe(false);
      },
    );

    it.skipIf(!present)(
      `${name}: another family's file list does not count as the official LoRA`,
      () => {
        const workflow = readPinned(name, sha256);
        applyFastGeneration(workflow, { enabled: true, steps: 6 });
        const prompt = hostShapedPrompt(workflow);
        const other =
          family === "image_to_video"
            ? OFFICIAL_TURBO_BASENAMES.reference_to_video
            : OFFICIAL_TURBO_BASENAMES.image_to_video;
        const wrong = visualAccelerationFields(prompt, other);
        expect(wrong.loraOnGuiderPath).toBe(true);
        expect(wrong.loraWeightOfficial).toBe(false);
        expect(visualAccelerationHoldsAt(wrong, 6)).toBe(false);
      },
    );
  }

  it("keeps the reference family's file as the default, which a single clip would fail", () => {
    // The default is what the managed Ref2VA rows read. A single clip read with it is refused, which is why
    // its row names the image family's files explicitly.
    const [name, , sha256] = TEMPLATES[1]!;
    if (!existsSync(join(LATEST, `${name}.json`))) return;
    const workflow = readPinned(name, sha256);
    applyFastGeneration(workflow, { enabled: true, steps: 6 });
    expect(
      visualAccelerationFields(hostShapedPrompt(workflow)).loraWeightOfficial,
    ).toBe(false);
  });
});
