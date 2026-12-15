// What the browser can say about the reference route before it asks for it. The model files, the
// templates and the node registry are the browser's to read, so the facts of the route are
// observed here and the backend is only told the result: the still's files and its step count.
//
// This is a question about the host, so it never throws: what cannot be read is a fact that is
// not met, and the route is then not requested, which leaves the plan as it ran before.
import type { ReferenceRouteRequest } from "../contracts/productionPlanningCodec";
import { record } from "./appModeContract";
import type { AppModeTemplateLoader } from "./appModeTemplateSources";
import {
  classifyHostMappingReadiness,
  HOST_NODE_DEFINITION_CEILING,
} from "./hostSeamContract";
import type { GenerationStepSettings } from "./generationSteps";
import {
  isLightningLoraSlot,
  type ModelFileChoices,
} from "./modelFileSettings";
import {
  OFFICIAL_ASSET_MANIFEST,
  registeredNodeData,
} from "./officialAssetResolution";
import {
  referenceRouteReason,
  type ReferenceRouteReason,
} from "./referenceRouteReason";
import {
  resolveAssetFiles,
  selectReferenceStillAssets,
} from "./referenceStillAssets";
import type { ReferenceStillAssets } from "./referenceStillGraph";
import { MODE_TEMPLATE } from "./templateGraphTopology";

export const REFERENCE_STILL_NODE_TYPE = "PH3ImageConditioning";
const STILL_NODE_INPUTS = ["clip", "prompt", "width", "height"] as const;
const IMAGE_SLOTS = [
  "video_unet",
  "text_encoder",
  "video_vae",
  "image_turbo_lora",
] as const;

export type ReferenceRouteProbeInput = Readonly<{
  modelFiles: ModelFileChoices;
  setting: GenerationStepSettings;
  continuationAvailable: boolean;
}>;

export type ReferenceRouteAnswer =
  | Readonly<{
      route: "reference";
      request: Extract<ReferenceRouteRequest, { origin: "text_only" }>;
      assets: ReferenceStillAssets;
    }>
  | Readonly<{ route: "other"; reason: ReferenceRouteReason }>;

/** The still's node, present once and with the sockets the still's graph wires. */
function stillNodePresent(definitions: unknown, ready: boolean): boolean {
  if (classifyHostMappingReadiness(definitions, ready) !== "ready")
    return false;
  const entries = Object.values(record(definitions)!);
  if (entries.length > HOST_NODE_DEFINITION_CEILING) return false;
  const matches = entries.flatMap((entry) => {
    const data = registeredNodeData(entry);
    return data?.name === REFERENCE_STILL_NODE_TYPE ? [data] : [];
  });
  if (matches.length !== 1) return false;
  const required = record(record(matches[0]!.input)?.required);
  return (
    required !== undefined &&
    STILL_NODE_INPUTS.every((name) => Object.hasOwn(required, name))
  );
}

export function createReferenceRouteProbe(deps: {
  loadTemplate: AppModeTemplateLoader;
  readNodeDefinitions: () => unknown;
  nodeDefinitionReadinessReached: () => boolean;
}): (input: ReferenceRouteProbeInput) => Promise<ReferenceRouteAnswer> {
  const template = async (mode: string): Promise<unknown> => {
    try {
      const name = MODE_TEMPLATE[mode];
      return name === undefined
        ? undefined
        : record(await deps.loadTemplate(name));
    } catch {
      return undefined;
    }
  };
  return async ({ modelFiles, setting, continuationAvailable }) => {
    const ready = deps.nodeDefinitionReadinessReached();
    const definitions = ready ? deps.readNodeDefinitions() : undefined;
    const fast = setting.fastGeneration;
    const [unet, encoder, vae, lora] = resolveAssetFiles(
      definitions,
      modelFiles,
      IMAGE_SLOTS,
    );
    const referenceSlots =
      OFFICIAL_ASSET_MANIFEST.materializationFamilies.reference_to_video;
    const referenceFiles = resolveAssetFiles(
      definitions,
      modelFiles,
      referenceSlots,
    );
    const referenceResolved = (lightning: boolean) =>
      referenceSlots.every(
        (slot, index) =>
          isLightningLoraSlot(slot) !== lightning ||
          referenceFiles[index] !== undefined,
      );
    const reason = referenceRouteReason({
      continuationAvailable,
      stillNodePresent: stillNodePresent(definitions, ready),
      stillModelResolved:
        unet !== undefined && encoder !== undefined && vae !== undefined,
      stillLoraResolved: lora !== undefined,
      r2vTemplatePresent: (await template("ref2va")) !== undefined,
      ref2vaModelResolved: referenceResolved(false),
      ref2vaLoraResolved: referenceResolved(true),
      // The backend measures the prompts at the proposal and holds the route there.
      referencePromptsFit: true,
      fastGeneration: fast,
    });
    if (reason !== null) return Object.freeze({ route: "other", reason });
    const selected = selectReferenceStillAssets(definitions, modelFiles, fast);
    if (!("assets" in selected))
      return Object.freeze({ route: "other", reason: "still_assets_missing" });
    return Object.freeze({
      route: "reference",
      request: Object.freeze({
        origin: "text_only",
        asset_binding_fingerprint: selected.bindingFingerprint,
        // The still runs on the text-and-frame model, so it takes that group's count.
        steps: fast
          ? setting.lightningSteps.image_to_video
          : setting.normalSteps,
        fast_generation: fast,
      }),
      assets: selected.assets,
    });
  };
}
