// Fast generation settings: the two ComfyUI user settings that decide whether a run uses the template's
// Lightning LoRA, and at how many steps. Modelled on `languageSettings.ts` (hidden settings written only
// through the H3 Settings page, with an exact readback before a write counts).

export const H3_FAST_GENERATION_SETTING_ID = "H3.Context.FastGeneration";
export const H3_FAST_GENERATION_STEPS_SETTING_ID =
  "H3.Context.FastGenerationSteps";
// The step counts added beside them. `generationSteps.ts` reads and writes these; the old step setting
// above is then only read, so that what a user set there still applies.
export const H3_NORMAL_STEPS_SETTING_ID = "H3.Context.NormalModeSteps";
export const H3_LIGHTNING_STEPS_SETTING_ID = "H3.Context.LightningSteps";
export const NORMAL_STEPS_DEFAULT = 20;

export const FAST_GENERATION_MIN_STEPS = 1;
export const FAST_GENERATION_MAX_STEPS = 8;

export type FastGenerationValue = Readonly<{ enabled: boolean; steps: number }>;

/** On, at eight steps. The default is also what every unreadable or damaged stored value reads as. */
export const FAST_GENERATION_DEFAULT: FastGenerationValue = Object.freeze({
  enabled: true,
  steps: 8,
});

export type FastGenerationSettingStatus =
  "ready" | "setting_storage_unavailable" | "write_failed";

export type FastGenerationSettingSnapshot = Readonly<{
  status: FastGenerationSettingStatus;
  enabled: boolean;
  steps: number;
  pending: boolean;
}>;

/** Exactly one field per write: the switch or the step count, never both and nothing else. */
export type FastGenerationChange =
  Readonly<{ enabled: boolean }> | Readonly<{ steps: number }>;

export type FastGenerationSettingsSeam = {
  getSettingValue?(id: string): unknown;
  setSettingValueAsync?(id: string, value: unknown): Promise<unknown>;
};

export type FastGenerationSettingsAdapter = {
  getSnapshot(): FastGenerationSettingSnapshot;
  subscribe(listener: () => void): () => void;
  /** The value now stored in the host. A run reads this when it starts; it never reads the snapshot. */
  read(): FastGenerationValue;
  write(change: FastGenerationChange): Promise<boolean>;
  dispose(): void;
};

export type FastGenerationSettingDescriptor = Readonly<{
  id: string;
  name: string;
  type: "hidden";
  defaultValue: boolean | number | Readonly<Record<string, never>>;
}>;

function isFastGenerationSteps(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= FAST_GENERATION_MIN_STEPS &&
    value <= FAST_GENERATION_MAX_STEPS
  );
}

export function normalizeFastGenerationEnabled(value: unknown): boolean {
  return typeof value === "boolean" ? value : FAST_GENERATION_DEFAULT.enabled;
}

export function normalizeFastGenerationSteps(value: unknown): number {
  return isFastGenerationSteps(value) ? value : FAST_GENERATION_DEFAULT.steps;
}

/** The setting descriptors the extension registers, beside the language setting. */
export function createFastGenerationSettings(): FastGenerationSettingDescriptor[] {
  return [
    {
      id: H3_FAST_GENERATION_SETTING_ID,
      name: "H3 Context fast generation",
      type: "hidden",
      defaultValue: FAST_GENERATION_DEFAULT.enabled,
    },
    {
      id: H3_FAST_GENERATION_STEPS_SETTING_ID,
      name: "H3 Context fast generation steps",
      type: "hidden",
      defaultValue: FAST_GENERATION_DEFAULT.steps,
    },
    {
      id: H3_NORMAL_STEPS_SETTING_ID,
      name: "H3 Context normal mode steps",
      type: "hidden",
      defaultValue: NORMAL_STEPS_DEFAULT,
    },
    {
      id: H3_LIGHTNING_STEPS_SETTING_ID,
      name: "H3 Context accelerated steps",
      type: "hidden",
      // Empty, so that a group count never set here can still come from the older values.
      defaultValue: Object.freeze({}),
    },
  ];
}

/**
 * Reads both settings from the host now. Any missing seam, thrown read or damaged value yields the
 * default, so a run is never blocked and never takes an unplanned mode because the store is unreadable.
 */
export function readFastGeneration(
  settings: Pick<FastGenerationSettingsSeam, "getSettingValue"> | undefined,
): FastGenerationValue {
  if (typeof settings?.getSettingValue !== "function")
    return FAST_GENERATION_DEFAULT;
  try {
    return Object.freeze({
      enabled: normalizeFastGenerationEnabled(
        settings.getSettingValue(H3_FAST_GENERATION_SETTING_ID),
      ),
      steps: normalizeFastGenerationSteps(
        settings.getSettingValue(H3_FAST_GENERATION_STEPS_SETTING_ID),
      ),
    });
  } catch {
    return FAST_GENERATION_DEFAULT;
  }
}

type ParsedChange = Readonly<{ id: string; value: boolean | number }>;

function parseChange(change: unknown): ParsedChange | undefined {
  if (change === null || typeof change !== "object") return undefined;
  const keys = Object.keys(change);
  if (keys.length !== 1) return undefined;
  const value = (change as Record<string, unknown>)[keys[0]];
  if (keys[0] === "enabled" && typeof value === "boolean")
    return { id: H3_FAST_GENERATION_SETTING_ID, value };
  if (keys[0] === "steps" && isFastGenerationSteps(value))
    return { id: H3_FAST_GENERATION_STEPS_SETTING_ID, value };
  return undefined;
}

export function createFastGenerationSettingsAdapter(
  settings: FastGenerationSettingsSeam,
): FastGenerationSettingsAdapter {
  const listeners = new Set<() => void>();
  const available =
    typeof settings.getSettingValue === "function" &&
    typeof settings.setSettingValueAsync === "function";
  const read = (): FastGenerationValue => readFastGeneration(settings);
  const rawRead = (id: string): unknown => {
    try {
      return settings.getSettingValue?.(id);
    } catch {
      return undefined;
    }
  };
  const initial = read();
  let snapshot: FastGenerationSettingSnapshot = Object.freeze({
    status: available ? "ready" : "setting_storage_unavailable",
    enabled: initial.enabled,
    steps: initial.steps,
    pending: false,
  });
  let generation = 0;
  let disposed = false;
  const publish = (next: FastGenerationSettingSnapshot): void => {
    snapshot = Object.freeze(next);
    for (const listener of [...listeners]) listener();
  };
  const settle = (status: FastGenerationSettingStatus): void => {
    const now = read();
    publish({
      status,
      enabled: now.enabled,
      steps: now.steps,
      pending: false,
    });
  };
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      if (disposed) return () => undefined;
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    read,
    async write(change) {
      const parsed = parseChange(change);
      if (
        disposed ||
        snapshot.pending ||
        parsed === undefined ||
        !available ||
        typeof settings.setSettingValueAsync !== "function"
      )
        return false;
      const operation = ++generation;
      publish({ ...snapshot, pending: true });
      try {
        await settings.setSettingValueAsync(parsed.id, parsed.value);
        if (disposed || generation !== operation) return false;
        // The comparison is on the raw stored value. The normalized value would read a damaged stored
        // value as the default and confirm a write of that same default that the host never stored.
        if (rawRead(parsed.id) !== parsed.value) {
          settle("write_failed");
          return false;
        }
        settle("ready");
        return true;
      } catch {
        if (disposed || generation !== operation) return false;
        settle("write_failed");
        return false;
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      generation += 1;
      listeners.clear();
    },
  };
}
