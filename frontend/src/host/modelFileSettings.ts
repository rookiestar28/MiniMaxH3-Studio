// Model file choices: the ComfyUI user setting that says, for every file a generation loads, whether
// the product picks an official one ("automatic") or the user named one of the host's own entries
// ("custom"). Modelled on `fastGenerationSettings.ts` (a hidden setting written only through the H3
// Settings page, with an exact readback before a write counts).
//
// IMPORTANT: a chosen file name lives in this setting and in the graph that is queued, and nowhere
// else. Never copy it into a contract, a route payload, a receipt, a log line or an error.

import { sha256Text } from "../contracts/canonicalFingerprint";
import {
  FAST_GENERATION_MAX_STEPS,
  FAST_GENERATION_MIN_STEPS,
} from "./fastGenerationSettings";
import {
  OFFICIAL_ASSET_MANIFEST,
  type MaterializationAssetRole,
} from "./officialAssetResolution";
import type { GenerationModeFamily } from "../contracts/generationProfileCodec";

export const H3_MODEL_FILES_SETTING_ID = "H3.Context.ModelFiles";

/** A file name cannot say how many steps its LoRA was made for; most Lightning LoRAs are eight-step. */
export const CUSTOM_LORA_DEFAULT_STEPS = FAST_GENERATION_MAX_STEPS;

// The same bound a host loader list entry is held to.
const MAX_VALUE_LENGTH = 4_096;

export type ModelFileChoice = Readonly<
  { mode: "automatic" } | { mode: "custom"; value: string; steps?: number }
>;

export type ModelFileChoices = Readonly<
  Record<MaterializationAssetRole, ModelFileChoice>
>;

export type ModelFileSettingStatus =
  "ready" | "setting_storage_unavailable" | "write_failed";

export type ModelFileSettingSnapshot = Readonly<{
  status: ModelFileSettingStatus;
  choices: ModelFileChoices;
  pending: boolean;
}>;

export type ModelFileSettingsSeam = {
  getSettingValue?(id: string): unknown;
  setSettingValueAsync?(id: string, value: unknown): Promise<unknown>;
};

export type ModelFileSettingsAdapter = {
  getSnapshot(): ModelFileSettingSnapshot;
  subscribe(listener: () => void): () => void;
  /** The choices now stored in the host. A run reads this when it starts. */
  read(): ModelFileChoices;
  write(
    slot: MaterializationAssetRole,
    choice: ModelFileChoice,
  ): Promise<boolean>;
  dispose(): void;
};

export type ModelFileSettingDescriptor = Readonly<{
  id: string;
  name: string;
  type: "hidden";
  defaultValue: Readonly<Record<string, never>>;
}>;

const SLOTS: readonly MaterializationAssetRole[] = Object.freeze(
  OFFICIAL_ASSET_MANIFEST.slots.map((spec) => spec.slot),
);

const AUTOMATIC: ModelFileChoice = Object.freeze({ mode: "automatic" });

export function isLightningLoraSlot(slot: MaterializationAssetRole): boolean {
  return slot === "image_turbo_lora" || slot === "reference_turbo_lora";
}

function choicesFrom(
  choose: (slot: MaterializationAssetRole) => ModelFileChoice,
): ModelFileChoices {
  return Object.freeze(
    Object.fromEntries(SLOTS.map((slot) => [slot, choose(slot)])),
  ) as ModelFileChoices;
}

export const AUTOMATIC_MODEL_FILES: ModelFileChoices = choicesFrom(
  () => AUTOMATIC,
);

function isSteps(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= FAST_GENERATION_MIN_STEPS &&
    value <= FAST_GENERATION_MAX_STEPS
  );
}

function isValue(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_VALUE_LENGTH
  );
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function storedChoice(
  slot: MaterializationAssetRole,
  value: unknown,
): ModelFileChoice {
  const entry = record(value);
  if (entry?.mode !== "custom" || !isValue(entry.value)) return AUTOMATIC;
  if (!isLightningLoraSlot(slot))
    return Object.freeze({ mode: "custom", value: entry.value });
  return Object.freeze({
    mode: "custom",
    value: entry.value,
    steps: isSteps(entry.steps) ? entry.steps : CUSTOM_LORA_DEFAULT_STEPS,
  });
}

export function normalizeModelFiles(value: unknown): ModelFileChoices {
  const stored = record(value) ?? {};
  return choicesFrom((slot) => storedChoice(slot, stored[slot]));
}

/** Any missing seam, thrown read or damaged value yields automatic, which is the behaviour without
 * this setting. */
export function readModelFiles(
  settings: Pick<ModelFileSettingsSeam, "getSettingValue"> | undefined,
): ModelFileChoices {
  if (typeof settings?.getSettingValue !== "function")
    return AUTOMATIC_MODEL_FILES;
  try {
    return normalizeModelFiles(
      settings.getSettingValue(H3_MODEL_FILES_SETTING_ID),
    );
  } catch {
    return AUTOMATIC_MODEL_FILES;
  }
}

export function withModelFileChoice(
  choices: ModelFileChoices,
  slot: MaterializationAssetRole,
  choice: ModelFileChoice,
): ModelFileChoices {
  return choicesFrom((entry) =>
    entry === slot ? Object.freeze({ ...choice }) : choices[entry],
  );
}

/**
 * The choices a run carries: `undefined` when every slot is automatic, so that run is built exactly
 * as it was before this setting existed.
 */
export function chosenModelFiles(
  choices: ModelFileChoices | undefined,
): ModelFileChoices | undefined {
  return choices !== undefined &&
    SLOTS.some((slot) => choices[slot].mode === "custom")
    ? choices
    : undefined;
}

/**
 * The one value about the chosen files that may travel: a digest that says whether two choices are
 * equal. `undefined` when every slot is automatic, and then nothing carries the member at all.
 *
 * IMPORTANT: it covers every family, not only those a sequence uses. A child after a reattach knows
 * its own task mode and nothing about its siblings', so a digest of "the families in use" could not
 * be recomputed and every reattached child would be refused. Step counts are not part of it: they
 * travel in the authorized acceleration.
 */
export function assetChoiceFingerprint(
  choices: ModelFileChoices | undefined,
): string | undefined {
  const chosen = chosenModelFiles(choices);
  if (chosen === undefined) return undefined;
  const families = OFFICIAL_ASSET_MANIFEST.materializationFamilies;
  return sha256Text(
    JSON.stringify(
      (Object.keys(families) as GenerationModeFamily[]).sort().map((family) => [
        family,
        families[family].map((slot) => {
          const choice = chosen[slot];
          return choice.mode === "custom"
            ? [slot, choice.mode, choice.value]
            : [slot, choice.mode];
        }),
      ]),
    ),
  );
}

/** The slots of one family the user chose a file for, in the order the family loads them. */
export function customSlotsFor(
  choices: ModelFileChoices,
  family: GenerationModeFamily,
): readonly MaterializationAssetRole[] {
  return OFFICIAL_ASSET_MANIFEST.materializationFamilies[family].filter(
    (slot) => choices[slot].mode === "custom",
  );
}

function writable(slot: unknown, choice: unknown): boolean {
  if (!SLOTS.includes(slot as MaterializationAssetRole)) return false;
  const entry = record(choice);
  if (entry === undefined) return false;
  const keys = Object.keys(entry).sort().join(",");
  if (entry.mode === "automatic") return keys === "mode";
  if (entry.mode !== "custom" || !isValue(entry.value)) return false;
  return isLightningLoraSlot(slot as MaterializationAssetRole)
    ? keys === "mode,steps,value" && isSteps(entry.steps)
    : keys === "mode,value";
}

/** What is stored: the custom slots only, in slot order, so two equal choices serialize equally. */
function storedForm(choices: ModelFileChoices): Record<string, unknown> {
  return Object.fromEntries(
    SLOTS.filter((slot) => choices[slot].mode === "custom").map((slot) => [
      slot,
      { ...choices[slot] },
    ]),
  );
}

export function createModelFileSettings(): ModelFileSettingDescriptor[] {
  return [
    {
      id: H3_MODEL_FILES_SETTING_ID,
      name: "H3 Context model files",
      type: "hidden",
      defaultValue: Object.freeze({}),
    },
  ];
}

export function createModelFileSettingsAdapter(
  settings: ModelFileSettingsSeam,
): ModelFileSettingsAdapter {
  const listeners = new Set<() => void>();
  const available =
    typeof settings.getSettingValue === "function" &&
    typeof settings.setSettingValueAsync === "function";
  const read = (): ModelFileChoices => readModelFiles(settings);
  let snapshot: ModelFileSettingSnapshot = Object.freeze({
    status: available ? "ready" : "setting_storage_unavailable",
    choices: read(),
    pending: false,
  });
  let disposed = false;
  const publish = (next: ModelFileSettingSnapshot): void => {
    snapshot = Object.freeze(next);
    for (const listener of [...listeners]) listener();
  };
  const settle = (status: ModelFileSettingStatus): void =>
    publish({ status, choices: read(), pending: false });
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      if (disposed) return () => undefined;
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    read,
    async write(slot, choice) {
      if (
        disposed ||
        snapshot.pending ||
        !available ||
        typeof settings.setSettingValueAsync !== "function" ||
        !writable(slot, choice)
      )
        return false;
      const next = storedForm(withModelFileChoice(read(), slot, choice));
      const expected = JSON.stringify(next);
      publish({ ...snapshot, pending: true });
      try {
        await settings.setSettingValueAsync(H3_MODEL_FILES_SETTING_ID, next);
        if (disposed) return false;
        // Compare what the host now stores, normalized to the stored form, so a host that drops
        // the write is not reported as saved.
        const kept = JSON.stringify(storedForm(read())) === expected;
        settle(kept ? "ready" : "write_failed");
        return kept;
      } catch {
        if (disposed) return false;
        settle("write_failed");
        return false;
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      listeners.clear();
    },
  };
}
