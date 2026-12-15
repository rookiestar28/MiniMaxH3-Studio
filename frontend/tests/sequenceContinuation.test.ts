import { existsSync, readFileSync } from "node:fs";
import { dirname, join as joinPath, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { sha256Text } from "../src/contracts/canonicalFingerprint";
import { CONTINUOUS_TASK_MODES } from "../src/contracts/productionPlanningCodec";
import type { AppModeCompiledPrompt } from "../src/host/appModeContract";
import { resolveMaterializeRoute } from "../src/host/appModeRoutes";
import { validateSerializedLinks } from "../src/host/graphAdapter";
import type { PreparedContinuationFields } from "../src/host/managedPreparedContextContract";
import {
  MAX_MANAGED_OWNED_LINK_IDS,
  MAX_MANAGED_OWNED_NODE_IDS,
} from "../src/host/managedSequenceClient";
import {
  observeOwnedGraph,
  type OwnedGraphReference,
} from "../src/host/ownedGraphIdentity";
import {
  applySequenceContinuation,
  CONTINUATION_FINISH_NODE_TYPE,
  CONTINUATION_PIN_GUIDE_NODE_TYPE,
  CONTINUATION_TAIL_NODE_TYPE,
} from "../src/host/sequenceContinuationMaterialization";
import {
  continuationPromptAdmitted,
  writeContinuationHandles,
} from "../src/host/sequenceContinuationPrompt";
import {
  TemplateSpliceError,
  type Json,
  type SpliceResult,
} from "../src/host/templateGraphTopology";
import { spliceContextPipeline } from "../src/host/templateMaterialization";
import {
  CAPTURE_HANDLE,
  CONSUME_HANDLE,
  fp,
} from "./support/continuationFixtures";
import { visualChildMedia } from "./support/visualReferenceChildFixture";

const DEFINITION = "4c314f31-ecda-4b08-ae98-faaba1bf613f";
const LENGTH_EXPRESSION =
  "max(5, round(a * 24)) + (5 - (max(5, round(a * 24)) % 17)) % 17";

type Port = [name: string, type: string, link: number | null, widget?: true];
type Out = [name: string, type: string, links: number[] | null];

function node(
  id: number,
  type: string,
  inputs: Port[],
  outputs: Out[],
  widgets: unknown[] = [],
): Json {
  return {
    id,
    type,
    pos: [id * 10, id * 10],
    size: [200, 100],
    flags: {},
    order: id,
    mode: 0,
    inputs: inputs.map(([name, kind, link, widget]) => ({
      name,
      type: kind,
      ...(widget === true ? { widget: { name } } : {}),
      link,
    })),
    outputs: outputs.map(([name, kind, links]) => ({
      name,
      type: kind,
      links,
    })),
    properties: {},
    widgets_values: widgets,
  };
}

/**
 * The official T2V template's private graph, as the pinned corpus ships it: the same node ids, slot
 * order and link ids, with the promoted inputs reduced to the two the join reads (prompt and the
 * shared duration) and the values shortened. The real bytes run in the row at the end of the file
 * when the corpus is present.
 */
function t2vTemplate(): Json {
  const links: [number, number, number, number, number, string][] = [
    [23, 24, 0, 23, 1, "VAE"],
    [8, 11, 0, 10, 1, "VAE"],
    [5, 6, 0, 9, 0, "MODEL"],
    [40, 15, 0, 14, 0, "NOISE"],
    [12, 16, 0, 14, 1, "GUIDER"],
    [16, 17, 0, 14, 2, "SAMPLER"],
    [18, 9, 0, 14, 3, "SIGMAS"],
    [188, 104, 1, 14, 4, "LATENT"],
    [193, 6, 0, 16, 0, "MODEL"],
    [187, 104, 0, 16, 1, "CONDITIONING"],
    [167, 10, 0, 91, 0, "IMAGE"],
    [166, 23, 0, 91, 1, "AUDIO"],
    [189, 13, 0, 104, 0, "CLIP"],
    [190, 11, 0, 104, 1, "VAE"],
    [168, 91, 0, -20, 0, "VIDEO"],
    [197, -10, 0, 104, 4, "STRING"],
    [199, 107, 1, 104, 7, "INT"],
    [205, 111, 0, 107, 0, "FLOAT"],
    [206, -10, 1, 111, 0, "FLOAT"],
    [225, 14, 0, 10, 0, "LATENT"],
    [226, 14, 0, 23, 0, "LATENT"],
  ];
  const definition: Json = {
    id: DEFINITION,
    name: "Image to Video (MiniMax H3)",
    state: {
      lastGroupId: 0,
      lastNodeId: 118,
      lastLinkId: 227,
      lastRerouteId: 0,
    },
    inputNode: { id: -10, bounding: [0, 0, 128, 68] },
    outputNode: { id: -20, bounding: [900, 0, 128, 68] },
    inputs: [
      { name: "prompt", type: "STRING", linkIds: [197] },
      { name: "value_1", type: "FLOAT", linkIds: [206] },
    ],
    outputs: [{ name: "VIDEO", type: "VIDEO", linkIds: [168] }],
    widgets: [],
    groups: [],
    nodes: [
      node(11, "VAELoader", [], [["VAE", "VAE", [8, 190]]], ["video.vae"]),
      node(24, "VAELoader", [], [["VAE", "VAE", [23]]], ["audio.vae"]),
      node(
        23,
        "VAEDecodeAudio",
        [
          ["samples", "LATENT", 226],
          ["vae", "VAE", 23],
        ],
        [["AUDIO", "AUDIO", [166]]],
      ),
      node(
        10,
        "VAEDecode",
        [
          ["samples", "LATENT", 225],
          ["vae", "VAE", 8],
        ],
        [["IMAGE", "IMAGE", [167]]],
      ),
      node(17, "KSamplerSelect", [], [["SAMPLER", "SAMPLER", [16]]], ["res"]),
      node(
        9,
        "BasicScheduler",
        [["model", "MODEL", 5]],
        [["SIGMAS", "SIGMAS", [18]]],
        ["simple", 20, 1],
      ),
      node(
        14,
        "SamplerCustomAdvanced",
        [
          ["noise", "NOISE", 40],
          ["guider", "GUIDER", 12],
          ["sampler", "SAMPLER", 16],
          ["sigmas", "SIGMAS", 18],
          ["latent_image", "LATENT", 188],
        ],
        [
          ["output", "LATENT", [225, 226]],
          ["denoised_output", "LATENT", null],
        ],
      ),
      node(
        16,
        "BasicGuider",
        [
          ["model", "MODEL", 193],
          ["conditioning", "CONDITIONING", 187],
        ],
        [["GUIDER", "GUIDER", [12]]],
      ),
      node(
        6,
        "UNETLoader",
        [],
        [["MODEL", "MODEL", [5, 193]]],
        ["unet", "default"],
      ),
      node(
        13,
        "CLIPLoader",
        [],
        [["CLIP", "CLIP", [189]]],
        ["clip", "minimax"],
      ),
      node(15, "RandomNoise", [], [["NOISE", "NOISE", [40]]], [1, "fixed"]),
      node(
        91,
        "CreateVideo",
        [
          ["images", "IMAGE", 167],
          ["audio", "AUDIO", 166],
        ],
        [["VIDEO", "VIDEO", [168]]],
        [24, 8],
      ),
      node(
        104,
        "MiniMaxH3ImageToVideo",
        [
          ["clip", "CLIP", 189],
          ["vae", "VAE", 190],
          ["first_frame", "IMAGE", null],
          ["last_frame", "IMAGE", null],
          ["prompt", "STRING", 197, true],
          ["width", "INT", null, true],
          ["height", "INT", null, true],
          ["length", "INT", 199, true],
        ],
        [
          ["positive", "CONDITIONING", [187]],
          ["LATENT", "LATENT", [188]],
        ],
        ["A slow pan.", 1344, 768, 73],
      ),
      node(
        107,
        "ComfyMathExpression",
        [
          ["values.a", "FLOAT,INT,BOOLEAN", 205],
          ["values.b", "FLOAT,INT,BOOLEAN", null],
        ],
        [
          ["FLOAT", "FLOAT", null],
          ["INT", "INT", [199]],
          ["BOOL", "BOOLEAN", null],
        ],
        [LENGTH_EXPRESSION],
      ),
      node(
        111,
        "PrimitiveFloat",
        [["value", "FLOAT", 206, true]],
        [["FLOAT", "FLOAT", [205]]],
        [5],
      ),
    ],
    links: links.map(([id, origin, originSlot, target, targetSlot, type]) => ({
      id,
      origin_id: origin,
      origin_slot: originSlot,
      target_id: target,
      target_slot: targetSlot,
      type,
    })),
  };
  return {
    last_node_id: 118,
    last_link_id: 227,
    nodes: [
      node(
        92,
        "SaveVideo",
        [["video", "VIDEO", 194]],
        [],
        ["video/H3", "auto"],
      ),
      node(
        105,
        DEFINITION,
        [["value_1", "FLOAT", null, true]],
        [["VIDEO", "VIDEO", [194]]],
        [5],
      ),
    ],
    links: [[194, 105, 0, 92, 0, "VIDEO"]],
    definitions: { subgraphs: [definition] },
  };
}

function spliced(workflow: Json = t2vTemplate()): SpliceResult {
  return {
    workflow,
    anchorNodeId: 105,
    promptNodeId: 0,
    ownedNodeIds: [],
    ownedLinkIds: [],
    authoredWidgetNodeIds: [],
    nestedAnchor: true,
    durationApplied: true,
    artifactPrefixApplied: true,
    mediaNodeIds: {
      firstFrame: undefined,
      lastFrame: undefined,
      referenceImages: [],
      referenceVideos: [],
      referenceAudios: [],
    },
  } as SpliceResult;
}

/** The join of the fixture wire: 5 s pinned (175 generated, 136 published) or a 6 s first slot. */
function join(pinned: boolean): PreparedContinuationFields {
  return {
    join_policy: pinned ? "continuation_v1" : "cut",
    route: "r_g_l",
    pin_frames: pinned ? 39 : 0,
    head_trim_frames: pinned ? 39 : 0,
    generated_frames: pinned ? 175 : 158,
    expected_frames: pinned ? 136 : 158,
    pin_guide: pinned ? "continuation_pin" : null,
    capture_handle: CAPTURE_HANDLE,
    consume_handle: pinned ? CONSUME_HANDLE : null,
  };
}

const rows = (value: unknown): Json[] => value as Json[];
const definitionOf = (workflow: Json, id: unknown): Json =>
  rows((workflow.definitions as Json).subgraphs).find((row) => row.id === id)!;
const ofType = (graph: Json, type: string): Json[] =>
  rows(graph.nodes).filter((row) => row.type === type);
const only = (graph: Json, type: string): Json => {
  const found = ofType(graph, type);
  expect(found).toHaveLength(1);
  return found[0]!;
};
const input = (target: Json, name: string): Json =>
  rows(target.inputs).find((row) => row.name === name)!;
const output = (origin: Json, name: string): Json =>
  rows(origin.outputs).find((row) => row.name === name)!;

/** The edge into `target.name`, read from the definition's own link table. */
function edgeInto(graph: Json, target: Json, name: string) {
  const slot = rows(target.inputs).findIndex((row) => row.name === name);
  const link = input(target, name).link;
  const matches = rows(graph.links).filter((row) => row.id === link);
  expect(matches).toHaveLength(1);
  const edge = matches[0]!;
  expect(edge.target_id).toBe(target.id);
  expect(edge.target_slot).toBe(slot);
  const origin = rows(graph.nodes).find((row) => row.id === edge.origin_id);
  expect(rows(origin?.outputs)[edge.origin_slot as number]?.links).toContain(
    edge.id,
  );
  return { edge, origin: origin! };
}

describe("continuation splice of a text-only child", () => {
  it("joins a pinned slot: one Tail, one Finish and one pin guide in a private copy", () => {
    const original = spliced();
    const before = JSON.stringify(original);
    const { result, scope } = applySequenceContinuation(original, join(true));
    // The caller's splice result is never edited.
    expect(JSON.stringify(original)).toBe(before);

    const workflow = result.workflow;
    const instance = rows(workflow.nodes).find((row) => row.id === 105)!;
    expect(instance.type).not.toBe(DEFINITION);
    expect(scope!.definitionId).toBe(instance.type);
    // The shared definition stays as shipped, for any other instance of it.
    expect(JSON.stringify(definitionOf(workflow, DEFINITION))).toBe(
      JSON.stringify(definitionOf(original.workflow, DEFINITION)),
    );
    const graph = definitionOf(workflow, instance.type);

    const tail = only(graph, CONTINUATION_TAIL_NODE_TYPE);
    const finish = only(graph, CONTINUATION_FINISH_NODE_TYPE);
    const guide = only(graph, CONTINUATION_PIN_GUIDE_NODE_TYPE);
    const anchor = only(graph, "MiniMaxH3ImageToVideo");
    const guider = only(graph, "BasicGuider");
    const video = only(graph, "CreateVideo");

    // The pin guide alone reads the anchor's positive, and every former reader now reads the guide.
    expect(output(anchor, "positive").links).toEqual([
      input(guide, "positive").link,
    ]);
    expect(edgeInto(graph, guider, "conditioning").origin).toBe(guide);
    expect(edgeInto(graph, guide, "positive").origin).toBe(anchor);
    expect(edgeInto(graph, guide, "latent").origin).toBe(anchor);
    expect(edgeInto(graph, guide, "image").origin).toBe(tail);
    expect(edgeInto(graph, guide, "audio").origin).toBe(tail);
    expect(edgeInto(graph, guide, "vae").origin).toBe(
      edgeInto(graph, anchor, "vae").origin,
    );
    const decodeAudio = only(graph, "VAEDecodeAudio");
    expect(edgeInto(graph, guide, "audio_vae").origin).toBe(
      edgeInto(graph, decodeAudio, "vae").origin,
    );
    expect(guide.widgets_values).toEqual([0]);
    expect(rows(guide.inputs).map((row) => row.name)).toEqual([
      "positive",
      "vae",
      "audio_vae",
      "latent",
      "image",
      "audio",
      "frame_idx",
    ]);

    // Finish sits between the decoders and CreateVideo.
    expect(edgeInto(graph, finish, "images").origin.type).toBe("VAEDecode");
    expect(edgeInto(graph, finish, "audio").origin.type).toBe("VAEDecodeAudio");
    expect(edgeInto(graph, video, "images").origin).toBe(finish);
    expect(edgeInto(graph, video, "audio").origin).toBe(finish);

    // The anchor generates G; the shared duration and its math node stay as they were.
    expect(input(anchor, "length").link).toBeNull();
    expect(anchor.widgets_values).toEqual(["A slow pan.", 1344, 768, 175]);
    const math = only(graph, "ComfyMathExpression");
    expect(output(math, "INT").links).toEqual([]);
    expect(edgeInto(graph, math, "values.a").origin.type).toBe(
      "PrimitiveFloat",
    );
    expect(
      rows(graph.links).some(
        (row) => row.target_id === anchor.id && row.target_slot === 7,
      ),
    ).toBe(false);

    // F15: no handle in any form of the graph.
    expect(tail.widgets_values).toEqual([""]);
    expect(finish.widgets_values).toEqual([""]);
    const text = JSON.stringify(result);
    expect(text).not.toContain(CAPTURE_HANDLE);
    expect(text).not.toContain(CONSUME_HANDLE);

    // The scope names exactly what the join wrote, and the counters cover it.
    expect([...scope!.nodeIds].sort()).toEqual(
      [tail.id, finish.id, guide.id].map(String).sort(),
    );
    const scoped = new Set(scope!.linkIds);
    for (const id of [
      input(guide, "positive").link,
      input(guide, "image").link,
      input(guider, "conditioning").link,
      input(finish, "images").link,
      input(video, "images").link,
    ])
      expect(scoped.has(String(id))).toBe(true);
    const state = graph.state as Json;
    expect(state.lastNodeId).toBe(
      Math.max(...rows(graph.nodes).map((row) => row.id as number)),
    );
    expect(state.lastLinkId).toBe(
      Math.max(...rows(graph.links).map((row) => row.id as number)),
    );
    expect(
      validateSerializedLinks(workflow, rows(workflow.nodes)),
    ).toBeUndefined();
  });

  it("gives the first slot of a join a Finish only, and keeps its native length", () => {
    const { result, scope } = applySequenceContinuation(spliced(), join(false));
    const instance = rows(result.workflow.nodes).find((row) => row.id === 105)!;
    const graph = definitionOf(result.workflow, instance.type);
    expect(ofType(graph, CONTINUATION_TAIL_NODE_TYPE)).toHaveLength(0);
    expect(ofType(graph, CONTINUATION_PIN_GUIDE_NODE_TYPE)).toHaveLength(0);
    const finish = only(graph, CONTINUATION_FINISH_NODE_TYPE);
    const anchor = only(graph, "MiniMaxH3ImageToVideo");
    expect(
      edgeInto(graph, only(graph, "BasicGuider"), "conditioning").origin,
    ).toBe(anchor);
    expect(edgeInto(graph, anchor, "length").origin.type).toBe(
      "ComfyMathExpression",
    );
    expect(anchor.widgets_values).toEqual(["A slow pan.", 1344, 768, 73]);
    expect(edgeInto(graph, only(graph, "CreateVideo"), "images").origin).toBe(
      finish,
    );
    expect(scope!.nodeIds).toEqual([String(finish.id)]);
    expect(JSON.stringify(result)).not.toContain(CAPTURE_HANDLE);
  });

  it.each([
    [
      "a flat anchor",
      (value: SpliceResult) => ({ ...value, nestedAnchor: false }),
      join(true),
    ],
    [
      "a pinned join without its consume handle",
      (value: SpliceResult) => value,
      { ...join(true), consume_handle: null },
    ],
    [
      "a pinned join without its pin guide",
      (value: SpliceResult) => value,
      { ...join(true), pin_guide: null },
    ],
    [
      "a first slot with a consume handle",
      (value: SpliceResult) => value,
      { ...join(false), consume_handle: CONSUME_HANDLE },
    ],
  ] as const)(
    "refuses %s with the closed seam code",
    (_name, shape, fields) => {
      expect(() =>
        applySequenceContinuation(
          shape(spliced()),
          fields as PreparedContinuationFields,
        ),
      ).toThrowError(TemplateSpliceError);
      try {
        applySequenceContinuation(
          shape(spliced()),
          fields as PreparedContinuationFields,
        );
      } catch (error) {
        expect((error as TemplateSpliceError).code).toBe("continuation_seam");
      }
    },
  );

  it.each([
    [
      "a second splice",
      (workflow: Json) => {
        const graph = definitionOf(workflow, DEFINITION);
        rows(graph.nodes).push(
          node(300, CONTINUATION_FINISH_NODE_TYPE, [], []),
        );
      },
    ],
    [
      "two anchors",
      (workflow: Json) => {
        const graph = definitionOf(workflow, DEFINITION);
        const anchor = rows(graph.nodes).find((row) => row.id === 104)!;
        rows(graph.nodes).push({ ...structuredClone(anchor), id: 301 });
      },
    ],
    [
      "a length that no math node drives",
      (workflow: Json) => {
        const graph = definitionOf(workflow, DEFINITION);
        const math = rows(graph.nodes).find((row) => row.id === 107)!;
        math.type = "PrimitiveInt";
      },
    ],
    [
      "a decoder that is not the template's",
      (workflow: Json) => {
        const graph = definitionOf(workflow, DEFINITION);
        rows(graph.nodes).find((row) => row.id === 10)!.type = "VAEDecodeTiled";
      },
    ],
  ])("refuses %s", (_name, edit) => {
    const workflow = t2vTemplate();
    edit(workflow);
    expect(() =>
      applySequenceContinuation(spliced(workflow), join(true)),
    ).toThrowError(TemplateSpliceError);
  });
});

describe("owned projection of a continuous join", () => {
  const root: OwnedGraphReference = {
    nodeIds: ["105"],
    linkIds: ["194"],
    anchorNodeId: "105",
    authoredWidgetNodeIds: [],
  };

  it("keeps a projection without a scope byte for byte", () => {
    const { result } = applySequenceContinuation(spliced(), join(true));
    const instance = rows(result.workflow.nodes).find((row) => row.id === 105)!;
    // The v2 bytes as they were before the scope existed: a reference without one (every cut child)
    // keeps its fingerprint, and the definitions never enter the root projection.
    const v2 = {
      schema: "h3.context.owned_graph_projection.v2",
      nodes: [
        { id: "105", type: instance.type, mode: 0, authored_widgets: null },
      ],
      links: [["194", "105", "VIDEO", "92", "video", "VIDEO"]],
      anchor_prompt_binding: { node_id: "105", link_id: null },
    };
    expect(observeOwnedGraph(result.workflow, root).fingerprint).toBe(
      sha256Text(JSON.stringify(v2)),
    );
  });

  it("fences the join's nodes and links inside the private definition", () => {
    const { result, scope } = applySequenceContinuation(spliced(), join(true));
    const reference = { ...root, scope };
    const expected = observeOwnedGraph(result.workflow, reference).fingerprint;
    expect(expected).not.toBe(
      observeOwnedGraph(result.workflow, root).fingerprint,
    );
    // A reload that keeps the wiring by name keeps the fingerprint.
    expect(
      observeOwnedGraph(structuredClone(result.workflow), reference)
        .fingerprint,
    ).toBe(expected);

    const removed = structuredClone(result.workflow);
    const graph = definitionOf(removed, scope!.definitionId);
    graph.links = rows(graph.links).filter(
      (row) => String(row.id) !== scope!.linkIds[0],
    );
    expect(observeOwnedGraph(removed, reference).fingerprint).not.toBe(
      expected,
    );

    const bypassed = structuredClone(result.workflow);
    const guide = only(
      definitionOf(bypassed, scope!.definitionId),
      CONTINUATION_PIN_GUIDE_NODE_TYPE,
    );
    guide.mode = 4;
    expect(observeOwnedGraph(bypassed, reference).fingerprint).not.toBe(
      expected,
    );

    const lost = structuredClone(result.workflow);
    (lost.definitions as Json).subgraphs = rows(
      (lost.definitions as Json).subgraphs,
    ).filter((row) => row.id !== scope!.definitionId);
    expect(observeOwnedGraph(lost, reference).fingerprint).not.toBe(expected);
  });
});

/** The compiled prompt of a joined slot, as the host flattens the private graph. */
function compiledJoin(pinned: boolean): AppModeCompiledPrompt {
  const output: Record<string, unknown> = {
    "105:11": { class_type: "VAELoader", inputs: { vae_name: "video.vae" } },
    "105:24": { class_type: "VAELoader", inputs: { vae_name: "audio.vae" } },
    "105:6": { class_type: "UNETLoader", inputs: { unet_name: "unet" } },
    "105:13": { class_type: "CLIPLoader", inputs: { clip_name: "clip" } },
    "105:104": {
      class_type: "MiniMaxH3ImageToVideo",
      inputs: {
        clip: ["105:13", 0],
        vae: ["105:11", 0],
        prompt: "A slow pan.",
        width: 1344,
        height: 768,
        length: pinned ? 175 : ["105:107", 1],
      },
    },
    "105:107": {
      class_type: "ComfyMathExpression",
      inputs: { expression: LENGTH_EXPRESSION, "values.a": 5 },
    },
    "105:16": {
      class_type: "BasicGuider",
      inputs: {
        model: ["105:6", 0],
        conditioning: pinned ? ["105:302", 0] : ["105:104", 0],
      },
    },
    "105:14": {
      class_type: "SamplerCustomAdvanced",
      inputs: { guider: ["105:16", 0], latent_image: ["105:104", 1] },
    },
    "105:10": {
      class_type: "VAEDecode",
      inputs: { samples: ["105:14", 0], vae: ["105:11", 0] },
    },
    "105:23": {
      class_type: "VAEDecodeAudio",
      inputs: { samples: ["105:14", 0], vae: ["105:24", 0] },
    },
    "105:300": {
      class_type: CONTINUATION_FINISH_NODE_TYPE,
      inputs: { images: ["105:10", 0], audio: ["105:23", 0], handle: "" },
    },
    "105:91": {
      class_type: "CreateVideo",
      inputs: { images: ["105:300", 0], audio: ["105:300", 1], fps: 24 },
    },
    "92": {
      class_type: "SaveVideo",
      inputs: { video: ["105:91", 0], filename_prefix: "video/H3" },
    },
  };
  if (pinned) {
    output["105:301"] = {
      class_type: CONTINUATION_TAIL_NODE_TYPE,
      inputs: { handle: "" },
    };
    output["105:302"] = {
      class_type: CONTINUATION_PIN_GUIDE_NODE_TYPE,
      inputs: {
        positive: ["105:104", 0],
        vae: ["105:11", 0],
        audio_vae: ["105:24", 0],
        latent: ["105:104", 1],
        image: ["105:301", 0],
        audio: ["105:301", 1],
        frame_idx: 0,
      },
    };
  }
  return { output, workflow: {} };
}

const nodeOf = (compiled: AppModeCompiledPrompt, id: string) =>
  compiled.output[id] as {
    class_type: string;
    inputs: Record<string, unknown>;
  };

describe("compiled admission of a continuous join", () => {
  it.each([true, false])(
    "admits exactly the splice's shape (pinned: %s)",
    (pinned) => {
      expect(
        continuationPromptAdmitted(
          compiledJoin(pinned),
          "prepared",
          "t2va",
          join(pinned),
        ),
      ).toBe(true);
    },
  );

  it("does not judge a run without a join", () => {
    expect(
      continuationPromptAdmitted(
        compiledJoin(true),
        "existing",
        "i2va",
        undefined,
      ),
    ).toBe(true);
  });

  it.each([
    ["another route", (c: AppModeCompiledPrompt) => c, "materialize", "t2va"],
    ["another task mode", (c: AppModeCompiledPrompt) => c, "prepared", "i2va"],
    [
      "a second pin guide",
      (c: AppModeCompiledPrompt) => {
        c.output["105:303"] = structuredClone(c.output["105:302"]);
        return c;
      },
      "prepared",
      "t2va",
    ],
    [
      "a guide at another frame",
      (c: AppModeCompiledPrompt) => {
        nodeOf(c, "105:302").inputs.frame_idx = 24;
        return c;
      },
      "prepared",
      "t2va",
    ],
    [
      "a native length other than G",
      (c: AppModeCompiledPrompt) => {
        nodeOf(c, "105:104").inputs.length = 136;
        return c;
      },
      "prepared",
      "t2va",
    ],
    [
      "a reader of positive beside the guide",
      (c: AppModeCompiledPrompt) => {
        nodeOf(c, "105:16").inputs.conditioning = ["105:104", 0];
        return c;
      },
      "prepared",
      "t2va",
    ],
    [
      "a guide that reads another image",
      (c: AppModeCompiledPrompt) => {
        nodeOf(c, "105:302").inputs.image = ["105:10", 0];
        return c;
      },
      "prepared",
      "t2va",
    ],
    [
      "a handle already written",
      (c: AppModeCompiledPrompt) => {
        nodeOf(c, "105:301").inputs.handle = CONSUME_HANDLE;
        return c;
      },
      "prepared",
      "t2va",
    ],
    [
      "a video that bypasses the Finish",
      (c: AppModeCompiledPrompt) => {
        nodeOf(c, "105:91").inputs.images = ["105:10", 0];
        return c;
      },
      "prepared",
      "t2va",
    ],
    [
      "a missing Tail",
      (c: AppModeCompiledPrompt) => {
        delete c.output["105:301"];
        return c;
      },
      "prepared",
      "t2va",
    ],
  ] as const)("refuses %s", (_name, edit, route, mode) => {
    expect(
      continuationPromptAdmitted(
        edit(compiledJoin(true)),
        route,
        mode,
        join(true),
      ),
    ).toBe(false);
  });

  it("refuses a first slot that carries a pin guide", () => {
    expect(
      continuationPromptAdmitted(
        compiledJoin(true),
        "prepared",
        "t2va",
        join(false),
      ),
    ).toBe(false);
  });
});

describe("compiled admission of a join in every table mode", () => {
  const admitted = (
    compiled: AppModeCompiledPrompt,
    local: string,
    global: string,
    pinned: boolean,
  ) =>
    continuationPromptAdmitted(
      compiled,
      "prepared",
      local,
      join(pinned),
      global,
    );
  const referenceJoin = (pinned: boolean) => {
    const compiled = compiledJoin(pinned);
    nodeOf(compiled, "105:104").class_type = "MiniMaxH3ReferenceToVideo";
    return compiled;
  };

  it("admits a text-only slot of a text-only plan", () => {
    expect(admitted(compiledJoin(true), "t2va", "t2va", true)).toBe(true);
  });

  it("admits a Ref2VA slot on its own anchor", () => {
    for (const pinned of [true, false])
      expect(admitted(referenceJoin(pinned), "ref2va", "ref2va", pinned)).toBe(
        true,
      );
  });

  it.each(["i2va", "l2va", "fl2va"] as const)(
    "refuses a join in a %s plan, which has no measured seam",
    (global) => {
      expect(admitted(compiledJoin(true), "t2va", global, true)).toBe(false);
      expect(admitted(compiledJoin(true), global, global, true)).toBe(false);
    },
  );

  it.each([
    // A local shape outside the one list of allowed joins.
    ["a joined text-only slot of a Ref2VA plan", "t2va", "ref2va"],
    ["a Ref2VA slot of a text-only plan", "ref2va", "t2va"],
  ] as const)("refuses %s", (_name, local, global) => {
    const compiled =
      local === "ref2va" ? referenceJoin(true) : compiledJoin(true);
    expect(admitted(compiled, local, global, true)).toBe(false);
  });

  it("refuses every join of a mode taken out of the table", () => {
    const table = CONTINUOUS_TASK_MODES as string[];
    const index = table.indexOf("ref2va");
    table.splice(index, 1);
    try {
      expect(admitted(referenceJoin(true), "ref2va", "ref2va", true)).toBe(
        false,
      );
      expect(admitted(compiledJoin(true), "t2va", "t2va", true)).toBe(true);
    } finally {
      table.splice(index, 0, "ref2va");
    }
  });
});

describe("handles reach the queue envelope only", () => {
  it("writes both handles of a pinned slot into the envelope it is given", () => {
    const envelope = compiledJoin(true);
    const untouched = compiledJoin(true);
    writeContinuationHandles(envelope, join(true));
    expect(nodeOf(envelope, "105:300").inputs.handle).toBe(CAPTURE_HANDLE);
    expect(nodeOf(envelope, "105:301").inputs.handle).toBe(CONSUME_HANDLE);
    // Nothing else moves.
    nodeOf(envelope, "105:300").inputs.handle = "";
    nodeOf(envelope, "105:301").inputs.handle = "";
    expect(envelope).toEqual(untouched);
  });

  it("writes only the capture handle of a first slot", () => {
    const envelope = compiledJoin(false);
    writeContinuationHandles(envelope, join(false));
    expect(nodeOf(envelope, "105:300").inputs.handle).toBe(CAPTURE_HANDLE);
    expect(JSON.stringify(envelope)).not.toContain(CONSUME_HANDLE);
  });

  it("leaves a run without a join untouched", () => {
    const envelope = compiledJoin(true);
    writeContinuationHandles(envelope, undefined);
    expect(envelope).toEqual(compiledJoin(true));
  });

  it.each([
    ["no Tail for a pinned slot", false, join(true)],
    ["a Tail for a first slot", true, join(false)],
  ] as const)("fails closed on %s", (_name, pinned, fields) => {
    expect(() =>
      writeContinuationHandles(compiledJoin(pinned), fields),
    ).toThrowError(/could not receive their handles/);
  });

  it("fails closed on a handle already written", () => {
    const envelope = compiledJoin(true);
    nodeOf(envelope, "105:300").inputs.handle = "sch_other";
    expect(() => writeContinuationHandles(envelope, join(true))).toThrowError(
      /could not receive their handles/,
    );
  });
});

const HERE = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = joinPath(
  resolve(HERE, "..", ".."),
  "reference",
  "rm02",
  "official",
  "workflow_templates",
  "templates",
  "video_minimax_h3_t2v.json",
);

describe.runIf(existsSync(TEMPLATE))(
  "continuation splice on the pinned T2V template bytes",
  () => {
    it.each([true, false])(
      "splices the real template (pinned: %s)",
      (pinned) => {
        const template = JSON.parse(readFileSync(TEMPLATE, "utf8")) as Json;
        const base = spliceContextPipeline(template, {
          taskMode: "t2va",
          userIntent: "A red kite crosses the sky.",
          durationSeconds: 5,
        });
        const { result, scope } = applySequenceContinuation(base, join(pinned));
        const graph = definitionOf(result.workflow, scope!.definitionId);
        expect(ofType(graph, CONTINUATION_FINISH_NODE_TYPE)).toHaveLength(1);
        expect(ofType(graph, CONTINUATION_TAIL_NODE_TYPE)).toHaveLength(
          pinned ? 1 : 0,
        );
        expect(ofType(graph, CONTINUATION_PIN_GUIDE_NODE_TYPE)).toHaveLength(
          pinned ? 1 : 0,
        );
        const anchor = only(graph, "MiniMaxH3ImageToVideo");
        const widgets = anchor.widgets_values as unknown[];
        if (pinned) expect(widgets[widgets.length - 1]).toBe(175);
        else expect(input(anchor, "length").link).not.toBeNull();
        expect(
          validateSerializedLinks(result.workflow, rows(result.workflow.nodes)),
        ).toBeUndefined();
      },
    );
  },
);

const templateBytes = (name: string): Json =>
  JSON.parse(
    readFileSync(
      joinPath(dirname(TEMPLATE), `video_minimax_h3_${name}.json`),
      "utf8",
    ),
  ) as Json;
const framePresent = ["i2v", "r2v"].every((name) =>
  existsSync(joinPath(dirname(TEMPLATE), `video_minimax_h3_${name}.json`)),
);
const linkOrigin = (graph: Json, id: unknown): [unknown, unknown] => {
  const row = rows(graph.links).find((link) =>
    Array.isArray(link) ? link[0] === id : link.id === id,
  ) as unknown;
  if (Array.isArray(row)) return [row[1], row[2]];
  const edge = row as Json;
  return [edge.origin_id, edge.origin_slot];
};
const ownedOf = (
  base: SpliceResult,
  extra: Readonly<{ nodeIds: readonly string[]; linkIds: readonly string[] }>,
): OwnedGraphReference => ({
  nodeIds: [...base.ownedNodeIds.map(String), ...extra.nodeIds],
  linkIds: [...extra.linkIds],
  anchorNodeId: String(base.anchorNodeId),
  authoredWidgetNodeIds: [],
});

describe.runIf(framePresent)(
  "continuation splice on the pinned frame and reference template bytes",
  () => {
    it("keeps the maximum visual continuation's complete root ownership below both bind limits", async () => {
      const {
        inputs,
        prepared,
        rows: bindings,
      } = visualChildMedia(["image", "video"], true);
      const graph = await resolveMaterializeRoute(
        { nodes: [], links: [] },
        inputs,
        {
          admitted: { status: "admitted" },
          signal: undefined,
          artifactScope: undefined,
          loadTemplate: () => templateBytes("r2v"),
          readNodeDefinitions: () => ({
            ImageCropV2: {
              nodeData: {
                name: "ImageCropV2",
                input: {
                  required: {
                    image: ["IMAGE"],
                    crop_region: ["BOUNDING_BOX"],
                  },
                },
              },
            },
          }),
          nodeDefinitionReadinessReached: () => true,
          preparedSequenceMedia: prepared,
          preparedContinuation: {
            ...join(true),
            generated_frames: 192,
            expected_frames: 153,
          },
          preparedCanonicalPrompt: {
            schema: "h3.context.production_canonical_lowering.v2",
            canonicalPrompt: inputs.user_intent,
            baseReportFingerprint: fp("7"),
            baseReportRevision: 0,
            overrideRevision: 1,
            reason: "Materialize approved Production segment prompt",
            taskMode: "ref2va",
            bindingRoles: ["reference", "reference"],
            bindingAssets: bindings.map((binding) => ({
              assetId: binding.asset_id,
              role: "reference",
              kind: binding.kind,
            })),
          },
        },
      );
      expect(graph.expectedOwnedGraph.nodeIds.length).toBeLessThan(
        MAX_MANAGED_OWNED_NODE_IDS,
      );
      expect(graph.expectedOwnedGraph.linkIds.length).toBeGreaterThan(32);
      expect(graph.expectedOwnedGraph.linkIds.length).toBeLessThan(
        MAX_MANAGED_OWNED_LINK_IDS,
      );
    });

    it.each([true, false])(
      "splices a Ref2VA join into the root graph (pinned: %s)",
      (pinned) => {
        const spliced = spliceContextPipeline(templateBytes("r2v"), {
          taskMode: "ref2va",
          userIntent: "A red kite crosses the sky.",
          durationSeconds: 5,
        });
        expect(spliced.nestedAnchor).toBe(false);
        const { result, scope, root } = applySequenceContinuation(
          spliced,
          join(pinned),
        );
        expect(scope).toBeUndefined();
        const workflow = result.workflow;
        expect(ofType(workflow, CONTINUATION_FINISH_NODE_TYPE)).toHaveLength(1);
        expect(ofType(workflow, CONTINUATION_TAIL_NODE_TYPE)).toHaveLength(
          pinned ? 1 : 0,
        );
        expect(ofType(workflow, CONTINUATION_PIN_GUIDE_NODE_TYPE)).toHaveLength(
          pinned ? 1 : 0,
        );
        // Root rows keep their own shapes: tuple links and the root counters.
        expect(rows(workflow.links).every((link) => Array.isArray(link))).toBe(
          true,
        );
        const ids = root!.nodeIds.map(Number);
        expect(Number(workflow.last_node_id)).toBeGreaterThanOrEqual(
          Math.max(...ids),
        );
        expect(Number(workflow.last_link_id)).toBeGreaterThanOrEqual(
          Math.max(...root!.linkIds.map(Number)),
        );
        expect(
          validateSerializedLinks(workflow, rows(workflow.nodes)),
        ).toBeUndefined();
        const anchor = only(workflow, "MiniMaxH3ReferenceToVideo");
        const widgets = anchor.widgets_values as unknown[];
        if (pinned) expect(widgets).toContain(175);
        else expect(input(anchor, "length").link).not.toBeNull();

        const reference = ownedOf(spliced, root!);
        const expected = observeOwnedGraph(workflow, reference).fingerprint;
        expect(
          observeOwnedGraph(structuredClone(workflow), reference).fingerprint,
        ).toBe(expected);
        if (!pinned) return;
        const pin = only(workflow, CONTINUATION_PIN_GUIDE_NODE_TYPE);
        expect(root!.nodeIds).toContain(String(pin.id));
        expect(linkOrigin(workflow, input(pin, "positive").link)).toEqual([
          anchor.id,
          0,
        ]);

        // The pin bypassed: its consumer's link moved back onto the anchor.
        const bypassed = structuredClone(workflow);
        const consumer = (
          only(bypassed, CONTINUATION_PIN_GUIDE_NODE_TYPE).outputs as Json[]
        )[0]!.links as number[];
        for (const link of rows(bypassed.links) as unknown as unknown[][])
          if (link[0] === consumer[0]) link[1] = anchor.id;
        expect(observeOwnedGraph(bypassed, reference).fingerprint).not.toBe(
          expected,
        );
        // A foreign node in the pin's place.
        const foreign = structuredClone(workflow);
        only(foreign, CONTINUATION_PIN_GUIDE_NODE_TYPE).type = "ForeignGuide";
        expect(observeOwnedGraph(foreign, reference).fingerprint).not.toBe(
          expected,
        );
        // An owned link replaced by one the join never made.
        const unowned = structuredClone(workflow);
        for (const link of rows(unowned.links) as unknown as unknown[][])
          if (String(link[0]) === root!.linkIds[0]) link[0] = 999_999;
        expect(observeOwnedGraph(unowned, reference).fingerprint).not.toBe(
          expected,
        );
      },
    );
  },
);
