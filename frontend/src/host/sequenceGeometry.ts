import { isLink, record } from "./appModeContract";
import type { CanvasParameters } from "./canvasParameters";
import {
  FRAME_BINDINGS,
  I2VA_SCALE_NODE_TYPE,
  I2VA_SCALE_WIDGET_VALUES,
  TemplateSpliceError,
  type SpliceMediaIds,
  type SpliceOptions,
} from "./templateGraphTopology";

/**
 * The scale values a run binds its size image with, or `null` where the canvas carries the size
 * because the user chose an aspect or an exact width and height.
 */
export function frameSourceScale(
  values: CanvasParameters | undefined,
): readonly [string, number, number] | null {
  if (values?.aspect_ratio !== undefined || values?.width !== undefined)
    return null;
  const [method, megapixels, multiple] = I2VA_SCALE_WIDGET_VALUES;
  return [
    values?.upscale_method ?? method,
    values?.megapixels ?? megapixels,
    values?.multiple ?? multiple,
  ];
}

/** The frame the chain takes its size from: the last one only where it only ends on a frame. */
export const frameSizeRole = (
  mode: SpliceOptions["sequenceTaskMode"],
): "first_frame" | "last_frame" =>
  mode === "l2va" ? "last_frame" : "first_frame";

/** The node that loads this role for this child: its own frame's loader, else the donor. */
export const frameLoaderId = (
  ids: SpliceMediaIds,
  role: string,
): number | undefined =>
  (role === "first_frame" ? ids.firstFrame : ids.lastFrame) ??
  ids.geometryDonor;

/** Private sequence geometry is selected by the frozen parent mode. */
export function sequenceUsesSourceGeometry(options: SpliceOptions): boolean {
  const mode = options.sequenceTaskMode;
  const donor = options.media?.geometryDonor;
  const unbound = frameSourceScale(options.canvasParameters) === null;
  const refuse = (): never => {
    throw new TemplateSpliceError(
      "invalid_sequence_geometry",
      "invalid_sequence_geometry",
    );
  };
  if (mode === undefined) {
    if (donor !== undefined) return refuse();
    // A placed frame graph takes its size from its input image, whichever frame it starts on.
    return !unbound && (FRAME_BINDINGS[options.taskMode]?.length ?? 0) > 0;
  }
  const children: Record<string, readonly string[]> = {
    i2va: ["i2va", "t2va"],
    l2va: ["t2va", "l2va"],
    fl2va: ["i2va", "t2va", "l2va", "fl2va"],
  };
  if (options.connect || !children[mode]?.includes(options.taskMode))
    return refuse();
  if (unbound) return donor === undefined ? false : refuse();
  // CRITICAL: one image sizes the whole chain: the first frame, or the last frame where the chain
  // only ends on one. A child that does not load it takes it as a geometry-only donor. A child left
  // to the template's size, or sized by its other frame, would not match its neighbours.
  const loads = mode === "l2va" ? ["l2va"] : ["i2va", "fl2va"];
  if (
    loads.includes(options.taskMode)
      ? donor !== undefined
      : donor?.type !== "LoadImage"
  )
    return refuse();
  return true;
}

/**
 * Whether a placed graph, as compiled, sizes itself from the frame it should: its one scale node
 * reads that frame's link. Nothing is required of a text graph, or where the canvas carries the size.
 */
export function placedFrameSizeHolds(
  taskMode: string,
  canvasSized: boolean,
  nodes: readonly Readonly<{ node: Record<string, unknown> }>[],
  generationInputs: Record<string, unknown>,
): boolean {
  if (canvasSized || !FRAME_BINDINGS[taskMode]?.length) return true;
  const scales = nodes.filter(
    ({ node }) => node.class_type === I2VA_SCALE_NODE_TYPE,
  );
  const image = record(scales[0]?.node.inputs)?.image;
  const frame =
    generationInputs[
      frameSizeRole(taskMode as SpliceOptions["sequenceTaskMode"])
    ];
  return (
    scales.length === 1 &&
    isLink(image) &&
    isLink(frame) &&
    String(image[0]) === String(frame[0]) &&
    image[1] === frame[1]
  );
}
