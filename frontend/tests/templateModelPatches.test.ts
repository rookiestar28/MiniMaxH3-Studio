import { describe, expect, it } from "vitest";

import { resolveMaterializeRoute } from "../src/host/appModeRoutes";
import type { MaterializeRouteOptions } from "../src/host/appModeRoutes";
import type { ModelPatch } from "../src/host/canvasModelPatchesWire";
import type { FastGenerationRequest } from "../src/host/templateAcceleration";
import { scopesOf } from "../src/host/templateAcceleration";
import {
  ModelPatchRefusal,
  writeModelPatches,
} from "../src/host/templateModelPatches";
import { TemplateSpliceError } from "../src/host/templateGraphTopology";
import {
  LIGHTNING_NODE_IDS,
  withLightningStructure,
} from "./support/fastGenerationTemplateFixture";
import {
  cloneGraph,
  flatLightningGraph,
  subgraphLightningGraph,
  syntheticDefinition,
  syntheticInnerNode,
  topNode,
} from "./support/lightningSwitchFixture";
import {
  familySpecs,
  installedInventory,
  nodeDefinitions,
  templateWithDirectLoaders,
} from "./support/officialAssetInventoryFixture";
import { subgraphInstanceRegistry } from "./support/hostBehaviourCatalogue";

type Json = Record<string, any>;

const LORA: ModelPatch = {
  kind: "lora",
  lora_name: "Styles\\watercolor.safetensors",
  strength_model: 0.65,
};
const SHIFT: ModelPatch = {
  kind: "sigma_shift",
  shift_video: 9,
  shift_audio: 2.5,
};
const HOST = ["Styles\\watercolor.safetensors", "other.safetensors"];
const TURBO_FILE = "synthetic_turbo_placeholder.safetensors";

const write = (
  workflow: Json,
  patches: readonly ModelPatch[],
  schedulerPatches = 0,
  hostLoras: readonly string[] | undefined = HOST,
): Json =>
  writeModelPatches(workflow, { patches, schedulerPatches, hostLoras });

/** The nodes of the one scope that holds the guider, and the scope's links by id. */
function scopeOf(workflow: Json, guiderId: number) {
  const scope = scopesOf(workflow).find((candidate) =>
    candidate.byId.has(String(guiderId)),
  )!;
  return scope;
}

/** The id of the node whose output feeds this node's `model` input, in the node's own scope. */
function modelSource(workflow: Json, id: number): string | undefined {
  const scope = scopeOf(workflow, id);
  const node = scope.byId.get(String(id))!;
  const input = (node.inputs as Json[]).find((entry) => entry.name === "model");
  return scope.linkById.get(String(input?.link))?.originId;
}

/** The chain between the switch and the guider, as types, nearest the switch first. */
function chainTypes(
  workflow: Json,
  ids: { guider: number; modelSwitch: number },
) {
  const scope = scopeOf(workflow, ids.guider);
  const types: string[] = [];
  let at = modelSource(workflow, ids.guider);
  while (at !== undefined && at !== String(ids.modelSwitch)) {
    types.unshift(String(scope.byId.get(at)!.type));
    at = modelSource(workflow, Number(at));
  }
  return { types, reachesSwitch: at === String(ids.modelSwitch) };
}

/** Wire the scheduler's `model` input to `from`, in whichever link shape the scope uses. */
function wireScheduler(
  workflow: Json,
  schedulerId: number,
  from: number,
  inDefinition: boolean,
): void {
  const holder = inDefinition ? syntheticDefinition(workflow) : workflow;
  const nodes = holder.nodes as Json[];
  const links = holder.links as unknown[];
  const id =
    Math.max(
      ...links.map((row) => (Array.isArray(row) ? row[0] : (row as Json).id)),
    ) + 1;
  const scheduler = nodes.find((node) => node.id === schedulerId)!;
  const origin = nodes.find((node) => node.id === from)!;
  const input = (scheduler.inputs as Json[]).find(
    (entry) => entry.name === "model",
  )!;
  input.link = id;
  const slot = (scheduler.inputs as Json[]).indexOf(input);
  (origin.outputs as Json[])[0]!.links = [
    ...(((origin.outputs as Json[])[0]!.links as number[] | undefined) ?? []),
    id,
  ];
  links.push(
    inDefinition
      ? {
          id,
          origin_id: from,
          origin_slot: 0,
          target_id: schedulerId,
          target_slot: slot,
          type: "MODEL",
        }
      : [id, from, 0, schedulerId, slot, "MODEL"],
  );
}

const flat = () => {
  const graph = flatLightningGraph(500);
  // r2v shape: the scheduler takes the raw loader.
  wireScheduler(
    graph.workflow as Json,
    graph.ids.scheduler,
    graph.ids.loader,
    false,
  );
  return graph;
};
const nested = () => {
  const graph = subgraphLightningGraph(700, 900);
  // t2v and i2v shape: the scheduler takes the switch's output.
  wireScheduler(
    graph.workflow as Json,
    graph.ids.scheduler,
    graph.ids.modelSwitch,
    true,
  );
  return graph;
};

describe.each([
  ["a top-level graph (the reference shape)", flat],
  ["a subgraph definition (the text and frame shape)", nested],
] as const)("the writer on %s", (_label, build) => {
  it("writes the patches in order between the switch and the guider", () => {
    const { workflow, ids } = build();
    const written = write(workflow as Json, [LORA, SHIFT]);

    expect(chainTypes(written, ids)).toEqual({
      types: ["LoraLoaderModelOnly", "MiniMaxH3SigmaShift"],
      reachesSwitch: true,
    });
  });

  it("writes the user's values and never the template's", () => {
    const { workflow, ids } = build();
    const written = write(workflow as Json, [LORA, SHIFT]);
    const scope = scopeOf(written, ids.guider);
    const added = scope.nodes.filter(
      (node) => Number(node.id) > ids.guider && node.type !== "SaveVideo",
    );

    expect(added.map((node) => node.widgets_values)).toEqual([
      [LORA.kind === "lora" ? LORA.lora_name : "", 0.65],
      [9, 2.5],
    ]);
    expect(added.every((node) => node.mode === 0)).toBe(true);
  });

  it("gives each added node distinct ids that no node of its scope already holds", () => {
    const { workflow, ids } = build();
    const before = scopeOf(workflow as Json, ids.guider).nodes.map(
      (node) => node.id,
    );
    const scope = scopeOf(
      write(workflow as Json, [LORA, SHIFT, LORA]),
      ids.guider,
    );
    const all = scope.nodes.map((node) => node.id);

    expect(new Set(all).size).toBe(all.length);
    expect(all.length).toBe(before.length + 3);
  });

  it("keeps every link consistent: one origin, one target, listed on both ends", () => {
    const { workflow, ids } = build();
    const scope = scopeOf(
      write(workflow as Json, [LORA, SHIFT], 1),
      ids.guider,
    );

    for (const edge of scope.edges) {
      const origin = scope.byId.get(edge.originId);
      const target = scope.byId.get(edge.targetId);
      if (origin === undefined || target === undefined) continue;
      expect(
        (
          (origin.outputs as Json[])[edge.originSlot]!.links as unknown[]
        ).includes(edge.id),
      ).toBe(true);
      expect((target.inputs as Json[])[edge.targetSlot]!.link).toBe(edge.id);
    }
  });

  it("leaves the scheduler on the template's own source when no patch is shared", () => {
    const { workflow, ids } = build();
    const before = modelSource(workflow as Json, ids.scheduler);
    const written = write(workflow as Json, [LORA, SHIFT], 0);

    expect(modelSource(written, ids.scheduler)).toBe(before);
  });

  it("points the scheduler at the output of patch k, and drops its old link", () => {
    const { workflow, ids } = build();
    const first = write(workflow as Json, [LORA, SHIFT], 1);
    const both = write(workflow as Json, [LORA, SHIFT], 2);
    const scopeFirst = scopeOf(first, ids.guider);
    const scopeBoth = scopeOf(both, ids.guider);
    const typeAt = (scope: ReturnType<typeof scopeOf>, wf: Json) =>
      String(scope.byId.get(modelSource(wf, ids.scheduler)!)!.type);

    expect(typeAt(scopeFirst, first)).toBe("LoraLoaderModelOnly");
    expect(typeAt(scopeBoth, both)).toBe("MiniMaxH3SigmaShift");
    // The scheduler's old origin no longer lists the link it had.
    const modelSlot = (
      scopeBoth.byId.get(String(ids.scheduler))!.inputs as Json[]
    ).findIndex((entry) => entry.name === "model");
    const stale = scopeBoth.edges.filter(
      (edge) =>
        edge.targetId === String(ids.scheduler) &&
        edge.targetSlot === modelSlot &&
        edge.originId !== modelSource(both, ids.scheduler),
    );
    expect(stale).toEqual([]);
    const origin = scopeBoth.byId.get(String(ids.modelSwitch))!;
    const listed = ((origin.outputs as Json[])[0]!.links as unknown[]).filter(
      (id) =>
        scopeBoth.linkById.get(String(id))?.targetId === String(ids.scheduler),
    );
    expect(listed).toEqual([]);
  });

  it("does not change its input, and returns a clone", () => {
    const { workflow } = build();
    const snapshot = cloneGraph(workflow);
    const written = write(workflow as Json, [LORA, SHIFT], 2);

    expect(workflow).toEqual(snapshot);
    expect(written).not.toBe(workflow);
  });

  it("returns the very input when there is nothing to write", () => {
    const { workflow } = build();

    expect(write(workflow as Json, [])).toBe(workflow);
  });

  it.each([-1, 3, 1.5, Number.NaN])(
    "refuses a scheduler count of %s with two patches",
    (count) => {
      const { workflow } = build();

      expect(() => write(workflow as Json, [LORA, SHIFT], count)).toThrow(
        TemplateSpliceError,
      );
    },
  );
});

describe("the writer's top-level bookkeeping", () => {
  it("moves the graph's last node and last link ids past what it added", () => {
    const { workflow } = flat();
    const written = write(workflow as Json, [LORA, SHIFT]);
    const nodeIds = (written.nodes as Json[]).map((node) => Number(node.id));
    const linkIds = (written.links as unknown[]).map((row) =>
      Number((row as unknown[])[0]),
    );

    expect(written.last_node_id).toBeGreaterThanOrEqual(Math.max(...nodeIds));
    expect(written.last_link_id).toBeGreaterThanOrEqual(Math.max(...linkIds));
  });
});

describe("what the writer refuses, before writing anything", () => {
  it("refuses a file the host does not list, naming the code and no file", () => {
    const { workflow } = flat();
    const snapshot = cloneGraph(workflow);
    let raised: unknown;
    try {
      write(workflow as Json, [LORA], 0, ["other.safetensors"]);
    } catch (error) {
      raised = error;
    }

    expect(raised).toBeInstanceOf(ModelPatchRefusal);
    expect((raised as ModelPatchRefusal).refusal).toBe(
      "canvas_model_patch_file_unavailable",
    );
    expect(String((raised as Error).message)).not.toContain("watercolor");
    expect(workflow).toEqual(snapshot);
  });

  it("does not check the list when the host's list could not be read", () => {
    const { workflow } = flat();

    expect(() => write(workflow as Json, [LORA], 0, undefined)).not.toThrow();
  });

  it("refuses a template with no guider that takes a model", () => {
    const { workflow, ids } = flat();
    const guider = topNode(workflow as Json, ids.guider);
    (guider.inputs as Json[]).find((entry) => entry.name === "model")!.link =
      null;

    expect(() => write(workflow as Json, [LORA])).toThrow(TemplateSpliceError);
  });

  it("refuses a scheduler it must re-point but cannot find", () => {
    const { workflow, ids } = flat();
    (workflow.nodes as Json[]).splice(
      (workflow.nodes as Json[]).findIndex((node) => node.id === ids.scheduler),
      1,
    );

    expect(() => write(workflow as Json, [LORA, SHIFT], 1)).toThrow(
      TemplateSpliceError,
    );
    expect(() => write(workflow as Json, [LORA, SHIFT], 0)).not.toThrow();
  });
});

describe("the duplicate rule", () => {
  const withFast = (build: typeof flat | typeof nested, enabled: boolean) => {
    if (build === flat) {
      const graph = flat();
      topNode(graph.workflow as Json, graph.ids.boolean).widgets_values = [
        enabled,
      ];
      return graph;
    }
    const graph = nested();
    syntheticInnerNode(
      graph.workflow as Json,
      graph.ids.boolean,
    ).widgets_values = [enabled];
    // In a subgraph the promoted widget on the instance is the value that runs.
    (
      topNode(graph.workflow as Json, graph.instanceId)
        .widgets_values as unknown[]
    )[graph.toggleIndex] = enabled;
    return graph;
  };
  const same: ModelPatch = {
    kind: "lora",
    lora_name: TURBO_FILE,
    strength_model: 1,
  };
  const hosted = [...HOST, TURBO_FILE];

  it.each([
    ["a top-level graph", flat],
    ["a subgraph definition", nested],
  ] as const)(
    "refuses the Lightning file as a user LoRA while fast generation is on (%s)",
    (_l, build) => {
      const { workflow } = withFast(build, true);
      let raised: unknown;
      try {
        write(workflow as Json, [same], 0, hosted);
      } catch (error) {
        raised = error;
      }

      expect((raised as ModelPatchRefusal).refusal).toBe(
        "canvas_model_patch_duplicate",
      );
    },
  );

  it("allows it while fast generation is off, because the loader then adds nothing", () => {
    const { workflow } = withFast(flat, false);

    expect(() => write(workflow as Json, [same], 0, hosted)).not.toThrow();
  });

  it("allows it when the Lightning loader is bypassed", () => {
    const { workflow, ids } = withFast(flat, true);
    topNode(workflow as Json, ids.lora).mode = 4;

    expect(() => write(workflow as Json, [same], 0, hosted)).not.toThrow();
  });

  it("allows a different file while fast generation is on", () => {
    const { workflow } = withFast(flat, true);

    expect(() => write(workflow as Json, [LORA], 0, hosted)).not.toThrow();
  });

  it("is judged on the file only: a sigma shift is never a duplicate", () => {
    const { workflow } = withFast(flat, true);

    expect(() => write(workflow as Json, [SHIFT], 0, hosted)).not.toThrow();
  });
});

// The route: the writer's one call site sits after fast generation, so the same-file rule judges the
// loader this run really has. The template is the hermetic one every fast-generation row uses.
const IDS = LIGHTNING_NODE_IDS;
const inputs = {
  task_mode: "t2va" as const,
  user_intent: "A quiet landscape with a gentle camera drift.",
  duration_milliseconds: 5167,
  frame_count: 124,
};
const TURBO_SPEC = familySpecs("image_to_video").find(
  (spec) => spec.slot === "image_turbo_lora",
)!;

function routeTemplate(): Json {
  const template = withLightningStructure(
    templateWithDirectLoaders() as Json,
    "image_to_video",
  );
  // The text and frame shape: the scheduler takes the switch's output.
  const scheduler = (template.nodes as Json[]).find(
    (node) => node.id === IDS.scheduler,
  )!;
  (scheduler.inputs as Json[]).push({
    name: "model",
    type: "MODEL",
    link: 5100,
  });
  const switchNode = (template.nodes as Json[]).find(
    (node) => node.id === IDS.modelSwitch,
  )!;
  (switchNode.outputs as Json[])[0]!.links.push(5100);
  (template.links as unknown[]).push([
    5100,
    IDS.modelSwitch,
    0,
    IDS.scheduler,
    1,
    "MODEL",
  ]);
  template.last_link_id = Math.max(Number(template.last_link_id), 5100);
  return template;
}

async function run(
  patches: readonly ModelPatch[] | undefined,
  options: {
    fast?: boolean;
    schedulerPatches?: number;
    host?: "ready" | "not_ready";
    listed?: readonly string[];
    /** The serialized tab the route reads; an empty one when not given. */
    canvas?: Json;
  } = {},
) {
  const base = installedInventory("image_to_video").inventory;
  const inventory: Record<string, string[]> = Object.fromEntries(
    Object.entries(base).map(([category, files]) => [category, [...files]]),
  );
  (inventory[TURBO_SPEC.folderCategory] ??= []).push(
    ...(options.listed ?? ["user-style.safetensors"]),
  );
  const registry = subgraphInstanceRegistry(nodeDefinitions(inventory));
  const ready = (options.host ?? "ready") === "ready";
  const request: FastGenerationRequest = {
    source: "setting",
    enabled: options.fast ?? true,
    lightningSteps: 6,
    normalSteps: 33,
  };
  const route: MaterializeRouteOptions = {
    signal: undefined,
    artifactScope: undefined,
    preparedCanonicalPrompt: undefined,
    loadTemplate: async () => routeTemplate(),
    readNodeDefinitions: () => (ready ? registry.registry : undefined),
    nodeDefinitionReadinessReached: () => ready,
    admitted: { status: "admitted" },
    fastGeneration: request,
    ...(patches === undefined
      ? {}
      : {
          canvasParameters: {
            model_patches: patches,
            scheduler_patches: options.schedulerPatches ?? 0,
          },
        }),
  };
  return resolveMaterializeRoute(
    options.canvas ?? { nodes: [], links: [] },
    inputs,
    route,
  );
}

const USER: ModelPatch = {
  kind: "lora",
  lora_name: "user-style.safetensors",
  strength_model: 0.4,
};

const nodesOf = (workflow: unknown): Json[] =>
  (workflow as Json).nodes as Json[];
const originOfModel = (workflow: unknown, id: number): number | undefined => {
  const node = nodesOf(workflow).find((entry) => entry.id === id)!;
  const input = (node.inputs as Json[]).find((entry) => entry.name === "model");
  const row = ((workflow as Json).links as unknown[][]).find(
    (link) => link[0] === input?.link,
  );
  return row === undefined ? undefined : Number(row[1]);
};
const typeOf = (workflow: unknown, id: number | undefined) =>
  String(nodesOf(workflow).find((entry) => entry.id === id)?.type);

describe("the route that materializes one segment", () => {
  it("writes the patches between the switch and the guider, after fast generation", async () => {
    const result = await run([USER, SHIFT]);
    const workflow = result.candidateWorkflow;

    expect(
      nodesOf(workflow).find((node) => node.id === IDS.boolean)!.widgets_values,
    ).toEqual([true]);
    const last = originOfModel(workflow, IDS.guider);
    const firstOfTwo = originOfModel(workflow, last!);
    expect([typeOf(workflow, firstOfTwo), typeOf(workflow, last)]).toEqual([
      "LoraLoaderModelOnly",
      "MiniMaxH3SigmaShift",
    ]);
    expect(originOfModel(workflow, firstOfTwo!)).toBe(IDS.modelSwitch);
  });

  it("follows the canvas's scheduler by the recorded count", async () => {
    const none = await run([USER, SHIFT], { schedulerPatches: 0 });
    const some = await run([USER, SHIFT], { schedulerPatches: 2 });

    expect(originOfModel(none.candidateWorkflow, IDS.scheduler)).toBe(
      IDS.modelSwitch,
    );
    expect(
      typeOf(
        some.candidateWorkflow,
        originOfModel(some.candidateWorkflow, IDS.scheduler),
      ),
    ).toBe("MiniMaxH3SigmaShift");
  });

  it("is judged after fast generation: the Lightning file is a duplicate only when fast is on", async () => {
    const turbo = {
      kind: "lora" as const,
      lora_name:
        installedInventory("image_to_video").chosen.get("image_turbo_lora")!,
      strength_model: 1,
    };
    const on = run([turbo], { fast: true, listed: [] });
    const off = run([turbo], { fast: false, listed: [] });

    await expect(on).rejects.toMatchObject({
      refusal: "canvas_model_patch_duplicate",
    });
    await expect(off).resolves.toBeDefined();
  });

  it("refuses a file the host no longer lists, and checks nothing when the host is not ready", async () => {
    const gone: ModelPatch = {
      kind: "lora",
      lora_name: "gone.safetensors",
      strength_model: 1,
    };

    await expect(run([gone])).rejects.toMatchObject({
      refusal: "canvas_model_patch_file_unavailable",
    });
    await expect(run([gone], { host: "not_ready" })).resolves.toBeDefined();
  });

  it("changes nothing for a canvas without patches", async () => {
    const plain = await run(undefined);
    const empty = await run([]);

    expect(nodesOf(empty.candidateWorkflow).map((node) => node.type)).toEqual(
      nodesOf(plain.candidateWorkflow).map((node) => node.type),
    );
    expect(originOfModel(plain.candidateWorkflow, IDS.guider)).toBe(
      IDS.modelSwitch,
    );
  });

  it("builds every segment from the served template: no node of the canvas reaches it", async () => {
    // The closure reader accepts a node between a media loader and the pack registry's socket as the
    // placement's own (that edge is rebuilt for every segment). This pins the claim: a segment is the
    // served template, spliced, and the canvas contributes only the typed patch rows, so such a node,
    // a plain image scale here, is absent from the materialized graph.
    const stray: Json = {
      nodes: [
        {
          id: 9001,
          type: "LoadImage",
          mode: 0,
          inputs: [],
          outputs: [{ name: "IMAGE", type: "IMAGE", links: [9101] }],
          widgets_values: ["a.png", "image"],
        },
        {
          id: 9002,
          type: "ImageScaleBy",
          mode: 0,
          inputs: [{ name: "image", type: "IMAGE", link: 9101 }],
          outputs: [{ name: "IMAGE", type: "IMAGE", links: [9102] }],
          widgets_values: ["lanczos", 0.5],
        },
        {
          id: 9003,
          type: "comfyui_h3_context.H3Context.ReferenceRegistry",
          mode: 0,
          inputs: [{ name: "images.image0", type: "IMAGE", link: 9102 }],
          outputs: [],
          widgets_values: [],
        },
      ],
      links: [
        [9101, 9001, 0, 9002, 0, "IMAGE"],
        [9102, 9002, 0, 9003, 0, "IMAGE"],
      ],
    };
    const clean = await run([USER, SHIFT]);
    const carried = await run([USER, SHIFT], { canvas: stray });
    const typesOf = (result: { candidateWorkflow: unknown }) =>
      nodesOf(result.candidateWorkflow).map((node) => node.type);

    expect(typesOf(carried)).not.toContain("ImageScaleBy");
    expect(typesOf(carried)).toEqual(typesOf(clean));
  });
});
