import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { readCanvasModelPatches } from "../src/host/canvasModelPatches";
import { spliceContextPipeline } from "../src/host/templateMaterialization";
import type { Json, ModeFamily } from "../src/host/templateGraphTopology";
import {
  frameTemplate,
  referenceTemplate,
} from "./support/canvasTemplateFixture";
import { insertPatches, type PatchSpec } from "./support/placedCanvasPatches";

/**
 * The canvas the product itself places for each task mode (the App Mode placement, not a hand-built
 * canvas), read against the served template of the same family, exactly as Generate does.
 *
 * Row Y of the carried-patches item showed why this matters: the placement adds a root duration
 * primitive the served template does not hold, and the closure reader refused every placed canvas
 * with a node it could not place, even one with no user node at all.
 */
type Shape = Readonly<{
  mode: string;
  target: ModeFamily;
  /** The served template of the canvas's own family, as Generate reads it. */
  template: () => Json;
  /** The template the product places the mode on. */
  placedOn: () => Json;
  media: object;
}>;

const TEMPLATES = join(
  resolve(dirname(fileURLToPath(import.meta.url)), "..", ".."),
  "reference",
  "rm02",
  "official",
  "workflow_templates",
  "templates",
);
const pinned = (name: string): Json =>
  JSON.parse(readFileSync(join(TEMPLATES, `${name}.json`), "utf8")) as Json;

type Templates = Readonly<{
  t2v: () => Json;
  i2v: () => Json;
  r2v: () => Json;
}>;

const IMAGE_NODE = { type: "LoadImage", widgetValues: ["a.png", "image"] };
const TAIL_NODE = { type: "LoadImage", widgetValues: ["b.png", "image"] };

const shapesOf = ({ t2v, i2v, r2v }: Templates): readonly Shape[] => [
  {
    mode: "t2va",
    target: "image_to_video",
    template: t2v,
    placedOn: t2v,
    media: {},
  },
  {
    mode: "i2va",
    target: "image_to_video",
    template: i2v,
    placedOn: i2v,
    media: { firstFrame: IMAGE_NODE },
  },
  {
    mode: "fl2va",
    target: "image_to_video",
    template: i2v,
    placedOn: i2v,
    media: { firstFrame: IMAGE_NODE, lastFrame: TAIL_NODE },
  },
  {
    mode: "l2va",
    target: "image_to_video",
    template: i2v,
    placedOn: i2v,
    media: { lastFrame: TAIL_NODE },
  },
  {
    mode: "ref2va",
    target: "reference_to_video",
    template: r2v,
    placedOn: r2v,
    media: {
      referenceImages: [IMAGE_NODE],
      referenceVideos: [],
      referenceAudios: [],
    },
  },
  {
    // More references than the served template ships a loader for: the extra loaders and the video
    // component node are the placement's own and feed the pack's registry.
    mode: "ref2va",
    target: "reference_to_video",
    template: r2v,
    placedOn: r2v,
    media: {
      referenceImages: [IMAGE_NODE, IMAGE_NODE],
      referenceVideos: [{ type: "LoadVideo", widgetValues: ["v.mp4"] }],
      referenceAudios: [{ type: "LoadAudio", widgetValues: ["a.mp3"] }],
    },
  },
];

/**
 * The shared fixtures carry no native duration source, which a served template does (a primitive that
 * drives the length through a math node). This adds the same seam, so the placement runs on the
 * fixtures without the pinned template files, which a clean checkout does not have.
 */
const innerLink = (
  id: number,
  from: number,
  to: number,
  slot: number,
): Json => ({
  id,
  origin_id: from,
  origin_slot: 0,
  target_id: to,
  target_slot: slot,
});
const durationNodes = (): Json[] => [
  {
    id: 111,
    type: "PrimitiveFloat",
    mode: 0,
    inputs: [],
    outputs: [{ name: "FLOAT", type: "FLOAT", links: [15] }],
    widgets_values: [2],
  },
  {
    id: 107,
    type: "ComfyMathExpression",
    mode: 0,
    inputs: [{ name: "values.a", type: "FLOAT", link: 15 }],
    outputs: [{ name: "INT", type: "INT", links: [16] }],
    widgets_values: ["a*24+1"],
  },
];
const withSeam = (template: Json, flat: boolean): Json => {
  const lengthInput = { name: "length", type: "INT", link: 16 };
  if (flat) {
    const nodes = template.nodes as Json[];
    const anchor = nodes.find((node) => node.id === 136)!;
    (anchor.inputs as Json[]).push(lengthInput);
    nodes.push(...durationNodes());
    (template.links as unknown[]).push(
      [15, 111, 0, 107, 0, "FLOAT"],
      [16, 107, 0, 136, 3, "INT"],
    );
    return template;
  }
  // The fixture's image nodes declare no output socket, which a served graph always does.
  for (const node of template.nodes as Json[])
    if (["LoadImage", "ImageScaleToTotalPixels"].includes(String(node.type)))
      node.outputs = [{ name: "IMAGE", type: "IMAGE", links: [] }];
  const definition = ((template.definitions as Json).subgraphs as Json[])[0]!;
  (definition.inputs as Json[]).push({ name: "value_1", type: "FLOAT" });
  const instance = (template.nodes as Json[]).find((node) => node.id === 105)!;
  (instance.widgets_values as unknown[]).push(2);
  const anchor = (definition.nodes as Json[]).find((node) => node.id === 104)!;
  const index = (anchor.inputs as Json[]).findIndex(
    (input) => input.name === "length",
  );
  (anchor.inputs as Json[])[index] = lengthInput;
  const nodes = durationNodes();
  // A served frame template drives its inner primitive from the promoted `value_1` input, which is the
  // socket the placement connects its own duration primitive to.
  const slot = (definition.inputs as Json[]).length - 1;
  (nodes[0]!.inputs as Json[]).push({
    name: "value",
    type: "FLOAT",
    widget: { name: "value" },
    link: 17,
  });
  // The served template reads its prompt from the promoted input; the fixture left that socket open.
  const prompt = (anchor.inputs as Json[]).find(
    (input) => input.name === "prompt",
  )!;
  prompt.link = 18;
  (definition.nodes as Json[]).push(...nodes);
  (definition.links as unknown[]).push(
    { ...innerLink(18, -10, 104, 3), origin_slot: 2 },
    { ...innerLink(17, -10, 111, 0), origin_slot: slot },
    innerLink(15, 111, 107, 0),
    innerLink(16, 107, 104, index),
  );
  return template;
};
const FIXTURES: Templates = {
  t2v: () => withSeam(frameTemplate(), false),
  i2v: () => withSeam(frameTemplate({ firstFrame: true }), false),
  r2v: () => withSeam(referenceTemplate(), true),
};
const PINNED: Templates = {
  t2v: () => pinned("video_minimax_h3_t2v"),
  i2v: () => pinned("video_minimax_h3_i2v"),
  r2v: () => pinned("video_minimax_h3_r2v"),
};

/**
 * The two sources of served templates. The pinned bytes exist only where the reference directory
 * does; the fixtures run everywhere.
 */
const SOURCES: readonly (readonly [string, Templates, boolean])[] = [
  ["fixture templates", FIXTURES, true],
  ["pinned template bytes", PINNED, existsSync(TEMPLATES)],
];

const place = (shape: Shape, durationSeconds = 5): Json =>
  spliceContextPipeline(shape.placedOn(), {
    taskMode: shape.mode,
    userIntent: "A red kite crosses the sky.",
    durationSeconds,
    media: shape.media as never,
  }).workflow as Json;

/** The Connect placement: the pack joins the user's own native canvas, which keeps its own nodes. */
const connect = (shape: Shape): Json =>
  spliceContextPipeline(shape.placedOn(), {
    taskMode: shape.mode,
    userIntent: "A red kite crosses the sky.",
    durationSeconds: 5,
    connect: true,
  }).workflow as Json;

const read = (shape: Shape, canvas: Json) =>
  readCanvasModelPatches(canvas, shape.template(), shape.target);

/** Every node list of a graph: the root, then each subgraph definition. */
const nodeLists = (graph: Json): Json[][] => [
  graph.nodes as Json[],
  ...(
    ((graph.definitions as Json | undefined)?.subgraphs as
      Json[] | undefined) ?? []
  ).map((definition) => definition.nodes as Json[]),
];

const ROW_Y: readonly PatchSpec[] = [
  { kind: "lora", name: "Abs-slider-Anima_dat8.safetensors", strength: 0.5 },
  { kind: "sigma_shift", video: 9.5, audio: 2.5 },
];
const ROW_Y_READ = [
  {
    kind: "lora",
    lora_name: "Abs-slider-Anima_dat8.safetensors",
    strength_model: 0.5,
  },
  { kind: "sigma_shift", shift_video: 9.5, shift_audio: 2.5 },
];

describe.each(SOURCES)("%s", (_source, templates, present) => {
  const SHAPES = shapesOf(templates);

  describe.runIf(present)(
    "a canvas the product places, with no node added by the user",
    () => {
      it.each(SHAPES)("reads no patch and no refusal for $mode", (shape) => {
        expect(read(shape, place(shape))).toEqual({
          status: "ready",
          patches: [],
          schedulerPatches: 0,
        });
      });

      it("holds the root duration primitive the served template does not", () => {
        // The tempting wrong simplification: drop the duration primitive from the placed canvas to make
        // the reading pass. The reading must pass with it, because the product places it.
        const shape = SHAPES[0]!;
        const canvas = place(shape);
        const primitives = nodeLists(canvas)
          .flat()
          .filter((node) => node.type === "PrimitiveFloat");
        expect(primitives.length).toBeGreaterThan(
          nodeLists(shape.template())
            .flat()
            .filter((node) => node.type === "PrimitiveFloat").length,
        );
        expect(read(shape, canvas).status).toBe("ready");
      });
    },
  );

  describe.runIf(present)(
    "a canvas the product places, with the patches of the carried-patches row added",
    () => {
      it.each(SHAPES)(
        "reads the two patches in canvas order, none through the scheduler, for $mode",
        (shape) => {
          const canvas = place(shape);
          insertPatches(canvas, ROW_Y);
          expect(read(shape, canvas)).toEqual({
            status: "ready",
            patches: ROW_Y_READ,
            schedulerPatches: 0,
          });
        },
      );

      it.each(SHAPES)(
        "still refuses an unknown node the user put on the model path for $mode",
        (shape) => {
          const canvas = place(shape);
          const [id] = insertPatches(canvas, [
            { kind: "lora", name: "a.safetensors", strength: 1 },
          ]);
          // The tempting wrong fix is to let the placed duration primitive stand for any node of its
          // class: an unrelated node of another class must stay refused.
          for (const list of nodeLists(canvas))
            for (const node of list)
              if (node.id === id) node.type = "ModelSamplingFlux";
          expect(read(shape, canvas)).toEqual({
            status: "refused",
            failure: "canvas_node_unsupported",
            failureNode: "ModelSamplingFlux",
          });
        },
      );
    },
  );

  describe.runIf(present)(
    "a canvas the product connects to the user's own graph",
    () => {
      it.each(
        // Connect takes the frames from the user's own anchor. The two-frame modes place on the same
        // template as `i2va`, and the sparse fixture has no first-frame edge inside its subgraph for
        // Connect to read, so `i2va` connects only on the pinned bytes.
        SHAPES.filter(
          (shape) =>
            shape.mode !== "fl2va" &&
            shape.mode !== "l2va" &&
            !(shape.mode === "i2va" && _source === "fixture templates"),
        ),
      )("reads no patch and no refusal for $mode", (shape) => {
        expect(read(shape, connect(shape))).toEqual({
          status: "ready",
          patches: [],
          schedulerPatches: 0,
        });
      });
    },
  );
});
