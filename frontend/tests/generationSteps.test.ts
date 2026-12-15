import { describe, expect, it, vi } from "vitest";

import {
  H3_FAST_GENERATION_SETTING_ID,
  H3_FAST_GENERATION_STEPS_SETTING_ID,
  H3_LIGHTNING_STEPS_SETTING_ID,
  H3_NORMAL_STEPS_SETTING_ID,
} from "../src/host/fastGenerationSettings";
import {
  GENERATION_STEPS_DEFAULT,
  createGenerationStepsAdapter,
  isGenerationSteps,
  modelFilesForRuns,
  withGroupSteps,
  readGenerationSteps,
  type GenerationStepsChange,
} from "../src/host/generationSteps";
import {
  H3_MODEL_FILES_SETTING_ID,
  createModelFileSettingsAdapter,
  readModelFiles,
} from "../src/host/modelFileSettings";
import {
  appModeModelFileView,
  modelFilesBinding,
} from "../src/lifecycle/appModeModelFileView";
import type { ShellRuntime } from "../src/lifecycle/shellSession";

/**
 * The step counts: a normal-mode count (20) and one accelerated count for each model group (8),
 * each 1 to 50. The older step settings are read so that what a user set still applies, and are
 * never written.
 */

function hostStore(initial: Record<string, unknown> = {}) {
  const stored = new Map<string, unknown>(Object.entries(initial));
  const write = vi.fn(async (id: string, value: unknown) => {
    stored.set(id, value);
  });
  return {
    stored,
    write,
    seam: {
      getSettingValue: (id: string) => stored.get(id),
      setSettingValueAsync: write,
    },
  };
}

const custom = (steps?: unknown) => ({
  mode: "custom",
  value: "own.safetensors",
  ...(steps === undefined ? {} : { steps }),
});

const groups = (image: number, reference: number) => ({
  image_to_video: image,
  reference_to_video: reference,
});

describe("generation step values", () => {
  it("defaults to 20 normal and 8 for each group, with no host and with an empty store", () => {
    expect(GENERATION_STEPS_DEFAULT).toEqual({
      fastGeneration: true,
      normalSteps: 20,
      lightningSteps: groups(8, 8),
    });
    expect(readGenerationSteps(undefined)).toEqual(GENERATION_STEPS_DEFAULT);
    expect(readGenerationSteps({})).toEqual(GENERATION_STEPS_DEFAULT);
    expect(readGenerationSteps(hostStore().seam)).toEqual(
      GENERATION_STEPS_DEFAULT,
    );
  });

  it("accepts whole numbers from 1 to 50 only", () => {
    for (const value of [1, 8, 20, 50])
      expect(isGenerationSteps(value)).toBe(true);
    for (const value of [0, 51, -1, 4.5, "4", null, undefined, NaN, [4]])
      expect(isGenerationSteps(value)).toBe(false);
  });

  it.each([0, 51, 4.5, "4", null, [4]])(
    "reads the stored value %j as the default, never throwing",
    (damaged) => {
      const host = hostStore({
        [H3_NORMAL_STEPS_SETTING_ID]: damaged,
        [H3_LIGHTNING_STEPS_SETTING_ID]: {
          image_to_video: damaged,
          reference_to_video: damaged,
        },
      });
      expect(readGenerationSteps(host.seam)).toEqual(GENERATION_STEPS_DEFAULT);
    },
  );

  it("reads a damaged group object, or a throwing host, as not set", () => {
    for (const damaged of ["x", 4, null, []]) {
      const host = hostStore({ [H3_LIGHTNING_STEPS_SETTING_ID]: damaged });
      expect(readGenerationSteps(host.seam).lightningSteps).toEqual(
        groups(8, 8),
      );
    }
    expect(
      readGenerationSteps({
        getSettingValue: () => {
          throw new Error("unreadable");
        },
      }),
    ).toEqual(GENERATION_STEPS_DEFAULT);
  });

  it("gives both groups the old step count the user set", () => {
    const host = hostStore({ [H3_FAST_GENERATION_STEPS_SETTING_ID]: 4 });
    expect(readGenerationSteps(host.seam).lightningSteps).toEqual(groups(4, 4));
    expect(readGenerationSteps(host.seam).normalSteps).toBe(20);
  });

  it("prefers a chosen LoRA's stored steps to the old count, for its group only", () => {
    const host = hostStore({
      [H3_FAST_GENERATION_STEPS_SETTING_ID]: 4,
      [H3_MODEL_FILES_SETTING_ID]: { reference_turbo_lora: custom(6) },
    });
    expect(readGenerationSteps(host.seam).lightningSteps).toEqual(groups(4, 6));
  });

  it("keeps eight for a chosen LoRA whose stored steps are damaged, as before", () => {
    const host = hostStore({
      [H3_FAST_GENERATION_STEPS_SETTING_ID]: 4,
      [H3_MODEL_FILES_SETTING_ID]: { image_turbo_lora: custom(99) },
    });
    expect(readGenerationSteps(host.seam).lightningSteps).toEqual(groups(8, 4));
  });

  it("prefers a stored group count to both older sources", () => {
    const host = hostStore({
      [H3_FAST_GENERATION_SETTING_ID]: false,
      [H3_FAST_GENERATION_STEPS_SETTING_ID]: 4,
      [H3_MODEL_FILES_SETTING_ID]: { image_turbo_lora: custom(6) },
      [H3_LIGHTNING_STEPS_SETTING_ID]: { image_to_video: 30 },
      [H3_NORMAL_STEPS_SETTING_ID]: 36,
    });
    expect(readGenerationSteps(host.seam)).toEqual({
      fastGeneration: false,
      normalSteps: 36,
      lightningSteps: groups(30, 4),
    });
  });
});

describe("generation steps adapter", () => {
  it("creates and reads without writing", () => {
    const host = hostStore({ [H3_FAST_GENERATION_STEPS_SETTING_ID]: 4 });
    const adapter = createGenerationStepsAdapter(host.seam);
    expect(adapter.getSnapshot()).toEqual({
      status: "ready",
      enabled: true,
      steps: 4,
      pending: false,
      stepSettings: {
        fastGeneration: true,
        normalSteps: 20,
        lightningSteps: groups(4, 4),
      },
    });
    expect(adapter.readSteps().lightningSteps).toEqual(groups(4, 4));
    expect(adapter.read()).toEqual({ enabled: true, steps: 4 });
    expect(host.write).not.toHaveBeenCalled();
  });

  it("writes one count, reads it back and publishes it", async () => {
    const host = hostStore();
    const adapter = createGenerationStepsAdapter(host.seam);
    const listener = vi.fn();
    adapter.subscribe(listener);

    await expect(adapter.write({ normalSteps: 50 })).resolves.toBe(true);
    await expect(
      adapter.write({
        lightningSteps: { family: "reference_to_video", value: 1 },
      }),
    ).resolves.toBe(true);
    await expect(
      adapter.write({
        lightningSteps: { family: "image_to_video", value: 12 },
      }),
    ).resolves.toBe(true);

    expect(host.write.mock.calls).toEqual([
      [H3_NORMAL_STEPS_SETTING_ID, 50],
      [H3_LIGHTNING_STEPS_SETTING_ID, { reference_to_video: 1 }],
      [
        H3_LIGHTNING_STEPS_SETTING_ID,
        { image_to_video: 12, reference_to_video: 1 },
      ],
    ]);
    expect(adapter.getSnapshot().stepSettings).toEqual({
      fastGeneration: true,
      normalSteps: 50,
      lightningSteps: groups(12, 1),
    });
    expect(adapter.getSnapshot().pending).toBe(false);
    expect(listener).toHaveBeenCalled();
  });

  it("writes the switch, and no longer the old step count", async () => {
    const host = hostStore();
    const adapter = createGenerationStepsAdapter(host.seam);
    await expect(adapter.write({ enabled: false })).resolves.toBe(true);
    await expect(
      adapter.write({ steps: 4 } as unknown as GenerationStepsChange),
    ).resolves.toBe(false);
    expect(host.write.mock.calls).toEqual([
      [H3_FAST_GENERATION_SETTING_ID, false],
    ]);
    expect(adapter.getSnapshot()).toMatchObject({
      status: "ready",
      enabled: false,
      steps: 8,
      pending: false,
    });
  });

  it.each([
    { normalSteps: 0 },
    { normalSteps: 51 },
    { normalSteps: 4.5 },
    { lightningSteps: { family: "image_to_video", value: 0 } },
    { lightningSteps: { family: "other", value: 4 } },
    { lightningSteps: { family: "image_to_video", value: 4, extra: 1 } },
    { lightningSteps: 4 },
    { normalSteps: 4, enabled: false },
    {},
  ])("refuses %j without writing", async (change) => {
    const host = hostStore();
    const adapter = createGenerationStepsAdapter(host.seam);
    await expect(adapter.write(change as GenerationStepsChange)).resolves.toBe(
      false,
    );
    expect(host.write).not.toHaveBeenCalled();
  });

  it("reports a write the host drops or throws on, and keeps the stored value", async () => {
    const dropping = hostStore();
    dropping.write.mockImplementation(async () => undefined);
    const throwing = hostStore();
    throwing.write.mockImplementation(async () => {
      throw new Error("refused");
    });
    for (const host of [dropping, throwing]) {
      for (const change of [
        { normalSteps: 30 },
        { lightningSteps: { family: "image_to_video", value: 4 } },
      ] as const) {
        const adapter = createGenerationStepsAdapter(host.seam);
        await expect(adapter.write(change)).resolves.toBe(false);
        expect(adapter.getSnapshot()).toMatchObject({
          status: "write_failed",
          pending: false,
          stepSettings: GENERATION_STEPS_DEFAULT,
        });
      }
    }
  });

  it("refuses a second write while one is pending", async () => {
    let finish = () => undefined as void;
    const host = hostStore();
    host.write.mockImplementation(
      (id: string, value: unknown) =>
        new Promise<void>((resolve) => {
          finish = () => {
            host.stored.set(id, value);
            resolve();
          };
        }),
    );
    const adapter = createGenerationStepsAdapter(host.seam);
    const first = adapter.write({ normalSteps: 30 });
    expect(adapter.getSnapshot().pending).toBe(true);
    await expect(adapter.write({ normalSteps: 31 })).resolves.toBe(false);
    await expect(adapter.write({ enabled: false })).resolves.toBe(false);
    finish();
    await expect(first).resolves.toBe(true);
    expect(host.write).toHaveBeenCalledTimes(1);
  });

  it("is unavailable and writes nothing when the host cannot store settings", async () => {
    const adapter = createGenerationStepsAdapter({
      getSettingValue: () => undefined,
    });
    expect(adapter.getSnapshot()).toMatchObject({
      status: "setting_storage_unavailable",
      stepSettings: GENERATION_STEPS_DEFAULT,
    });
    await expect(adapter.write({ normalSteps: 30 })).resolves.toBe(false);
    await expect(adapter.pinLightningSteps("image_to_video")).resolves.toBe(
      false,
    );
  });

  it("pins the count in effect once, and leaves a stored one alone", async () => {
    const host = hostStore({
      [H3_MODEL_FILES_SETTING_ID]: { image_turbo_lora: custom(6) },
    });
    const adapter = createGenerationStepsAdapter(host.seam);
    await expect(adapter.pinLightningSteps("image_to_video")).resolves.toBe(
      true,
    );
    expect(host.write.mock.calls).toEqual([
      [H3_LIGHTNING_STEPS_SETTING_ID, { image_to_video: 6 }],
    ]);
    await expect(adapter.pinLightningSteps("image_to_video")).resolves.toBe(
      true,
    );
    expect(host.write).toHaveBeenCalledTimes(1);
  });

  it("never writes the old step setting or the model files", async () => {
    const host = hostStore({
      [H3_FAST_GENERATION_STEPS_SETTING_ID]: 4,
      [H3_MODEL_FILES_SETTING_ID]: { image_turbo_lora: custom(6) },
    });
    const adapter = createGenerationStepsAdapter(host.seam);
    await adapter.write({ enabled: false });
    await adapter.write({ normalSteps: 30 });
    await adapter.write({
      lightningSteps: { family: "image_to_video", value: 12 },
    });
    await adapter.pinLightningSteps("reference_to_video");
    expect(host.write.mock.calls.map((call) => call[0])).toEqual([
      H3_FAST_GENERATION_SETTING_ID,
      H3_NORMAL_STEPS_SETTING_ID,
      H3_LIGHTNING_STEPS_SETTING_ID,
      H3_LIGHTNING_STEPS_SETTING_ID,
    ]);
  });
});

describe("the counts a run's model choices carry", () => {
  const initial = {
    [H3_MODEL_FILES_SETTING_ID]: {
      video_unet: { mode: "custom", value: "own_model.safetensors" },
      image_turbo_lora: custom(4),
    },
    [H3_LIGHTNING_STEPS_SETTING_ID]: {
      image_to_video: 30,
      reference_to_video: 12,
    },
  };

  it("changes only the step count of a chosen Lightning LoRA", () => {
    const host = hostStore(initial);
    const storedChoices = readModelFiles(host.seam);
    const run = withGroupSteps(storedChoices, readGenerationSteps(host.seam));
    expect(run).toEqual({
      ...storedChoices,
      image_turbo_lora: { ...custom(), steps: 30 },
    });
    expect(run.reference_turbo_lora).toEqual({ mode: "automatic" });
  });

  it("gives them to read only; the snapshot and a write keep the stored count", async () => {
    const host = hostStore(initial);
    const adapter = modelFilesForRuns(
      createModelFileSettingsAdapter(host.seam),
      host.seam,
    );
    expect(adapter.read().image_turbo_lora).toMatchObject({ steps: 30 });
    expect(adapter.getSnapshot().choices.image_turbo_lora).toMatchObject({
      steps: 4,
    });
    await adapter.write("video_vae", { mode: "custom", value: "own_vae" });
    expect(host.stored.get(H3_MODEL_FILES_SETTING_ID)).toMatchObject({
      image_turbo_lora: { steps: 4 },
    });
  });
});

describe("the shell wiring of the step counts", () => {
  function shell(host: ReturnType<typeof hostStore>, bound = true) {
    const steps = createGenerationStepsAdapter(host.seam);
    const models = createModelFileSettingsAdapter(host.seam);
    const admission = { status: "admitted" };
    const ctx = {
      session: {
        fastGenerationSettingsAdapter: bound ? steps : undefined,
        get fastGenerationSettingsSnapshot() {
          return steps.getSnapshot();
        },
        modelFileSettingsAdapter: models,
        get modelFileSettingsSnapshot() {
          return models.getSnapshot();
        },
        fastGenerationRun: undefined,
      },
      actions: { currentAppModeAdmission: () => admission },
      deps: {
        appModeController: {
          modelFileLists: () => ({}),
          modelFileReadiness: () => ({ admission, unlisted: [] }),
          turboLora: () => "present",
        },
      },
    } as unknown as ShellRuntime;
    return ctx;
  }

  const withLegacyLora = () =>
    hostStore({
      [H3_MODEL_FILES_SETTING_ID]: { image_turbo_lora: custom(4) },
    });

  it("stores the count in effect before the LoRA file changes, so it does not move", async () => {
    const host = withLegacyLora();
    const binding = modelFilesBinding(shell(host))!;
    await expect(
      binding.onWrite("image_turbo_lora", { mode: "automatic" }),
    ).resolves.toBe(true);
    expect(host.write.mock.calls.map((call) => call[0])).toEqual([
      H3_LIGHTNING_STEPS_SETTING_ID,
      H3_MODEL_FILES_SETTING_ID,
    ]);
    expect(readGenerationSteps(host.seam).lightningSteps).toEqual(groups(4, 8));
  });

  it("does not change the file when that count could not be stored", async () => {
    const host = withLegacyLora();
    host.write.mockImplementation(async () => undefined);
    const binding = modelFilesBinding(shell(host))!;
    await expect(
      binding.onWrite("image_turbo_lora", { mode: "automatic" }),
    ).resolves.toBe(false);
    expect(host.write.mock.calls.map((call) => call[0])).toEqual([
      H3_LIGHTNING_STEPS_SETTING_ID,
    ]);
  });

  it("stores no count when another file changes", async () => {
    const host = withLegacyLora();
    const binding = modelFilesBinding(shell(host))!;
    await binding.onWrite("video_vae", { mode: "custom", value: "own_vae" });
    expect(host.write.mock.calls.map((call) => call[0])).toEqual([
      H3_MODEL_FILES_SETTING_ID,
    ]);
  });

  it("gives the intent tab the counts and a one-field write", async () => {
    const host = hostStore({
      [H3_LIGHTNING_STEPS_SETTING_ID]: { reference_to_video: 12 },
    });
    const view = appModeModelFileView(shell(host), "ref2va").fastGeneration;
    expect(view).toMatchObject({
      enabled: true,
      steps: 12,
      normalSteps: 20,
      lightningSteps: groups(8, 12),
      pending: false,
      available: true,
    });
    await expect(view.writeSteps({ normalSteps: 24 })).resolves.toBe(true);
    expect(host.write.mock.calls).toEqual([[H3_NORMAL_STEPS_SETTING_ID, 24]]);
    await expect(view.writeSteps({ normalSteps: 99 })).resolves.toBe(false);
  });

  it("answers false when no settings adapter is bound", async () => {
    const view = appModeModelFileView(
      shell(hostStore(), false),
      "t2va",
    ).fastGeneration;
    await expect(view.writeSteps({ normalSteps: 24 })).resolves.toBe(false);
  });
});
