/**
 * the one change a canvas route makes to the user's graph (plan 4.7). A size nobody set takes
 * the product default before the run is queued, where the user can see it.
 *
 * CRITICAL: a canvas route gains no refusal. Whatever cannot be read or written stays as the user has
 * it (plan 4.3), and no node is deleted.
 */
import { record } from "./appModeContract";
import type { AppModeTemplateLoader } from "./appModeTemplateSources";
import {
  DEFAULT_SELECTOR_MEGAPIXELS,
  locateCanvasAnchors,
  readCanvasAnchor,
  type CanvasAnchor,
} from "./canvasParameters";
import { userValuesOn } from "./generationCanvas";
import { frameSizeRole, frameSourceScale } from "./sequenceGeometry";
import {
  FRAME_BINDINGS,
  I2VA_SCALE_NODE_TYPE,
  I2VA_SCALE_WIDGET_VALUES,
  I2VA_SIZE_NODE_TYPE,
  isRecord,
  MODE_TEMPLATE,
  TASK_MODE_FAMILY,
  type Json,
} from "./templateGraphTopology";
import {
  TEMPLATE_WIDGET_NAMES,
  writeWidgetValue,
  writeWidgetValues,
} from "./widgetValueWrite";

type ScaleValues = NonNullable<ReturnType<typeof frameSourceScale>>;

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const rows = (value: unknown): Json[] => list(value).filter(isRecord);
const inputOf = (node: Json, name: string): Json | undefined =>
  rows(node.inputs).find((input) => input.name === name);
const consumers = (node: Json): unknown[] =>
  rows(node.outputs).flatMap((output) => list(output.links));
const active = (node: Json): boolean => node.mode !== 2 && node.mode !== 4;
const highest = (first: unknown, ids: readonly unknown[]): number =>
  Math.max(
    0,
    ...[first, ...ids].filter((id): id is number => typeof id === "number"),
  );

/**
 * Drive the H3 node's `width` and `height` from the frame the task mode takes its size from. A scale
 * and size pair that drives nothing (the official frame template keeps one) is used instead of a
 * second pair. Links inside a user's own subgraph are left as they are.
 */
function bindFrame(
  graph: Json,
  anchor: CanvasAnchor,
  taskMode: string,
  values: ScaleValues,
): boolean {
  const role = frameSizeRole(taskMode as "i2va" | "l2va" | "fl2va");
  const frame = anchor.frames.find((entry) => entry.name === role);
  if (
    !Array.isArray(graph.nodes) ||
    !Array.isArray(graph.links) ||
    frame === undefined ||
    frame.definition !== undefined ||
    anchor.explicit.some(
      (side) => !side.linked || side.definition !== undefined,
    )
  )
    return false;
  const all: unknown[] = graph.nodes;
  const links: unknown[] = graph.links;
  const nodes = rows(all);
  const linkInto = inputOf(frame.node, role)?.link;
  const edge = list(
    links.find((link) => Array.isArray(link) && link[0] === linkInto),
  );
  const source = nodes.find((node) => node.id === edge[1]);
  if (source === undefined) return false;

  let nodeId = highest(
    graph.last_node_id,
    nodes.map((node) => node.id),
  );
  let linkId = highest(
    graph.last_link_id,
    links.map((link) => list(link)[0]),
  );
  const disconnect = (target: Json, name: string): void => {
    const input = inputOf(target, name);
    const id = input?.link;
    if (input === undefined || typeof id !== "number") return;
    input.link = null;
    for (const node of nodes)
      for (const output of rows(node.outputs))
        if (Array.isArray(output.links))
          output.links = output.links.filter((value) => value !== id);
    const index = links.findIndex((link) => list(link)[0] === id);
    if (index >= 0) links.splice(index, 1);
  };
  const connect = (
    from: Json,
    slot: number,
    to: Json,
    name: string,
    type: string,
  ): void => {
    disconnect(to, name);
    const input = inputOf(to, name);
    const output = rows(from.outputs)[slot];
    if (input === undefined || output === undefined)
      throw new Error("the size binding has no socket to link");
    linkId += 1;
    input.link = linkId;
    output.links = [...list(output.links), linkId];
    links.push([
      linkId,
      from.id,
      slot,
      to.id,
      list(to.inputs).indexOf(input),
      type,
    ]);
  };
  const [x, y] = list(frame.node.pos).map(Number);
  const add = (
    type: string,
    outputs: readonly (readonly [string, string])[],
    offset: number,
    widgetValues: readonly unknown[],
  ): Json => {
    nodeId += 1;
    const node: Json = {
      id: nodeId,
      type,
      pos: [(x || 0) - offset, (y || 0) - 220],
      size: [420, 120],
      flags: {},
      order: 0,
      mode: 0,
      inputs: [{ name: "image", type: "IMAGE", link: null }],
      outputs: outputs.map(([name, kind]) => ({
        name,
        type: kind,
        links: [],
      })),
      properties: {},
      widgets_values: [...widgetValues],
    };
    all.push(node);
    nodes.push(node);
    return node;
  };

  const scales = nodes.filter((node) => node.type === I2VA_SCALE_NODE_TYPE);
  const sizes = nodes.filter((node) => node.type === I2VA_SIZE_NODE_TYPE);
  const unused =
    scales.length === 1 &&
    sizes.length === 1 &&
    active(scales[0]!) &&
    active(sizes[0]!) &&
    consumers(sizes[0]!).length === 0 &&
    consumers(scales[0]!).every(
      (id) => id === inputOf(sizes[0]!, "image")?.link,
    );
  let scale: Json;
  let size: Json;
  if (unused) {
    scale = scales[0]!;
    size = sizes[0]!;
    writeWidgetValues(
      scale,
      TEMPLATE_WIDGET_NAMES.ImageScaleToTotalPixels,
      values,
    );
  } else {
    scale = add(I2VA_SCALE_NODE_TYPE, [["IMAGE", "IMAGE"]], 980, values);
    size = add(
      I2VA_SIZE_NODE_TYPE,
      [
        ["width", "INT"],
        ["height", "INT"],
        ["batch_size", "INT"],
      ],
      500,
      [],
    );
  }
  connect(source, Number(edge[2]), scale, "image", "IMAGE");
  connect(scale, 0, size, "image", "IMAGE");
  for (const [slot, side] of anchor.explicit.entries())
    connect(size, slot, side.slot.node, side.slot.name, "INT");
  graph.last_node_id = nodeId;
  graph.last_link_id = linkId;
  return true;
}

function writeMegapixels(anchor: CanvasAnchor, value: number): boolean {
  const slots = anchor.slots.megapixels ?? [];
  if (slots.length === 0 || slots.some((slot) => slot.index < 0)) return false;
  for (const slot of slots)
    writeWidgetValue(slot.node, slot.index, slot.name, value);
  return true;
}

/**
 * `workflow` with the product's default size where nobody set one, or `workflow` itself where there
 * is nothing to change. `anchorNodeId` picks the H3 node where the graph holds several.
 */
export async function sizeUnsetCanvas(
  workflow: unknown,
  taskMode: string,
  anchorNodeId: number | string | undefined,
  loadTemplate: AppModeTemplateLoader,
): Promise<unknown> {
  const visible = record(workflow);
  const target = TASK_MODE_FAMILY[taskMode];
  if (visible === undefined || target === undefined) return workflow;
  try {
    const graph = structuredClone(visible);
    const anchors = locateCanvasAnchors(graph, target);
    const anchor =
      anchors.length === 1
        ? anchors[0]
        : anchors.find(
            (entry) => String(entry.node.id) === String(anchorNodeId),
          );
    if (anchor === undefined || anchor.sizeSource !== "selector")
      return workflow;
    const reading = readCanvasAnchor(anchor);
    const frame = (FRAME_BINDINGS[taskMode]?.length ?? 0) > 0;
    // Already the product default: nothing can change here, so no template is read.
    if (!frame && reading.values.megapixels === DEFAULT_SELECTOR_MEGAPIXELS)
      return workflow;
    const user = await userValuesOn(
      graph,
      reading,
      async (mode) => record(await loadTemplate(MODE_TEMPLATE[mode]!)) ?? {},
    );
    let written = false;
    if (frame && user.aspect_ratio === undefined)
      written = bindFrame(graph, anchor, taskMode, frameSourceScale(user)!);
    else if (user.megapixels === undefined)
      written = writeMegapixels(
        anchor,
        frame ? I2VA_SCALE_WIDGET_VALUES[1] : DEFAULT_SELECTOR_MEGAPIXELS,
      );
    return written ? graph : workflow;
  } catch {
    return workflow;
  }
}
