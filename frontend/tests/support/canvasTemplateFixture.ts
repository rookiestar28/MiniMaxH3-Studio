/**
 * Graphs shaped like the served official H3 templates: the frame templates keep their sampling chain
 * inside a subgraph with promoted widgets on the instance, the reference template is flat.
 */
type Json = Record<string, unknown>;

export const SUBGRAPH_ID = "4c314f31-ecda-4b08-ae98-faab00000001";
export const REFERENCE_TEMPLATE_SEED = 157368968253448;

const input = (name: string, link: number | null = null, type = "*"): Json => ({
  name,
  type,
  link,
});

const node = (
  id: number,
  type: string,
  widgets: unknown[] = [],
  inputs: Json[] = [],
  extra: Json = {},
): Json => ({
  id,
  type,
  mode: 0,
  widgets_values: widgets,
  inputs,
  outputs: [],
  ...extra,
});

/** `[id, origin, originSlot, target, targetSlot]`, the root link shape. */
type Edge = [number, number, number, number, number];

const boundaryEdge = (
  id: number,
  originSlot: number,
  target: number,
  targetSlot: number,
): Json => ({
  id,
  origin_id: -10,
  origin_slot: originSlot,
  target_id: target,
  target_slot: targetSlot,
});

const innerEdge = (
  id: number,
  origin: number,
  originSlot: number,
  target: number,
  targetSlot: number,
): Json => ({
  id,
  origin_id: origin,
  origin_slot: originSlot,
  target_id: target,
  target_slot: targetSlot,
});

/** The frame-driven template (`t2v`, or `i2v` with `firstFrame`). */
export function frameTemplate(
  options: Readonly<{ firstFrame?: boolean }> = {},
): Json {
  const image = options.firstFrame === true;
  const inner: Json[] = [
    node(
      6,
      "UNETLoader",
      ["h3_fl2va.safetensors", "default"],
      [input("unet_name")],
    ),
    node(
      13,
      "CLIPLoader",
      ["qwen.safetensors", "minimax", "default"],
      [input("clip_name")],
    ),
    node(
      104,
      "MiniMaxH3ImageToVideo",
      ["prompt", 1344, 768, 124],
      [
        input("clip", 1, "CLIP"),
        input("first_frame", 2, "IMAGE"),
        input("last_frame", 3, "IMAGE"),
        input("prompt"),
        input("width", 4, "INT"),
        input("height", 5, "INT"),
        input("length"),
      ],
    ),
    node(
      16,
      "BasicGuider",
      [],
      [input("model", 6, "MODEL"), input("conditioning", 7, "CONDITIONING")],
    ),
    node(17, "KSamplerSelect", ["res_multistep"]),
    node(9, "BasicScheduler", ["simple", 20, 1], [input("model", 8, "MODEL")]),
    node(15, "RandomNoise", [1, "randomize"], [input("noise_seed", 9, "INT")]),
    node(
      14,
      "SamplerCustomAdvanced",
      [],
      [
        input("noise", 10, "NOISE"),
        input("guider", 11, "GUIDER"),
        input("sampler", 12, "SAMPLER"),
        input("sigmas", 13, "SIGMAS"),
        input("latent_image", 14, "LATENT"),
      ],
    ),
  ];
  const definition: Json = {
    id: SUBGRAPH_ID,
    inputNode: { id: -10 },
    outputNode: { id: -20 },
    inputs: [
      { name: "first_frame", type: "IMAGE" },
      { name: "last_frame", type: "IMAGE" },
      { name: "prompt", type: "STRING" },
      { name: "width", type: "INT" },
      { name: "height", type: "INT" },
      { name: "noise_seed", type: "INT" },
    ],
    nodes: inner,
    links: [
      innerEdge(1, 13, 0, 104, 0),
      boundaryEdge(2, 0, 104, 1),
      boundaryEdge(3, 1, 104, 2),
      boundaryEdge(4, 3, 104, 4),
      boundaryEdge(5, 4, 104, 5),
      innerEdge(6, 6, 0, 16, 0),
      innerEdge(7, 104, 0, 16, 1),
      innerEdge(8, 6, 0, 9, 0),
      boundaryEdge(9, 5, 15, 0),
      innerEdge(10, 15, 0, 14, 0),
      innerEdge(11, 16, 0, 14, 1),
      innerEdge(12, 17, 0, 14, 2),
      innerEdge(13, 9, 0, 14, 3),
      innerEdge(14, 104, 1, 14, 4),
    ],
  };
  const links: Edge[] = [
    [1, 115, 0, 105, 2],
    [2, 115, 1, 105, 3],
    ...(image ? ([[3, 114, 0, 105, 0]] as Edge[]) : []),
  ];
  return {
    last_node_id: 120,
    last_link_id: 20,
    nodes: [
      node(115, "ResolutionSelector", [
        image ? "1:1 (Square)" : "16:9 (Widescreen)",
        0.4,
        32,
      ]),
      node(
        105,
        SUBGRAPH_ID,
        ["prompt", 1344, 768, 1],
        [
          input("first_frame", image ? 3 : null, "IMAGE"),
          input("last_frame", null, "IMAGE"),
          input("width", 1, "INT"),
          input("height", 2, "INT"),
        ],
      ),
      node(9001, "SaveVideo", ["video/MiniMax_H3", "auto", "auto"]),
      ...(image
        ? [
            node(114, "LoadImage", ["mouse.png", "image"]),
            node(
              119,
              "ImageScaleToTotalPixels",
              ["nearest-exact", 0.9, 32],
              [input("image", null, "IMAGE")],
            ),
          ]
        : []),
    ],
    links,
    definitions: { subgraphs: [definition] },
  };
}

/** The flat reference template. */
export function referenceTemplate(): Json {
  return {
    last_node_id: 140,
    last_link_id: 20,
    nodes: [
      node(115, "ResolutionSelector", ["16:9 (Widescreen)", 0.4, 32]),
      node(127, "UNETLoader", ["h3_ref2va.safetensors", "default"]),
      node(128, "CLIPLoader", ["qwen.safetensors", "minimax", "default"]),
      node(
        136,
        "MiniMaxH3ReferenceToVideo",
        ["", 1344, 768, 124, "match"],
        [
          input("clip", 1, "CLIP"),
          input("width", 2, "INT"),
          input("height", 3, "INT"),
        ],
      ),
      node(
        126,
        "BasicGuider",
        [],
        [input("model", 4, "MODEL"), input("conditioning", 5, "CONDITIONING")],
      ),
      node(123, "KSamplerSelect", ["res_multistep"]),
      node(
        124,
        "BasicScheduler",
        ["simple", 20, 1],
        [input("model", 6, "MODEL")],
      ),
      node(129, "RandomNoise", [REFERENCE_TEMPLATE_SEED, "randomize"]),
      node(
        125,
        "SamplerCustomAdvanced",
        [],
        [
          input("noise", 7, "NOISE"),
          input("guider", 8, "GUIDER"),
          input("sampler", 9, "SAMPLER"),
          input("sigmas", 10, "SIGMAS"),
          input("latent_image", 11, "LATENT"),
        ],
      ),
      node(9001, "SaveVideo", ["video/MiniMax_H3", "auto", "auto"]),
    ],
    links: [
      [1, 128, 0, 136, 0],
      [2, 115, 0, 136, 1],
      [3, 115, 1, 136, 2],
      [4, 127, 0, 126, 0],
      [5, 136, 0, 126, 1],
      [6, 127, 0, 124, 0],
      [7, 129, 0, 125, 0],
      [8, 126, 0, 125, 1],
      [9, 123, 0, 125, 2],
      [10, 124, 0, 125, 3],
      [11, 136, 1, 125, 4],
    ] as Edge[],
  };
}

/** Every node of a graph, root first, then each subgraph definition. */
export function allNodes(graph: Json): Json[] {
  const definitions = (graph.definitions as Json | undefined)?.subgraphs;
  return [
    ...(graph.nodes as Json[]),
    ...((definitions as Json[] | undefined) ?? []).flatMap(
      (definition) => definition.nodes as Json[],
    ),
  ];
}

export function nodeOfType(graph: Json, type: string): Json {
  const found = allNodes(graph).find((candidate) => candidate.type === type);
  if (found === undefined) throw new Error(`fixture has no ${type}`);
  return found;
}

export function setWidget(
  graph: Json,
  type: string,
  index: number,
  value: unknown,
): void {
  const target = nodeOfType(graph, type);
  const values = [...(target.widgets_values as unknown[])];
  values[index] = value;
  target.widgets_values = values;
}
