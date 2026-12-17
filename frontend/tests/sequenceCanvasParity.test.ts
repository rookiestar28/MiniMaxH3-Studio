import { describe, expect, it, vi } from "vitest";
import { resolveMaterializeRoute } from "../src/host/appModeRoutes";
import type { AppModeInputs } from "../src/host/appModeContract";
import type { CanvasParameters } from "../src/host/canvasParameters";
import type { Json } from "../src/host/templateGraphTopology";
import { preparedSequenceMediaFixture } from "./support/preparedSequenceMediaFixture";
import { sequenceTemplateFixture } from "./support/sequenceTemplateFixture";
import { compileSequenceWorkflow } from "./support/sequenceCompileFixture";

type Mode = AppModeInputs["task_mode"];
const square = ["1:1 (Square)", 0.4, 32];
const wide = ["16:9 (Widescreen)", 0.4, 32];
const names = ["aspect_ratio", "megapixels", "multiple"];
const nodes = (graph: Json) => graph.nodes as Json[];

// Independent fixtures model the two served native dimension seams, including named values.
function template(
  name: string,
  tuple = name.endsWith("i2v") ? square : wide,
): Json {
  const graph = sequenceTemplateFixture(name.endsWith("i2v") ? "i2va" : "t2va");
  const anchor = nodes(graph).find((node) => node.id === 3)!;
  // The official anchor keeps its prompt in the first widget slot, ahead of width and height.
  anchor.widgets_values = ["", 512, 512, 124];
  const inputs = anchor.inputs as Json[];
  for (const [index, key] of ["width", "height"].entries()) {
    const slot = inputs.findIndex((port) => port.name === key);
    inputs[slot]!.link = 24 + index;
    (graph.links as unknown[][]).push([24 + index, 27, index, 3, slot, "INT"]);
  }
  nodes(graph).push({
    id: 27,
    type: "ResolutionSelector",
    inputs: names.map((name) => ({
      name,
      type: name === "aspect_ratio" ? "COMBO" : "FLOAT",
      widget: { name },
      link: null,
    })),
    outputs: [
      { name: "width", type: "INT", links: [24] },
      { name: "height", type: "INT", links: [25] },
    ],
    widgets_values: [...tuple],
    widgets_values_named: Object.fromEntries(
      names.map((name, index) => [name, tuple[index]]),
    ),
  });
  graph.last_node_id = 27;
  graph.last_link_id = 25;
  return graph;
}

/** How one child is sized: from its size image, from the selector, or by literal numbers. */
function seam(graph: Json) {
  const compiled = compileSequenceWorkflow(graph, false).output as Record<
    string,
    { class_type: string; inputs: Record<string, unknown> }
  >;
  const anchor = Object.values(compiled).find(
    (node) => node.class_type === "MiniMaxH3ImageToVideo",
  )!;
  const width = anchor.inputs.width as [string, number] | undefined;
  if (!Array.isArray(width)) {
    const literal = nodes(graph).find(
      (node) => node.type === "MiniMaxH3ImageToVideo",
    )!;
    return {
      literal: (literal.widgets_values as unknown[]).slice(1, 3),
    };
  }
  const height = anchor.inputs.height as [string, number];
  expect(width).toEqual([height[0], 0]);
  expect(height[1]).toBe(1);
  const producer = compiled[width[0]]!;
  if (producer.class_type === "GetImageSize") {
    const scale = compiled[(producer.inputs.image as [string, number])[0]]!;
    let source = compiled[(scale.inputs.image as [string, number])[0]]!;
    const region = source.inputs.crop_region;
    if (source.class_type === "ImageCropV2")
      source = compiled[(source.inputs.image as [string, number])[0]]!;
    expect(source.class_type).toBe("LoadImage");
    return {
      image: source.inputs.image,
      region,
      scale: [
        scale.inputs.upscale_method,
        scale.inputs.megapixels,
        scale.inputs.resolution_steps,
      ],
    };
  }
  expect(producer.class_type).toBe("ResolutionSelector");
  return names.map((key) => producer.inputs[key]);
}

async function resolve(
  task: Mode,
  parent: "fl2va" | "l2va" | "i2va",
  duration = 6,
  load = vi.fn(async (name: string) => template(name)),
  cropped = false,
  canvas: CanvasParameters = {},
) {
  const fixture = preparedSequenceMediaFixture(task, parent, cropped);
  const inputs = fixture.inputs;
  // Where the canvas carries the size the chain binds no size image, as the backend does: each
  // child keeps its own frames only.
  const carries =
    canvas.aspect_ratio !== undefined || canvas.width !== undefined;
  const ownRoles = {
    t2va: [],
    i2va: ["first_frame"],
    l2va: ["last_frame"],
    fl2va: ["first_frame", "last_frame"],
    ref2va: [],
  }[task] as readonly string[];
  const own = (fixture.prepared.bindings?.entries ?? []).filter((row) =>
    ownRoles.includes(row.role),
  );
  const prepared = carries
    ? {
        ...fixture.prepared,
        bindings:
          own.length === 0
            ? null
            : { ...fixture.prepared.bindings!, entries: own },
        geometryDonorAssetId: null,
        canvasParameters: canvas,
      }
    : { ...fixture.prepared, canvasParameters: canvas };
  const definitions = cropped
    ? {
        ImageCropV2: {
          nodeData: {
            name: "ImageCropV2",
            input: {
              required: { image: ["IMAGE"], crop_region: ["BOUNDING_BOX"] },
            },
          },
        },
      }
    : undefined;
  const result = await resolveMaterializeRoute(
    { nodes: [], links: [] },
    { ...inputs, duration_milliseconds: duration * 1000 },
    {
      signal: undefined,
      artifactScope: undefined,
      preparedCanonicalPrompt: undefined,
      loadTemplate: load,
      readNodeDefinitions: () => definitions,
      nodeDefinitionReadinessReached: () => cropped,
      admitted: { status: "admitted" },
      preparedSequenceMedia: prepared,
      canvasParameters: canvas,
    },
  );
  return result.candidateWorkflow as Json;
}

const frameImage = (role: "first" | "last") => ({
  image: `synthetic/${role}_frame.png`,
  region: undefined,
  scale: ["nearest-exact", 0.8, 32],
});

describe("one size for every segment of a longer video", () => {
  it("fl2va sizes every child from the first segment's first frame", async () => {
    const graphs = await Promise.all(
      (["i2va", "t2va", "l2va"] as const).map((task, index) =>
        resolve(task, "fl2va", [10, 10, 6][index]),
      ),
    );
    expect(graphs.map(seam)).toEqual([
      frameImage("first"),
      frameImage("first"),
      frameImage("first"),
    ]);
  });

  it.each([
    ["l2va-reviewed-19", [6, 13]],
    ["l2va-fixed-18", [10, 8]],
  ] as const)(
    "%s sizes its opening T2VA child from the film's last frame",
    async (_row, durations) => {
      const graphs = await Promise.all(
        (["t2va", "l2va"] as const).map((task, index) =>
          resolve(task, "l2va", durations[index]),
        ),
      );
      expect(graphs.map(seam)).toEqual([
        frameImage("last"),
        frameImage("last"),
      ]);
    },
  );

  it("i2va-cropped-10 keeps the same retained crop and source sizing for both children", async () => {
    const graphs = await Promise.all(
      (["i2va", "t2va"] as const).map((task) =>
        resolve(task, "i2va", 5, undefined, true),
      ),
    );
    expect(seam(graphs[0]!)).toEqual(seam(graphs[1]!));
    expect(seam(graphs[0]!)).toMatchObject({
      image: "synthetic/first_frame.png",
      region: { x: 16, y: 32, width: 96, height: 64 },
    });
    const middle = nodes(graphs[1]!).find(
      (node) => node.type === "MiniMaxH3ImageToVideo",
    )!;
    expect(
      (middle.inputs as Json[]).find((port) => port.name === "first_frame")
        ?.link,
    ).toBeNull();
  });

  it.each([
    [{ aspect_ratio: "4:3 (Standard)" }, ["4:3 (Standard)", 0.8, 32]],
    [
      { aspect_ratio: "4:3 (Standard)", megapixels: 0.7, multiple: 64 },
      ["4:3 (Standard)", 0.7, 64],
    ],
    [{ width: 960, height: 544 }, { literal: [960, 544] }],
  ] as const)(
    "gives every frame child the size the user chose: %o",
    async (canvas, expected) => {
      const graphs = await Promise.all(
        (["i2va", "t2va", "l2va"] as const).map((task) =>
          resolve(task, "fl2va", 6, undefined, false, canvas),
        ),
      );
      expect(graphs.map(seam)).toEqual([expected, expected, expected]);
    },
  );

  it("sizes a single-segment FL2VA sequence from its first frame", async () => {
    expect(seam(await resolve("fl2va", "fl2va"))).toEqual(frameImage("first"));
  });

  it("sizes a text-only sequence child at the default and changes nothing else", async () => {
    const authored = template("video_minimax_h3_t2v");
    const before = structuredClone(authored);
    const options = {
      signal: undefined,
      artifactScope: undefined,
      preparedCanonicalPrompt: undefined,
      loadTemplate: vi.fn(async () => authored),
      readNodeDefinitions: () => undefined,
      nodeDefinitionReadinessReached: () => false,
      admitted: { status: "admitted" as const },
    };
    const { inputs } = preparedSequenceMediaFixture("t2va", "fl2va");
    const route = async (canvasParameters?: CanvasParameters) =>
      (
        await resolveMaterializeRoute({ nodes: [], links: [] }, inputs, {
          ...options,
          ...(canvasParameters === undefined ? {} : { canvasParameters }),
        })
      ).candidateWorkflow as Json;
    const child = await route({});
    const control = await route();
    expect(seam(child)).toEqual(["16:9 (Widescreen)", 0.6, 32]);
    // A single placed graph takes the same default size.
    expect(seam(control)).toEqual(["16:9 (Widescreen)", 0.6, 32]);
    const others = (graph: Json) =>
      nodes(graph).filter((node) => node.type !== "ResolutionSelector");
    expect(others(child)).toEqual(others(control));
    expect(authored).toEqual(before);
  });

  it("standalone T2VA performs no parent lookup and takes the default size", async () => {
    const load = vi.fn(async (name: string) => template(name));
    const options = {
      signal: undefined,
      artifactScope: undefined,
      preparedCanonicalPrompt: undefined,
      loadTemplate: load,
      readNodeDefinitions: () => undefined,
      nodeDefinitionReadinessReached: () => false,
      admitted: { status: "admitted" as const },
    };
    const { inputs } = preparedSequenceMediaFixture("t2va", "fl2va");
    const graph = (
      await resolveMaterializeRoute({ nodes: [], links: [] }, inputs, options)
    ).candidateWorkflow as Json;
    expect(seam(graph)).toEqual(["16:9 (Widescreen)", 0.6, 32]);
    expect(load.mock.calls).toEqual([["video_minimax_h3_t2v"]]);
  });

  it("loads only the child's own template for a frame parent's T2VA child", async () => {
    const load = vi.fn(async (name: string) => template(name));
    await resolve("t2va", "fl2va", 10, load);
    expect(load.mock.calls).toEqual([["video_minimax_h3_t2v"]]);
  });

  it.each(["width", "height"])(
    "refuses a frame child whose template has no %s seam to size",
    async (side) => {
      const broken = template("video_minimax_h3_t2v");
      const anchor = nodes(broken).find((node) => node.id === 3)!;
      anchor.inputs = (anchor.inputs as Json[]).filter(
        (port) => port.name !== side,
      );
      broken.links = (broken.links as unknown[][]).filter(
        (edge) => edge[0] !== (side === "width" ? 24 : 25),
      );
      await expect(
        resolve(
          "t2va",
          "fl2va",
          10,
          vi.fn(async () => broken),
        ),
      ).rejects.toMatchObject({ code: "incompatible_seam" });
    },
  );
});
