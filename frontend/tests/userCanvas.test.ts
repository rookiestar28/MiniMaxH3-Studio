// a longer video replaces the canvas with one segment's graph. The workflow it replaced is
// put back at the next Start, and only over a canvas a film's own child left: these cases pin what
// counts as the user's own change, which canvases are the film's, and how long a record lives.

import { describe, expect, it, vi } from "vitest";

import { plainReason } from "../src/components/plainReasons";
import type { AppModeApi, AppModeApp } from "../src/host/appModeContract";
import { sequenceDiagnosticFailure } from "../src/host/managedSequenceDiagnostics";
import {
  canvasContentIdentity,
  createUserCanvasKeeper,
  putBackCanvas,
} from "../src/host/userCanvas";
import { nleStartMediaFailure } from "../src/lifecycle/nleStartMedia";
import { keepStartCanvas } from "../src/lifecycle/nleUserCanvas";
import type { ShellRuntime } from "../src/lifecycle/shellSession";
import {
  frameTemplate,
  setWidget,
  SUBGRAPH_ID,
} from "./support/canvasTemplateFixture";
import { fixtureBackedAppModeHost } from "./support/hostSeamTestDouble";

type Json = Record<string, any>;

const canvas = (): Json => ({
  last_node_id: 2,
  last_link_id: 1,
  revision: 0,
  nodes: [
    {
      id: 1,
      type: "LoadImage",
      pos: [0, 0],
      size: [200, 100],
      order: 0,
      mode: 0,
      flags: {},
      outputs: [{ name: "IMAGE", type: "IMAGE", links: [1] }],
      widgets_values: ["a.png", "image"],
    },
    {
      id: 2,
      type: "ImageCropV2",
      pos: [300, 0],
      size: [200, 100],
      order: 1,
      mode: 0,
      flags: {},
      inputs: [{ name: "image", type: "IMAGE", link: 1 }],
      widgets_values: [{ x: 1, y: 2, width: 3, height: 4 }, 1, 2, 3, 4],
    },
  ],
  links: [[1, 1, 0, 2, 0, "IMAGE"]],
  groups: [],
  definitions: {
    subgraphs: [
      {
        id: "sub",
        nodes: [{ id: 5, type: "Sampler", size: [1, 1], widgets_values: [7] }],
        links: [],
      },
    ],
  },
  extra: { ds: { scale: 1, offset: [0, 0] } },
});

const changed = (change: (graph: Json) => void): Json => {
  const graph = canvas();
  change(graph);
  return graph;
};

describe("the identity of what a canvas holds", () => {
  it.each<[string, (graph: Json) => void]>([
    [
      "the camera",
      (graph) => (graph.extra = { ds: { scale: 2, offset: [9, 9] } }),
    ],
    [
      "the version stamps the host writes",
      (graph) =>
        Object.assign(graph.extra, {
          frontendVersion: "1.61.13",
          workflowRendererVersion: "Vue-corrected",
        }),
    ],
    ["no camera at all", (graph) => delete graph.extra],
    ["the revision counter", (graph) => (graph.revision = 4)],
    [
      "the id counters",
      (graph) => Object.assign(graph, { last_node_id: 9, last_link_id: 9 }),
    ],
    [
      "a node grown by its preview",
      (graph) => (graph.nodes[0].size = [200, 420]),
    ],
    ["the execution order", (graph) => (graph.nodes[0].order = 7)],
    [
      "a clicked node moved to the end of the list",
      (graph) => graph.nodes.reverse(),
    ],
    [
      "the named copy of widget values",
      (graph) => (graph.nodes[0].widgets_values_named = { image: "a.png" }),
    ],
    [
      "the crop node's helper numbers",
      (graph) => graph.nodes[1].widgets_values.splice(1, 4, 5, 6, 7, 8),
    ],
    ["a derived slot type", (graph) => (graph.nodes[0].outputs[0].type = "*")],
    [
      "a node grown inside a subgraph",
      (graph) => (graph.definitions.subgraphs[0].nodes[0].size = [9, 9]),
    ],
  ])("does not change with %s", (_name, change) => {
    expect(canvasContentIdentity(changed(change))).toBe(
      canvasContentIdentity(canvas()),
    );
  });

  it.each<[string, (graph: Json) => void]>([
    ["a widget value", (graph) => (graph.nodes[0].widgets_values[0] = "b.png")],
    ["a moved node", (graph) => (graph.nodes[0].pos = [10, 0])],
    [
      "an added node",
      (graph) => graph.nodes.push({ id: 3, type: "Note", pos: [0, 300] }),
    ],
    ["a removed node", (graph) => graph.nodes.pop()],
    ["a removed link", (graph) => (graph.links = [])],
    ["a bypassed node", (graph) => (graph.nodes[0].mode = 4)],
    [
      "a collapsed node",
      (graph) => (graph.nodes[0].flags = { collapsed: true }),
    ],
    ["a recoloured node", (graph) => (graph.nodes[0].color = "#223")],
    ["an added group", (graph) => graph.groups.push({ title: "mine" })],
    [
      "a reroute added",
      (graph) =>
        Object.assign(graph.extra, {
          reroutes: [{ id: 1, pos: [5, 5], linkIds: [1] }],
          linkExtensions: [{ id: 1, parentId: 1 }],
        }),
    ],
    ["an unknown key in extra", (graph) => (graph.extra.mine = true)],
    [
      "a reroute added inside a subgraph",
      (graph) =>
        (graph.definitions.subgraphs[0].extra = {
          reroutes: [{ id: 1, pos: [5, 5], linkIds: [] }],
        }),
    ],
    ["the crop region", (graph) => (graph.nodes[1].widgets_values[0].x = 9)],
    [
      "a widget inside a subgraph",
      (graph) => (graph.definitions.subgraphs[0].nodes[0].widgets_values = [8]),
    ],
  ])("changes with %s", (_name, change) => {
    expect(canvasContentIdentity(changed(change))).not.toBe(
      canvasContentIdentity(canvas()),
    );
  });

  it("does not write into the serialization it reads", () => {
    const graph = canvas();
    canvasContentIdentity(graph);
    expect(graph).toEqual(canvas());
  });
});

describe("which canvas a Start may write over", () => {
  const tab = {};
  const mine = { nodes: [{ id: 1, type: "Mine" }] };
  const segment = (id: number) => ({ nodes: [{ id, type: "Segment" }] });

  it("answers nothing for a tab no film has replaced", () => {
    const keeper = createUserCanvasKeeper();
    expect(keeper.sourceFor(tab, segment(2))).toBeUndefined();
  });

  it("answers the replaced workflow over every canvas the film's children left, on its tab only", () => {
    const keeper = createUserCanvasKeeper();
    const left = keeper.film(tab, mine);
    left(segment(2));
    left(segment(3));
    // A later segment that failed, or was cancelled, leaves the earlier one's canvas back in place.
    expect(keeper.sourceFor(tab, segment(2))).toBe(mine);
    expect(keeper.sourceFor(tab, segment(3))).toBe(mine);
    expect(keeper.sourceFor(tab, segment(4))).toBeUndefined();
    expect(keeper.sourceFor({}, segment(2))).toBeUndefined();
  });

  it("knows a film's canvas whose seed the user changed, and never writes over it", () => {
    // The sampler's seed, promoted to the official template's subgraph instance.
    const seeded = (seed: number): Json => {
      const graph = frameTemplate();
      setWidget(
        graph,
        "SaveVideo",
        0,
        `video/h3-context/managed.${"a".repeat(32)}/segment`,
      );
      setWidget(graph, SUBGRAPH_ID, 3, seed);
      return graph;
    };
    const keeper = createUserCanvasKeeper();
    keeper.film(tab, mine)(seeded(1));

    // CRITICAL: recognition leaves the seed out, so the put-back may not use
    // it: it would write over the seed the user set.
    expect(keeper.leftByFilm(tab, () => seeded(991))).toBe(true);
    expect(keeper.sourceFor(tab, seeded(991))).toBeUndefined();
    expect(keeper.sourceFor(tab, seeded(1))).toBe(mine);
  });

  it("answers nothing for a canvas whose identity cannot be read", () => {
    const keeper = createUserCanvasKeeper();
    keeper.film(tab, mine)(segment(2));
    const cyclic: Json = segment(2);
    cyclic.self = cyclic;
    expect(keeper.sourceFor(tab, undefined)).toBeUndefined();
    expect(keeper.sourceFor(tab, cyclic)).toBeUndefined();
    expect(keeper.sourceFor(tab, segment(2))).toBe(mine);
  });

  it("keeps the earlier record until a later film reports its first canvas", () => {
    const keeper = createUserCanvasKeeper();
    keeper.film(tab, mine)(segment(2));
    const other = { nodes: [] };
    const left = keeper.film(tab, other);
    expect(keeper.sourceFor(tab, segment(2))).toBe(mine);
    left(segment(5));
    expect(keeper.sourceFor(tab, segment(2))).toBeUndefined();
    expect(keeper.sourceFor(tab, segment(5))).toBe(other);
  });

  it("forgets a tab that is closed, and keeps every tab when the host names none", () => {
    const keeper = createUserCanvasKeeper();
    const second = {};
    keeper.film(tab, mine)(segment(2));
    keeper.film(second, mine)(segment(2));
    keeper.forgetClosed(undefined);
    expect(keeper.sourceFor(tab, segment(2))).toBe(mine);
    keeper.forgetClosed([second]);
    expect(keeper.sourceFor(tab, segment(2))).toBeUndefined();
    expect(keeper.sourceFor(second, segment(2))).toBe(mine);
  });
});

describe("putting the kept workflow back", () => {
  const host = (active: object) => {
    const loadGraphData = vi.fn(async (..._arguments: unknown[]) => undefined);
    const { app } = fixtureBackedAppModeHost(
      {
        extensionManager: { workflow: { activeWorkflow: active } },
        loadGraphData,
      } as unknown as AppModeApp,
      {} as AppModeApi,
    );
    return { app, loadGraphData };
  };

  it("writes a copy on the tab it came from, inside the declared write", async () => {
    const tab = {};
    const { app, loadGraphData } = host(tab);
    const release = vi.fn();
    const begin = vi.fn(() => release);
    const source = { nodes: [{ id: 1 }] };
    await putBackCanvas(app, source, tab, begin);
    expect(loadGraphData).toHaveBeenCalledExactlyOnceWith(
      source,
      true,
      true,
      tab,
    );
    expect(loadGraphData.mock.calls[0]![0]).not.toBe(source);
    expect(begin).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });

  it("writes nothing when another workflow is shown", async () => {
    const { app, loadGraphData } = host({});
    await expect(
      putBackCanvas(app, { nodes: [] }, {}, () => () => undefined),
    ).rejects.toMatchObject({ code: "stale_graph" });
    expect(loadGraphData).not.toHaveBeenCalled();
  });
});

describe("what a Start keeps and says over a film's canvas", () => {
  const filmCanvas = (seed: number): Json => {
    const graph = frameTemplate();
    setWidget(
      graph,
      "SaveVideo",
      0,
      `video/h3-context/managed.${"a".repeat(32)}/segment`,
    );
    setWidget(graph, SUBGRAPH_ID, 3, seed);
    return graph;
  };
  const mine = { nodes: [{ id: 1, type: "Mine" }] };

  function subject(seedShown: number) {
    const tab = {};
    const shown = { canvas: filmCanvas(seedShown) };
    const loadGraphData = vi.fn(async (..._arguments: unknown[]) => undefined);
    const { app } = fixtureBackedAppModeHost(
      {
        extensionManager: { workflow: { activeWorkflow: tab } },
        graph: { serialize: () => shown.canvas },
        loadGraphData,
      } as unknown as AppModeApp,
      {} as AppModeApi,
    );
    const userCanvas = createUserCanvasKeeper();
    userCanvas.film(tab, mine)(filmCanvas(1));
    const ctx = {
      session: { userCanvas, ownedGraphConfigureDepth: 0 },
      deps: { app },
    } as unknown as Pick<ShellRuntime, "session" | "deps">;
    return { ctx, tab, shown, userCanvas, loadGraphData };
  }

  it("keeps the user's workflow where a film's canvas was run since", async () => {
    const { ctx, tab, shown, userCanvas, loadGraphData } = subject(991);
    const reportChild = await keepStartCanvas(ctx, tab, false);
    shown.canvas = filmCanvas(5);
    reportChild?.();

    // A new seed says the canvas was run, not that the user made a workflow of their own.
    expect(userCanvas.sourceFor(tab, filmCanvas(5))).toBe(mine);
    expect(loadGraphData).not.toHaveBeenCalled();
  });

  it("names a canvas that could not be put back, and not changed media", async () => {
    const { ctx, tab, loadGraphData } = subject(1);
    loadGraphData.mockRejectedValueOnce(new Error("refused"));
    const refusal = await keepStartCanvas(ctx, tab, true).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(nleStartMediaFailure(refusal)).toBe("canvas_not_restored");
    expect(sequenceDiagnosticFailure("canvas_not_restored")).toBe(
      "canvas_not_restored",
    );
    for (const locale of ["en", "zh-TW", "zh-CN"] as const)
      expect(plainReason(locale, "sequence", "canvas_not_restored")).not.toBe(
        plainReason(locale, "sequence", "a_code_no_table_names"),
      );
  });
});
