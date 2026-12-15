// The step counts a generation can use: the normal-mode count, and one accelerated count for each
// model group. This module reads them and writes the two settings added for them. It also reads the
// step values a user set before those settings existed, and never rewrites those.
//
// IMPORTANT: imports go one way, `fastGenerationSettings` <- `modelFileSettings` <- this module.
// `modelFileSettings` uses a `fastGenerationSettings` constant while it loads, so an import from
// either of them back to this module is a cycle that fails at load.

import {
  H3_LIGHTNING_STEPS_SETTING_ID,
  H3_NORMAL_STEPS_SETTING_ID,
  NORMAL_STEPS_DEFAULT,
  createFastGenerationSettingsAdapter,
  readFastGeneration,
  type FastGenerationSettingSnapshot,
  type FastGenerationSettingStatus,
  type FastGenerationSettingsSeam,
  type FastGenerationValue,
} from "./fastGenerationSettings";
import {
  readModelFiles,
  withModelFileChoice,
  type ModelFileChoices,
  type ModelFileSettingsAdapter,
} from "./modelFileSettings";
import type { MaterializationAssetRole } from "./officialAssetResolution";
import type { ModeFamily } from "./templateGraphTopology";

export { NORMAL_STEPS_DEFAULT };
export const GENERATION_STEPS_MIN = 1;
export const GENERATION_STEPS_MAX = 50;
export const LIGHTNING_STEPS_DEFAULT = 8;

const FAMILIES: readonly ModeFamily[] = Object.freeze([
  "image_to_video",
  "reference_to_video",
]);

const LORA_SLOT = Object.freeze({
  image_to_video: "image_turbo_lora",
  reference_to_video: "reference_turbo_lora",
} as const);

export type GenerationStepSettings = Readonly<{
  fastGeneration: boolean;
  normalSteps: number;
  lightningSteps: Readonly<Record<ModeFamily, number>>;
}>;

export const GENERATION_STEPS_DEFAULT: GenerationStepSettings = Object.freeze({
  fastGeneration: true,
  normalSteps: NORMAL_STEPS_DEFAULT,
  lightningSteps: Object.freeze({
    image_to_video: LIGHTNING_STEPS_DEFAULT,
    reference_to_video: LIGHTNING_STEPS_DEFAULT,
  }),
});

/** Exactly one count per write. */
export type GenerationStepsWrite = Readonly<
  | { normalSteps: number }
  | { lightningSteps: Readonly<{ family: ModeFamily; value: number }> }
>;

export type GenerationStepsChange =
  Readonly<{ enabled: boolean }> | GenerationStepsWrite;

export type GenerationStepsSnapshot = FastGenerationSettingSnapshot &
  Readonly<{ stepSettings: GenerationStepSettings }>;

/** What the intent tab renders from and writes through. */
export type GenerationStepsView = Readonly<{
  normalSteps: number;
  lightningSteps: Readonly<Record<ModeFamily, number>>;
  pending: boolean;
  /** False when the host offers no setting storage. */
  available: boolean;
  writeSteps(change: GenerationStepsWrite): Promise<boolean>;
}>;

export type GenerationStepsAdapter = {
  getSnapshot(): GenerationStepsSnapshot;
  subscribe(listener: () => void): () => void;
  /** The old shape, for the run paths that have not moved to `readSteps`. */
  read(): FastGenerationValue;
  /** The counts now stored. A run reads this when it starts; it never reads the snapshot. */
  readSteps(): GenerationStepSettings;
  write(change: GenerationStepsChange): Promise<boolean>;
  /** Stores the group's count now in effect, unless the group already has a stored one. */
  pinLightningSteps(family: ModeFamily): Promise<boolean>;
  dispose(): void;
};

type ReadSeam = Pick<FastGenerationSettingsSeam, "getSettingValue">;

export function isGenerationSteps(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= GENERATION_STEPS_MIN &&
    value <= GENERATION_STEPS_MAX
  );
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function rawRead(settings: ReadSeam | undefined, id: string): unknown {
  try {
    return settings?.getSettingValue?.(id);
  } catch {
    return undefined;
  }
}

/** The group counts set in the new setting, valid ones only, in a fixed order. */
function storedLightningSteps(
  settings: ReadSeam | undefined,
): Partial<Record<ModeFamily, number>> {
  const stored = record(rawRead(settings, H3_LIGHTNING_STEPS_SETTING_ID)) ?? {};
  const result: Partial<Record<ModeFamily, number>> = {};
  for (const family of FAMILIES) {
    const value = stored[family];
    if (isGenerationSteps(value)) result[family] = value;
  }
  return result;
}

/** The step count stored with the LoRA the user chose for a group, from before the group counts. */
function chosenLegacySteps(
  choices: ModelFileChoices,
  family: ModeFamily,
): number | undefined {
  const choice = choices[LORA_SLOT[family]];
  return choice.mode === "custom" ? choice.steps : undefined;
}

/**
 * Reads every count from the host now, and writes nothing. A group's count is the one stored for it;
 * else the one stored with its chosen LoRA; else the old fast generation step count, which reads as
 * eight when it was never set. Any missing seam, thrown read or damaged value falls to the next.
 */
export function readGenerationSteps(
  settings: ReadSeam | undefined,
): GenerationStepSettings {
  const old = readFastGeneration(settings);
  const choices = readModelFiles(settings);
  const stored = storedLightningSteps(settings);
  const normal = rawRead(settings, H3_NORMAL_STEPS_SETTING_ID);
  const group = (family: ModeFamily): number =>
    stored[family] ?? chosenLegacySteps(choices, family) ?? old.steps;
  return Object.freeze({
    fastGeneration: old.enabled,
    normalSteps: isGenerationSteps(normal) ? normal : NORMAL_STEPS_DEFAULT,
    lightningSteps: Object.freeze({
      image_to_video: group("image_to_video"),
      reference_to_video: group("reference_to_video"),
    }),
  });
}

/** The group whose Lightning LoRA a model slot holds; `undefined` for every other slot. */
export function loraStepFamily(
  slot: MaterializationAssetRole,
): ModeFamily | undefined {
  return FAMILIES.find((family) => LORA_SLOT[family] === slot);
}

/** The choices with each chosen Lightning LoRA carrying its group's step count. */
export function withGroupSteps(
  choices: ModelFileChoices,
  steps: GenerationStepSettings,
): ModelFileChoices {
  let result = choices;
  for (const family of FAMILIES) {
    const slot = LORA_SLOT[family];
    const choice = result[slot];
    if (choice.mode === "custom")
      result = withModelFileChoice(result, slot, {
        ...choice,
        steps: steps.lightningSteps[family],
      });
  }
  return result;
}

/**
 * The model-file adapter the session holds: what a run reads carries the group counts.
 *
 * IMPORTANT: only `read` is changed. The snapshot and `write` keep the stored `steps`, so a group
 * count is never written back over the step count a user stored with that LoRA.
 */
export function modelFilesForRuns(
  adapter: ModelFileSettingsAdapter,
  settings: ReadSeam,
): ModelFileSettingsAdapter {
  return {
    ...adapter,
    read: () => withGroupSteps(adapter.read(), readGenerationSteps(settings)),
  };
}

type OwnWrite = Readonly<{
  id: string;
  value: unknown;
  /** Reads back what the host now stores, in the form `value` was written in. */
  readBack(): unknown;
}>;

export function createGenerationStepsAdapter(
  settings: FastGenerationSettingsSeam,
): GenerationStepsAdapter {
  const switchAdapter = createFastGenerationSettingsAdapter(settings);
  const listeners = new Set<() => void>();
  const available =
    typeof settings.getSettingValue === "function" &&
    typeof settings.setSettingValueAsync === "function";
  let status: FastGenerationSettingStatus = switchAdapter.getSnapshot().status;
  let writing = false;
  let disposed = false;
  const build = (): GenerationStepsSnapshot => {
    const base = switchAdapter.getSnapshot();
    return Object.freeze({
      ...base,
      status,
      pending: writing || base.pending,
      stepSettings: readGenerationSteps(settings),
    });
  };
  let snapshot = build();
  const publish = (): void => {
    snapshot = build();
    for (const listener of [...listeners]) listener();
  };
  switchAdapter.subscribe(() => {
    status = switchAdapter.getSnapshot().status;
    publish();
  });

  const writeOwn = async (write: OwnWrite): Promise<boolean> => {
    if (
      disposed ||
      snapshot.pending ||
      !available ||
      typeof settings.setSettingValueAsync !== "function"
    )
      return false;
    writing = true;
    publish();
    let kept = false;
    try {
      await settings.setSettingValueAsync(write.id, write.value);
      kept = JSON.stringify(write.readBack()) === JSON.stringify(write.value);
    } catch {
      kept = false;
    }
    if (disposed) return false;
    writing = false;
    status = kept ? "ready" : "write_failed";
    publish();
    return kept;
  };

  const writeNormal = (value: unknown): Promise<boolean> =>
    isGenerationSteps(value)
      ? writeOwn({
          id: H3_NORMAL_STEPS_SETTING_ID,
          value,
          // The raw value: a normalized one would confirm a default the host never stored.
          readBack: () => rawRead(settings, H3_NORMAL_STEPS_SETTING_ID),
        })
      : Promise.resolve(false);

  const writeGroup = (family: unknown, value: unknown): Promise<boolean> => {
    if (!FAMILIES.includes(family as ModeFamily) || !isGenerationSteps(value))
      return Promise.resolve(false);
    const next = {
      ...storedLightningSteps(settings),
      [family as ModeFamily]: value,
    };
    // Fixed key order, so the comparison with the read-back does not depend on write history.
    const ordered = Object.fromEntries(
      FAMILIES.filter((key) => next[key] !== undefined).map((key) => [
        key,
        next[key],
      ]),
    );
    return writeOwn({
      id: H3_LIGHTNING_STEPS_SETTING_ID,
      value: ordered,
      readBack: () => storedLightningSteps(settings),
    });
  };

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      if (disposed) return () => undefined;
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    read: () => switchAdapter.read(),
    readSteps: () => readGenerationSteps(settings),
    write(change) {
      if (
        disposed ||
        snapshot.pending ||
        change === null ||
        typeof change !== "object" ||
        Object.keys(change).length !== 1
      )
        return Promise.resolve(false);
      if ("normalSteps" in change) return writeNormal(change.normalSteps);
      if ("lightningSteps" in change) {
        const entry = record(change.lightningSteps);
        return entry !== undefined && Object.keys(entry).length === 2
          ? writeGroup(entry.family, entry.value)
          : Promise.resolve(false);
      }
      // The old step count is never written from here, whatever a caller passes.
      return "enabled" in change
        ? switchAdapter.write(change)
        : Promise.resolve(false);
    },
    pinLightningSteps(family) {
      if (storedLightningSteps(settings)[family] !== undefined)
        return Promise.resolve(true);
      return writeGroup(
        family,
        readGenerationSteps(settings).lightningSteps[family],
      );
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      switchAdapter.dispose();
      listeners.clear();
    },
  };
}
