import { describe, expect, it, vi } from "vitest";

import {
  createAppModeController,
  type AppModeCompiledPrompt,
} from "../src/host/appMode";
import { graphFingerprint } from "../src/host/appModeContract";
import {
  resolveConnectRoute,
  resolveExistingRoute,
} from "../src/host/appModeRoutes";
import {
  applyCustomAssetsToCanvas,
  CustomAssetError,
} from "../src/host/customAssetResolution";
import { H3_LIGHTNING_STEPS_SETTING_ID } from "../src/host/fastGenerationSettings";
import { modelFilesForRuns } from "../src/host/generationSteps";
import {
  AUTOMATIC_MODEL_FILES,
  H3_MODEL_FILES_SETTING_ID,
  createModelFileSettingsAdapter,
  withModelFileChoice,
  type ModelFileChoices,
} from "../src/host/modelFileSettings";
import type { MaterializationAssetRole } from "../src/host/officialAssetResolution";
import { communityCanvas } from "./support/connectFixture";
import {
  LOADER_IDS,
  loaderTemplate,
  readSlot,
  type LoaderShape,
} from "./support/customAssetTemplateFixture";
import {
  LIGHTNING_NODE_IDS,
  turboLoaderId,
  withDirectLoaders,
  withLightningStructure,
} from "./support/fastGenerationTemplateFixture";
import { loadAvailableProfile } from "./support/generationProfileFixture";
import { subgraphInstanceRegistry } from "./support/hostBehaviourCatalogue";
import { fixtureBackedAppModeHost } from "./support/hostSeamTestDouble";
import { existingManagedHostGraphFixture } from "./support/managedHostGraphFixture";
import {
  familySpecs,
  installedInventory,
  nodeDefinitions,
} from "./support/officialAssetInventoryFixture";
import { createQualifiedBasePrompt } from "./support/qualifiedBasePrompt";
import { acceptedQueueResponse } from "./support/queuePromptTestDouble";
import { loadSyntheticTemplate } from "./support/templateFixture";

type Json = Record<string, any>;

// A chosen file on the user's own canvas (the existing-canvas and connect routes): only the chosen
// slots are written, only into the loader the run reads, and the user's switch and style LoRAs stay
// theirs.

const FAMILY = "image_to_video" as const;

const OWN: Readonly<Partial<Record<MaterializationAssetRole, string>>> = {
  video_unet: "Own\\My_Main_Model.safetensors",
  text_encoder: "Own\\My_Encoder.safetensors",
  video_vae: "Own\\My_Video_Vae.safetensors",
  audio_vae: "Own\\My_Audio_Vae.safetensors",
  image_turbo_lora: "Own\\My_Turbo_8step.safetensors",
};

const PLAIN_SLOTS = [
  "video_unet",
  "text_encoder",
  "video_vae",
  "audio_vae",
] as const;

function definitions(): unknown {
  const { inventory } = installedInventory(FAMILY);
  const copy = Object.fromEntries(
    Object.entries(inventory).map(([key, values]) => [key, [...values]]),
  );
  for (const spec of familySpecs(FAMILY)) {
    const own = OWN[spec.slot];
    if (own !== undefined) copy[spec.folderCategory]!.push(own);
  }
  return nodeDefinitions(copy);
}

function choose(
  slots: readonly MaterializationAssetRole[],
  values: Partial<Record<MaterializationAssetRole, string>> = {},
): ModelFileChoices {
  return slots.reduce(
    (result, slot) =>
      withModelFileChoice(result, slot, {
        mode: "custom",
        value: values[slot] ?? OWN[slot]!,
        ...(slot === "image_turbo_lora" ? { steps: 8 } : {}),
      }),
    AUTOMATIC_MODEL_FILES,
  );
}

const apply = (
  workflow: Json,
  choices: ModelFileChoices,
  nodeDefinitionRegistry: unknown = definitions(),
) =>
  applyCustomAssetsToCanvas({
    workflow,
    family: FAMILY,
    choices,
    nodeDefinitions: nodeDefinitionRegistry,
  }) as Json;

const refusal = (run: () => unknown): [string, string] | undefined => {
  try {
    run();
  } catch (error) {
    if (error instanceof CustomAssetError) return [error.code, error.slot];
    throw error;
  }
  return undefined;
};

const node = (workflow: Json, id: number): Json =>
  (workflow.nodes as Json[]).find((candidate) => candidate.id === id)!;

const specId = (slot: MaterializationAssetRole): number =>
  200 + familySpecs(FAMILY).findIndex((spec) => spec.slot === slot);

const templateDefault = (slot: MaterializationAssetRole): string =>
  familySpecs(FAMILY).find((spec) => spec.slot === slot)!.templateDefault;

/** One loader per slot, both VAEs wired to their decoders, and the Lightning switch. */
function withUserLoaders(canvas: Json, switchOn = false): Json {
  withDirectLoaders(canvas, FAMILY);
  withLightningStructure(canvas, FAMILY, { enabled: switchOn });
  (canvas.nodes as Json[]).push(
    {
      id: 6001,
      type: "VAEDecode",
      mode: 0,
      inputs: [{ name: "vae", type: "VAE", link: 6001 }],
    },
    {
      id: 6002,
      type: "VAEDecodeAudio",
      mode: 0,
      inputs: [{ name: "vae", type: "VAE", link: 6002 }],
    },
  );
  (canvas.links as unknown[]).push(
    [6001, specId("video_vae"), 0, 6001, 0, "VAE"],
    [6002, specId("audio_vae"), 0, 6002, 0, "VAE"],
  );
  return canvas;
}

const userCanvas = (switchOn = false): Json =>
  withUserLoaders(communityCanvas() as Json, switchOn);

const loraId = turboLoaderId(FAMILY);
const value = (workflow: Json, id: number): unknown =>
  node(workflow, id).widgets_values[0];
const fastSteps = (workflow: Json): unknown =>
  value(workflow, LIGHTNING_NODE_IDS.fastInt);
const switchValue = (workflow: Json): unknown =>
  value(workflow, LIGHTNING_NODE_IDS.boolean);

function addStyleLora(workflow: Json): Json {
  (workflow.nodes as Json[]).push({
    id: 7001,
    type: "LoraLoaderModelOnly",
    mode: 0,
    inputs: [{ name: "lora_name", type: "COMBO" }],
    widgets_values: ["their_style.safetensors"],
    widgets_values_named: { lora_name: "their_style.safetensors" },
  });
  return workflow;
}

describe("a chosen file written into a canvas graph", () => {
  it.each(["direct", "subgraph"] satisfies LoaderShape[])(
    "writes the model, the encoder and each VAE where a %s run reads them",
    (shape) => {
      const graph = loaderTemplate(shape, FAMILY) as Json;
      const before = structuredClone(graph);
      const result = apply(graph, choose(PLAIN_SLOTS));
      for (const slot of PLAIN_SLOTS)
        expect(readSlot(result, shape, FAMILY, slot).effective, slot).toBe(
          OWN[slot],
        );
      expect(graph).toEqual(before);
    },
  );

  it("changes the chosen widgets and nothing else", () => {
    const graph = userCanvas();
    const expected = structuredClone(graph);
    const target = node(expected, specId("video_unet"));
    target.widgets_values = [OWN.video_unet];
    target.widgets_values_named = { unet_name: OWN.video_unet };
    expect(apply(graph, choose(["video_unet"]))).toEqual(expected);
  });

  it("returns the user's graph itself when every slot is automatic", () => {
    const graph = userCanvas(true);
    expect(apply(graph, AUTOMATIC_MODEL_FILES, null)).toBe(graph);
  });

  it.each(PLAIN_SLOTS)("refuses a %s the host no longer lists", (slot) => {
    expect(
      refusal(() =>
        apply(userCanvas(), choose([slot], { [slot]: "gone.safetensors" })),
      ),
    ).toEqual(["custom_asset_not_listed", slot]);
  });

  it("refuses when the host lists cannot be read", () => {
    expect(
      refusal(() => apply(userCanvas(), choose(["video_unet"]), null)),
    ).toEqual(["custom_asset_list_unreadable", "video_unet"]);
  });

  const spare = (graph: Json, mode: number): Json => {
    (graph.nodes as Json[]).push({
      ...structuredClone(node(graph, specId("video_unet"))),
      id: 7100,
      mode,
    });
    return graph;
  };

  it("refuses two active loaders of one slot", () => {
    expect(
      refusal(() => apply(spare(userCanvas(), 0), choose(["video_unet"]))),
    ).toEqual(["custom_asset_loader_unlocated", "video_unet"]);
  });

  it.each([
    ["muted", 2],
    ["bypassed", 4],
  ])("does not count a %s spare loader, and leaves it alone", (_, mode) => {
    const result = apply(spare(userCanvas(), mode), choose(["video_unet"]));
    expect(value(result, specId("video_unet"))).toBe(OWN.video_unet);
    expect(value(result, 7100)).toBe(templateDefault("video_unet"));
  });

  it.each([
    [
      "no loader",
      (graph: Json) => {
        graph.nodes = (graph.nodes as Json[]).filter(
          (candidate) => candidate.id !== specId("video_unet"),
        );
      },
    ],
    [
      "only a bypassed loader",
      (graph: Json) => {
        node(graph, specId("video_unet")).mode = 4;
      },
    ],
  ])("refuses a canvas with %s", (_, change) => {
    const graph = userCanvas();
    change(graph);
    expect(refusal(() => apply(graph, choose(["video_unet"])))).toEqual([
      "custom_asset_loader_unlocated",
      "video_unet",
    ]);
  });
});

describe("a chosen Lightning LoRA on a canvas graph", () => {
  const lora = choose(["image_turbo_lora"]);

  it("writes the file but not the steps while the user's switch is off", () => {
    const result = apply(userCanvas(false), lora);
    expect(value(result, loraId)).toBe(OWN.image_turbo_lora);
    expect(fastSteps(result)).toBe(4);
    expect(switchValue(result)).toBe(false);
  });

  it("writes the file and its steps when the user's switch is on", () => {
    const result = apply(userCanvas(true), lora);
    expect(value(result, loraId)).toBe(OWN.image_turbo_lora);
    expect(fastSteps(result)).toBe(8);
    expect(switchValue(result)).toBe(true);
  });

  it.each([false, true])(
    "never touches a style LoRA outside the switch (switch on: %s)",
    (on) => {
      const result = apply(addStyleLora(userCanvas(on)), lora);
      expect(value(result, 7001)).toBe("their_style.safetensors");
      expect(value(result, loraId)).toBe(OWN.image_turbo_lora);
    },
  );

  const noStructure: ReadonlyArray<[string, () => Json]> = [
    [
      "no switch",
      () => {
        const graph = addStyleLora(userCanvas(true));
        graph.nodes = (graph.nodes as Json[]).filter(
          (candidate) => candidate.id !== LIGHTNING_NODE_IDS.boolean,
        );
        return graph;
      },
    ],
    [
      "a bypassed Lightning loader",
      () => {
        const graph = userCanvas(true);
        node(graph, loraId).mode = 4;
        return graph;
      },
    ],
    [
      "two switches",
      () => {
        const graph = userCanvas(true);
        graph.definitions = {
          subgraphs: [
            {
              id: "second-switch",
              nodes: structuredClone(graph.nodes),
              links: structuredClone(graph.links),
            },
          ],
        };
        return graph;
      },
    ],
  ];

  it.each(noStructure)(
    "writes nothing and refuses nothing on a graph with %s",
    (_, build) => {
      for (const choices of [
        lora,
        choose(["image_turbo_lora"], {
          image_turbo_lora: "gone.safetensors",
        }),
      ]) {
        const graph = build();
        expect(apply(graph, choices)).toEqual(graph);
      }
    },
  );

  const gone = choose(["image_turbo_lora"], {
    image_turbo_lora: "gone.safetensors",
  });

  it("refuses a file the host no longer lists while the switch is on", () => {
    expect(refusal(() => apply(userCanvas(true), gone))).toEqual([
      "custom_asset_not_listed",
      "image_turbo_lora",
    ]);
  });

  it("ignores a file the host no longer lists while the switch is off", () => {
    const graph = userCanvas(false);
    expect(apply(graph, gone)).toEqual(graph);
  });
});

const inputs = {
  task_mode: "t2va" as const,
  user_intent: "A red kite crosses the sky while the camera follows its arc.",
  duration_milliseconds: 5167,
  frame_count: 124,
};

const routeFiles = (modelFiles: ModelFileChoices | undefined) => ({
  modelFiles,
  readNodeDefinitions: definitions,
  nodeDefinitionReadinessReached: () => true,
  // These cases are about the chosen files: with no served template, the size stays as it is.
  loadTemplate: async () => {
    throw new Error("no served template");
  },
});

describe("the step count a run's choices carry on a canvas", () => {
  const LEGACY = 8;
  const GROUP = 6;

  /** Stored: the user's LoRA with its old step count, and a group count set since. */
  function stored() {
    const values = new Map<string, unknown>([
      [
        H3_MODEL_FILES_SETTING_ID,
        {
          image_turbo_lora: {
            mode: "custom",
            value: OWN.image_turbo_lora,
            steps: LEGACY,
          },
        },
      ],
      [H3_LIGHTNING_STEPS_SETTING_ID, { image_to_video: GROUP }],
    ]);
    const seam = {
      getSettingValue: (id: string) => values.get(id),
      setSettingValueAsync: async (id: string, next: unknown) => {
        values.set(id, next);
      },
    };
    const forRuns = modelFilesForRuns(
      createModelFileSettingsAdapter(seam),
      seam,
    );
    return { values, choices: forRuns.read() };
  }

  it("writes the group count, not the one stored with the LoRA, when the switch is on", () => {
    const { values, choices } = stored();
    expect(fastSteps(apply(userCanvas(true), choices))).toBe(GROUP);
    expect(values.get(H3_MODEL_FILES_SETTING_ID)).toMatchObject({
      image_turbo_lora: { steps: LEGACY },
    });
  });

  it("writes no count while the user's switch is off", () => {
    const { choices } = stored();
    const before = fastSteps(userCanvas(false));
    expect(before).not.toBe(GROUP);
    expect(fastSteps(apply(userCanvas(false), choices))).toBe(before);
  });
});

describe("the canvas routes", () => {
  const connect = (modelFiles?: ModelFileChoices) =>
    resolveConnectRoute(
      userCanvas(),
      inputs,
      undefined,
      undefined,
      routeFiles(modelFiles),
    );
  // A canvas that already carries the context pipeline, with the user's model loader on it.
  const existing = (modelFiles?: ModelFileChoices) =>
    resolveExistingRoute(
      withDirectLoaders(
        structuredClone(
          existingManagedHostGraphFixture(inputs).workflow,
        ) as Json,
        FAMILY,
        { only: ["video_unet"] },
      ),
      inputs,
      undefined,
      undefined,
      routeFiles(modelFiles),
    );

  it.each([
    ["connect", connect],
    ["existing", existing],
  ])(
    "the %s route carries the chosen file in the candidate it fingerprints",
    async (_, run) => {
      const result = await run(choose(["video_unet"]));
      const candidate = result.candidateWorkflow as Json;
      expect(value(candidate, specId("video_unet"))).toBe(OWN.video_unet);
      expect(result.expectedGraphFingerprint).toBe(graphFingerprint(candidate));
    },
  );

  it.each([
    ["connect", connect],
    ["existing", existing],
  ])(
    "the %s route leaves every loader alone when nothing is chosen",
    async (_, run) => {
      const candidate = (await run()).candidateWorkflow as Json;
      expect((await run(AUTOMATIC_MODEL_FILES)).candidateWorkflow).toEqual(
        candidate,
      );
      expect(value(candidate, specId("video_unet"))).toBe(
        templateDefault("video_unet"),
      );
    },
  );

  it.each([
    ["connect", connect],
    ["existing", existing],
  ])("the %s route refuses a file the host no longer lists", async (_, run) => {
    await expect(
      run(choose(["video_unet"], { video_unet: "gone.safetensors" })),
    ).rejects.toThrow(
      expect.objectContaining({
        reason: {
          kind: "custom_asset_refused",
          cause: "custom_asset_not_listed",
          slot: "video_unet",
        },
      }),
    );
  });

  function controllerHost(
    compiled: () => AppModeCompiledPrompt,
    canvas: Json = userCanvas(),
  ) {
    let visible: Json = canvas;
    const activeWorkflow: object = { path: "workflows/canvas-files.json" };
    const workflowStore = {
      activeWorkflow,
      openWorkflows: [activeWorkflow],
    };
    const loadGraphData = vi.fn((candidate: unknown) => {
      visible = candidate as Json;
    });
    const queuePrompt = vi.fn().mockResolvedValue(acceptedQueueResponse(1));
    const { app, api } = fixtureBackedAppModeHost(
      {
        extensionManager: { workflow: workflowStore },
        loadApiJson: vi.fn(),
        loadGraphData,
        graphToPrompt: vi.fn(async () => compiled()),
        graph: { serialize: () => visible },
      },
      { queuePrompt },
    );
    const registry = subgraphInstanceRegistry(
      definitions() as Record<string, unknown>,
    );
    const controller = createAppModeController(app, api, {
      loadTemplate: loadSyntheticTemplate,
      loadProfile: loadAvailableProfile,
      readNodeDefinitions: () => registry.registry,
    });
    return { controller, queuePrompt, loadGraphData, visible: () => visible };
  }

  const qualified = () => ({
    output: createQualifiedBasePrompt(
      inputs,
      {},
      { filenamePrefix: "their-project/take-1" },
    ),
    workflow: {},
  });

  it("queues a connect run with the chosen file shown on the canvas", async () => {
    const host = controllerHost(qualified);
    await host.controller.start(inputs, {
      connectExisting: {},
      modelFiles: choose(["video_unet"]),
    });
    expect(value(host.visible(), specId("video_unet"))).toBe(OWN.video_unet);
    expect(host.queuePrompt).toHaveBeenCalledTimes(1);
  });

  // A step setting is for product-built templates. On the user's own canvas the switch and both
  // counts are theirs.
  it("leaves the canvas's switch and counts alone on a connect run with the setting off", async () => {
    const host = controllerHost(qualified, userCanvas(true));
    await host.controller.start(inputs, {
      connectExisting: {},
      fastGeneration: {
        source: "setting",
        enabled: false,
        lightningSteps: 7,
        normalSteps: 33,
      },
    });
    expect(switchValue(host.visible())).toBe(true);
    expect(fastSteps(host.visible())).toBe(4);
    expect(value(host.visible(), LIGHTNING_NODE_IDS.fullInt)).toBe(20);
    expect(host.queuePrompt).toHaveBeenCalledTimes(1);
  });

  it("refuses before any canvas write, naming the slot", async () => {
    const host = controllerHost(qualified);
    await expect(
      host.controller.start(inputs, {
        connectExisting: {},
        modelFiles: choose(["video_unet"], {
          video_unet: "gone.safetensors",
        }),
      }),
    ).rejects.toMatchObject({
      reason: {
        kind: "custom_asset_refused",
        cause: "custom_asset_not_listed",
        slot: "video_unet",
      },
    });
    expect(host.loadGraphData).not.toHaveBeenCalled();
    expect(host.queuePrompt).not.toHaveBeenCalled();
  });

  it("puts the user's loader back when the run fails after the write", async () => {
    const host = controllerHost(() => ({ output: {}, workflow: {} }));
    await expect(
      host.controller.start(inputs, {
        connectExisting: {},
        modelFiles: choose(["video_unet"]),
      }),
    ).rejects.toThrow();
    const written = host.loadGraphData.mock.calls[0]![0] as Json;
    expect(value(written, specId("video_unet"))).toBe(OWN.video_unet);
    expect(value(host.visible(), specId("video_unet"))).toBe(
      templateDefault("video_unet"),
    );
    expect(host.queuePrompt).not.toHaveBeenCalled();
  });
});
