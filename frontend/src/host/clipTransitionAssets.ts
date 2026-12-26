// The files a transition loads: what Settings > Models chooses for the image-to-video family;
// Automatic resolves the official files. A chosen file the host does not list is reported, never
// replaced by another one.
import { sha256Text } from "../contracts/canonicalFingerprint";
import type { ClipTransitionAssets } from "./clipTransitionGraph";
import type { ModelFileChoices } from "./modelFileSettings";
import type { MaterializationAssetRole } from "./officialAssetResolution";
import { resolveAssetFiles } from "./referenceStillAssets";

export type ClipTransitionAssetSelection =
  | Readonly<{
      assets: ClipTransitionAssets;
      // Compared right before queueing: other files are another generation.
      bindingFingerprint: string;
    }>
  | Readonly<{ missing: readonly MaterializationAssetRole[] }>;

export function selectClipTransitionAssets(
  nodeDefinitions: unknown,
  modelFiles: ModelFileChoices,
  fastGeneration: boolean,
): ClipTransitionAssetSelection {
  const slots: readonly MaterializationAssetRole[] = [
    "video_unet",
    "text_encoder",
    "video_vae",
    "audio_vae",
    ...(fastGeneration ? (["image_turbo_lora"] as const) : []),
  ];
  const files = resolveAssetFiles(nodeDefinitions, modelFiles, slots);
  const missing = slots.filter((_slot, index) => files[index] === undefined);
  if (missing.length > 0)
    return Object.freeze({ missing: Object.freeze(missing) });
  const [unet, textEncoder, videoVae, audioVae, lora = null] =
    files as string[];
  const assets = Object.freeze({
    unet: unet!,
    textEncoder: textEncoder!,
    videoVae: videoVae!,
    audioVae: audioVae!,
    lora,
  });
  return Object.freeze({
    assets,
    bindingFingerprint: sha256Text(
      JSON.stringify(slots.map((slot, index) => [slot, files[index]])),
    ),
  });
}
