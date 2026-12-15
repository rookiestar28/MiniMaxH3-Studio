// The files the reference still loads. It is an image-family generation, so it follows what
// Settings > Models chooses for that family; Automatic resolves the official files. A chosen file
// the host does not list is reported, never replaced by another one.
import { sha256Text } from "../contracts/canonicalFingerprint";
import { readHostAssetChoices } from "./customAssetResolution";
import type { ModelFileChoices } from "./modelFileSettings";
import {
  OFFICIAL_ASSET_MANIFEST,
  selectOfficialAsset,
  type MaterializationAssetRole,
} from "./officialAssetResolution";
import type { ReferenceStillAssets } from "./referenceStillGraph";

export type ReferenceStillAssetSelection =
  | Readonly<{
      assets: ReferenceStillAssets;
      // Part of the still's recipe: other files make another picture.
      bindingFingerprint: string;
    }>
  | Readonly<{ missing: readonly MaterializationAssetRole[] }>;

/**
 * The file each slot would load: a chosen file the host lists, or for Automatic the official one.
 * `undefined` where there is none, and never another file in its place.
 */
export function resolveAssetFiles(
  nodeDefinitions: unknown,
  modelFiles: ModelFileChoices,
  slots: readonly MaterializationAssetRole[],
): readonly (string | undefined)[] {
  return slots.map((slot) => {
    const listed = readHostAssetChoices(nodeDefinitions, slot);
    if (listed === undefined) return undefined;
    const choice = modelFiles[slot];
    if (choice.mode === "custom")
      return listed.includes(choice.value) ? choice.value : undefined;
    const spec = OFFICIAL_ASSET_MANIFEST.slots.find(
      (entry) => entry.slot === slot,
    )!;
    return selectOfficialAsset(spec, listed)?.value;
  });
}

export function selectReferenceStillAssets(
  nodeDefinitions: unknown,
  modelFiles: ModelFileChoices,
  fastGeneration: boolean,
): ReferenceStillAssetSelection {
  const slots: readonly MaterializationAssetRole[] = [
    "video_unet",
    "text_encoder",
    "video_vae",
    ...(fastGeneration ? (["image_turbo_lora"] as const) : []),
  ];
  const files = resolveAssetFiles(nodeDefinitions, modelFiles, slots);
  const missing = slots.filter((_slot, index) => files[index] === undefined);
  if (missing.length > 0)
    return Object.freeze({ missing: Object.freeze(missing) });
  const [unet, textEncoder, videoVae, lora = null] = files as string[];
  const assets = Object.freeze({
    unet: unet!,
    textEncoder: textEncoder!,
    videoVae: videoVae!,
    lora,
  });
  return Object.freeze({
    assets,
    bindingFingerprint: sha256Text(
      JSON.stringify(slots.map((slot, index) => [slot, files[index]])),
    ),
  });
}
