/**
 * what a longer video takes from the canvas at Generate, or why it cannot start.
 *
 * The reader judges each widget (`canvasParameters`); this module applies the refusals that hold
 * for a longer video only. A single generation route takes only what the user set, and refuses nothing.
 */
import { record } from "./appModeContract";
import type { AppModeTemplateLoader } from "./appModeTemplateSources";
import {
  DEFAULT_SELECTOR_MEGAPIXELS,
  isFrameChildGraph,
  readCanvasParameters,
  userCanvasParameters,
  type CanvasParameters,
  type CanvasReading,
} from "./canvasParameters";
import { readCanvasModelPatches } from "./canvasModelPatches";
import {
  FAMILY_ANCHOR,
  MODE_TEMPLATE,
  TASK_MODE_FAMILY,
  type Json,
} from "./templateGraphTopology";

export type GenerationCanvasRefusal =
  | "canvas_sampling_unreadable"
  | "canvas_size_unreadable"
  | "canvas_seed_unsupported"
  | "canvas_values_ambiguous"
  | "canvas_size_too_large"
  | "canvas_template_unavailable"
  | "canvas_node_unsupported"
  | "canvas_model_patches_too_many"
  | "canvas_model_patch_file_unavailable";

export type GenerationCanvas =
  | Readonly<{ status: "ready"; values: CanvasParameters }>
  | Readonly<{
      status: "refused";
      failure: GenerationCanvasRefusal;
      /** The node class the message names; a type name, never anything the user typed. */
      failureNode: string | null;
    }>;

export type GenerationCanvasRequest = Readonly<{
  taskMode: string;
  continuousJoins: boolean;
  /** The host's LoRA file list at Generate, or absent when it cannot be read. */
  hostLoras?: readonly string[];
}>;

const REFUSAL_BY_AREA: Readonly<
  Record<CanvasReading["problems"][number]["area"], GenerationCanvasRefusal>
> = Object.freeze({
  sampling: "canvas_sampling_unreadable",
  size: "canvas_size_unreadable",
  seed: "canvas_seed_unsupported",
  anchor: "canvas_values_ambiguous",
});

const TASK_BY_TEMPLATE_FAMILY = Object.freeze({
  t2v: "t2va",
  i2v: "i2va",
  r2v: "ref2va",
});

// CRITICAL: the largest size a continuous join can carry (core/sequence_continuation.py,
// CONTEXT_CANVAS_WIDTH x CONTEXT_CANVAS_HEIGHT). Without this check such a run fails only after
// segment 1 has been generated, at its Finish.
const CONTINUATION_CAPTURE_AREA = 1344 * 768;

const ready = (values: CanvasParameters): GenerationCanvas =>
  Object.freeze({ status: "ready", values });

const refused = (
  failure: GenerationCanvasRefusal,
  failureNode: string | null,
): GenerationCanvas =>
  Object.freeze({ status: "refused", failure, failureNode });

/** The area `values` give, by ComfyUI's ResolutionSelector arithmetic where no side is typed. */
function sizeArea(
  values: CanvasParameters,
  templateAspect: string | undefined,
): number {
  if (values.width !== undefined && values.height !== undefined)
    return values.width * values.height;
  const total =
    (values.megapixels ?? DEFAULT_SELECTOR_MEGAPIXELS) * 1024 * 1024;
  const ratio = /^(\d+):(\d+)/.exec(
    values.aspect_ratio ?? templateAspect ?? "",
  );
  if (ratio === null) return total;
  const wide = Number(ratio[1]);
  const high = Number(ratio[2]);
  const multiple = values.multiple ?? 32;
  const scale = Math.sqrt(total / (wide * high));
  const side = (part: number) =>
    Math.round((part * scale) / multiple) * multiple;
  return side(wide) * side(high);
}

function sizeNode(reading: CanvasReading): string {
  if (reading.sizeSource === "frame") return "ImageScaleToTotalPixels";
  if (reading.sizeSource !== "explicit") return "ResolutionSelector";
  return FAMILY_ANCHOR[
    reading.family === "r2v" ? "reference_to_video" : "image_to_video"
  ];
}

export async function readGenerationCanvas(
  visible: Readonly<{ status: string; value?: unknown }>,
  request: GenerationCanvasRequest,
  loadTemplate: AppModeTemplateLoader,
): Promise<GenerationCanvas> {
  const target = TASK_MODE_FAMILY[request.taskMode];
  const canvas = visible.status === "ready" ? record(visible.value) : undefined;
  if (canvas === undefined || target === undefined) return ready({});
  const reading = readCanvasParameters(canvas, target);
  if (reading === null) return ready({});
  const problem = reading.problems[0];
  if (problem !== undefined)
    return refused(REFUSAL_BY_AREA[problem.area], problem.nodeType);
  const served = async (taskMode: string): Promise<Json> => {
    const template = record(await loadTemplate(MODE_TEMPLATE[taskMode]!));
    if (template === undefined) throw new Error("template unavailable");
    return template;
  };
  let templates: readonly [Json, Json, Json];
  try {
    templates = await Promise.all([
      served(TASK_BY_TEMPLATE_FAMILY[reading.family]),
      served("i2va"),
      served(request.taskMode),
    ]);
  } catch {
    return refused("canvas_template_unavailable", null);
  }
  const [own, frameParentTemplate, generated] = templates;
  const settings = userCanvasParameters(reading, {
    canvas,
    template: own,
    frameParentTemplate,
  });
  // The nodes the user added to the generation path: carried into every segment, or named and refused.
  const added = readCanvasModelPatches(
    canvas,
    own,
    target,
    request.hostLoras,
    isFrameChildGraph(reading, canvas),
  );
  if (added.status === "refused")
    return refused(added.failure, added.failureNode);
  const values: CanvasParameters =
    added.patches.length === 0
      ? settings
      : {
          ...settings,
          model_patches: added.patches,
          scheduler_patches: added.schedulerPatches,
        };
  if (
    request.continuousJoins &&
    sizeArea(
      values,
      readCanvasParameters(generated, target)?.values.aspect_ratio,
    ) > CONTINUATION_CAPTURE_AREA
  )
    return refused("canvas_size_too_large", sizeNode(reading));
  return ready(values);
}

/**
 * What a placed graph keeps from the tab it replaces: what the user set and the reader can read.
 * It never refuses: an unreadable value takes the product default, as 1.4.8 took the template's.
 * `placing` is the already loaded template of `taskMode`; another one is read only where the tab's
 * graph is of another family.
 */
export async function readReplacedCanvas(
  visible: unknown,
  taskMode: string,
  placing: Json,
  loadTemplate: AppModeTemplateLoader,
): Promise<CanvasParameters> {
  const target = TASK_MODE_FAMILY[taskMode];
  const canvas = record(visible);
  if (canvas === undefined || target === undefined) return {};
  try {
    const reading = readCanvasParameters(canvas, target);
    if (reading === null) return {};
    return await userValuesOn(canvas, reading, async (mode) =>
      MODE_TEMPLATE[mode] === MODE_TEMPLATE[taskMode]
        ? placing
        : (record(await loadTemplate(MODE_TEMPLATE[mode]!)) ?? {}),
    );
  } catch {
    return {};
  }
}

/** What the user set on `canvas`, judged against the served templates of the graph's own family. */
export async function userValuesOn(
  canvas: Json,
  reading: CanvasReading,
  served: (mode: string) => Promise<Json>,
): Promise<CanvasParameters> {
  return userCanvasParameters(reading, {
    canvas,
    template: await served(TASK_BY_TEMPLATE_FAMILY[reading.family]!),
    ...(isFrameChildGraph(reading, canvas)
      ? { frameParentTemplate: await served("i2va") }
      : {}),
  });
}
