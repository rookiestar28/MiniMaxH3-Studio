/**
 * Writes one run's canvas values, and the product's default size, into a materialization template
 * before it is spliced. The splice then carries them into every graph the run queues.
 */
import {
  DEFAULT_SELECTOR_MEGAPIXELS,
  locateCanvasAnchor,
  type CanvasAnchor,
  type CanvasParameters,
} from "./canvasParameters";
import {
  I2VA_SCALE_WIDGET_VALUES,
  isRecord,
  TemplateSpliceError,
  type Json,
  type ModeFamily,
} from "./templateGraphTopology";
import { writeWidgetValue } from "./widgetValueWrite";

const SAMPLING = [
  "sampler_name",
  "scheduler",
  "denoise",
  "noise_seed",
  "weight_dtype",
  "clip_device",
  "ref_image_size",
] as const;

function refuse(): never {
  throw new TemplateSpliceError(
    "invalid_sequence_geometry",
    "invalid_sequence_geometry",
  );
}

/** A value the template has no widget for belongs to the other mode family and is left out. */
function write(
  anchor: CanvasAnchor,
  key: keyof CanvasParameters,
  value: string | number | undefined,
): void {
  if (value === undefined) return;
  for (const slot of anchor.slots[key] ?? []) {
    if (slot.index < 0) refuse();
    writeWidgetValue(slot.node, slot.index, slot.name, value);
  }
}

/** Take the edge out of its link list, its input and its origin, so the widget value is what runs. */
function unlink(owner: Json, node: Json, name: string): void {
  const input = (Array.isArray(node.inputs) ? node.inputs : [])
    .filter(isRecord)
    .find((candidate) => candidate.name === name);
  const id = input?.link;
  if (input === undefined || id === undefined || id === null) return;
  input.link = null;
  if (Array.isArray(owner.links))
    owner.links = owner.links.filter(
      (link: unknown) =>
        (Array.isArray(link) ? link[0] : (link as Json).id) !== id,
    );
  for (const source of Array.isArray(owner.nodes) ? owner.nodes : [])
    for (const output of (source as Json).outputs as Json[] | [])
      if (Array.isArray(output.links))
        output.links = output.links.filter((link: unknown) => link !== id);
}

/**
 * The template with the user's values written into it. `frame` says the run sizes itself from an
 * input image: unless the user chose an aspect or an exact size, the splice binds that image and the
 * template's selector is left alone.
 */
export function applyCanvasParameters(
  template: Json,
  target: ModeFamily,
  values: CanvasParameters,
  frame: boolean,
): Json {
  const result = structuredClone(template);
  const anchor = locateCanvasAnchor(result, target) ?? refuse();
  for (const key of SAMPLING) write(anchor, key, values[key]);
  if (values.width !== undefined && values.height !== undefined) {
    for (const side of anchor.explicit) {
      if (side.linked)
        unlink(side.definition ?? result, side.slot.node, side.slot.name);
      if (side.slot.index < 0) refuse();
      writeWidgetValue(
        side.slot.node,
        side.slot.index,
        side.slot.name,
        side.name === "width" ? values.width : values.height,
      );
    }
  } else if (!frame || values.aspect_ratio !== undefined) {
    write(anchor, "aspect_ratio", values.aspect_ratio);
    write(
      anchor,
      "megapixels",
      values.megapixels ??
        (frame ? I2VA_SCALE_WIDGET_VALUES[1] : DEFAULT_SELECTOR_MEGAPIXELS),
    );
    write(anchor, "multiple", values.multiple);
  }
  return result;
}
