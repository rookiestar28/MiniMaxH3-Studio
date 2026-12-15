import { describe, expect, it, vi } from "vitest";

import {
  createAppModeController,
  type AppModeCompiledPrompt,
} from "../src/host/appMode";
import { resolveMaterializeRoute } from "../src/host/appModeRoutes";
import type { MaterializeRouteOptions } from "../src/host/appModeRoutes";
import { selectOfficialAsset } from "../src/host/officialAssetResolution";
import { MODE_TEMPLATE } from "../src/host/templateGraphTopology";
import type { FastGenerationRequest } from "../src/host/templateAcceleration";
import type { GenerationProfile } from "../src/contracts/generationProfileCodec";
import {
  TURBO_ABSENT,
  TURBO_RELOCATED,
  generationProfile,
  loadAvailableProfile,
} from "./support/generationProfileFixture";
import { fixtureBackedAppModeHost } from "./support/hostSeamTestDouble";
import { createQualifiedBasePrompt } from "./support/qualifiedBasePrompt";
import { acceptedQueueResponse } from "./support/queuePromptTestDouble";
import {
  familySpecs,
  installedInventory,
  nodeDefinitions,
  templateWithDirectLoaders,
} from "./support/officialAssetInventoryFixture";
import { subgraphInstanceRegistry } from "./support/hostBehaviourCatalogue";
import {
  compileWorkflowForRead,
  readQueuedLightning,
  type PromptOutput,
} from "./support/queuedPromptLightning";
import {
  LIGHTNING_NODE_IDS,
  withLightningStructure,
} from "./support/fastGenerationTemplateFixture";

type Json = Record<string, any>;

// The materialize route builds a run from the official template. These rows prove that the one
// seam which may switch the template's own Lightning values sits on the template the route
// materializes, decides from the request and the resolved turbo file, never writes the loader's
// own template object, and refuses a child that was authorized as lightning but cannot be honoured.

const inputs = {
  task_mode: "t2va" as const,
  user_intent: "A quiet landscape with a gentle camera drift.",
  duration_milliseconds: 5167,
  frame_count: 124,
};

const IDS = LIGHTNING_NODE_IDS;
// The user's normal-mode count. The template holds 20, so a write that never happened shows.
const NORMAL_STEPS = 33;

/**
 * A template whose Lightning switch is wired to the direct turbo loader the asset resolver already
 * finds, so the resolver sees exactly one loader of that type and the locator finds one structure.
 * The builder is shared with the browser harnesses, which run the same route on the same structure.
 */
function templateWithLightning(options: { enabled?: boolean } = {}): Json {
  return withLightningStructure(
    templateWithDirectLoaders() as Json,
    "image_to_video",
    options,
  );
}

type Host = "ready" | "not_ready";

async function route(
  template: Json,
  fastGeneration: FastGenerationRequest | undefined,
  settings: {
    omitRoles?: readonly string[];
    host?: Host;
    prepared?: MaterializeRouteOptions["preparedCanonicalPrompt"];
  } = {},
) {
  const { inventory } = installedInventory(
    "image_to_video",
    settings.omitRoles ?? [],
  );
  const registry = subgraphInstanceRegistry(nodeDefinitions(inventory));
  const ready = (settings.host ?? "ready") === "ready";
  const options: MaterializeRouteOptions = {
    signal: undefined,
    artifactScope: undefined,
    preparedCanonicalPrompt: settings.prepared,
    // The loader hands back the same object on every call, as a caching loader would.
    loadTemplate: async () => template,
    readNodeDefinitions: () => (ready ? registry.registry : undefined),
    nodeDefinitionReadinessReached: () => ready,
    admitted: { status: "admitted" },
    ...(fastGeneration === undefined ? {} : { fastGeneration }),
  };
  return resolveMaterializeRoute({ nodes: [], links: [] }, inputs, options);
}

const node = (workflow: unknown, id: number): Json =>
  ((workflow as Json).nodes as Json[]).find(
    (candidate) => candidate.id === id,
  )!;

const setting = (enabled: boolean, steps = 6): FastGenerationRequest => ({
  source: "setting",
  enabled,
  lightningSteps: steps,
  normalSteps: NORMAL_STEPS,
});

const loaderMode = (workflow: unknown): unknown =>
  node(workflow, Number(TURBO_ID)).mode ?? 0;

describe("the materialize route and fast generation", () => {
  it("changes nothing when the run carries no request", async () => {
    const template = templateWithLightning();
    const result = await route(template, undefined);
    expect(node(result.candidateWorkflow, IDS.boolean).widgets_values).toEqual([
      false,
    ]);
    expect(node(result.candidateWorkflow, IDS.fastInt).widgets_values).toEqual([
      4,
      "fixed",
    ]);
    expect(result.fastGeneration).toBeUndefined();
  });

  it("turns the template's own switch on at the setting's steps when the turbo file resolves", async () => {
    const result = await route(templateWithLightning(), setting(true, 6));
    const workflow = result.candidateWorkflow;
    expect(node(workflow, IDS.boolean).widgets_values).toEqual([true]);
    expect(node(workflow, IDS.boolean).widgets_values_named).toEqual({
      value: true,
    });
    expect(node(workflow, IDS.fastInt).widgets_values).toEqual([6, "fixed"]);
    // Nothing else the structure owns is written.
    expect(node(workflow, IDS.fullInt).widgets_values).toEqual([20, "fixed"]);
    expect(node(workflow, IDS.scheduler).widgets_values).toEqual([
      "simple",
      20,
      1,
    ]);
    expect(node(workflow, IDS.modelSwitch).widgets_values).toEqual([false]);
    expect(node(workflow, IDS.stepsSwitch).widgets_values).toEqual([false]);
    expect(result.fastGeneration).toEqual({ mode: "lightning", steps: 6 });
  });

  it("uses the step count of the request", async () => {
    const result = await route(templateWithLightning(), setting(true, 3));
    expect(node(result.candidateWorkflow, IDS.fastInt).widgets_values).toEqual([
      3,
      "fixed",
    ]);
    expect(result.fastGeneration).toEqual({ mode: "lightning", steps: 3 });
  });

  it("falls back to the standard path with a notice when the turbo file does not resolve", async () => {
    const result = await route(templateWithLightning(), setting(true), {
      omitRoles: ["image_turbo_lora"],
    });
    expect(node(result.candidateWorkflow, IDS.boolean).widgets_values).toEqual([
      false,
    ]);
    expect(node(result.candidateWorkflow, IDS.fastInt).widgets_values).toEqual([
      4,
      "fixed",
    ]);
    expect(node(result.candidateWorkflow, IDS.fullInt).widgets_values).toEqual([
      NORMAL_STEPS,
      "fixed",
    ]);
    expect(result.fastGeneration).toEqual({
      mode: "standard",
      notice: "fast_generation_lora_missing",
    });
  });

  it("falls back with a notice when the template has no switch structure", async () => {
    const result = await route(
      templateWithDirectLoaders() as Json,
      setting(true),
    );
    expect(result.fastGeneration).toEqual({
      mode: "standard",
      notice: "fast_generation_unavailable",
    });
  });

  it("falls back, and never refuses, when the host's inventory cannot be read", async () => {
    const result = await route(templateWithLightning(), setting(true), {
      host: "not_ready",
    });
    expect(node(result.candidateWorkflow, IDS.boolean).widgets_values).toEqual([
      false,
    ]);
    expect(node(result.candidateWorkflow, IDS.fullInt).widgets_values).toEqual([
      NORMAL_STEPS,
      "fixed",
    ]);
    expect(result.fastGeneration).toEqual({
      mode: "standard",
      notice: "fast_generation_lora_missing",
    });
  });

  it.each([
    ["the setting on", setting(true)],
    ["the setting off", setting(false)],
    ["no request at all", undefined],
    [
      "a child authorized as standard",
      { source: "authorized", mode: "standard", steps: NORMAL_STEPS },
    ],
  ] as const)(
    "bypasses the unresolved turbo loader, and only it, with %s",
    async (_name, request) => {
      const template = templateWithLightning();
      const before = structuredClone(template);
      const resolved = await route(templateWithLightning(), request);
      const missing = await route(template, request, {
        omitRoles: ["image_turbo_lora"],
      });
      expect(loaderMode(resolved.candidateWorkflow)).toBe(0);
      const bypassed = ((missing.candidateWorkflow as Json).nodes as Json[])
        .filter((candidate) => candidate.mode === 4)
        .map((candidate) => candidate.id);
      expect(bypassed).toEqual([Number(TURBO_ID)]);
      expect(template).toEqual(before);
    },
  );

  it("bypasses nothing when the host's inventory was not observed", async () => {
    const result = await route(templateWithLightning(), setting(true), {
      host: "not_ready",
    });
    expect(loaderMode(result.candidateWorkflow)).toBe(0);
  });

  it("with the setting off writes the normal-mode count and no notice", async () => {
    const result = await route(
      templateWithLightning({ enabled: true }),
      setting(false),
    );
    expect(node(result.candidateWorkflow, IDS.boolean).widgets_values).toEqual([
      false,
    ]);
    expect(node(result.candidateWorkflow, IDS.fastInt).widgets_values).toEqual([
      4,
      "fixed",
    ]);
    expect(node(result.candidateWorkflow, IDS.fullInt).widgets_values).toEqual([
      NORMAL_STEPS,
      "fixed",
    ]);
    expect(result.fastGeneration).toEqual({ mode: "standard" });
  });

  it("says the count could not be written where the template offers no place for it", async () => {
    const bare = await route(
      templateWithDirectLoaders() as Json,
      setting(false),
    );
    expect(bare.fastGeneration).toEqual({
      mode: "standard",
      notice: "fast_generation_unavailable",
    });
    const fixed = templateWithLightning({ enabled: true });
    node(fixed, IDS.fullInt).type = "PrimitiveFloat";
    const result = await route(fixed, setting(false));
    expect(node(result.candidateWorkflow, IDS.boolean).widgets_values).toEqual([
      false,
    ]);
    expect(node(result.candidateWorkflow, IDS.fullInt).widgets_values).toEqual([
      20,
      "fixed",
    ]);
    expect(result.fastGeneration).toEqual({
      mode: "standard",
      notice: "fast_generation_unavailable",
    });
  });

  it("applies a child authorized as lightning", async () => {
    const result = await route(templateWithLightning(), {
      source: "authorized",
      mode: "lightning",
      steps: 8,
    });
    expect(node(result.candidateWorkflow, IDS.boolean).widgets_values).toEqual([
      true,
    ]);
    expect(node(result.candidateWorkflow, IDS.fastInt).widgets_values).toEqual([
      8,
      "fixed",
    ]);
    expect(result.fastGeneration).toEqual({ mode: "lightning", steps: 8 });
  });

  it("refuses a child authorized as lightning when the turbo file no longer resolves", async () => {
    await expect(
      route(
        templateWithLightning(),
        { source: "authorized", mode: "lightning", steps: 6 },
        { omitRoles: ["image_turbo_lora"] },
      ),
    ).rejects.toMatchObject({
      name: "AppModeError",
      code: "fast_generation_child_mismatch",
    });
  });

  it("refuses a child authorized as lightning when the template has no switch structure", async () => {
    await expect(
      route(templateWithDirectLoaders() as Json, {
        source: "authorized",
        mode: "lightning",
        steps: 6,
      }),
    ).rejects.toMatchObject({ code: "fast_generation_child_mismatch" });
  });

  it("refuses a child authorized as lightning when the host cannot be read, instead of guessing", async () => {
    await expect(
      route(
        templateWithLightning(),
        { source: "authorized", mode: "lightning", steps: 6 },
        { host: "not_ready" },
      ),
    ).rejects.toMatchObject({ code: "fast_generation_child_mismatch" });
  });

  it("sets a child authorized as standard to false, and says when the template has no structure", async () => {
    const result = await route(templateWithLightning({ enabled: true }), {
      source: "authorized",
      mode: "standard",
      steps: 20,
    });
    expect(node(result.candidateWorkflow, IDS.boolean).widgets_values).toEqual([
      false,
    ]);
    expect(result.fastGeneration).toEqual({ mode: "standard" });
    const counted = await route(templateWithDirectLoaders() as Json, {
      source: "authorized",
      mode: "standard",
      steps: NORMAL_STEPS,
    });
    expect(counted.fastGeneration).toEqual({
      mode: "standard",
      notice: "fast_generation_unavailable",
    });
  });

  it("never writes the template object the loader keeps", async () => {
    // A loader may cache the parsed template. With the host unreadable the asset resolver does not
    // clone, so only the seam's own clone stands between this write and the cache.
    const template = templateWithLightning({ enabled: true });
    const before = structuredClone(template);
    const result = await route(
      template,
      { source: "authorized", mode: "standard", steps: NORMAL_STEPS },
      { host: "not_ready" },
    );
    expect(node(result.candidateWorkflow, IDS.boolean).widgets_values).toEqual([
      false,
    ]);
    expect(node(result.candidateWorkflow, IDS.fullInt).widgets_values).toEqual([
      NORMAL_STEPS,
      "fixed",
    ]);
    expect(template).toEqual(before);
  });
});

// Gate A3. The rows above read the workflow the route writes. A user is affected by what the host
// queues, so these rows compile the workflow the route produced (and the controller loaded) and read
// the model path of its guider and the steps of its scheduler. The reader never guesses a switch it
// cannot resolve, and the compile refuses a graph it cannot model, so neither can answer "no
// Lightning" for a graph it did not read. The supported host reads its own compile in the A7 rows.
const TURBO_ID = String(
  200 +
    familySpecs("image_to_video").findIndex(
      (spec) => spec.slot === "image_turbo_lora",
    ),
);
const NO_TURBO = { omitRoles: ["image_turbo_lora"] } as const;
const readOf = (workflow: unknown) =>
  readQueuedLightning(compileWorkflowForRead(workflow));
const PREPARED = {
  schema: "h3.context.production_canonical_lowering.v1",
  canonicalPrompt: inputs.user_intent,
  baseReportFingerprint: "sha256:" + "7".repeat(64),
  baseReportRevision: 0,
  overrideRevision: 1,
  reason: "Materialize approved Production segment prompt",
} as unknown as MaterializeRouteOptions["preparedCanonicalPrompt"];

describe("the queued prompt of a fast generation run", () => {
  describe.each([
    ["materialize", undefined],
    ["prepared", PREPARED],
  ] as const)("on the %s route", (_name, prepared) => {
    it.each([1, 3, 6, 8])(
      "holds the turbo LoRA on the guider path at %i steps when the setting is on",
      async (steps) => {
        const result = await route(
          templateWithLightning(),
          setting(true, steps),
          {
            prepared,
          },
        );
        expect(readOf(result.candidateWorkflow)).toEqual({
          guiders: [
            {
              id: String(IDS.guider),
              path: [String(IDS.modelSwitch), TURBO_ID],
              loras: [TURBO_ID],
              resolved: true,
            },
          ],
          schedulers: [{ id: String(IDS.scheduler), steps }],
        });
      },
    );

    it("holds no LoRA on the guider path, and the normal-mode count, when the setting is off", async () => {
      const result = await route(templateWithLightning(), setting(false), {
        prepared,
      });
      const read = readOf(result.candidateWorkflow);
      expect(read.guiders.map((guider) => guider.loras)).toEqual([[]]);
      expect(read.schedulers.map((s) => s.steps)).toEqual([NORMAL_STEPS]);
    });

    it("queues exactly the standard prompt when the turbo file does not resolve", async () => {
      const standard = await route(templateWithLightning(), setting(false), {
        ...NO_TURBO,
        prepared,
      });
      const fallback = await route(templateWithLightning(), setting(true, 6), {
        ...NO_TURBO,
        prepared,
      });
      expect(compileWorkflowForRead(fallback.candidateWorkflow)).toEqual(
        compileWorkflowForRead(standard.candidateWorkflow),
      );
      const read = readOf(fallback.candidateWorkflow);
      expect(read.guiders.map((guider) => guider.loras)).toEqual([[]]);
      expect(read.schedulers.map((s) => s.steps)).toEqual([NORMAL_STEPS]);
    });

    it("queues exactly the standard prompt when the template has no switch structure", async () => {
      const standard = await route(templateWithDirectLoaders(), undefined, {
        prepared,
      });
      const fallback = await route(
        templateWithDirectLoaders(),
        setting(true, 6),
        {
          prepared,
        },
      );
      expect(compileWorkflowForRead(fallback.candidateWorkflow)).toEqual(
        compileWorkflowForRead(standard.candidateWorkflow),
      );
      expect(readOf(fallback.candidateWorkflow)).toEqual({
        guiders: [],
        schedulers: [],
      });
    });
  });

  it("holds the authorized steps for a child authorized as lightning", async () => {
    // 7 is neither the template's own fast value (4) nor the standard value (20), so a write that
    // never happened cannot pass by coincidence.
    const result = await route(templateWithLightning(), {
      source: "authorized",
      mode: "lightning",
      steps: 7,
    });
    const read = readOf(result.candidateWorkflow);
    expect(read.guiders.map((guider) => guider.loras)).toEqual([[TURBO_ID]]);
    expect(read.schedulers.map((s) => s.steps)).toEqual([7]);
  });

  it("holds the standard path, at the count it carries, for a child authorized as standard", async () => {
    const result = await route(templateWithLightning({ enabled: true }), {
      source: "authorized",
      mode: "standard",
      steps: NORMAL_STEPS,
    });
    const read = readOf(result.candidateWorkflow);
    expect(read.guiders.map((guider) => guider.loras)).toEqual([[]]);
    expect(read.schedulers.map((s) => s.steps)).toEqual([NORMAL_STEPS]);
  });
});

describe("the queued-prompt reader and its compile", () => {
  // Hand-written graphs are negative controls only; the rows above read producer-built ones.
  const handWritten = (flag: unknown): PromptOutput => ({
    b: { class_type: "PrimitiveBoolean", inputs: { value: flag } },
    l: { class_type: "LoraLoaderModelOnly", inputs: {} },
    u: { class_type: "UNETLoader", inputs: {} },
    s: {
      class_type: "ComfySwitchNode",
      inputs: { switch: ["b", 0], on_true: ["l", 0], on_false: ["u", 0] },
    },
    g: { class_type: "BasicGuider", inputs: { model: ["s", 0] } },
    f: { class_type: "PrimitiveInt", inputs: { value: 6 } },
    n: { class_type: "PrimitiveInt", inputs: { value: 20 } },
    t: {
      class_type: "ComfySwitchNode",
      inputs: { switch: ["b", 0], on_true: ["f", 0], on_false: ["n", 0] },
    },
    c: { class_type: "BasicScheduler", inputs: { steps: ["t", 0] } },
  });

  it("follows the on branch to the LoRA and the fast steps", () => {
    expect(readQueuedLightning(handWritten(true))).toEqual({
      guiders: [{ id: "g", path: ["s", "l"], loras: ["l"], resolved: true }],
      schedulers: [{ id: "c", steps: 6 }],
    });
  });

  it("follows the off branch to the base loader and the full steps", () => {
    expect(readQueuedLightning(handWritten(false))).toEqual({
      guiders: [{ id: "g", path: ["s", "u"], loras: [], resolved: true }],
      schedulers: [{ id: "c", steps: 20 }],
    });
  });

  it.each([
    ["a Boolean that is a missing node", ["missing", 0]],
    ["a Boolean that is not a Boolean", "yes"],
    ["no Boolean at all", undefined],
  ])("leaves the answer open for %s, and never guesses", (_name, flag) => {
    expect(readQueuedLightning(handWritten(flag))).toEqual({
      guiders: [{ id: "g", path: ["s"], loras: [], resolved: false }],
      schedulers: [{ id: "c", steps: undefined }],
    });
  });

  it("stops at a cycle instead of looping, and leaves the answer open", () => {
    const read = readQueuedLightning({
      a: { class_type: "ComfySwitchNode", inputs: { switch: ["b", 0] } },
      b: { class_type: "ComfySwitchNode", inputs: { switch: ["a", 0] } },
      g: { class_type: "BasicGuider", inputs: { model: ["a", 0] } },
    });
    expect(read.guiders).toEqual([
      { id: "g", path: ["a"], loras: [], resolved: false },
    ]);
  });

  it("lets an edge override the widget of the same name, as the host's serializer does", () => {
    const output = compileWorkflowForRead({
      nodes: [
        {
          id: 1,
          type: "BasicScheduler",
          widgets_values: ["simple", 20, 1],
          inputs: [{ name: "steps", type: "INT", link: 9 }],
        },
        {
          id: 2,
          type: "PrimitiveInt",
          widgets_values: [7, "fixed"],
          inputs: [],
        },
      ],
      links: [[9, 2, 0, 1, 0, "INT"]],
    });
    expect(output["1"]!.inputs.steps).toEqual(["2", 0]);
    expect(readQueuedLightning(output).schedulers).toEqual([
      { id: "1", steps: 7 },
    ]);
  });

  it.each([
    ["a subgraph definition", { definitions: { subgraphs: [{ id: "x" }] } }],
    ["a muted node", { nodes: [{ id: 1, type: "X", mode: 2, inputs: [] }] }],
    ["a bypassed node", { nodes: [{ id: 1, type: "X", mode: 4, inputs: [] }] }],
  ])(
    "refuses %s rather than reading a graph it did not model",
    (_name, graph) => {
      expect(() =>
        compileWorkflowForRead({ nodes: [], links: [], ...graph }),
      ).toThrow();
    },
  );
});

// The controller hands the request to the route through an explicit option list, so an omission
// there would drop it silently. These rows go through `start` and `prepareCanvas`, with a host
// double that accepts the queue, to prove the request reaches the route, the outcome reaches the
// result, a fallback still queues, and a refused child writes nothing to the canvas.
describe("the controller and fast generation", () => {
  const emptyCanvas = (): Json => ({
    last_node_id: 0,
    last_link_id: 0,
    nodes: [],
    links: [],
    groups: [],
    config: {},
    extra: {},
    version: 0.4,
  });

  function controllerHost(template: Json, omitRoles: readonly string[] = []) {
    const { inventory } = installedInventory("image_to_video", omitRoles);
    const registry = subgraphInstanceRegistry(nodeDefinitions(inventory));
    const materializedPrompt = (): Record<string, unknown> => {
      const output = createQualifiedBasePrompt(
        inputs,
        {},
        { sharedDurationSource: true },
      ) as Record<string, Json>;
      for (const spec of familySpecs("image_to_video")) {
        const selected = selectOfficialAsset(
          spec,
          inventory[spec.folderCategory] ?? [],
        );
        if (selected === undefined) continue;
        output[`asset-${spec.slot}`] = {
          class_type: spec.loaderType,
          inputs: { [spec.widgetName]: selected.value },
        };
      }
      return output;
    };
    let visible = emptyCanvas();
    const loadGraphData = vi.fn((candidate: unknown) => {
      visible = structuredClone(candidate) as Json;
    });
    const createDetachedGraph = vi.fn((candidate: unknown) => ({
      candidate: structuredClone(candidate),
    }));
    const graphToPrompt = vi.fn((graph?: unknown): AppModeCompiledPrompt => {
      const candidate =
        graph === undefined
          ? visible
          : (graph as { candidate?: unknown }).candidate;
      return {
        output: materializedPrompt(),
        workflow: candidate,
      } as AppModeCompiledPrompt;
    });
    const { app, api } = fixtureBackedAppModeHost(
      {
        loadApiJson: vi.fn(),
        loadGraphData,
        graphToPrompt,
        graph: { serialize: () => visible },
      },
      { queuePrompt: vi.fn().mockResolvedValue(acceptedQueueResponse(1)) },
    );
    const controller = createAppModeController(app, api, {
      loadTemplate: () => template,
      loadProfile: loadAvailableProfile,
      createDetachedGraph,
      readNodeDefinitions: () => registry.registry,
    });
    return { controller, api, loadGraphData, visible: () => visible };
  }

  it("carries the request to the route and the outcome to the start result", async () => {
    const host = controllerHost(templateWithLightning());
    const result = await host.controller.start(inputs, {
      fastGeneration: setting(true, 6),
    });
    expect(result.fastGeneration).toEqual({ mode: "lightning", steps: 6 });
    expect(node(host.visible(), IDS.boolean).widgets_values).toEqual([true]);
    expect(node(host.visible(), IDS.fastInt).widgets_values).toEqual([
      6,
      "fixed",
    ]);
    expect(host.api.queuePrompt).toHaveBeenCalledTimes(1);
  });

  it("leaves a run without a request exactly as it was built before", async () => {
    const host = controllerHost(templateWithLightning());
    const result = await host.controller.start(inputs);
    expect("fastGeneration" in result).toBe(false);
    expect(node(host.visible(), IDS.boolean).widgets_values).toEqual([false]);
    expect(node(host.visible(), IDS.fastInt).widgets_values).toEqual([
      4,
      "fixed",
    ]);
  });

  it("carries the outcome to the canvas result and queues nothing", async () => {
    const host = controllerHost(templateWithLightning());
    const result = await host.controller.prepareCanvas(inputs, {
      fastGeneration: setting(true, 5),
    });
    expect(result.fastGeneration).toEqual({ mode: "lightning", steps: 5 });
    expect(node(host.visible(), IDS.boolean).widgets_values).toEqual([true]);
    expect(host.api.queuePrompt).not.toHaveBeenCalled();
  });

  it("still queues a fallback run and reports the notice", async () => {
    const host = controllerHost(templateWithLightning(), ["image_turbo_lora"]);
    const result = await host.controller.start(inputs, {
      fastGeneration: setting(true, 6),
    });
    expect(result.fastGeneration).toEqual({
      mode: "standard",
      notice: "fast_generation_lora_missing",
    });
    expect(node(host.visible(), IDS.boolean).widgets_values).toEqual([false]);
    expect(host.api.queuePrompt).toHaveBeenCalledTimes(1);
  });

  it("refuses a child authorized as lightning before anything is written or queued", async () => {
    const host = controllerHost(templateWithLightning(), ["image_turbo_lora"]);
    await expect(
      host.controller.start(inputs, {
        fastGeneration: { source: "authorized", mode: "lightning", steps: 6 },
      }),
    ).rejects.toMatchObject({ code: "fast_generation_child_mismatch" });
    expect(host.loadGraphData).not.toHaveBeenCalled();
    expect(host.api.queuePrompt).not.toHaveBeenCalled();
  });

  // Gate A3: the canvas the controller loads is what the host compiles and queues, so these rows
  // read the compile of that canvas.
  it("queues a canvas that holds the turbo LoRA on the guider path at the setting's steps", async () => {
    const host = controllerHost(templateWithLightning());
    await host.controller.start(inputs, { fastGeneration: setting(true, 6) });
    const read = readOf(host.visible());
    expect(read.guiders.map((guider) => guider.loras)).toEqual([[TURBO_ID]]);
    expect(read.schedulers.map((s) => s.steps)).toEqual([6]);
    expect(host.api.queuePrompt).toHaveBeenCalledTimes(1);
  });

  it("prepares a canvas that holds the setting's steps and queues nothing", async () => {
    const host = controllerHost(templateWithLightning());
    await host.controller.prepareCanvas(inputs, {
      fastGeneration: setting(true, 5),
    });
    const read = readOf(host.visible());
    expect(read.guiders.map((guider) => guider.loras)).toEqual([[TURBO_ID]]);
    expect(read.schedulers.map((s) => s.steps)).toEqual([5]);
    expect(host.api.queuePrompt).not.toHaveBeenCalled();
  });

  it("queues the standard canvas, and still queues, when the turbo file does not resolve", async () => {
    const host = controllerHost(templateWithLightning(), ["image_turbo_lora"]);
    await host.controller.start(inputs, { fastGeneration: setting(true, 6) });
    const read = readOf(host.visible());
    expect(read.guiders.map((guider) => guider.loras)).toEqual([[]]);
    expect(read.schedulers.map((s) => s.steps)).toEqual([NORMAL_STEPS]);
    expect(host.api.queuePrompt).toHaveBeenCalledTimes(1);
  });

  it("queues the standard canvas with the setting off, and carries no notice", async () => {
    const host = controllerHost(templateWithLightning());
    const result = await host.controller.start(inputs, {
      fastGeneration: setting(false),
    });
    const read = readOf(host.visible());
    expect(read.guiders.map((guider) => guider.loras)).toEqual([[]]);
    expect(read.schedulers.map((s) => s.steps)).toEqual([NORMAL_STEPS]);
    expect(result.fastGeneration).toEqual({ mode: "standard" });
    expect(host.api.queuePrompt).toHaveBeenCalledTimes(1);
  });
});

// The status line is drawn from the host's own profile, so the controller exposes the Lightning
// LoRA status of the selected mode's family. It is read from the profile the admission already
// loaded and cached, never fetched on its own, and a host whose profile was not read gives no answer
// rather than a verdict.
describe("the controller's Lightning LoRA status", () => {
  function controllerOver(loadProfile: () => GenerationProfile) {
    const { app, api } = fixtureBackedAppModeHost(
      {
        loadApiJson: vi.fn(),
        loadGraphData: vi.fn(),
        graphToPrompt: vi.fn(),
        graph: { serialize: () => ({}) },
      },
      {},
    );
    return createAppModeController(app, api, { loadProfile });
  }

  it("gives no answer before the profile has been read, and never reads it itself", () => {
    const loadProfile = vi.fn(() => generationProfile());
    const controller = controllerOver(loadProfile);
    expect(controller.turboLora("t2va")).toBeUndefined();
    expect(loadProfile).not.toHaveBeenCalled();
  });

  it("answers for the basis of the mode once the admission has read the profile", async () => {
    // The wire carries one status per basis, and each mode reads the entry of its own basis. The
    // three differ here so that a read of the wrong entry cannot pass.
    const controller = controllerOver(() =>
      generationProfile({
        image: TURBO_ABSENT,
        reference: TURBO_RELOCATED,
      }),
    );
    await controller.admission("t2va");
    expect(controller.turboLora("t2va")).toBe("present");
    expect(controller.turboLora("i2va")).toBe("absent");
    expect(controller.turboLora("l2va")).toBe("absent");
    expect(controller.turboLora("fl2va")).toBe("absent");
    expect(controller.turboLora("ref2va")).toBe("relocated");
  });

  it("gives no answer for a mode the profile does not name", async () => {
    const controller = controllerOver(() => generationProfile());
    await controller.admission("t2va");
    expect(controller.turboLora("not_a_mode")).toBeUndefined();
  });

  it("gives no answer when the profile could not be read, and forgets an answer on a refresh that fails", async () => {
    let fail = false;
    const controller = controllerOver(() => {
      if (fail) throw new Error("profile unavailable");
      return generationProfile({ image: TURBO_ABSENT });
    });
    await controller.admission("i2va");
    expect(controller.turboLora("i2va")).toBe("absent");
    fail = true;
    await controller.admission("i2va", { refresh: true });
    expect(controller.turboLora("i2va")).toBeUndefined();
  });

  it("replaces the answer when a refresh reads a changed profile", async () => {
    let call = 0;
    const controller = controllerOver((): GenerationProfile => {
      call += 1;
      return generationProfile(
        call === 1 ? { image: TURBO_ABSENT } : undefined,
      );
    });
    await controller.admission("i2va");
    expect(controller.turboLora("i2va")).toBe("absent");
    await controller.admission("i2va", { refresh: true });
    expect(controller.turboLora("i2va")).toBe("present");
  });
});

// . A managed sequence decides its acceleration once, at Start, for every family its plan
// uses. The controller is the one place that can answer both questions for a task mode: what the
// host's profile says about the Lightning LoRA, and whether the template that mode runs has the
// switch structure. The answer is a question about the host, so it must never throw or block.
describe("the controller's fast generation availability for a managed family", () => {
  function controllerFor(
    template: () => unknown,
    loadProfile: () => GenerationProfile = loadAvailableProfile,
  ) {
    const loadTemplate = vi.fn((_name: string) => template());
    const { app, api } = fixtureBackedAppModeHost(
      {
        loadApiJson: vi.fn(),
        loadGraphData: vi.fn(),
        graphToPrompt: vi.fn(),
        graph: { serialize: () => ({}) },
      },
      {},
    );
    const controller = createAppModeController(app, api, {
      loadProfile,
      loadTemplate,
    });
    return { controller, loadTemplate };
  }

  it("answers the profile's status and the template's switch for the task mode", async () => {
    const { controller, loadTemplate } = controllerFor(() =>
      templateWithLightning(),
    );
    await expect(controller.fastGenerationFamily("t2va")).resolves.toEqual({
      turbo: "present",
      hasSwitch: true,
    });
    expect(loadTemplate).toHaveBeenCalledWith(MODE_TEMPLATE.t2va);
  });

  it("answers that a template without the switch structure has no switch", async () => {
    const { controller } = controllerFor(
      () => templateWithDirectLoaders() as Json,
    );
    await expect(controller.fastGenerationFamily("t2va")).resolves.toEqual({
      turbo: "present",
      hasSwitch: false,
    });
  });

  it("reads each mode's own basis and its own template", async () => {
    const { controller, loadTemplate } = controllerFor(
      () => templateWithLightning(),
      () =>
        generationProfile({
          image: TURBO_ABSENT,
          reference: TURBO_RELOCATED,
        }),
    );
    await expect(controller.fastGenerationFamily("i2va")).resolves.toEqual({
      turbo: "absent",
      hasSwitch: true,
    });
    await expect(controller.fastGenerationFamily("ref2va")).resolves.toEqual({
      turbo: "relocated",
      hasSwitch: true,
    });
    expect(loadTemplate.mock.calls.map((call) => call[0])).toEqual([
      MODE_TEMPLATE.i2va,
      MODE_TEMPLATE.ref2va,
    ]);
  });

  it("gives no LoRA verdict when the profile cannot be read, and still answers for the template", async () => {
    const { controller } = controllerFor(
      () => templateWithLightning(),
      () => {
        throw new Error("profile unavailable");
      },
    );
    await expect(controller.fastGenerationFamily("t2va")).resolves.toEqual({
      turbo: undefined,
      hasSwitch: true,
    });
  });

  it.each([
    [
      "throws",
      () => {
        throw new Error("template unavailable");
      },
    ],
    ["rejects", () => Promise.reject(new Error("template unavailable"))],
    ["is not an object", () => "not a workflow"],
  ])(
    "answers that there is no switch, and never rejects, when the template load %s",
    async (_title, template) => {
      const { controller } = controllerFor(template);
      await expect(controller.fastGenerationFamily("t2va")).resolves.toEqual({
        turbo: "present",
        hasSwitch: false,
      });
    },
  );

  it("answers for a mode no template serves without loading anything", async () => {
    const { controller, loadTemplate } = controllerFor(() =>
      templateWithLightning(),
    );
    await expect(
      controller.fastGenerationFamily("not_a_mode"),
    ).resolves.toEqual({ turbo: undefined, hasSwitch: false });
    expect(loadTemplate).not.toHaveBeenCalled();
  });

  it("never writes the template object the loader keeps", async () => {
    const template = templateWithLightning();
    const before = JSON.stringify(template);
    const { controller } = controllerFor(() => template);
    await controller.fastGenerationFamily("t2va");
    expect(JSON.stringify(template)).toBe(before);
  });
});
