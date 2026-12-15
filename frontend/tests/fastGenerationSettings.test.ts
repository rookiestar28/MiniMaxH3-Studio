import { describe, expect, it, vi } from "vitest";

import {
  FAST_GENERATION_DEFAULT,
  H3_FAST_GENERATION_SETTING_ID,
  H3_FAST_GENERATION_STEPS_SETTING_ID,
  createFastGenerationSettings,
  createFastGenerationSettingsAdapter,
  normalizeFastGenerationEnabled,
  normalizeFastGenerationSteps,
  readFastGeneration,
} from "../src/host/fastGenerationSettings";
import { H3_LANGUAGE_SETTING_ID } from "../src/i18n/localeStore";
import { createShellSession } from "../src/lifecycle/shellSession";

/**
 * Fast generation settings: two ComfyUI user settings beside the language setting. On by default,
 * eight steps by default, steps an integer from 1 to 8. Any other stored value reads as the default, so
 * a damaged store can never switch the product into an unplanned mode or an unplanned step count.
 */

describe("fast generation setting values", () => {
  it("shows eight steps before the host settings are bound", () => {
    expect(createShellSession().fastGenerationSettingsSnapshot).toEqual({
      status: "setting_storage_unavailable",
      enabled: true,
      steps: 8,
      pending: false,
      stepSettings: {
        fastGeneration: true,
        normalSteps: 20,
        lightningSteps: { image_to_video: 8, reference_to_video: 8 },
      },
    });
  });

  it("is on at eight steps by default and the default cannot be changed in place", () => {
    expect(FAST_GENERATION_DEFAULT).toEqual({ enabled: true, steps: 8 });
    expect(Object.isFrozen(FAST_GENERATION_DEFAULT)).toBe(true);
  });

  it.each([
    [true, true],
    [false, false],
    [undefined, true],
    [null, true],
    ["false", true],
    ["true", true],
    [0, true],
    [1, true],
    ["", true],
    [{}, true],
  ])("reads the stored switch %j as %j", (stored, expected) => {
    expect(normalizeFastGenerationEnabled(stored)).toBe(expected);
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8])("keeps the step value %i", (stored) => {
    expect(normalizeFastGenerationSteps(stored)).toBe(stored);
  });

  it.each([
    0,
    9,
    -1,
    6.5,
    1e9,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "6",
    "4",
    "",
    null,
    undefined,
    true,
    [4],
    { steps: 4 },
  ])("reads the stored step value %j as the default eight", (stored) => {
    expect(normalizeFastGenerationSteps(stored)).toBe(8);
  });
});

describe("fast generation setting registration", () => {
  it("registers four hidden settings with the planned ids and defaults beside the language setting", () => {
    const descriptors = createFastGenerationSettings();
    expect(descriptors.map((entry) => entry.id)).toEqual([
      "H3.Context.FastGeneration",
      "H3.Context.FastGenerationSteps",
      "H3.Context.NormalModeSteps",
      "H3.Context.LightningSteps",
    ]);
    expect(H3_FAST_GENERATION_SETTING_ID).toBe("H3.Context.FastGeneration");
    expect(H3_FAST_GENERATION_STEPS_SETTING_ID).toBe(
      "H3.Context.FastGenerationSteps",
    );
    expect(descriptors.map((entry) => entry.defaultValue)).toEqual([
      true,
      8,
      20,
      {},
    ]);
    expect(descriptors.map((entry) => entry.type)).toEqual([
      "hidden",
      "hidden",
      "hidden",
      "hidden",
    ]);
    expect(
      descriptors.every((entry) => entry.id !== H3_LANGUAGE_SETTING_ID),
    ).toBe(true);
    for (const entry of descriptors) expect(entry.name).not.toMatch(/[\\/]/);
  });

  it("builds a fresh descriptor list each call so a host cannot share mutable state", () => {
    const first = createFastGenerationSettings();
    const second = createFastGenerationSettings();
    expect(first).not.toBe(second);
    expect(first[0]).not.toBe(second[0]);
  });
});

describe("fast generation setting reads", () => {
  it("reads the default without a seam, without a read method or when the read throws", () => {
    expect(readFastGeneration(undefined)).toEqual({ enabled: true, steps: 8 });
    expect(readFastGeneration({})).toEqual({ enabled: true, steps: 8 });
    expect(
      readFastGeneration({
        getSettingValue() {
          throw new Error("synthetic host failure");
        },
      }),
    ).toEqual({ enabled: true, steps: 8 });
  });

  it("reads the stored values live at every call and never keeps an earlier answer", () => {
    const stored = new Map<string, unknown>();
    const seam = { getSettingValue: (id: string) => stored.get(id) };
    expect(readFastGeneration(seam)).toEqual({ enabled: true, steps: 8 });
    stored.set(H3_FAST_GENERATION_SETTING_ID, false);
    stored.set(H3_FAST_GENERATION_STEPS_SETTING_ID, 3);
    expect(readFastGeneration(seam)).toEqual({ enabled: false, steps: 3 });
    stored.set(H3_FAST_GENERATION_STEPS_SETTING_ID, 99);
    expect(readFastGeneration(seam)).toEqual({ enabled: false, steps: 8 });
  });

  it("returns a frozen value", () => {
    expect(Object.isFrozen(readFastGeneration(undefined))).toBe(true);
  });
});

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

describe("fast generation settings adapter", () => {
  it("retains valid pre-existing values without an initialization write", () => {
    const host = hostStore({
      [H3_FAST_GENERATION_SETTING_ID]: false,
      [H3_FAST_GENERATION_STEPS_SETTING_ID]: 4,
    });
    const adapter = createFastGenerationSettingsAdapter(host.seam);
    expect(adapter.getSnapshot()).toEqual({
      status: "ready",
      enabled: false,
      steps: 4,
      pending: false,
    });
    expect(host.write).not.toHaveBeenCalled();
  });

  it("shows the defaults, still ready, when the stored values are damaged", () => {
    const host = hostStore({
      [H3_FAST_GENERATION_SETTING_ID]: "yes",
      [H3_FAST_GENERATION_STEPS_SETTING_ID]: 99,
    });
    const adapter = createFastGenerationSettingsAdapter(host.seam);
    expect(adapter.getSnapshot()).toEqual({
      status: "ready",
      enabled: true,
      steps: 8,
      pending: false,
    });
    expect(host.write).not.toHaveBeenCalled();
  });

  it("reports storage unavailable with the default values and refuses writes", async () => {
    const adapter = createFastGenerationSettingsAdapter({
      getSettingValue: () => undefined,
    });
    expect(adapter.getSnapshot()).toEqual({
      status: "setting_storage_unavailable",
      enabled: true,
      steps: 8,
      pending: false,
    });
    await expect(adapter.write({ enabled: false })).resolves.toBe(false);
    expect(adapter.read()).toEqual({ enabled: true, steps: 8 });
  });

  it("awaits the host write and an exact readback before committing the switch", async () => {
    const host = hostStore();
    const adapter = createFastGenerationSettingsAdapter(host.seam);
    const seen: Array<{ pending: boolean; enabled: boolean }> = [];
    adapter.subscribe(() => {
      const snapshot = adapter.getSnapshot();
      seen.push({ pending: snapshot.pending, enabled: snapshot.enabled });
    });
    await expect(adapter.write({ enabled: false })).resolves.toBe(true);
    expect(host.write).toHaveBeenCalledExactlyOnceWith(
      H3_FAST_GENERATION_SETTING_ID,
      false,
    );
    expect(adapter.getSnapshot()).toEqual({
      status: "ready",
      enabled: false,
      steps: 8,
      pending: false,
    });
    expect(seen).toEqual([
      { pending: true, enabled: true },
      { pending: false, enabled: false },
    ]);
  });

  it("commits every allowed step value only after an exact readback", async () => {
    const host = hostStore();
    const adapter = createFastGenerationSettingsAdapter(host.seam);
    for (const next of [1, 2, 3, 4, 5, 6, 7, 8]) {
      await expect(adapter.write({ steps: next })).resolves.toBe(true);
      expect(adapter.getSnapshot().steps).toBe(next);
      expect(adapter.read()).toEqual({ enabled: true, steps: next });
    }
    expect(host.write.mock.calls.map((call) => call[0])).toEqual(
      Array(8).fill(H3_FAST_GENERATION_STEPS_SETTING_ID),
    );
    expect(host.write.mock.calls.map((call) => call[1])).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ]);
  });

  it.each([
    [{ enabled: "no" }],
    [{ enabled: 1 }],
    [{ steps: 0 }],
    [{ steps: 9 }],
    [{ steps: 2.5 }],
    [{ steps: "3" }],
    [{ steps: Number.NaN }],
    [{}],
    [{ enabled: true, steps: 3 }],
    [{ enabled: true, extra: 1 }],
    [null],
    [undefined],
  ])("refuses the change %j without calling the host", async (change) => {
    const host = hostStore();
    const adapter = createFastGenerationSettingsAdapter(host.seam);
    await expect(adapter.write(change as never)).resolves.toBe(false);
    expect(host.write).not.toHaveBeenCalled();
    expect(adapter.getSnapshot().status).toBe("ready");
  });

  it("rolls back to the readback when the host stores another value", async () => {
    const host = hostStore();
    host.write.mockImplementation(async (id: string) => {
      host.stored.set(id, id === H3_FAST_GENERATION_SETTING_ID ? true : 5);
    });
    const adapter = createFastGenerationSettingsAdapter(host.seam);
    await expect(adapter.write({ enabled: false })).resolves.toBe(false);
    expect(adapter.getSnapshot()).toEqual({
      status: "write_failed",
      enabled: true,
      steps: 8,
      pending: false,
    });
    await expect(adapter.write({ steps: 2 })).resolves.toBe(false);
    expect(adapter.getSnapshot()).toEqual({
      status: "write_failed",
      enabled: true,
      steps: 5,
      pending: false,
    });
  });

  it("reports a host exception as a failed write and keeps the readback", async () => {
    const host = hostStore({ [H3_FAST_GENERATION_STEPS_SETTING_ID]: 3 });
    host.write.mockRejectedValue(new Error("synthetic host rejection"));
    const adapter = createFastGenerationSettingsAdapter(host.seam);
    await expect(adapter.write({ steps: 7 })).resolves.toBe(false);
    expect(adapter.getSnapshot()).toEqual({
      status: "write_failed",
      enabled: true,
      steps: 3,
      pending: false,
    });
  });

  it("allows one write at a time and ignores a write that finishes after dispose", async () => {
    let finish!: () => void;
    const stored = new Map<string, unknown>();
    const adapter = createFastGenerationSettingsAdapter({
      getSettingValue: (id) => stored.get(id),
      setSettingValueAsync: (id, value) =>
        new Promise<void>((resolve) => {
          finish = () => {
            stored.set(id, value);
            resolve();
          };
        }),
    });
    const pending = adapter.write({ enabled: false });
    expect(adapter.getSnapshot().pending).toBe(true);
    await expect(adapter.write({ steps: 2 })).resolves.toBe(false);
    adapter.dispose();
    finish();
    await expect(pending).resolves.toBe(false);
    expect(adapter.subscribe(() => undefined)()).toBeUndefined();
  });

  it("reads live from the host while the snapshot stays the last committed answer", () => {
    const host = hostStore();
    const adapter = createFastGenerationSettingsAdapter(host.seam);
    host.stored.set(H3_FAST_GENERATION_SETTING_ID, false);
    host.stored.set(H3_FAST_GENERATION_STEPS_SETTING_ID, 2);
    // A run reads the value at the moment it starts. It never reads the render snapshot, which can be one
    // render behind a change made outside this page.
    expect(adapter.read()).toEqual({ enabled: false, steps: 2 });
    expect(adapter.getSnapshot()).toMatchObject({ enabled: true, steps: 8 });
  });
});
