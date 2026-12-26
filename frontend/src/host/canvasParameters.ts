/**
 * Reads the generation parameters a user set on the canvas, and tells them from the template's own.
 *
 * A canvas value counts as the user's only when it differs from the official template's value as the
 * host serves it, or from a value this product places itself. Everything else takes the product
 * default. The same reader reads the canvas and the served template, so the two cannot drift.
 *
 * Nothing here writes, and nothing here refuses: what cannot be read is reported as a problem and the
 * caller decides what that means for its route.
 */
import { APP_MODE_ARTIFACT_PREFIX_ROOT } from "./appModeContract";
import type { ModelPatch } from "./canvasModelPatchesWire";
import { MAX_SEGMENT_SEED_INDEX, segmentSeed } from "./segmentSeed";
import { scopesOf, type Scope } from "./templateAcceleration";
import {
  FAMILY_ANCHOR,
  I2VA_SCALE_WIDGET_VALUES,
  isRecord,
  widgetOrder,
  type Json,
  type ModeFamily,
} from "./templateGraphTopology";

/** The selector's megapixels where the user set none and no input image gives the size. */
export const DEFAULT_SELECTOR_MEGAPIXELS = 0.6;

export type CanvasParameters = Readonly<{
  sampler_name?: string;
  scheduler?: string;
  denoise?: number;
  noise_seed?: number;
  aspect_ratio?: string;
  megapixels?: number;
  multiple?: number;
  upscale_method?: string;
  width?: number;
  height?: number;
  weight_dtype?: string;
  clip_device?: string;
  ref_image_size?: string;
  /** The nodes the user added to the model path, in canvas order. Present with the next member. */
  model_patches?: readonly ModelPatch[];
  /** How many leading patches the canvas's scheduler also passes through (0 to the list length). */
  scheduler_patches?: number;
}>;

type Values = {
  -readonly [Key in keyof CanvasParameters]: CanvasParameters[Key];
};

export type CanvasProblem = Readonly<{
  area: "anchor" | "sampling" | "size" | "seed";
  nodeType: string;
}>;

export type CanvasTemplateFamily = "t2v" | "i2v" | "r2v";

export type CanvasReading = Readonly<{
  family: CanvasTemplateFamily;
  sizeSource: "selector" | "frame" | "explicit" | "unknown";
  values: CanvasParameters;
  problems: readonly CanvasProblem[];
}>;

export const MAX_DEPTH = 8;
const UNLINKED = "(unlinked)";

const WIDGETS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  KSamplerSelect: ["sampler_name"],
  BasicScheduler: ["scheduler", "steps", "denoise"],
  RandomNoise: ["noise_seed", "control_after_generate"],
  ResolutionSelector: ["aspect_ratio", "megapixels", "multiple"],
  ImageScaleToTotalPixels: ["upscale_method", "megapixels", "resolution_steps"],
  UNETLoader: ["unet_name", "weight_dtype"],
  LoraLoaderModelOnly: ["lora_name", "strength_model"],
  MiniMaxH3SigmaShift: ["shift_video", "shift_audio"],
  CLIPLoader: ["clip_name", "type", "device"],
  MiniMaxH3ImageToVideo: ["prompt", "width", "height", "length"],
  MiniMaxH3ReferenceToVideo: [
    "prompt",
    "width",
    "height",
    "length",
    "ref_image_size",
  ],
});

/** A node together with the scope that holds it and, inside a subgraph, its instance. */
export type Place = Readonly<{ scope: Scope; node: Json; parent?: Place }>;

export type Produced = Readonly<{ kind: "source"; place: Place; slot: number }>;

export type Resolved =
  | Readonly<{ kind: "widget"; place: Place; name: string }>
  // `at` is the outermost input the link enters by: what a write of the value has to disconnect.
  | (Produced & Readonly<{ at: Readonly<{ place: Place; name: string }> }>);

/** A widget that holds a value the run reads. */
export type CanvasSlot = Readonly<{ node: Json; name: string; index: number }>;

type Slots = Partial<Record<keyof CanvasParameters, CanvasSlot[]>>;

export type Graph = Readonly<{
  root: Scope;
  definitions: ReadonlyMap<string, Scope>;
}>;

export function graphOf(workflow: Json): Graph {
  const [root, ...nested] = scopesOf(workflow);
  return {
    root: root!,
    definitions: new Map(
      nested.map((scope) => [String(scope.definition!.id), scope] as const),
    ),
  };
}

export const boundaryId = (
  scope: Scope,
  side: "inputNode" | "outputNode",
): string => {
  const port = scope.definition?.[side];
  if (isRecord(port) && port.id !== undefined) return String(port.id);
  return side === "inputNode" ? "-10" : "-20";
};

export const inputsOf = (node: Json): Json[] =>
  Array.isArray(node.inputs) ? node.inputs.filter(isRecord) : [];

export const definitionInputs = (scope: Scope): Json[] =>
  Array.isArray(scope.definition?.inputs)
    ? (scope.definition.inputs as unknown[]).filter(isRecord)
    : [];

/** Bypassed and muted nodes do not run, so nothing on them is a parameter of the run. */
const active = (node: Json): boolean => node.mode !== 2 && node.mode !== 4;

/** The node that produces output `slot` of `place`, looking through subgraph outputs. */
function producer(
  graph: Graph,
  place: Place,
  slot: number,
  depth = 0,
): Produced {
  const inner = graph.definitions.get(String(place.node.type));
  if (inner === undefined || depth > MAX_DEPTH)
    return { kind: "source", place, slot };
  const edge = inner.edges.find(
    (candidate) =>
      candidate.targetId === boundaryId(inner, "outputNode") &&
      candidate.targetSlot === slot,
  );
  const node = edge === undefined ? undefined : inner.byId.get(edge.originId);
  return node === undefined
    ? { kind: "source", place, slot }
    : producer(
        graph,
        { scope: inner, node, parent: place },
        edge!.originSlot,
        depth + 1,
      );
}

/**
 * Where the value of `name` on `place` comes from: a widget (on the node, or promoted to an instance
 * above it) or another node's output.
 *
 * CRITICAL: a link from the subgraph boundary overrides the inner node's own widget. Reading the inner
 * widget there returns the template's stale value instead of what the run uses.
 */
export function resolve(
  graph: Graph,
  place: Place,
  name: string,
  depth = 0,
): Resolved {
  const link = inputsOf(place.node).find((input) => input.name === name)?.link;
  const edge =
    link === undefined || link === null
      ? undefined
      : place.scope.linkById.get(String(link));
  if (edge === undefined || depth > MAX_DEPTH)
    return { kind: "widget", place, name };
  if (
    place.parent !== undefined &&
    edge.originId === boundaryId(place.scope, "inputNode")
  ) {
    const outer = definitionInputs(place.scope)[edge.originSlot]?.name;
    return typeof outer === "string"
      ? resolve(graph, place.parent, outer, depth + 1)
      : { kind: "widget", place, name };
  }
  const node = place.scope.byId.get(edge.originId);
  return node === undefined
    ? { kind: "widget", place, name }
    : {
        ...producer(
          graph,
          { scope: place.scope, node, parent: place.parent },
          edge.originSlot,
        ),
        at: { place, name },
      };
}

function slotOn(graph: Graph, place: Place, name: string): CanvasSlot {
  const inner = graph.definitions.get(String(place.node.type));
  const order =
    inner === undefined
      ? (WIDGETS[String(place.node.type)] ?? ["value"])
      : widgetOrder(inner.definition!);
  return { node: place.node, name, index: order.indexOf(name) };
}

/** The widget's stored value; the named copy first, as the frontend restores it. */
export function readSlot(slot: CanvasSlot): unknown {
  const named = slot.node.widgets_values_named;
  if (isRecord(named) && Object.hasOwn(named, slot.name))
    return named[slot.name];
  const values = slot.node.widgets_values;
  return slot.index < 0 || !Array.isArray(values)
    ? undefined
    : values[slot.index];
}

/** The widget that gives `name` on `place` its value, or the node type that makes it unreadable. */
export function slotOf(
  graph: Graph,
  place: Place,
  name: string,
): Readonly<{ slot: CanvasSlot }> | Readonly<{ blockedBy: string }> {
  const resolved = resolve(graph, place, name);
  if (resolved.kind === "widget")
    return { slot: slotOn(graph, resolved.place, resolved.name) };
  const type = String(resolved.place.node.type);
  return type.startsWith("Primitive")
    ? { slot: slotOn(graph, resolved.place, "value") }
    : { blockedBy: type };
}

export function findAnchors(graph: Graph): Place[] {
  const anchorTypes = Object.values(FAMILY_ANCHOR);
  const found: Place[] = [];
  const visit = (scope: Scope, parent: Place | undefined, depth: number) => {
    if (depth > MAX_DEPTH) return;
    for (const node of scope.nodes) {
      if (!active(node)) continue;
      const place = { scope, node, parent };
      if (anchorTypes.includes(String(node.type))) found.push(place);
      const inner = graph.definitions.get(String(node.type));
      if (inner !== undefined) visit(inner, place, depth + 1);
    }
  };
  visit(graph.root, undefined, 0);
  return found;
}

/** Every sampler the anchor's latent reaches, however many nodes sit between them. */
export function samplersOf(
  graph: Graph,
  anchor: Place,
): Readonly<{ known: Place[]; foreign: string[] }> {
  const known: Place[] = [];
  const foreign: string[] = [];
  const seen = new Set<Json>();
  const queue: Readonly<{ place: Place; origin: string; slot?: number }>[] = [
    { place: anchor, origin: String(anchor.node.id), slot: 1 },
  ];
  while (queue.length > 0) {
    const { place, origin, slot } = queue.shift()!;
    for (const edge of place.scope.edges) {
      if (edge.originId !== origin) continue;
      if (slot !== undefined && edge.originSlot !== slot) continue;
      if (
        place.parent !== undefined &&
        edge.targetId === boundaryId(place.scope, "outputNode")
      ) {
        queue.push({
          place: place.parent,
          origin: String(place.parent.node.id),
          slot: edge.targetSlot,
        });
        continue;
      }
      const node = place.scope.byId.get(edge.targetId);
      if (node === undefined || !active(node) || seen.has(node)) continue;
      seen.add(node);
      const target = { scope: place.scope, node, parent: place.parent };
      const type = String(node.type);
      const inner = graph.definitions.get(type);
      if (inner !== undefined) {
        const name = inputsOf(node)[edge.targetSlot]?.name;
        queue.push({
          place: { scope: inner, node, parent: target },
          origin: boundaryId(inner, "inputNode"),
          slot: definitionInputs(inner).findIndex((row) => row.name === name),
        });
      } else if (type === "SamplerCustomAdvanced") known.push(target);
      else if (/sampler/i.test(type)) foreign.push(type);
      else queue.push({ place: target, origin: String(node.id) });
    }
  }
  return { known, foreign };
}

/** The upstream loaders of the guider's model, through whatever patches sit between them. */
function weightDtypeSlots(graph: Graph, guider: Place): CanvasSlot[] {
  const found: CanvasSlot[] = [];
  const seen = new Set<Json>();
  const walk = (place: Place, name: string) => {
    const resolved = resolve(graph, place, name);
    if (resolved.kind !== "source" || seen.has(resolved.place.node)) return;
    seen.add(resolved.place.node);
    if (resolved.place.node.type === "UNETLoader") {
      const dtype = slotOf(graph, resolved.place, "weight_dtype");
      if ("slot" in dtype) found.push(dtype.slot);
      return;
    }
    for (const input of inputsOf(resolved.place.node)) {
      const upstream =
        input.type === "MODEL" ||
        ["model", "on_true", "on_false"].includes(String(input.name));
      if (upstream) walk(resolved.place, String(input.name));
    }
  };
  walk(guider, "model");
  return found;
}

type Located = Readonly<{ slots: Slots; problems: readonly CanvasProblem[] }>;

function locateSampler(graph: Graph, sampler: Place): Located {
  const slots: Slots = {};
  const problems: CanvasProblem[] = [];
  const block = (nodeType: string) =>
    problems.push({ area: "sampling", nodeType });
  /** The node feeding `name`, only when it is the class the reader understands. */
  const source = (name: string, type: string): Place | undefined => {
    const resolved = resolve(graph, sampler, name);
    const actual =
      resolved.kind === "source" ? String(resolved.place.node.type) : UNLINKED;
    if (actual === type) return resolved.place;
    block(actual);
    return undefined;
  };
  const take = (
    place: Place,
    widget: string,
    key: keyof CanvasParameters,
  ): void => {
    const located = slotOf(graph, place, widget);
    if ("slot" in located) slots[key] = [located.slot];
    else block(located.blockedBy);
  };

  const noise = source("noise", "RandomNoise");
  if (noise !== undefined) take(noise, "noise_seed", "noise_seed");
  const select = source("sampler", "KSamplerSelect");
  if (select !== undefined) take(select, "sampler_name", "sampler_name");
  const sigmas = source("sigmas", "BasicScheduler");
  if (sigmas !== undefined) {
    take(sigmas, "scheduler", "scheduler");
    take(sigmas, "denoise", "denoise");
  }
  // Another guider carries a guidance value the official template has nowhere to take.
  const guider = source("guider", "BasicGuider");
  if (guider !== undefined) {
    const dtypes = weightDtypeSlots(graph, guider);
    if (new Set(dtypes.map(readSlot)).size === 1) slots.weight_dtype = dtypes;
  }
  return { slots, problems };
}

type SizeSource = Readonly<{
  sizeSource: CanvasReading["sizeSource"];
  slots: Slots;
  blockedBy?: string;
}>;

function locateSize(graph: Graph, anchor: Place): SizeSource {
  const unknown = (blockedBy: string) =>
    ({ sizeSource: "unknown", slots: {}, blockedBy }) as const;
  const width = resolve(graph, anchor, "width");
  const height = resolve(graph, anchor, "height");
  if (width.kind === "widget" && height.kind === "widget") {
    const w = slotOn(graph, width.place, width.name);
    const h = slotOn(graph, height.place, height.name);
    return typeof readSlot(w) === "number" && typeof readSlot(h) === "number"
      ? { sizeSource: "explicit", slots: { width: [w], height: [h] } }
      : unknown(String(anchor.node.type));
  }
  const source = width.kind === "source" ? width : height;
  if (source.kind !== "source") return unknown(String(anchor.node.type));
  const type = String(source.place.node.type);
  if (
    width.kind !== "source" ||
    height.kind !== "source" ||
    width.place.node !== height.place.node
  )
    return unknown(type);

  const slots: Slots = {};
  let blockedBy: string | undefined;
  const take = (
    place: Place,
    widget: string,
    key: keyof CanvasParameters,
  ): void => {
    const located = slotOf(graph, place, widget);
    if ("slot" in located) slots[key] = [located.slot];
    else blockedBy = located.blockedBy;
  };
  if (type === "ResolutionSelector") {
    take(source.place, "aspect_ratio", "aspect_ratio");
    take(source.place, "megapixels", "megapixels");
    take(source.place, "multiple", "multiple");
    return blockedBy === undefined
      ? { sizeSource: "selector", slots }
      : unknown(blockedBy);
  }
  if (type !== "GetImageSize") return unknown(type);
  const image = resolve(graph, source.place, "image");
  const scaleType =
    image.kind === "source" ? String(image.place.node.type) : UNLINKED;
  if (scaleType !== "ImageScaleToTotalPixels") return unknown(scaleType);
  take(image.place, "upscale_method", "upscale_method");
  take(image.place, "megapixels", "megapixels");
  take(image.place, "resolution_steps", "multiple");
  return blockedBy === undefined
    ? { sizeSource: "frame", slots }
    : unknown(blockedBy);
}

const NUMBERS = new Set<keyof CanvasParameters>([
  "denoise",
  "noise_seed",
  "megapixels",
  "multiple",
  "width",
  "height",
]);

/** The values the slots hold, leaving out whatever is not of the field's own type. */
function valuesOf(slots: Slots): Values {
  const values: Record<string, unknown> = {};
  for (const [key, [first]] of Object.entries(slots) as [
    keyof CanvasParameters,
    CanvasSlot[],
  ][]) {
    const value = first === undefined ? undefined : readSlot(first);
    if (typeof value === (NUMBERS.has(key) ? "number" : "string"))
      values[key] = value;
  }
  return values as Values;
}

/** One H3 node: what kind of template it corresponds to, and the widgets behind each parameter. */
export type CanvasAnchor = Readonly<{
  /** The H3 node itself. */
  node: Json;
  family: CanvasTemplateFamily;
  sizeSource: CanvasReading["sizeSource"];
  slots: Readonly<Slots>;
  /** Where `width` and `height` are written as explicit values, and the links that must then go. */
  explicit: readonly Readonly<{
    name: "width" | "height";
    slot: CanvasSlot;
    linked: boolean;
    /** The subgraph whose links hold that edge; absent for the root graph. */
    definition?: Json;
  }>[];
  /** Where a linked frame enters, at the same outermost place as `explicit`. */
  frames: readonly Readonly<{
    name: "first_frame" | "last_frame";
    node: Json;
    definition?: Json;
  }>[];
  problems: readonly CanvasProblem[];
}>;

function locateAnchor(graph: Graph, anchor: Place): CanvasAnchor {
  const family: CanvasTemplateFamily =
    anchor.node.type === FAMILY_ANCHOR.reference_to_video
      ? "r2v"
      : ["first_frame", "last_frame"].some(
            (name) => resolve(graph, anchor, name).kind === "source",
          )
        ? "i2v"
        : "t2v";
  const size = locateSize(graph, anchor);
  const slots: Slots = { ...size.slots };
  const problems: CanvasProblem[] =
    size.blockedBy === undefined
      ? []
      : [{ area: "size", nodeType: size.blockedBy }];

  const { known, foreign } = samplersOf(graph, anchor);
  for (const nodeType of foreign) problems.push({ area: "sampling", nodeType });
  const samplers = known.map((sampler) => locateSampler(graph, sampler));
  const first = samplers[0];
  if (first !== undefined) {
    const shared = JSON.stringify(valuesOf(first.slots));
    if (
      samplers.some((other) => JSON.stringify(valuesOf(other.slots)) !== shared)
    )
      problems.push({ area: "sampling", nodeType: "SamplerCustomAdvanced" });
    else
      for (const sampler of samplers)
        for (const [key, found] of Object.entries(sampler.slots))
          (slots[key as keyof CanvasParameters] ??= []).push(...found);
    problems.push(...first.problems);
  }

  const clip = resolve(graph, anchor, "clip");
  if (clip.kind === "source" && clip.place.node.type === "CLIPLoader") {
    const device = slotOf(graph, clip.place, "device");
    if ("slot" in device) slots.clip_device = [device.slot];
  }
  if (family === "r2v") {
    const mode = slotOf(graph, anchor, "ref_image_size");
    if ("slot" in mode) slots.ref_image_size = [mode.slot];
  }
  const explicit = (["width", "height"] as const).map((name) => {
    const resolved = resolve(graph, anchor, name);
    const linked = resolved.kind === "source";
    const at = resolved.kind === "source" ? resolved.at : resolved;
    return {
      name,
      slot: slotOn(graph, at.place, at.name),
      linked,
      definition: at.place.scope.definition,
    };
  });
  const frames = (["first_frame", "last_frame"] as const).flatMap((name) => {
    const resolved = resolve(graph, anchor, name);
    return resolved.kind === "source"
      ? [
          {
            name,
            node: resolved.at.place.node,
            definition: resolved.at.place.scope.definition,
          },
        ]
      : [];
  });
  return {
    node: anchor.node,
    family,
    sizeSource: size.sizeSource,
    slots,
    explicit,
    frames,
    problems,
  };
}

/** The H3 nodes that decide the target family's run: its own, or the other family's if alone. */
function anchorsFor(graph: Graph, target: ModeFamily): CanvasAnchor[] {
  const anchors = findAnchors(graph);
  const wanted = anchors.filter(
    (anchor) => anchor.node.type === FAMILY_ANCHOR[target],
  );
  return (wanted.length > 0 ? wanted : anchors).map((anchor) =>
    locateAnchor(graph, anchor),
  );
}

/** The H3 nodes of the target family, or of the other family when the canvas has only that one. */
export function locateCanvasAnchors(
  workflow: Json,
  target: ModeFamily,
): readonly CanvasAnchor[] {
  return anchorsFor(graphOf(workflow), target);
}

/** The widgets of a materialization template's H3 node, for writing the run's values into it. */
export function locateCanvasAnchor(
  workflow: Json,
  target: ModeFamily,
): CanvasAnchor | null {
  return anchorsFor(graphOf(workflow), target)[0] ?? null;
}

export function readCanvasAnchor(anchor: CanvasAnchor): CanvasReading {
  const values = valuesOf(anchor.slots);
  const problems = [...anchor.problems];
  const seed = values.noise_seed;
  // A seed past 2^53 has already lost digits, so writing it back would queue a different one.
  if (seed !== undefined && !(Number.isSafeInteger(seed) && seed >= 0)) {
    delete values.noise_seed;
    problems.push({ area: "seed", nodeType: "RandomNoise" });
  }
  return {
    family: anchor.family,
    sizeSource: anchor.sizeSource,
    values,
    problems,
  };
}

/**
 * The parameters on the canvas's H3 node of the family being generated, or of the other family when
 * the canvas has only that one. `null` when the canvas has no native H3 node at all.
 */
export function readCanvasParameters(
  workflow: Json,
  target: ModeFamily,
): CanvasReading | null {
  const graph = graphOf(workflow);
  const readings = anchorsFor(graph, target).map(readCanvasAnchor);
  const first = readings[0];
  if (first === undefined) return null;
  const same = JSON.stringify(first);
  return readings.every((other) => JSON.stringify(other) === same)
    ? first
    : {
        family: first.family,
        sizeSource: "unknown",
        values: {},
        problems: [{ area: "anchor", nodeType: anchorType(first.family) }],
      };
}

const anchorType = (family: CanvasTemplateFamily): string =>
  FAMILY_ANCHOR[family === "r2v" ? "reference_to_video" : "image_to_video"];

/** A graph this product queued as a longer-video segment, told by where it saves. */
export function isManagedSegmentGraph(workflow: Json): boolean {
  const prefix = new RegExp(
    `^${APP_MODE_ARTIFACT_PREFIX_ROOT}/managed\\.[0-9a-f]{32}/`,
  );
  return graphOf(workflow).root.nodes.some(
    (node) =>
      node.type === "SaveVideo" &&
      Array.isArray(node.widgets_values) &&
      prefix.test(String(node.widgets_values[0])),
  );
}

/** A later segment of a video that starts on a frame: a text graph by itself, queued by this product. */
export const isFrameChildGraph = (
  reading: CanvasReading,
  canvas: Json,
): boolean => reading.family === "t2v" && isManagedSegmentGraph(canvas);

/** Scale values the template holds on a node that drives nothing, which a user's graph may copy. */
function templateScaleValues(workflow: Json): Values[] {
  const graph = graphOf(workflow);
  return [graph.root, ...graph.definitions.values()].flatMap((scope) =>
    scope.nodes
      .filter((node) => node.type === "ImageScaleToTotalPixels")
      .map((node) => {
        const read = (name: string) =>
          readSlot(slotOn(graph, { scope, node }, name));
        return {
          upscale_method: read("upscale_method") as string,
          megapixels: read("megapixels") as number,
          multiple: read("resolution_steps") as number,
        };
      }),
  );
}

export type CanvasBaselineSources = Readonly<{
  /** The graph the reading came from. */
  canvas: Json;
  /** The served official template of the reading's family. */
  template: Json;
  /** The served frame template, whose size 1.4.8 copied into a frame chain's text segments. */
  frameParentTemplate?: Json;
}>;

/** The values of `reading` that the user set: everything else takes the product default. */
export function userCanvasParameters(
  reading: CanvasReading,
  sources: CanvasBaselineSources,
): CanvasParameters {
  const target: ModeFamily =
    reading.family === "r2v" ? "reference_to_video" : "image_to_video";
  const template = readCanvasParameters(sources.template, target)?.values ?? {};
  const unset = new Map<keyof CanvasParameters, unknown[]>();
  const allow = (key: keyof CanvasParameters, value: unknown) =>
    unset.set(key, [...(unset.get(key) ?? []), value]);
  for (const key of Object.keys(template) as (keyof CanvasParameters)[])
    allow(key, template[key]);

  if (reading.sizeSource === "frame") {
    // The frame binding's own baseline: the selector's values say nothing about a scale node.
    unset.delete("megapixels");
    unset.delete("multiple");
    const placed = {
      upscale_method: I2VA_SCALE_WIDGET_VALUES[0],
      megapixels: I2VA_SCALE_WIDGET_VALUES[1],
      multiple: I2VA_SCALE_WIDGET_VALUES[2],
    };
    for (const row of [placed, ...templateScaleValues(sources.template)]) {
      allow("upscale_method", row.upscale_method);
      allow("megapixels", row.megapixels);
      allow("multiple", row.multiple);
    }
  } else allow("megapixels", DEFAULT_SELECTOR_MEGAPIXELS);

  if (
    sources.frameParentTemplate !== undefined &&
    isFrameChildGraph(reading, sources.canvas)
  ) {
    const parent =
      readCanvasParameters(sources.frameParentTemplate, "image_to_video")
        ?.values ?? {};
    allow("aspect_ratio", parent.aspect_ratio);
    allow("megapixels", parent.megapixels);
    allow("multiple", parent.multiple);
  }

  const seed = template.noise_seed;
  if (reading.family === "r2v" && Number.isSafeInteger(seed))
    for (let index = 1; index <= MAX_SEGMENT_SEED_INDEX; index += 1)
      allow("noise_seed", segmentSeed(seed!, index));

  const kept = Object.entries(reading.values).filter(([key, value]) => {
    // No template drives an anchor by its own width and height, so those are always the user's.
    if (key === "width" || key === "height") return true;
    return !(unset.get(key as keyof CanvasParameters) ?? []).includes(value);
  });
  return Object.freeze(Object.fromEntries(kept)) as CanvasParameters;
}
