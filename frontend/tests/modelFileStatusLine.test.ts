import { describe, expect, it } from "vitest";

import { H3_FAST_GENERATION_STEPS_SETTING_ID } from "../src/host/fastGenerationSettings";
import {
  AUTOMATIC_MODEL_FILES,
  H3_MODEL_FILES_SETTING_ID,
  withModelFileChoice,
  type ModelFileChoices,
} from "../src/host/modelFileSettings";
import { readGenerationSteps } from "../src/host/generationSteps";
import { fastGenerationStatusLine } from "../src/host/templateAcceleration";
import { TASK_MODE_FAMILY } from "../src/host/templateGraphTopology";
import { appModeModelFileView } from "../src/lifecycle/appModeModelFileView";
import type { ShellRuntime } from "../src/lifecycle/shellSession";

const STORED_STEPS = 6;

function shell(choices: ModelFileChoices): ShellRuntime {
  const admission = { status: "admitted" };
  return {
    session: {
      modelFileSettingsSnapshot: { choices },
      fastGenerationSettingsSnapshot: {
        enabled: true,
        steps: STORED_STEPS,
        stepSettings: readGenerationSteps({
          getSettingValue: (id) =>
            ({
              [H3_FAST_GENERATION_STEPS_SETTING_ID]: STORED_STEPS,
              [H3_MODEL_FILES_SETTING_ID]: choices,
            })[id],
        }),
      },
      fastGenerationRun: undefined,
    },
    actions: { currentAppModeAdmission: () => admission },
    deps: {
      appModeController: {
        modelFileReadiness: () => ({ admission, unlisted: [] }),
        turboLora: () => "present",
      },
    },
  } as unknown as ShellRuntime;
}

function statusLine(choices: ModelFileChoices, taskMode: string) {
  const view = appModeModelFileView(shell(choices), taskMode).fastGeneration;
  return fastGenerationStatusLine(
    {
      fastGeneration: view.enabled,
      normalSteps: view.normalSteps!,
      lightningSteps: view.lightningSteps!,
    },
    TASK_MODE_FAMILY[taskMode]!,
    view.turboLora,
  );
}

describe("the status line with a chosen Lightning LoRA", () => {
  const chosen = withModelFileChoice(
    AUTOMATIC_MODEL_FILES,
    "image_turbo_lora",
    { mode: "custom", value: "example\\Own_Turbo.safetensors", steps: 8 },
  );

  it.each(["t2va", "fl2va"])(
    "states the chosen LoRA's own steps in its family (%s)",
    (taskMode) => {
      expect(statusLine(chosen, taskMode)).toEqual({ kind: "on", steps: 8 });
    },
  );

  it("states the stored steps in the other family and when automatic", () => {
    const stored = { kind: "on", steps: STORED_STEPS };
    expect(statusLine(chosen, "ref2va")).toEqual(stored);
    expect(statusLine(AUTOMATIC_MODEL_FILES, "t2va")).toEqual(stored);
  });
});
