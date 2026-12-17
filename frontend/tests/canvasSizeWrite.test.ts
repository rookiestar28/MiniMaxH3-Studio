import { describe, expect, it, vi } from "vitest";

import { sizeUnsetCanvas } from "../src/host/canvasSizeWrite";

type Json = Record<string, unknown>;

const ANCHOR = 3;
const SELECTOR = 7;
const FIRST = 11;
const LAST = 12;

type Shape = Readonly<{
  reference?: boolean;
  frames?: readonly ("first_frame" | "last_frame")[];
  aspect?: string;
  megapixels?: number;
  /** `width` and `height` as widgets on the H3 node: no selector drives them. */
  explicit?: boolean;
  /** The unused scale and size pair the official frame template carries. */
  dormant?: boolean;
}>;

/** A flat canvas: one H3 node, its size source and its frame loaders. */
function canvas(shape: Shape = {}): Json {
  const aspect = shape.aspect ?? "1:1 (Square)";
  const megapixels = shape.megapixels ?? 0.4;
  const links: unknown[][] = [];
  let linkId = 0;
  const output = (name: string, type: string) => ({
    name,
    type,
    links: [] as number[],
  });
  const anchor: Json = {
    id: ANCHOR,
    type: shape.reference
      ? "MiniMaxH3ReferenceToVideo"
      : "MiniMaxH3ImageToVideo",
    pos: [0, 0],
    inputs: [
      { name: "width", type: "INT", link: null },
      { name: "height", type: "INT", link: null },
      { name: "first_frame", type: "IMAGE", link: null },
      { name: "last_frame", type: "IMAGE", link: null },
    ],
    outputs: [],
    widgets_values: ["a kite", 1344, 768, 124],
  };
  const selector: Json = {
    id: SELECTOR,
    type: "ResolutionSelector",
    inputs: [],
    outputs: [output("width", "INT"), output("height", "INT")],
    widgets_values: [aspect, megapixels, 32],
    widgets_values_named: {
      aspect_ratio: aspect,
      megapixels,
      multiple: 32,
    },
  };
  const nodes: Json[] = [anchor];
  const wire = (
    source: Json,
    slot: number,
    target: Json,
    name: string,
    type: string,
  ) => {
    const inputs = target.inputs as Json[];
    const index = inputs.findIndex((input) => input.name === name);
    linkId += 1;
    inputs[index]!.link = linkId;
    ((source.outputs as Json[])[slot]!.links as number[]).push(linkId);
    links.push([linkId, source.id, slot, target.id, index, type]);
  };
  if (shape.explicit !== true) {
    nodes.push(selector);
    wire(selector, 0, anchor, "width", "INT");
    wire(selector, 1, anchor, "height", "INT");
  }
  for (const role of shape.frames ?? []) {
    const loader: Json = {
      id: role === "first_frame" ? FIRST : LAST,
      type: "LoadImage",
      inputs: [],
      outputs: [output("IMAGE", "IMAGE")],
      widgets_values: [`${role}.png`, "image"],
    };
    nodes.push(loader);
    wire(loader, 0, anchor, role, "IMAGE");
  }
  if (shape.dormant === true) {
    const scale: Json = {
      id: 19,
      type: "ImageScaleToTotalPixels",
      inputs: [{ name: "image", type: "IMAGE", link: null }],
      outputs: [output("IMAGE", "IMAGE")],
      widgets_values: ["nearest-exact", 1, 32],
    };
    const size: Json = {
      id: 20,
      type: "GetImageSize",
      inputs: [{ name: "image", type: "IMAGE", link: null }],
      outputs: [
        output("width", "INT"),
        output("height", "INT"),
        output("batch_size", "INT"),
      ],
    };
    nodes.push(scale, size);
    wire(scale, 0, size, "image", "IMAGE");
  }
  return { nodes, links, last_node_id: 20, last_link_id: linkId };
}

/** The served templates carry the values a user has not touched: 1:1 for i2v, 16:9 otherwise. */
const templates = () =>
  vi.fn(async (name: string) =>
    name.endsWith("_i2v")
      ? canvas({ frames: ["first_frame"] })
      : canvas({
          reference: name.endsWith("_r2v"),
          aspect: "16:9 (Widescreen)",
        }),
  );

const node = (graph: unknown, id: number) =>
  ((graph as Json).nodes as Json[]).find((entry) => entry.id === id)!;

const ofType = (graph: unknown, type: string) =>
  ((graph as Json).nodes as Json[]).filter((entry) => entry.type === type);

/** The id of the node that feeds input `name` of `target`. */
function origin(graph: unknown, target: Json, name: string): unknown {
  const link = (target.inputs as Json[]).find(
    (input) => input.name === name,
  )!.link;
  return ((graph as Json).links as unknown[][]).find(
    (edge) => edge[0] === link,
  )?.[1];
}

/** The scale node and the loader that the H3 node's size now comes from. */
function binding(graph: unknown) {
  const anchor = node(graph, ANCHOR);
  const size = node(graph, Number(origin(graph, anchor, "width")));
  expect(size.type).toBe("GetImageSize");
  expect(origin(graph, anchor, "height")).toBe(size.id);
  const scale = node(graph, Number(origin(graph, size, "image")));
  expect(scale.type).toBe("ImageScaleToTotalPixels");
  return { scale, frame: origin(graph, scale, "image") };
}

describe("an unset size on a canvas route", () => {
  it.each([
    ["t2va", canvas({ aspect: "16:9 (Widescreen)" })],
    ["ref2va", canvas({ reference: true, aspect: "16:9 (Widescreen)" })],
  ])("raises the template's megapixels for %s", async (mode, graph) => {
    const before = structuredClone(graph);

    const sized = await sizeUnsetCanvas(graph, mode, ANCHOR, templates());

    expect(node(sized, SELECTOR).widgets_values).toEqual([
      "16:9 (Widescreen)",
      0.6,
      32,
    ]);
    expect(node(sized, SELECTOR).widgets_values_named).toMatchObject({
      megapixels: 0.6,
    });
    expect(graph).toEqual(before);
  });

  it("leaves the user's megapixels as they are", async () => {
    const graph = canvas({ aspect: "16:9 (Widescreen)", megapixels: 0.98 });

    expect(await sizeUnsetCanvas(graph, "t2va", ANCHOR, templates())).toBe(
      graph,
    );
  });

  it.each([
    ["i2va", ["first_frame"], FIRST],
    ["l2va", ["last_frame"], LAST],
    ["fl2va", ["first_frame", "last_frame"], FIRST],
  ] as const)(
    "rewires %s to the frame it takes its size from",
    async (mode, frames, loader) => {
      const sized = await sizeUnsetCanvas(
        canvas({ frames }),
        mode,
        ANCHOR,
        templates(),
      );

      const { scale, frame } = binding(sized);
      expect(frame).toBe(loader);
      expect(scale.widgets_values).toEqual(["nearest-exact", 0.8, 32]);
      // The selector stays, unlinked: a canvas route never deletes a user's node.
      expect(node(sized, SELECTOR).widgets_values).toEqual([
        "1:1 (Square)",
        0.4,
        32,
      ]);
      for (const output of node(sized, SELECTOR).outputs as Json[])
        expect(output.links).toEqual([]);
      const state = sized as Json;
      expect(state.last_node_id).toBe(22);
      for (const edge of state.links as unknown[][])
        expect(state.last_link_id).toBeGreaterThanOrEqual(edge[0] as number);
    },
  );

  it("takes the user's megapixels into the frame binding", async () => {
    const sized = await sizeUnsetCanvas(
      canvas({ frames: ["first_frame"], megapixels: 0.98 }),
      "i2va",
      ANCHOR,
      templates(),
    );

    expect(binding(sized).scale.widgets_values).toEqual([
      "nearest-exact",
      0.98,
      32,
    ]);
  });

  it("uses the unused scale pair the canvas already has", async () => {
    const sized = await sizeUnsetCanvas(
      canvas({ frames: ["first_frame"], dormant: true }),
      "i2va",
      ANCHOR,
      templates(),
    );

    expect(ofType(sized, "ImageScaleToTotalPixels")).toHaveLength(1);
    expect(ofType(sized, "GetImageSize")).toHaveLength(1);
    const { scale, frame } = binding(sized);
    expect(scale.id).toBe(19);
    expect(frame).toBe(FIRST);
    expect(scale.widgets_values).toEqual(["nearest-exact", 0.8, 32]);
  });

  it("keeps the user's aspect and raises only the megapixels", async () => {
    const sized = await sizeUnsetCanvas(
      canvas({ frames: ["first_frame"], aspect: "16:9 (Widescreen)" }),
      "i2va",
      ANCHOR,
      templates(),
    );

    expect(origin(sized, node(sized, ANCHOR), "width")).toBe(SELECTOR);
    expect(node(sized, SELECTOR).widgets_values).toEqual([
      "16:9 (Widescreen)",
      0.8,
      32,
    ]);
    expect(ofType(sized, "ImageScaleToTotalPixels")).toHaveLength(0);
  });

  it("leaves explicit width and height alone", async () => {
    const graph = canvas({ frames: ["first_frame"], explicit: true });

    expect(await sizeUnsetCanvas(graph, "i2va", ANCHOR, templates())).toBe(
      graph,
    );
  });

  it("leaves a frame binding the canvas already has", async () => {
    const bound = await sizeUnsetCanvas(
      canvas({ frames: ["first_frame"] }),
      "i2va",
      ANCHOR,
      templates(),
    );

    expect(await sizeUnsetCanvas(bound, "i2va", ANCHOR, templates())).toBe(
      bound,
    );
  });

  it("reads no template where the size is already the product default", async () => {
    const graph = canvas({ aspect: "16:9 (Widescreen)", megapixels: 0.6 });
    const load = templates();

    expect(await sizeUnsetCanvas(graph, "t2va", ANCHOR, load)).toBe(graph);
    expect(load).not.toHaveBeenCalled();
  });

  it("refuses nothing when the template cannot be read", async () => {
    const graph = canvas({ aspect: "16:9 (Widescreen)" });
    const unreadable = vi.fn(async () => {
      throw new Error("no template");
    });

    expect(await sizeUnsetCanvas(graph, "t2va", ANCHOR, unreadable)).toBe(
      graph,
    );
  });
});
