// A3 R-B identity row: the structure identity is the whole-graph digest without the host's live
// camera (`extra.ds`). Frontend 1.61.x writes the camera into every serialization, and a camera
// restore after a load changes it without touching a node, a link or a widget.
import { describe, expect, it } from "vitest";

import {
  graphFingerprint,
  graphProjectionIdentity,
  graphStructureFingerprint,
} from "../src/host/appMode";

const nodes = [
  { id: 10, type: "KSampler", widgets_values: [1, "euler"] },
  { id: 17, type: "comfyui_h3_context.H3Context.ProductShell" },
];
const camera = (scale: number, offset: number) => ({
  ds: { scale, offset: [offset, offset] },
});

describe("canvas structure identity", () => {
  it.each([
    ["no extra", { nodes }],
    ["an empty extra", { nodes, extra: {} }],
    [
      "an extra without a camera",
      { nodes, extra: { frontendVersion: "1.61.7" } },
    ],
  ])(
    "agrees with the whole-graph digest when there is no camera (%s)",
    (_name, graph) => {
      expect(graphStructureFingerprint(graph)).toBe(graphFingerprint(graph));
    },
  );

  it("stays constant when only the camera moved, while the whole-graph digest changes", () => {
    const before = {
      nodes,
      extra: { frontendVersion: "1.61.7", ...camera(1, 0) },
    };
    const after = {
      nodes,
      extra: { frontendVersion: "1.61.7", ...camera(2.5, 120) },
    };
    expect(graphFingerprint(after)).not.toBe(graphFingerprint(before));
    expect(graphStructureFingerprint(after)).toBe(
      graphStructureFingerprint(before),
    );
  });

  it("changes with a node, a link or a widget value, whatever the camera did", () => {
    const base = {
      nodes,
      links: [[1, 10, 0, 17, 0, "IMAGE"]],
      extra: camera(1, 0),
    };
    const reference = graphStructureFingerprint(base);
    const widget = {
      ...base,
      nodes: [{ ...nodes[0], widgets_values: [2, "euler"] }, nodes[1]],
    };
    const link = { ...base, links: [] };
    const added = { ...base, nodes: [...nodes, { id: 99, type: "LoadImage" }] };
    for (const edited of [widget, link, added]) {
      expect(graphStructureFingerprint(edited)).not.toBe(reference);
      expect(
        graphStructureFingerprint({ ...edited, extra: camera(3, 40) }),
      ).toBe(graphStructureFingerprint(edited));
    }
  });

  it("never writes into the serialized value, whose extra may be the host's live object", () => {
    const live = {
      nodes,
      extra: { ...camera(1, 0), frontendVersion: "1.61.7" },
    };
    const extra = live.extra;
    const snapshot = structuredClone(live);
    graphStructureFingerprint(live);
    expect(live.extra).toBe(extra);
    expect(live).toEqual(snapshot);
    expect(live.extra.ds).toEqual(camera(1, 0).ds);
  });

  it("leaves a value that is not a graph object to the whole-graph digest", () => {
    for (const value of [[1, 2], "graph", 7, { extra: "not an object" }])
      expect(graphStructureFingerprint(value)).toBe(graphFingerprint(value));
  });
});

// The identity a refresh reads is built in the contract module (the lifecycle module that used
// to hold it is held to a 1200-line budget). It must keep three properties the shell relies on.
describe("projection identity", () => {
  const graph = {
    nodes,
    extra: { ...camera(1, 0), frontendVersion: "1.61.7" },
  };

  it("keeps the whole-graph digest the backend compares and adds the structure digest", () => {
    const identity = graphProjectionIdentity(graph, "node-17");
    expect(identity.graphFingerprint).toBe(graphFingerprint(graph));
    expect(identity.structureFingerprint).toBe(
      graphStructureFingerprint(graph),
    );
    expect(identity.structureFingerprint).not.toBe(identity.graphFingerprint);
    expect(identity.executionNodeId).toBe("node-17");
    expect(graphProjectionIdentity(graph).executionNodeId).toBeUndefined();
  });

  it("makes the structure digest only when it is read", () => {
    let reads = 0;
    const counted = {
      nodes,
      extra: {
        get ds() {
          reads += 1;
          return camera(1, 0).ds;
        },
      },
    };
    const identity = graphProjectionIdentity(counted);
    const afterConstruction = reads;
    expect(identity.structureFingerprint).toBe(
      graphStructureFingerprint(counted),
    );
    expect(reads).toBeGreaterThan(afterConstruction);
  });

  it("fails closed to an empty identity when the structure digest cannot be made", () => {
    let armed = false;
    const fragile = {
      nodes,
      extra: {
        get ds() {
          if (armed) throw new Error("the camera became unreadable");
          return camera(1, 0).ds;
        },
      },
    };
    const identity = graphProjectionIdentity(fragile);
    armed = true;
    expect(identity.structureFingerprint).toBe("");
    expect(identity.graphFingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

// Frontend 1.61.13 resolves the `*` slots of the template's `ComfySwitchNode`s after the product
// has sampled the canvas identity. A slot type is derived by the browser, so it is not structure.
describe("canvas structure identity across late slot types", () => {
  type SlotTypes = {
    topInput: string;
    topOutput: string;
    subgraphInput: string;
    subgraphOutput: string;
  };
  const unresolved: SlotTypes = {
    topInput: "*",
    topOutput: "*",
    subgraphInput: "*",
    subgraphOutput: "*",
  };
  const resolved: SlotTypes = {
    topInput: "IMAGE",
    topOutput: "IMAGE",
    subgraphInput: "MODEL",
    subgraphOutput: "MODEL",
  };

  const canvas = (types: SlotTypes) => ({
    nodes: [
      {
        id: 10,
        type: "PreviewImage",
        inputs: [{ name: "images", type: types.topInput, link: 1 }],
        outputs: [{ name: "shown", type: types.topOutput, links: [] }],
      },
      { id: 20, type: "private-definition", inputs: [], outputs: [] },
    ],
    links: [[1, 20, 0, 10, 0, "IMAGE"]],
    definitions: {
      subgraphs: [
        {
          id: "private-definition",
          nodes: [
            {
              id: 1,
              type: "ComfySwitchNode",
              inputs: [
                { name: "on_false", type: types.subgraphInput, link: 2 },
                { name: "on_true", type: types.subgraphInput, link: 3 },
              ],
              outputs: [
                { name: "output", type: types.subgraphOutput, links: [4] },
              ],
              widgets_values: [false],
            },
          ],
          links: [
            {
              id: 2,
              origin_id: 5,
              origin_slot: 0,
              target_id: 1,
              type: "MODEL",
            },
          ],
        },
      ],
    },
  });
  type Canvas = ReturnType<typeof canvas>;
  const reference = () => graphStructureFingerprint(canvas(unresolved));

  it.each<[string, Partial<SlotTypes>]>([
    ["a top-level input", { topInput: resolved.topInput }],
    ["a top-level output", { topOutput: resolved.topOutput }],
    ["a subgraph switch input", { subgraphInput: resolved.subgraphInput }],
    ["a subgraph switch output", { subgraphOutput: resolved.subgraphOutput }],
    ["all of them", resolved],
  ])(
    "stays constant when only the slot type of %s resolves, while the whole-graph digest changes",
    (_name, late) => {
      const after = canvas({ ...unresolved, ...late });
      expect(graphFingerprint(after)).not.toBe(
        graphFingerprint(canvas(unresolved)),
      );
      expect(graphStructureFingerprint(after)).toBe(reference());
    },
  );

  const definition = (graph: Canvas) => graph.definitions.subgraphs[0]!;
  const switchNode = (graph: Canvas) => definition(graph).nodes[0]!;

  it.each<[string, (graph: Canvas) => void]>([
    [
      "a rewired top-level slot",
      (graph) => void (graph.nodes[0]!.inputs![0]!.link = 9),
    ],
    [
      "a rewired subgraph slot",
      (graph) => void (switchNode(graph).inputs[1]!.link = 9),
    ],
    ["a removed top-level link", (graph) => void graph.links.pop()],
    ["a removed subgraph link", (graph) => void definition(graph).links.pop()],
    [
      "an added subgraph node",
      (graph) =>
        void definition(graph).nodes.push({
          ...switchNode(graph),
          id: 2,
        }),
    ],
    ["a removed subgraph node", (graph) => void definition(graph).nodes.pop()],
    [
      "a changed subgraph node type",
      (graph) => void (switchNode(graph).type = "ComfySoftSwitchNode"),
    ],
    [
      "a changed subgraph widget value",
      (graph) => void (switchNode(graph).widgets_values = [true]),
    ],
    ["a removed subgraph slot", (graph) => void switchNode(graph).inputs.pop()],
  ])("still changes with %s beside the late types", (_name, edit) => {
    const edited = canvas(resolved);
    edit(edited);
    expect(graphStructureFingerprint(edited)).not.toBe(reference());
  });

  it("never writes into the serialized nodes, which may be the host's live objects", () => {
    const live = canvas(resolved);
    const snapshot = structuredClone(live);
    graphStructureFingerprint(live);
    expect(live).toEqual(snapshot);
    expect(switchNode(live).inputs[0]!.type).toBe("MODEL");
    expect(live.nodes[0]!.outputs![0]!.type).toBe("IMAGE");
  });

  it("passes through rows that are not shaped like nodes or slots", () => {
    for (const value of [
      { nodes: [null, 7, { id: 1, inputs: "none", outputs: [null, "x"] }] },
      { nodes: {}, definitions: { subgraphs: [null, { nodes: 3 }] } },
      { definitions: "none" },
    ])
      expect(graphStructureFingerprint(value)).toBe(graphFingerprint(value));
  });
});
