// Which files the reference still loads: the image family's, as Settings > Models chooses them.
import { describe, expect, it } from "vitest";
import {
  AUTOMATIC_MODEL_FILES,
  withModelFileChoice,
} from "../src/host/modelFileSettings";
import { OFFICIAL_ASSET_MANIFEST } from "../src/host/officialAssetResolution";
import { selectReferenceStillAssets } from "../src/host/referenceStillAssets";

const spec = (slot: string) =>
  OFFICIAL_ASSET_MANIFEST.slots.find((entry) => entry.slot === slot)!;
const official = (slot: string) => spec(slot).templateDefault;
const STILL_SLOTS = [
  "video_unet",
  "text_encoder",
  "video_vae",
  "image_turbo_lora",
] as const;

// The host's loaded node classes, each listing the files its loader can open.
function host(lists: Partial<Record<string, readonly string[]>> = {}) {
  const byLoader = new Map<string, { widget: string; files: string[] }>();
  for (const entry of OFFICIAL_ASSET_MANIFEST.slots) {
    const known = byLoader.get(entry.loaderType) ?? {
      widget: entry.widgetName,
      files: [],
    };
    known.files.push(...(lists[entry.slot] ?? [entry.templateDefault]));
    byLoader.set(entry.loaderType, known);
  }
  return Object.fromEntries(
    [...byLoader].map(([name, { widget, files }]) => [
      name,
      { nodeData: { name, input: { required: { [widget]: [files] } } } },
    ]),
  );
}

function selected(...args: Parameters<typeof selectReferenceStillAssets>) {
  const result = selectReferenceStillAssets(...args);
  if (!("assets" in result)) throw new Error(`missing ${result.missing}`);
  return result;
}

describe("the reference still's files", () => {
  it("takes the official image-family files when every choice is automatic", () => {
    const result = selected(host(), AUTOMATIC_MODEL_FILES, true);
    expect(result.assets).toEqual({
      unet: official("video_unet"),
      textEncoder: official("text_encoder"),
      videoVae: official("video_vae"),
      lora: official("image_turbo_lora"),
    });
    expect(result.bindingFingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("gives the same fingerprint for the same files and another for another file", () => {
    const chosen = withModelFileChoice(AUTOMATIC_MODEL_FILES, "video_unet", {
      mode: "custom",
      value: "mine\\unet.safetensors",
    });
    const lists = host({
      video_unet: [official("video_unet"), "mine\\unet.safetensors"],
    });
    const automatic = selected(lists, AUTOMATIC_MODEL_FILES, true);
    const custom = selected(lists, chosen, true);
    expect(custom.assets.unet).toBe("mine\\unet.safetensors");
    expect(custom.bindingFingerprint).not.toBe(automatic.bindingFingerprint);
    expect(selected(lists, chosen, true).bindingFingerprint).toBe(
      custom.bindingFingerprint,
    );
  });

  it("loads no LoRA with fast generation off, and needs none", () => {
    const without = host({ image_turbo_lora: [] });
    const result = selected(without, AUTOMATIC_MODEL_FILES, false);
    expect(result.assets.lora).toBeNull();
    expect(result.bindingFingerprint).not.toBe(
      selected(host(), AUTOMATIC_MODEL_FILES, true).bindingFingerprint,
    );
  });

  it("ignores what the reference family and the audio VAE are set to", () => {
    const chosen = withModelFileChoice(
      withModelFileChoice(AUTOMATIC_MODEL_FILES, "reference_unet", {
        mode: "custom",
        value: "absent.safetensors",
      }),
      "audio_vae",
      { mode: "custom", value: "absent.safetensors" },
    );
    expect(selected(host(), chosen, true)).toEqual(
      selected(host(), AUTOMATIC_MODEL_FILES, true),
    );
  });

  it.each(STILL_SLOTS)("names %s when the host does not list it", (slot) => {
    expect(
      selectReferenceStillAssets(
        host({ [slot]: ["something_else.safetensors"] }),
        AUTOMATIC_MODEL_FILES,
        true,
      ),
    ).toEqual({ missing: [slot] });
  });

  it("never replaces a chosen file the host does not have", () => {
    const chosen = withModelFileChoice(AUTOMATIC_MODEL_FILES, "video_vae", {
      mode: "custom",
      value: "gone.safetensors",
    });
    expect(selectReferenceStillAssets(host(), chosen, true)).toEqual({
      missing: ["video_vae"],
    });
  });

  it("reports every file when the host's lists cannot be read", () => {
    expect(
      selectReferenceStillAssets(undefined, AUTOMATIC_MODEL_FILES, true),
    ).toEqual({ missing: [...STILL_SLOTS] });
  });
});
