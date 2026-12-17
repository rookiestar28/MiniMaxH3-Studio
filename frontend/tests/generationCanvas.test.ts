import { describe, expect, it } from "vitest";

import { readGenerationCanvas } from "../src/host/generationCanvas";
import { MODE_TEMPLATE } from "../src/host/templateGraphTopology";
import {
  frameTemplate,
  nodeOfType,
  referenceTemplate,
  setWidget,
} from "./support/canvasTemplateFixture";

type Json = Record<string, unknown>;

const served: Readonly<Record<string, () => Json>> = {
  [MODE_TEMPLATE.t2va!]: () => frameTemplate({ firstFrame: false }),
  [MODE_TEMPLATE.i2va!]: () => frameTemplate({ firstFrame: true }),
  [MODE_TEMPLATE.ref2va!]: () => referenceTemplate(),
};
const loadTemplate = async (name: string) => served[name]!();

const read = (
  canvas: Json,
  taskMode = "ref2va",
  continuousJoins = false,
): ReturnType<typeof readGenerationCanvas> =>
  readGenerationCanvas(
    { status: "ready", value: canvas },
    { taskMode, continuousJoins },
    loadTemplate,
  );

const changed = (type: string, index: number, value: unknown): Json => {
  const graph = referenceTemplate();
  setWidget(graph, type, index, value);
  return graph;
};

const retyped = (from: string, to: string): Json => {
  const graph = referenceTemplate();
  nodeOfType(graph, from).type = to;
  return graph;
};

/** The reference template with the size typed on the anchor itself. */
const explicit = (width: number, height: number): Json => {
  const graph = referenceTemplate();
  const anchor = nodeOfType(graph, "MiniMaxH3ReferenceToVideo");
  anchor.inputs = [{ name: "clip", type: "CLIP", link: 1 }];
  anchor.widgets_values = ["", width, height, 124, "match"];
  return graph;
};

describe("the canvas settings a longer video starts with", () => {
  it("takes every default where the canvas cannot be serialized", async () => {
    await expect(
      readGenerationCanvas(
        { status: "unavailable" },
        { taskMode: "ref2va", continuousJoins: true },
        loadTemplate,
      ),
    ).resolves.toEqual({ status: "ready", values: {} });
  });

  it("takes every default from a canvas with no native H3 node", async () => {
    await expect(read({ nodes: [], links: [] })).resolves.toEqual({
      status: "ready",
      values: {},
    });
  });

  it.each(["t2va", "ref2va"])(
    "keeps nothing from the untouched %s template",
    async (taskMode) => {
      const template = served[MODE_TEMPLATE[taskMode]!]!();
      await expect(read(template, taskMode, true)).resolves.toEqual({
        status: "ready",
        values: {},
      });
    },
  );

  it("keeps what the user set", async () => {
    await expect(read(changed("KSamplerSelect", 0, "euler"))).resolves.toEqual({
      status: "ready",
      values: { sampler_name: "euler" },
    });
  });

  it.each([
    [
      "another sampler node",
      retyped("SamplerCustomAdvanced", "KSampler"),
      "canvas_sampling_unreadable",
      "KSampler",
    ],
    [
      "a custom node driving the size",
      retyped("ResolutionSelector", "CustomResolution"),
      "canvas_size_unreadable",
      "CustomResolution",
    ],
    [
      "a seed past what JavaScript holds",
      changed("RandomNoise", 0, 2 ** 60),
      "canvas_seed_unsupported",
      "RandomNoise",
    ],
  ])("refuses %s, naming the node", async (_name, canvas, failure, node) => {
    await expect(read(canvas)).resolves.toEqual({
      status: "refused",
      failure,
      failureNode: node,
    });
  });

  it("refuses two H3 nodes of one family that disagree", async () => {
    const graph = referenceTemplate();
    const anchor = nodeOfType(graph, "MiniMaxH3ReferenceToVideo");
    (graph.nodes as Json[]).push({ ...anchor, id: 700, inputs: [] });
    await expect(read(graph)).resolves.toEqual({
      status: "refused",
      failure: "canvas_values_ambiguous",
      failureNode: "MiniMaxH3ReferenceToVideo",
    });
  });

  // A continuous join carries at most 1344 x 768; at 16:9 that is 0.98 MP.
  it.each([
    [0.98, "ready"],
    [1, "refused"],
  ])("judges %f MP against the join capture bound", async (size, status) => {
    const canvas = changed("ResolutionSelector", 1, size);
    const joined = await read(canvas, "ref2va", true);
    expect(joined.status).toBe(status);
    if (joined.status === "refused")
      expect(joined).toEqual({
        status: "refused",
        failure: "canvas_size_too_large",
        failureNode: "ResolutionSelector",
      });
    await expect(read(canvas, "ref2va", false)).resolves.toEqual({
      status: "ready",
      values: { megapixels: size },
    });
  });

  it("judges a typed width and height by their own area", async () => {
    await expect(read(explicit(1344, 768), "ref2va", true)).resolves.toEqual({
      status: "ready",
      values: { width: 1344, height: 768 },
    });
    await expect(read(explicit(1376, 768), "ref2va", true)).resolves.toEqual({
      status: "refused",
      failure: "canvas_size_too_large",
      failureNode: "MiniMaxH3ReferenceToVideo",
    });
  });

  it("refuses when the official template cannot be read", async () => {
    await expect(
      readGenerationCanvas(
        { status: "ready", value: referenceTemplate() },
        { taskMode: "ref2va", continuousJoins: false },
        async () => {
          throw new Error("offline");
        },
      ),
    ).resolves.toEqual({
      status: "refused",
      failure: "canvas_template_unavailable",
      failureNode: null,
    });
  });
});
