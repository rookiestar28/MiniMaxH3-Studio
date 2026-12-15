// Write the files the user chose into the template, on top of the official asset resolution.
//
// CRITICAL: the official resolution is advisory and its caller swallows its errors, because an
// unrecognized name is still valid for ComfyUI. A file the user chose is the opposite: running
// anything else in its place produces a result the user did not ask for. Keep this step outside that
// catch, and let it refuse by throwing before the canvas is written. The one exception is the
// Lightning LoRA: a run without it is still the requested video at full steps, so a missing one is
// reported as an unresolved slot and the fast generation resolver decides (fall back, or refuse a
// child that was authorized with it).

import type { GenerationModeFamily } from "../contracts/generationProfileCodec";
import { HOST_NODE_DEFINITION_CEILING } from "./hostSeamContract";
import {
  customSlotsFor,
  isLightningLoraSlot,
  type ModelFileChoices,
} from "./modelFileSettings";
import {
  isSafeAssetEntry,
  OFFICIAL_ASSET_MANIFEST,
  OFFICIAL_ASSET_POLICY_ID,
  registeredNodeData,
  type MaterializationAssetRole,
  type OfficialAssetResolution,
  type OfficialAssetSpec,
} from "./officialAssetResolution";
import {
  feeds,
  lightningLoraSeat,
  scopesOf,
  widgetTargetFor,
  type Scope,
} from "./templateAcceleration";
import { isRecord, type Json } from "./templateGraphTopology";
import { writeWidgetValue } from "./widgetValueWrite";

const MAX_LIST_ENTRIES = 50_000;

/** Both VAE slots load through the same node class; only what the loader feeds tells them apart. */
const VAE_CONSUMER: Partial<Record<MaterializationAssetRole, string>> = {
  video_vae: "VAEDecode",
  audio_vae: "VAEDecodeAudio",
};

export type CustomAssetRefusal =
  | "custom_asset_list_unreadable"
  | "custom_asset_loader_unlocated"
  | "custom_asset_not_listed";

/** The App Mode refusal a `CustomAssetError` becomes. */
export type CustomAssetRefusedReason = Readonly<{
  kind: "custom_asset_refused";
  cause: CustomAssetRefusal;
  slot: MaterializationAssetRole;
}>;

/** Names the slot and never the file. */
export class CustomAssetError extends Error {
  readonly code: CustomAssetRefusal;
  readonly slot: MaterializationAssetRole;

  constructor(code: CustomAssetRefusal, slot: MaterializationAssetRole) {
    super("the chosen model file cannot be used");
    this.name = "CustomAssetError";
    this.code = code;
    this.slot = slot;
  }
}

function specFor(slot: MaterializationAssetRole): OfficialAssetSpec {
  return OFFICIAL_ASSET_MANIFEST.slots.find((spec) => spec.slot === slot)!;
}

/**
 * The host's own list for one slot, as the exact strings it would queue, or `undefined` when the
 * list cannot be read. An unsafe entry is left out; it does not make the rest unreadable.
 */
export function readHostAssetChoices(
  nodeDefinitions: unknown,
  slot: MaterializationAssetRole,
): readonly string[] | undefined {
  if (!isRecord(nodeDefinitions)) return undefined;
  const entries = Object.values(nodeDefinitions);
  if (entries.length > HOST_NODE_DEFINITION_CEILING) return undefined;
  const spec = specFor(slot);
  const matches = entries
    .map(registeredNodeData)
    .filter((nodeData) => nodeData?.name === spec.loaderType);
  if (matches.length !== 1) return undefined;
  const input = matches[0]!.input;
  const required = isRecord(input) ? input.required : undefined;
  const combo = isRecord(required) ? required[spec.widgetName] : undefined;
  const values: unknown = Array.isArray(combo) ? combo[0] : undefined;
  if (!Array.isArray(values) || values.length > MAX_LIST_ENTRIES)
    return undefined;
  return Object.freeze(values.filter(isSafeAssetEntry));
}

/** The host's list for each slot; a slot without one could not be read. */
export type ModelFileLists = Readonly<
  Partial<Record<MaterializationAssetRole, readonly string[]>>
>;

export function readHostAssetLists(nodeDefinitions: unknown): ModelFileLists {
  return Object.freeze(
    Object.fromEntries(
      OFFICIAL_ASSET_MANIFEST.slots.flatMap(({ slot }) => {
        const list = readHostAssetChoices(nodeDefinitions, slot);
        return list === undefined ? [] : [[slot, list]];
      }),
    ),
  );
}

type Candidate = Readonly<{ scope: Scope; node: Json }>;

/** Every node that could be this slot's loader, by node type and wiring and never by file name. */
function loaderCandidates(
  scopes: readonly Scope[],
  slot: MaterializationAssetRole,
): Candidate[] {
  const { loaderType } = specFor(slot);
  const consumer = VAE_CONSUMER[slot];
  return scopes.flatMap((scope) =>
    scope.nodes
      .filter(
        (node) =>
          node.type === loaderType &&
          (consumer === undefined ||
            feeds(
              scope,
              node,
              (target, name) => target.type === consumer && name === "vae",
            )),
      )
      .map((node) => ({ scope, node })),
  );
}

/** A muted (2) or bypassed (4) node does not run. */
const runs = (node: Json): boolean => node.mode !== 2 && node.mode !== 4;

type CustomChoice = Extract<
  ModelFileChoices[MaterializationAssetRole],
  { mode: "custom" }
>;

/**
 * CRITICAL: on a user's canvas the Lightning loader is the one the graph's own switch selects,
 * never "the only LoraLoaderModelOnly": that would overwrite a style LoRA the user wired. With the
 * switch off the file does not run, so one that cannot be used stops nothing; with it on, running
 * anyway would load a LoRA the user did not choose.
 */
function writeCanvasLora(
  workflow: Json,
  slot: MaterializationAssetRole,
  choice: CustomChoice,
  nodeDefinitions: unknown,
): void {
  const seat = lightningLoraSeat(workflow);
  if (seat === undefined || !runs(seat.loraNode)) return;
  const refuseIfItWouldRun = (code: CustomAssetRefusal) => {
    if (seat.switchOn) throw new CustomAssetError(code, slot);
  };
  const listed = readHostAssetChoices(nodeDefinitions, slot);
  if (listed === undefined)
    return refuseIfItWouldRun("custom_asset_list_unreadable");
  if (!listed.includes(choice.value))
    return refuseIfItWouldRun("custom_asset_not_listed");
  const file = widgetTargetFor(
    seat.scope,
    seat.topLevelNodes,
    seat.loraNode,
    specFor(slot).widgetName,
  );
  if (file === undefined || (seat.switchOn && seat.steps === undefined))
    return refuseIfItWouldRun("custom_asset_loader_unlocated");
  writeWidgetValue(file.node, file.index, file.key, choice.value);
  // IMPORTANT: `choice.steps` here is the group's accelerated count, resolved where a run reads
  // the choices (`modelFilesForRuns`), not the value stored with the LoRA. Do not pass this
  // function stored choices: it would write an older count into the user's canvas.
  if (seat.switchOn && seat.steps !== undefined && choice.steps !== undefined)
    writeWidgetValue(
      seat.steps.node,
      seat.steps.index,
      seat.steps.key,
      choice.steps,
    );
}

export type CanvasAssetRequest = Readonly<{
  /** The user's own graph, as the route is about to write it. */
  workflow: unknown;
  family: GenerationModeFamily;
  choices: ModelFileChoices;
  nodeDefinitions: unknown;
}>;

/**
 * Apply every chosen file of the family to a user's canvas graph, on a clone. Automatic slots are
 * the user's: nothing else is written, and with nothing chosen the graph itself comes back.
 */
export function applyCustomAssetsToCanvas(
  request: CanvasAssetRequest,
): unknown {
  const chosen = customSlotsFor(request.choices, request.family);
  if (chosen.length === 0) return request.workflow;
  const workflow = structuredClone(request.workflow) as Json;
  const scopes = scopesOf(workflow);
  for (const slot of chosen) {
    const choice = request.choices[slot];
    if (choice.mode !== "custom") continue;
    if (isLightningLoraSlot(slot)) {
      writeCanvasLora(workflow, slot, choice, request.nodeDefinitions);
      continue;
    }
    const listed = readHostAssetChoices(request.nodeDefinitions, slot);
    if (listed === undefined)
      throw new CustomAssetError("custom_asset_list_unreadable", slot);
    if (!listed.includes(choice.value))
      throw new CustomAssetError("custom_asset_not_listed", slot);
    writeIntoOnlyLoader(
      scopes[0]!.nodes,
      loaderCandidates(scopes, slot).filter(({ node }) => runs(node)),
      slot,
      choice.value,
    );
  }
  return workflow;
}

/** Write the file into the one loader found, and answer what its widget held before. */
function writeIntoOnlyLoader(
  topLevelNodes: readonly Json[],
  candidates: readonly Candidate[],
  slot: MaterializationAssetRole,
  value: string,
): unknown {
  const [only] = candidates;
  const target =
    candidates.length === 1 && only !== undefined
      ? widgetTargetFor(
          only.scope,
          topLevelNodes,
          only.node,
          specFor(slot).widgetName,
        )
      : undefined;
  if (target === undefined)
    throw new CustomAssetError("custom_asset_loader_unlocated", slot);
  const before = (target.node.widgets_values as unknown[])[target.index];
  writeWidgetValue(target.node, target.index, target.key, value);
  return before;
}

export type CustomAssetRequest = Readonly<{
  /** The template after the official resolution, or as loaded when that resolution gave nothing. */
  template: Json;
  family: GenerationModeFamily;
  choices: ModelFileChoices;
  /** The host's node registry, as the official resolution reads it. */
  nodeDefinitions: unknown;
  advisory: OfficialAssetResolution | undefined;
}>;

/**
 * Apply every chosen file of the family on a clone. With nothing chosen the result carries the
 * template and the official resolution as they were.
 */
export function applyCustomAssets(
  request: CustomAssetRequest,
): OfficialAssetResolution {
  const { family, choices, advisory } = request;
  const required = OFFICIAL_ASSET_MANIFEST.materializationFamilies[family];
  const chosen = customSlotsFor(choices, family);
  const workflow = structuredClone(request.template) as Json;
  const scopes = scopesOf(workflow);
  const topLevelNodes = scopes[0]!.nodes;
  const others = (slot: MaterializationAssetRole) => !chosen.includes(slot);
  // Without an official resolution no other slot has been shown to resolve.
  const unresolved = (advisory?.unresolvedSlots ?? required).filter(others);
  const changed = (advisory?.changedSlots ?? []).filter(others);
  const selections = (advisory?.selections ?? []).filter((row) =>
    others(row.slot),
  );
  const bindings = (advisory?.bindings ?? []).filter((row) => others(row.slot));

  for (const slot of chosen) {
    const choice = choices[slot];
    if (choice.mode !== "custom") continue;
    const lora = isLightningLoraSlot(slot);
    const listed = readHostAssetChoices(request.nodeDefinitions, slot);
    if (listed === undefined)
      throw new CustomAssetError("custom_asset_list_unreadable", slot);
    const candidates = loaderCandidates(scopes, slot);
    // A template with no LoRA loader has no fast path, whatever file was chosen.
    if (lora && (candidates.length === 0 || !listed.includes(choice.value))) {
      unresolved.push(slot);
      continue;
    }
    if (!listed.includes(choice.value))
      throw new CustomAssetError("custom_asset_not_listed", slot);
    const before = writeIntoOnlyLoader(
      topLevelNodes,
      candidates,
      slot,
      choice.value,
    );
    if (before !== choice.value) changed.push(slot);
    selections.push(Object.freeze({ slot, reason: "user_custom" as const }));
    bindings.push(
      Object.freeze({
        slot,
        loaderType: specFor(slot).loaderType,
        widgetName: specFor(slot).widgetName,
        value: choice.value,
      }),
    );
  }

  return Object.freeze({
    workflow,
    policyId: OFFICIAL_ASSET_POLICY_ID,
    changedSlots: Object.freeze(changed),
    unresolvedSlots: Object.freeze(unresolved),
    selections: Object.freeze(selections),
    bindings: Object.freeze(bindings),
  });
}
