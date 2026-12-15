// What the user's chosen model files change about what the sidebar says before a run.
//
// The backend's generation profile knows only the official names: it takes no input and never learns
// a choice. So the choice is laid over it here, when it is read. Do not store the result in the
// admission cache: that cache is keyed by task mode and would outlive a changed setting.
//
// A host list that cannot be read is no verdict. The run itself reads the list again and refuses.

import type {
  GenerationAssetSlot,
  GenerationTurboLoraStatus,
} from "../contracts/generationProfileCodec";
import { ADMITTED } from "./appModeAdmission";
import type { AppModeAdmission } from "./appModeContract";
import { readHostAssetChoices } from "./customAssetResolution";
import {
  customSlotsFor,
  isLightningLoraSlot,
  type ModelFileChoices,
} from "./modelFileSettings";
import type { MaterializationAssetRole } from "./officialAssetResolution";
import { TASK_MODE_FAMILY } from "./templateMaterialization";

export type ModelFileReadiness = Readonly<{
  /** The profile's verdict, without the slots the user chose a file for. */
  admission: AppModeAdmission | undefined;
  /** Chosen models, encoder or VAEs the host no longer lists; a run with one is refused. */
  unlisted: readonly MaterializationAssetRole[];
}>;

/** `undefined` when the slot is automatic or the host list cannot be read. */
function chosenFileListed(
  choices: ModelFileChoices,
  slot: MaterializationAssetRole,
  nodeDefinitions: unknown,
): boolean | undefined {
  const choice = choices[slot];
  if (choice.mode !== "custom") return undefined;
  return readHostAssetChoices(nodeDefinitions, slot)?.includes(choice.value);
}

function slotsFor(
  choices: ModelFileChoices | undefined,
  taskMode: string,
): readonly MaterializationAssetRole[] {
  const family = TASK_MODE_FAMILY[taskMode];
  return choices === undefined || family === undefined
    ? []
    : customSlotsFor(choices, family);
}

export function modelFileReadiness(
  admission: AppModeAdmission | undefined,
  choices: ModelFileChoices | undefined,
  taskMode: string,
  nodeDefinitions: () => unknown,
): ModelFileReadiness {
  const slots = slotsFor(choices, taskMode).filter(
    (slot) => !isLightningLoraSlot(slot),
  );
  if (choices === undefined || slots.length === 0)
    return { admission, unlisted: [] };
  const definitions = nodeDefinitions();
  const decided = new Set<MaterializationAssetRole>();
  const unlisted: MaterializationAssetRole[] = [];
  for (const slot of slots) {
    const listed = chosenFileListed(choices, slot, definitions);
    if (listed === undefined) continue;
    decided.add(slot);
    if (!listed) unlisted.push(slot);
  }
  if (
    admission?.status !== "refused" ||
    (admission.reason !== "missing_asset" &&
      admission.reason !== "asset_relocated")
  )
    return { admission, unlisted };
  const remaining: readonly GenerationAssetSlot[] =
    admission.unsatisfiedSlots.filter((slot) => !decided.has(slot));
  if (remaining.length === admission.unsatisfiedSlots.length)
    return { admission, unlisted };
  return {
    admission:
      remaining.length === 0
        ? ADMITTED
        : Object.freeze({
            ...admission,
            unsatisfiedSlots: Object.freeze(remaining),
          }),
    unlisted,
  };
}

function loraChoice(
  choices: ModelFileChoices | undefined,
  taskMode: string,
): MaterializationAssetRole | undefined {
  return slotsFor(choices, taskMode).find(isLightningLoraSlot);
}

/** The Lightning LoRA status of a mode: the chosen file's where one is chosen, else the profile's. */
export function modelFileTurboStatus(
  profileStatus: GenerationTurboLoraStatus | undefined,
  choices: ModelFileChoices | undefined,
  taskMode: string,
  nodeDefinitions: () => unknown,
): GenerationTurboLoraStatus | undefined {
  const slot = loraChoice(choices, taskMode);
  if (choices === undefined || slot === undefined) return profileStatus;
  const listed = chosenFileListed(choices, slot, nodeDefinitions());
  if (listed === undefined) return undefined;
  return listed ? "present" : "absent";
}

/** The step count of the LoRA chosen for a mode, or `undefined` when the global steps apply. */
export function chosenLoraSteps(
  choices: ModelFileChoices | undefined,
  taskMode: string,
): number | undefined {
  const slot = loraChoice(choices, taskMode);
  const choice = slot === undefined ? undefined : choices?.[slot];
  return choice?.mode === "custom" ? choice.steps : undefined;
}
