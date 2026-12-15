import { describe, expect, it, vi } from "vitest";

import {
  assetChoiceFingerprint,
  AUTOMATIC_MODEL_FILES,
  createModelFileSettings,
  createModelFileSettingsAdapter,
  customSlotsFor,
  H3_MODEL_FILES_SETTING_ID,
  readModelFiles,
  withModelFileChoice,
} from "../src/host/modelFileSettings";
import { OFFICIAL_ASSET_MANIFEST } from "../src/host/officialAssetResolution";

const OWN = "My Folder\\Own_Model.safetensors";

function host(initial?: unknown) {
  const values = new Map<string, unknown>();
  if (initial !== undefined) values.set(H3_MODEL_FILES_SETTING_ID, initial);
  return {
    values,
    getSettingValue: (id: string) => values.get(id),
    setSettingValueAsync: vi.fn(async (id: string, value: unknown) => {
      values.set(id, value);
    }),
  };
}

describe("the stored model file choices", () => {
  it("is one hidden setting whose default leaves every slot automatic", () => {
    const [descriptor, ...others] = createModelFileSettings();
    expect(others).toEqual([]);
    expect(descriptor).toMatchObject({
      id: H3_MODEL_FILES_SETTING_ID,
      type: "hidden",
      defaultValue: {},
    });
    expect(readModelFiles(host(descriptor!.defaultValue))).toEqual(
      AUTOMATIC_MODEL_FILES,
    );
    expect(Object.keys(AUTOMATIC_MODEL_FILES)).toEqual(
      OFFICIAL_ASSET_MANIFEST.slots.map((spec) => spec.slot),
    );
    expect(
      Object.values(AUTOMATIC_MODEL_FILES).every(
        (choice) => choice.mode === "automatic",
      ),
    ).toBe(true);
  });

  it.each([
    ["nothing stored", undefined],
    ["null", null],
    ["a string", "custom"],
    ["a list", []],
    ["a slot that is not an object", { video_unet: OWN }],
    ["a custom slot with no file", { video_unet: { mode: "custom" } }],
    ["an empty file", { video_unet: { mode: "custom", value: "" } }],
    ["a number for a file", { video_unet: { mode: "custom", value: 3 } }],
    ["an unknown mode", { video_unet: { mode: "other", value: OWN } }],
    ["an unknown slot", { other_slot: { mode: "custom", value: OWN } }],
  ])("reads %s as all automatic", (_name, stored) => {
    expect(readModelFiles(host(stored))).toEqual(AUTOMATIC_MODEL_FILES);
  });

  it("reads all automatic when the store cannot be read", () => {
    expect(readModelFiles(undefined)).toEqual(AUTOMATIC_MODEL_FILES);
    expect(
      readModelFiles({
        getSettingValue: () => {
          throw new Error("unavailable");
        },
      }),
    ).toEqual(AUTOMATIC_MODEL_FILES);
  });

  it("keeps the exact string, and the steps of a Lightning LoRA only", () => {
    const read = readModelFiles(
      host({
        video_unet: { mode: "custom", value: OWN, steps: 4 },
        image_turbo_lora: { mode: "custom", value: OWN, steps: 4 },
      }),
    );
    expect(read.video_unet).toEqual({ mode: "custom", value: OWN });
    expect(read.image_turbo_lora).toEqual({
      mode: "custom",
      value: OWN,
      steps: 4,
    });
    expect(read.audio_vae).toEqual({ mode: "automatic" });
  });

  it.each([undefined, 0, 9, 2.5, "8"])(
    "keeps a chosen LoRA whose stored steps are %s, at eight steps",
    (steps) => {
      // The file is the user's choice and must not fall back to automatic over a damaged count.
      expect(
        readModelFiles(
          host({ image_turbo_lora: { mode: "custom", value: OWN, steps } }),
        ).image_turbo_lora,
      ).toEqual({ mode: "custom", value: OWN, steps: 8 });
    },
  );

  it("names the custom slots of one family", () => {
    const choices = withModelFileChoice(
      withModelFileChoice(AUTOMATIC_MODEL_FILES, "reference_unet", {
        mode: "custom",
        value: OWN,
      }),
      "video_vae",
      { mode: "custom", value: OWN },
    );
    expect(customSlotsFor(choices, "image_to_video")).toEqual(["video_vae"]);
    expect(customSlotsFor(choices, "reference_to_video")).toEqual([
      "reference_unet",
      "video_vae",
    ]);
    expect(customSlotsFor(AUTOMATIC_MODEL_FILES, "image_to_video")).toEqual([]);
  });
});

describe("writing a choice", () => {
  it("stores only the custom slots and removes one that returns to automatic", async () => {
    const settings = host();
    const adapter = createModelFileSettingsAdapter(settings);
    const listener = vi.fn();
    adapter.subscribe(listener);

    expect(
      await adapter.write("video_unet", { mode: "custom", value: OWN }),
    ).toBe(true);
    expect(
      await adapter.write("image_turbo_lora", {
        mode: "custom",
        value: OWN,
        steps: 8,
      }),
    ).toBe(true);
    expect(settings.values.get(H3_MODEL_FILES_SETTING_ID)).toEqual({
      video_unet: { mode: "custom", value: OWN },
      image_turbo_lora: { mode: "custom", value: OWN, steps: 8 },
    });
    expect(adapter.getSnapshot()).toMatchObject({
      status: "ready",
      pending: false,
    });
    expect(adapter.getSnapshot().choices.video_unet).toEqual({
      mode: "custom",
      value: OWN,
    });

    expect(await adapter.write("video_unet", { mode: "automatic" })).toBe(true);
    expect(settings.values.get(H3_MODEL_FILES_SETTING_ID)).toEqual({
      image_turbo_lora: { mode: "custom", value: OWN, steps: 8 },
    });
    expect(listener).toHaveBeenCalled();
  });

  it.each([
    ["video_unet", { mode: "custom", value: "" }],
    ["video_unet", { mode: "custom", value: OWN, steps: 4 }],
    ["image_turbo_lora", { mode: "custom", value: OWN }],
    ["image_turbo_lora", { mode: "custom", value: OWN, steps: 9 }],
    ["other_slot", { mode: "automatic" }],
    ["video_unet", { mode: "other" }],
  ])("rejects a malformed write to %s", async (slot, choice) => {
    const settings = host();
    const adapter = createModelFileSettingsAdapter(settings);
    expect(await adapter.write(slot as never, choice as never)).toBe(false);
    expect(settings.setSettingValueAsync).not.toHaveBeenCalled();
  });

  it("reports a write the host did not keep", async () => {
    const adapter = createModelFileSettingsAdapter({
      getSettingValue: () => ({}),
      setSettingValueAsync: async () => undefined,
    });
    expect(
      await adapter.write("video_unet", { mode: "custom", value: OWN }),
    ).toBe(false);
    expect(adapter.getSnapshot().status).toBe("write_failed");
    expect(adapter.getSnapshot().choices.video_unet).toEqual({
      mode: "automatic",
    });
  });

  it("reports a host with no setting storage", async () => {
    const adapter = createModelFileSettingsAdapter({});
    expect(adapter.getSnapshot().status).toBe("setting_storage_unavailable");
    expect(
      await adapter.write("video_unet", { mode: "custom", value: OWN }),
    ).toBe(false);
  });
});

describe("the digest of a choice", () => {
  const custom = (value: string) =>
    withModelFileChoice(AUTOMATIC_MODEL_FILES, "reference_unet", {
      mode: "custom",
      value,
    });

  it("does not exist when every slot is automatic", () => {
    expect(assetChoiceFingerprint(undefined)).toBeUndefined();
    expect(assetChoiceFingerprint(AUTOMATIC_MODEL_FILES)).toBeUndefined();
  });

  it("is equal for equal choices and differs by one character of one name", () => {
    const first = assetChoiceFingerprint(custom(OWN));
    expect(first).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(assetChoiceFingerprint(custom(OWN))).toBe(first);
    expect(assetChoiceFingerprint(custom(OWN.toLowerCase()))).not.toBe(first);
    expect(first).not.toContain("Own_Model");
  });

  it("tells which slot holds the name", () => {
    const asReference = assetChoiceFingerprint(custom(OWN));
    const asEncoder = assetChoiceFingerprint(
      withModelFileChoice(AUTOMATIC_MODEL_FILES, "text_encoder", {
        mode: "custom",
        value: OWN,
      }),
    );
    expect(asEncoder).not.toBe(asReference);
  });

  it("leaves the step count to the authorized acceleration", () => {
    const lora = (steps: number) =>
      withModelFileChoice(AUTOMATIC_MODEL_FILES, "image_turbo_lora", {
        mode: "custom",
        value: OWN,
        steps,
      });
    expect(assetChoiceFingerprint(lora(4))).toBe(
      assetChoiceFingerprint(lora(8)),
    );
  });
});
