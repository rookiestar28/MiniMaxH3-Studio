import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  readCanvasParameters,
  userCanvasParameters,
  type CanvasParameters,
} from "../src/host/canvasParameters";
import { segmentSeed } from "../src/host/segmentSeed";
import { spliceContextPipeline } from "../src/host/templateMaterialization";
import {
  MODE_TEMPLATE,
  type ModeFamily,
} from "../src/host/templateGraphTopology";
import {
  REFERENCE_TEMPLATE_SEED,
  SUBGRAPH_ID,
  frameTemplate,
  nodeOfType,
  referenceTemplate,
  setWidget,
} from "./support/canvasTemplateFixture";

type Json = Record<string, unknown>;

const IMAGE: ModeFamily = "image_to_video";
const REFERENCE: ModeFamily = "reference_to_video";

const templateFor = (family: "t2v" | "i2v" | "r2v"): Json =>
  family === "r2v"
    ? referenceTemplate()
    : frameTemplate({ firstFrame: family === "i2v" });

/** What the user changed on `canvas`, against the served template of its own family. */
function userValues(
  canvas: Json,
  family: ModeFamily = IMAGE,
): CanvasParameters {
  const reading = readCanvasParameters(canvas, family)!;
  return userCanvasParameters(reading, {
    canvas,
    template: templateFor(reading.family),
    frameParentTemplate: templateFor("i2v"),
  });
}

const managed = (graph: Json): Json => {
  setWidget(
    graph,
    "SaveVideo",
    0,
    `video/h3-context/managed.${"a".repeat(32)}/0123456789abcdef`,
  );
  return graph;
};

/** Bind the frame template's size to the first frame, as the product's i2va route does. */
function frameBound(megapixels: number, steps = 32): Json {
  const graph = frameTemplate({ firstFrame: true });
  const nodes = graph.nodes as Json[];
  const scale = nodeOfType(graph, "ImageScaleToTotalPixels");
  scale.widgets_values = ["nearest-exact", megapixels, steps];
  scale.inputs = [{ name: "image", type: "IMAGE", link: 30 }];
  nodes.push({
    id: 120,
    type: "GetImageSize",
    mode: 0,
    widgets_values: [],
    inputs: [{ name: "image", type: "IMAGE", link: 31 }],
    outputs: [],
  });
  const links = graph.links as unknown[][];
  links.splice(0, 2);
  links.push([30, 114, 0, 119, 0], [31, 119, 0, 120, 0]);
  links.push([1, 120, 0, 105, 2], [2, 120, 1, 105, 3]);
  return graph;
}

describe("reading the canvas", () => {
  it("reads nothing when the canvas has no native H3 node", () => {
    expect(readCanvasParameters({ nodes: [], links: [] }, IMAGE)).toBeNull();
  });

  it("reads every carried value of a frame template through its subgraph", () => {
    const reading = readCanvasParameters(frameTemplate(), IMAGE)!;
    expect(reading.family).toBe("t2v");
    expect(reading.sizeSource).toBe("selector");
    expect(reading.problems).toEqual([]);
    expect(reading.values).toEqual({
      sampler_name: "res_multistep",
      scheduler: "simple",
      denoise: 1,
      noise_seed: 1,
      aspect_ratio: "16:9 (Widescreen)",
      megapixels: 0.4,
      multiple: 32,
      weight_dtype: "default",
      clip_device: "default",
    });
  });

  it("reads the flat reference template, with its reference image size", () => {
    const reading = readCanvasParameters(referenceTemplate(), REFERENCE)!;
    expect(reading.family).toBe("r2v");
    expect(reading.problems).toEqual([]);
    expect(reading.values).toMatchObject({
      noise_seed: REFERENCE_TEMPLATE_SEED,
      ref_image_size: "match",
      megapixels: 0.4,
    });
  });

  it("takes a linked first frame as the image family", () => {
    const reading = readCanvasParameters(
      frameTemplate({ firstFrame: true }),
      IMAGE,
    )!;
    expect(reading.family).toBe("i2v");
  });

  it("reads the promoted value on the instance, not the inner widget", () => {
    const graph = frameTemplate();
    setWidget(graph, SUBGRAPH_ID, 3, 4242);
    expect(readCanvasParameters(graph, IMAGE)!.values.noise_seed).toBe(4242);
  });

  it("reads the named copy of a widget before the positional one", () => {
    const graph = frameTemplate();
    nodeOfType(graph, "KSamplerSelect").widgets_values_named = {
      sampler_name: "euler",
    };
    expect(readCanvasParameters(graph, IMAGE)!.values.sampler_name).toBe(
      "euler",
    );
  });

  it("reads a frame binding's scale values as the size", () => {
    const reading = readCanvasParameters(frameBound(1.1, 16), IMAGE)!;
    expect(reading.sizeSource).toBe("frame");
    expect(reading.values).toMatchObject({
      megapixels: 1.1,
      multiple: 16,
      upscale_method: "nearest-exact",
    });
    expect(reading.values).not.toHaveProperty("aspect_ratio");
  });

  it("reads unlinked width and height as explicit sizes", () => {
    const graph = referenceTemplate();
    const anchor = nodeOfType(graph, "MiniMaxH3ReferenceToVideo");
    anchor.inputs = [{ name: "clip", type: "CLIP", link: 1 }];
    anchor.widgets_values = ["", 960, 544, 124, "max"];
    const reading = readCanvasParameters(graph, REFERENCE)!;
    expect(reading.sizeSource).toBe("explicit");
    expect(reading.values).toMatchObject({
      width: 960,
      height: 544,
      ref_image_size: "max",
    });
  });

  it("reads the target family when the canvas holds both", () => {
    const graph = referenceTemplate();
    const frame = frameTemplate();
    (graph.nodes as Json[]).push(
      ...(frame.nodes as Json[])
        .filter((entry) => entry.type === SUBGRAPH_ID)
        .map((entry) => ({ ...entry, id: 500, inputs: [] })),
    );
    graph.definitions = frame.definitions;
    expect(readCanvasParameters(graph, IMAGE)!.family).toBe("t2v");
    expect(readCanvasParameters(graph, REFERENCE)!.family).toBe("r2v");
  });

  it("reports two anchors of one family that disagree", () => {
    const graph = referenceTemplate();
    const nodes = graph.nodes as Json[];
    const anchor = nodeOfType(graph, "MiniMaxH3ReferenceToVideo");
    nodes.push({ ...anchor, id: 700, inputs: [] });
    expect(readCanvasParameters(graph, REFERENCE)!.problems).toEqual([
      { area: "anchor", nodeType: "MiniMaxH3ReferenceToVideo" },
    ]);
  });

  it.each([2, 4])("ignores an anchor in node mode %i", (mode) => {
    const graph = referenceTemplate();
    nodeOfType(graph, "MiniMaxH3ReferenceToVideo").mode = mode;
    expect(readCanvasParameters(graph, REFERENCE)).toBeNull();
  });
});

describe("what the reader cannot read", () => {
  const problemsOf = (graph: Json) =>
    readCanvasParameters(graph, REFERENCE)!.problems;

  it("names another sampler node", () => {
    const graph = referenceTemplate();
    nodeOfType(graph, "SamplerCustomAdvanced").type = "KSampler";
    expect(problemsOf(graph)).toEqual([
      { area: "sampling", nodeType: "KSampler" },
    ]);
  });

  it("names another guider", () => {
    const graph = referenceTemplate();
    nodeOfType(graph, "BasicGuider").type = "CFGGuider";
    expect(problemsOf(graph)).toEqual([
      { area: "sampling", nodeType: "CFGGuider" },
    ]);
  });

  it("names another source of the sigmas", () => {
    const graph = referenceTemplate();
    nodeOfType(graph, "BasicScheduler").type = "KarrasScheduler";
    expect(problemsOf(graph)).toEqual([
      { area: "sampling", nodeType: "KarrasScheduler" },
    ]);
  });

  it("names a node that drives the size", () => {
    const graph = referenceTemplate();
    nodeOfType(graph, "ResolutionSelector").type = "CustomResolution";
    const reading = readCanvasParameters(graph, REFERENCE)!;
    expect(reading.problems).toEqual([
      { area: "size", nodeType: "CustomResolution" },
    ]);
    expect(reading.sizeSource).toBe("unknown");
    expect(reading.values.sampler_name).toBe("res_multistep");
  });

  it("refuses a seed JavaScript cannot hold exactly", () => {
    const graph = referenceTemplate();
    setWidget(graph, "RandomNoise", 0, 2 ** 60);
    const reading = readCanvasParameters(graph, REFERENCE)!;
    expect(reading.problems).toEqual([
      { area: "seed", nodeType: "RandomNoise" },
    ]);
    expect(reading.values).not.toHaveProperty("noise_seed");
  });
});

describe("only the user's values are kept", () => {
  it.each(["t2v", "i2v", "r2v"] as const)(
    "keeps nothing from the untouched %s template",
    (family) => {
      expect(
        userValues(templateFor(family), family === "r2v" ? REFERENCE : IMAGE),
      ).toEqual({});
    },
  );

  it("keeps every value that differs from the template", () => {
    const graph = referenceTemplate();
    setWidget(graph, "KSamplerSelect", 0, "euler");
    setWidget(graph, "BasicScheduler", 0, "beta");
    setWidget(graph, "BasicScheduler", 2, 0.8);
    setWidget(graph, "RandomNoise", 0, 99);
    setWidget(graph, "ResolutionSelector", 1, 0.42);
    setWidget(graph, "UNETLoader", 1, "fp8_e4m3fn");
    setWidget(graph, "CLIPLoader", 2, "cpu");
    setWidget(graph, "MiniMaxH3ReferenceToVideo", 4, "max");
    expect(userValues(graph, REFERENCE)).toEqual({
      sampler_name: "euler",
      scheduler: "beta",
      denoise: 0.8,
      noise_seed: 99,
      megapixels: 0.42,
      weight_dtype: "fp8_e4m3fn",
      clip_device: "cpu",
      ref_image_size: "max",
    });
  });

  it("never carries the step count or a model file", () => {
    const graph = referenceTemplate();
    setWidget(graph, "BasicScheduler", 1, 8);
    setWidget(graph, "UNETLoader", 0, "other.safetensors");
    expect(userValues(graph, REFERENCE)).toEqual({});
  });

  it("treats the product's own 0.6 MP as unset", () => {
    const graph = frameTemplate();
    setWidget(graph, "ResolutionSelector", 1, 0.6);
    expect(userValues(graph)).toEqual({});
  });

  it.each([0.8, 0.9])("treats a frame binding at %f MP as unset", (scale) => {
    expect(userValues(frameBound(scale))).toEqual({});
  });

  it("does not judge a frame binding by the selector's template value", () => {
    expect(userValues(frameBound(0.4))).toEqual({ megapixels: 0.4 });
  });

  it("keeps a frame binding the user resized", () => {
    expect(userValues(frameBound(1.1, 16))).toEqual({
      megapixels: 1.1,
      multiple: 16,
    });
  });

  it.each([1, 63])(
    "treats the reference template seed plus %i segment offsets as unset",
    (index) => {
      const graph = referenceTemplate();
      setWidget(
        graph,
        "RandomNoise",
        0,
        segmentSeed(REFERENCE_TEMPLATE_SEED, index),
      );
      expect(userValues(graph, REFERENCE)).toEqual({});
    },
  );

  it("treats the frame parent's aspect as placed only in a segment graph", () => {
    const placed = frameTemplate();
    setWidget(placed, "ResolutionSelector", 0, "1:1 (Square)");
    expect(userValues(placed)).toEqual({ aspect_ratio: "1:1 (Square)" });
    expect(userValues(managed(placed))).toEqual({});
  });

  it("keeps explicit sizes even where they equal the node default", () => {
    const graph = referenceTemplate();
    nodeOfType(graph, "MiniMaxH3ReferenceToVideo").inputs = [
      { name: "clip", type: "CLIP", link: 1 },
    ];
    expect(userValues(graph, REFERENCE)).toEqual({
      width: 1344,
      height: 768,
    });
  });
});

const TEMPLATES = join(
  resolve(dirname(fileURLToPath(import.meta.url)), "..", ".."),
  "reference",
  "rm02",
  "official",
  "workflow_templates",
  "templates",
);

describe.runIf(existsSync(TEMPLATES))(
  "against the pinned template bytes",
  () => {
    const pinned = (name: string): Json =>
      JSON.parse(readFileSync(join(TEMPLATES, `${name}.json`), "utf8")) as Json;
    const IMAGE_NODE = { type: "LoadImage", widgetValues: ["a.png", "image"] };
    const TAIL_NODE = { type: "LoadImage", widgetValues: ["b.png", "image"] };
    const media: Record<string, object> = {
      t2va: {},
      i2va: { firstFrame: IMAGE_NODE },
      fl2va: { firstFrame: IMAGE_NODE, lastFrame: TAIL_NODE },
      l2va: { lastFrame: TAIL_NODE },
      ref2va: {
        referenceImages: [IMAGE_NODE],
        referenceVideos: [],
        referenceAudios: [],
      },
    };
    const familyOf = (mode: string): ModeFamily =>
      mode === "ref2va" ? REFERENCE : IMAGE;

    it.each(["video_minimax_h3_t2v", "video_minimax_h3_i2v"])(
      "reads %s with no problem",
      (name) => {
        const reading = readCanvasParameters(pinned(name), IMAGE)!;
        expect(reading.problems).toEqual([]);
        expect(reading.sizeSource).toBe("selector");
        expect(reading.values).toMatchObject({
          sampler_name: "res_multistep",
          scheduler: "simple",
          denoise: 1,
          megapixels: 0.4,
          multiple: 32,
        });
      },
    );

    it("reads the reference template with no problem", () => {
      const reading = readCanvasParameters(
        pinned("video_minimax_h3_r2v"),
        REFERENCE,
      )!;
      expect(reading.problems).toEqual([]);
      expect(reading.values).toMatchObject({
        sampler_name: "res_multistep",
        ref_image_size: "match",
      });
    });

    it.each(["t2va", "i2va", "fl2va", "l2va", "ref2va"])(
      "finds no user value in the graph the product places for %s",
      (mode) => {
        const spliced = spliceContextPipeline(pinned(MODE_TEMPLATE[mode]!), {
          taskMode: mode,
          userIntent: "A red kite crosses the sky.",
          durationSeconds: 5.167,
          media: media[mode] as never,
        }).workflow as Json;
        const reading = readCanvasParameters(spliced, familyOf(mode))!;
        expect(reading.problems).toEqual([]);
        // Every frame mode is placed with the frame binding.
        expect(reading.sizeSource).toBe(
          ["i2va", "l2va", "fl2va"].includes(mode) ? "frame" : "selector",
        );
        expect(
          userCanvasParameters(reading, {
            canvas: spliced,
            template: pinned(MODE_TEMPLATE[mode]!),
            frameParentTemplate: pinned("video_minimax_h3_i2v"),
          }),
        ).toEqual({});
      },
    );
  },
);
