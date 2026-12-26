/**
 * Reads the model patches a user added to the canvas, for a longer video.
 *
 * A longer video rebuilds every segment from the served template, so a node the user added to the
 * generation path would be lost unless it is carried. This reader carries a closed allowlist (a second
 * LoRA loader, a sigma shift) in canvas order, and refuses the video, naming the node class, for any
 * other node it cannot use. It never changes the canvas and never refuses a canvas that has no added
 * node: such a canvas reads exactly as before.
 */
import { slotOf, readSlot, resolve, type Place } from "./canvasParameters";
import {
  classifyClosure,
  closureOf,
  nodesTheReaderUnderstands,
  PATCH_TYPES,
  type Closure,
} from "./canvasClosure";
import {
  encodeModelPatches,
  isCarriablePatchName,
  LORA_STRENGTH_BOUNDS,
  MAX_MODEL_PATCHES,
  SIGMA_SHIFT_BOUNDS,
  type ModelPatch,
} from "./canvasModelPatchesWire";
import { lightningLoraSeat } from "./templateAcceleration";
import type { Json, ModeFamily } from "./templateGraphTopology";

export type ModelPatchRefusal =
  | "canvas_node_unsupported"
  | "canvas_model_patches_too_many"
  | "canvas_model_patch_file_unavailable";

export type ModelPatchReading =
  | Readonly<{
      status: "ready";
      /** Empty when the canvas holds no added node. */
      patches: readonly ModelPatch[];
      schedulerPatches: number;
    }>
  | Readonly<{
      status: "refused";
      failure: ModelPatchRefusal;
      /** A node class the message names; never anything the user typed. */
      failureNode: string | null;
    }>;

const NONE: ModelPatchReading = Object.freeze({
  status: "ready",
  patches: Object.freeze([]),
  schedulerPatches: 0,
});

const refused = (
  failure: ModelPatchRefusal,
  failureNode: string | null,
): ModelPatchReading =>
  Object.freeze({ status: "refused", failure, failureNode });

const isConsumer = (node: Json): boolean => {
  const type = String(node.type);
  return /Guider$/.test(type) || type === "BasicScheduler";
};
const isGuider = (node: Json): boolean => /Guider$/.test(String(node.type));

/** Every node that feeds `starts`' model through MODEL edges. */
function upstreamOf(closure: Closure, starts: readonly Json[]): Set<Json> {
  const found = new Set<Json>();
  const stack = [...starts];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const edge of closure.edges)
      if (
        edge.to === current &&
        edge.outType === "MODEL" &&
        !found.has(edge.from)
      ) {
        found.add(edge.from);
        stack.push(edge.from);
      }
  }
  return found;
}

/**
 * How `node` reaches a consumer of the model: the inputs of a switch it enters, and whether it
 * reaches a guider or a scheduler without crossing a switch.
 */
function reach(
  closure: Closure,
  node: Json,
): Readonly<{ switchInputs: ReadonlySet<string>; direct: boolean }> {
  const switchInputs = new Set<string>();
  let direct = false;
  const seen = new Set<Json>();
  const stack = [node];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const edge of closure.edges) {
      if (edge.from !== current || edge.outType !== "MODEL") continue;
      if (String(edge.to.type) === "ComfySwitchNode")
        switchInputs.add(edge.input);
      else if (isConsumer(edge.to)) direct = true;
      else if (!seen.has(edge.to)) {
        seen.add(edge.to);
        stack.push(edge.to);
      }
    }
  }
  return { switchInputs, direct };
}

/** The longest model path from `node` to a consumer, so the farthest patch is the most upstream. */
function distance(
  closure: Closure,
  node: Json,
  seen = new Set<Json>(),
): number {
  if (seen.has(node)) return 0;
  seen.add(node);
  let longest = 0;
  for (const edge of closure.edges) {
    if (edge.from !== node || edge.outType !== "MODEL") continue;
    longest = Math.max(
      longest,
      1 + (isConsumer(edge.to) ? 0 : distance(closure, edge.to, seen)),
    );
  }
  seen.delete(node);
  return longest;
}

/** The value of one patch widget, the user's own or the one promoted onto a subgraph instance. */
function widgetValue(closure: Closure, place: Place, name: string): unknown {
  const slot = slotOf(closure.graph, place, name);
  return "slot" in slot ? readSlot(slot.slot) : undefined;
}

const within = (value: unknown, [low, high]: readonly [number, number]) =>
  typeof value === "number" &&
  Number.isFinite(value) &&
  value >= low &&
  value <= high;

function patchOf(closure: Closure, place: Place): ModelPatch | undefined {
  if (place.node.type === "LoraLoaderModelOnly") {
    const name = widgetValue(closure, place, "lora_name");
    const strength = widgetValue(closure, place, "strength_model");
    return typeof name === "string" && within(strength, LORA_STRENGTH_BOUNDS)
      ? {
          kind: "lora",
          lora_name: name,
          strength_model: strength as number,
        }
      : undefined;
  }
  const video = widgetValue(closure, place, "shift_video");
  const audio = widgetValue(closure, place, "shift_audio");
  return within(video, SIGMA_SHIFT_BOUNDS) && within(audio, SIGMA_SHIFT_BOUNDS)
    ? {
        kind: "sigma_shift",
        shift_video: video as number,
        shift_audio: audio as number,
      }
    : undefined;
}

/**
 * The model patches of `canvas`, in canvas order (upstream to downstream), and how many leading
 * ones the canvas's scheduler also passes through.
 *
 * `template` is the served template of the canvas's own family: the nodes it holds are the skeleton,
 * and only an extra node is classified here. `hostLoras` is the host's LoRA list at Generate, or
 * `undefined` when it cannot be read; each segment's materialization checks the file again.
 */
export function readCanvasModelPatches(
  canvas: Json,
  template: Json,
  target: ModeFamily,
  hostLoras?: readonly string[],
  frameChild = false,
): ModelPatchReading {
  const canvasClosure = closureOf(canvas, target);
  const templateClosure = closureOf(template, target);
  // No anchor: the canvas reader has already given its own answer for this canvas.
  if (canvasClosure === null || templateClosure === null) return NONE;
  const recognized = nodesTheReaderUnderstands(canvas, target);
  // A primitive that drives a patch widget is a value holder of the reader, not an unknown node.
  for (const [node, place] of canvasClosure.members) {
    if (!PATCH_TYPES.has(String(node.type))) continue;
    for (const name of [
      "lora_name",
      "strength_model",
      "shift_video",
      "shift_audio",
    ]) {
      const source = resolve(canvasClosure.graph, place, name);
      if (
        source.kind === "source" &&
        String(source.place.node.type).startsWith("Primitive")
      )
        recognized.add(source.place.node);
    }
  }
  const classes = classifyClosure(
    canvasClosure,
    templateClosure,
    recognized,
    lightningLoraSeat(canvas)?.loraNode,
    frameChild,
  );
  for (const [node, kind] of classes)
    if (kind === "unsupported" || kind === "muted")
      return refused("canvas_node_unsupported", String(node.type));

  const patchNodes = [...classes]
    .filter(([, kind]) => kind === "patch")
    .map(([node]) => node);
  if (patchNodes.length === 0) return NONE;

  const consumers = [...canvasClosure.members.keys()].filter(isConsumer);
  const onGuiderPath = upstreamOf(canvasClosure, consumers.filter(isGuider));
  for (const node of patchNodes) {
    const { switchInputs, direct } = reach(canvasClosure, node);
    // CRITICAL: a patch is carried at one place only, after the template's own model path, so it must
    // act on the canvas in both modes: upstream of the switch's fork (it enters both inputs) or after
    // the switch. A patch on one branch of the switch acts only when that branch is selected, and
    // moving it after the switch would apply it in the other mode too, so that canvas is refused.
    const bothBranches = switchInputs.size === 2 && !direct;
    const afterSwitch = switchInputs.size === 0 && direct;
    if (!onGuiderPath.has(node) || !(bothBranches || afterSwitch))
      return refused("canvas_node_unsupported", String(node.type));
  }
  const ordered = [...patchNodes].sort(
    (left, right) =>
      distance(canvasClosure, right) - distance(canvasClosure, left),
  );

  // The scheduler passes through a leading run of the chain; any other set cannot be reproduced.
  const schedulers = consumers.filter((node) => !isGuider(node));
  const through = schedulers.map(
    (scheduler) =>
      new Set(
        [...upstreamOf(canvasClosure, [scheduler])].filter((node) =>
          patchNodes.includes(node),
        ),
      ),
  );
  const schedulerPatches = through[0]?.size ?? 0;
  const isPrefix = (set: ReadonlySet<Json>) =>
    set.size === schedulerPatches &&
    ordered.slice(0, set.size).every((node) => set.has(node));
  if (!through.every(isPrefix))
    return refused("canvas_node_unsupported", "BasicScheduler");

  if (ordered.length > MAX_MODEL_PATCHES)
    return refused("canvas_model_patches_too_many", null);
  const patches: ModelPatch[] = [];
  for (const node of ordered) {
    const patch = patchOf(canvasClosure, canvasClosure.members.get(node)!);
    if (patch === undefined)
      return refused("canvas_node_unsupported", String(node.type));
    if (patch.kind === "lora") {
      // The name is the host's own text. It is checked, never rewritten, and never named in a refusal.
      if (
        !isCarriablePatchName(patch.lora_name) ||
        (hostLoras !== undefined && !hostLoras.includes(patch.lora_name))
      )
        return refused(
          "canvas_model_patch_file_unavailable",
          "LoraLoaderModelOnly",
        );
    }
    patches.push(patch);
  }
  try {
    // The one remaining reason for a refusal is the byte budget of the list.
    encodeModelPatches(patches, schedulerPatches);
  } catch {
    return refused("canvas_model_patches_too_many", null);
  }
  return Object.freeze({ status: "ready", patches, schedulerPatches });
}
