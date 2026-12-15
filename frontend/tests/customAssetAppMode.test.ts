import { describe, expect, it, vi } from "vitest";

import {
  appModeRefusalCopy,
  sidebarCopy,
  SUPPORTED_LOCALES,
} from "../src/i18n/catalog";
import {
  createAppModeController,
  type AppModeCompiledPrompt,
} from "../src/host/appMode";
import { resolveMaterializeRoute } from "../src/host/appModeRoutes";
import type { MaterializeRouteOptions } from "../src/host/appModeRoutes";
import { H3_FAST_GENERATION_STEPS_SETTING_ID } from "../src/host/fastGenerationSettings";
import { readGenerationSteps } from "../src/host/generationSteps";
import {
  AUTOMATIC_MODEL_FILES,
  H3_MODEL_FILES_SETTING_ID,
  withModelFileChoice,
  type ModelFileChoices,
} from "../src/host/modelFileSettings";
import {
  selectOfficialAsset,
  type MaterializationAssetRole,
} from "../src/host/officialAssetResolution";
import {
  requestFromSetting,
  type FastGenerationRequest,
} from "../src/host/templateAcceleration";
import { loadAvailableProfile } from "./support/generationProfileFixture";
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
  LIGHTNING_NODE_IDS,
  turboLoaderId,
  withLightningStructure,
} from "./support/fastGenerationTemplateFixture";

type Json = Record<string, any>;

// A run that carries the user's own model files: what the route writes, what it queues, and that a
// choice which cannot be honoured stops the run before the canvas is touched.

const inputs = {
  task_mode: "t2va" as const,
  user_intent: "A quiet landscape with a gentle camera drift.",
  duration_milliseconds: 5167,
  frame_count: 124,
};

const OWN_MODEL = "Own\\My_Main_Model.safetensors";
const OWN_LORA = "Own\\My_Turbo_8step.safetensors";
// The direct loaders take ids from 200 in the family's slot order.
const UNET_NODE_ID = 200;

const template = (): Json =>
  withLightningStructure(templateWithDirectLoaders() as Json, "image_to_video");

/** The official files the fixtures install, plus the user's own two. */
function inventoryWithOwnFiles(): Record<string, string[]> {
  const { inventory } = installedInventory("image_to_video");
  const copy = Object.fromEntries(
    Object.entries(inventory).map(([key, values]) => [key, [...values]]),
  );
  for (const spec of familySpecs("image_to_video")) {
    if (spec.slot === "video_unet") copy[spec.folderCategory]!.push(OWN_MODEL);
    if (spec.slot === "image_turbo_lora")
      copy[spec.folderCategory]!.push(OWN_LORA);
  }
  return copy;
}

function files(
  choices: Partial<Record<"model" | "lora", string>>,
): ModelFileChoices {
  let result = AUTOMATIC_MODEL_FILES;
  if (choices.model !== undefined)
    result = withModelFileChoice(result, "video_unet", {
      mode: "custom",
      value: choices.model,
    });
  if (choices.lora !== undefined)
    result = withModelFileChoice(result, "image_turbo_lora", {
      mode: "custom",
      value: choices.lora,
      steps: 8,
    });
  return result;
}

async function route(
  options: {
    modelFiles?: ModelFileChoices;
    fastGeneration?: FastGenerationRequest;
  } = {},
) {
  const registry = subgraphInstanceRegistry(
    nodeDefinitions(inventoryWithOwnFiles()),
  );
  const routeOptions: MaterializeRouteOptions = {
    signal: undefined,
    artifactScope: undefined,
    preparedCanonicalPrompt: undefined,
    loadTemplate: async () => template(),
    readNodeDefinitions: () => registry.registry,
    nodeDefinitionReadinessReached: () => true,
    admitted: { status: "admitted" },
    ...options,
  };
  return resolveMaterializeRoute(
    { nodes: [], links: [] },
    inputs,
    routeOptions,
  );
}

const node = (workflow: unknown, id: number): Json =>
  ((workflow as Json).nodes as Json[]).find(
    (candidate) => candidate.id === id,
  )!;

const setting = (enabled: boolean, steps = 6): FastGenerationRequest => ({
  source: "setting",
  enabled,
  lightningSteps: steps,
  normalSteps: 33,
});

describe("the materialize route with chosen model files", () => {
  const loraId = turboLoaderId("image_to_video");

  it("writes the chosen main model over the official one", async () => {
    const result = await route({ modelFiles: files({ model: OWN_MODEL }) });
    expect(node(result.candidateWorkflow, UNET_NODE_ID).widgets_values).toEqual(
      [OWN_MODEL],
    );
    expect(result.assetResolution?.selections).toContainEqual({
      slot: "video_unet",
      reason: "user_custom",
    });
  });

  it("runs the chosen LoRA at its own steps, not the global ones", async () => {
    // The request is built as a click builds it, from a host that stores the old global count and
    // the chosen LoRA's own.
    const stored: Record<string, unknown> = {
      [H3_FAST_GENERATION_STEPS_SETTING_ID]: 6,
      [H3_MODEL_FILES_SETTING_ID]: files({ lora: OWN_LORA }),
    };
    const result = await route({
      modelFiles: files({ lora: OWN_LORA }),
      fastGeneration: requestFromSetting(
        readGenerationSteps({ getSettingValue: (id) => stored[id] }),
        "image_to_video",
      ),
    });
    expect(node(result.candidateWorkflow, loraId).widgets_values).toEqual([
      OWN_LORA,
    ]);
    expect(
      node(result.candidateWorkflow, LIGHTNING_NODE_IDS.fastInt).widgets_values,
    ).toEqual([8, "fixed"]);
    expect(result.fastGeneration).toEqual({ mode: "lightning", steps: 8 });
  });

  it("keeps a managed child on the steps its parent was authorized with", async () => {
    const result = await route({
      modelFiles: files({ lora: OWN_LORA }),
      fastGeneration: { source: "authorized", mode: "lightning", steps: 6 },
    });
    expect(result.fastGeneration).toEqual({ mode: "lightning", steps: 6 });
  });

  it("leaves fast generation off when the user turned it off", async () => {
    const result = await route({
      modelFiles: files({ lora: OWN_LORA }),
      fastGeneration: setting(false),
    });
    expect(result.fastGeneration).toEqual({ mode: "standard" });
    expect(
      node(result.candidateWorkflow, LIGHTNING_NODE_IDS.fullInt).widgets_values,
    ).toEqual([33, "fixed"]);
  });

  it("runs full steps on a single clip when the chosen LoRA is gone", async () => {
    const result = await route({
      modelFiles: files({ lora: "gone.safetensors" }),
      fastGeneration: setting(true, 6),
    });
    expect(result.fastGeneration).toEqual({
      mode: "standard",
      notice: "fast_generation_lora_missing",
    });
    expect(
      node(result.candidateWorkflow, LIGHTNING_NODE_IDS.fullInt).widgets_values,
    ).toEqual([33, "fixed"]);
    expect(
      node(result.candidateWorkflow, LIGHTNING_NODE_IDS.boolean).widgets_values,
    ).toEqual([false]);
  });

  it("bypasses the loader of a chosen LoRA the host no longer lists", async () => {
    const gone = await route({
      modelFiles: files({ lora: "gone.safetensors" }),
      fastGeneration: setting(true, 6),
    });
    const listed = await route({
      modelFiles: files({ lora: OWN_LORA }),
      fastGeneration: setting(true, 6),
    });
    expect(node(gone.candidateWorkflow, loraId).mode).toBe(4);
    expect(node(listed.candidateWorkflow, loraId).mode ?? 0).toBe(0);
  });

  it("refuses a managed child when the chosen LoRA is gone", async () => {
    await expect(
      route({
        modelFiles: files({ lora: "gone.safetensors" }),
        fastGeneration: { source: "authorized", mode: "lightning", steps: 8 },
      }),
    ).rejects.toMatchObject({ code: "fast_generation_child_mismatch" });
  });

  it("builds the same graph as before when every slot is automatic", async () => {
    const without = await route({ fastGeneration: setting(true, 6) });
    const automatic = await route({
      modelFiles: AUTOMATIC_MODEL_FILES,
      fastGeneration: setting(true, 6),
    });
    expect(JSON.stringify(automatic.candidateWorkflow)).toBe(
      JSON.stringify(without.candidateWorkflow),
    );
    expect(automatic.assetResolution).toEqual(without.assetResolution);
  });
});

describe("the controller with chosen model files", () => {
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

  function controllerHost(
    options: {
      modelFiles?: ModelFileChoices;
      definitionsReadable?: boolean;
      template?: Json;
    } = {},
  ) {
    const inventory = inventoryWithOwnFiles();
    const registry = subgraphInstanceRegistry(nodeDefinitions(inventory));
    const compiled = (): Record<string, unknown> => {
      const output = createQualifiedBasePrompt(
        inputs,
        {},
        { sharedDurationSource: true },
      ) as Record<string, Json>;
      for (const spec of familySpecs("image_to_video")) {
        const choice =
          options.modelFiles?.[spec.slot as MaterializationAssetRole];
        const value =
          choice?.mode === "custom"
            ? choice.value
            : selectOfficialAsset(spec, inventory[spec.folderCategory] ?? [])
                ?.value;
        if (value === undefined) continue;
        output[`asset-${spec.slot}`] = {
          class_type: spec.loaderType,
          inputs: { [spec.widgetName]: value },
        };
      }
      return output;
    };
    let visible = emptyCanvas();
    const loadGraphData = vi.fn((candidate: unknown) => {
      visible = structuredClone(candidate) as Json;
    });
    const { app, api } = fixtureBackedAppModeHost(
      {
        loadApiJson: vi.fn(),
        loadGraphData,
        graphToPrompt: vi.fn(
          (graph?: unknown): AppModeCompiledPrompt =>
            ({
              output: compiled(),
              workflow:
                graph === undefined
                  ? visible
                  : (graph as { candidate?: unknown }).candidate,
            }) as AppModeCompiledPrompt,
        ),
        graph: { serialize: () => visible },
      },
      { queuePrompt: vi.fn().mockResolvedValue(acceptedQueueResponse(1)) },
    );
    const controller = createAppModeController(app, api, {
      loadTemplate: () => options.template ?? template(),
      loadProfile: loadAvailableProfile,
      createDetachedGraph: (candidate: unknown) => ({
        candidate: structuredClone(candidate),
      }),
      readNodeDefinitions: () =>
        options.definitionsReadable === false ? undefined : registry.registry,
    });
    return { controller, api, loadGraphData, visible: () => visible };
  }

  it("queues a run that loads the chosen files", async () => {
    const modelFiles = files({ model: OWN_MODEL, lora: OWN_LORA });
    const host = controllerHost({ modelFiles });
    await host.controller.start(inputs, {
      modelFiles,
      fastGeneration: setting(true, 6),
    });
    expect(node(host.visible(), UNET_NODE_ID).widgets_values).toEqual([
      OWN_MODEL,
    ]);
    expect(
      node(host.visible(), turboLoaderId("image_to_video")).widgets_values,
    ).toEqual([OWN_LORA]);
    expect(host.api.queuePrompt).toHaveBeenCalledTimes(1);
  });

  const twoModelLoaders = (): Json => {
    const graph = template();
    const nodes = graph.nodes as Json[];
    nodes.push({ ...structuredClone(node(graph, UNET_NODE_ID)), id: 999 });
    return graph;
  };

  it.each([
    [
      "the host no longer lists the file",
      { modelFiles: files({ model: "gone.safetensors" }) },
      "custom_asset_not_listed",
    ],
    [
      "the host list cannot be read",
      { modelFiles: files({ model: OWN_MODEL }), definitionsReadable: false },
      "custom_asset_list_unreadable",
    ],
    [
      "the template has two model loaders",
      { modelFiles: files({ model: OWN_MODEL }), template: twoModelLoaders() },
      "custom_asset_loader_unlocated",
    ],
  ])("writes and queues nothing when %s", async (_name, options, cause) => {
    const host = controllerHost(options);
    await expect(
      host.controller.start(inputs, { modelFiles: options.modelFiles }),
    ).rejects.toMatchObject({
      code: "invalid_request",
      reason: { kind: "custom_asset_refused", cause, slot: "video_unet" },
    });
    expect(host.loadGraphData).not.toHaveBeenCalled();
    expect(host.api.queuePrompt).not.toHaveBeenCalled();
  });

  it.each(SUPPORTED_LOCALES)(
    "names the slot, and no file, in every refusal message (%s)",
    (locale) => {
      const role = sidebarCopy(locale).generation.slots.video_unet;
      const messages = (
        [
          "custom_asset_not_listed",
          "custom_asset_list_unreadable",
          "custom_asset_loader_unlocated",
        ] as const
      ).map((cause) =>
        appModeRefusalCopy(locale, {
          kind: "custom_asset_refused",
          cause,
          slot: "video_unet",
        }),
      );
      expect(new Set(messages).size).toBe(3);
      for (const message of messages) {
        expect(message).toContain(role);
        expect(message).not.toContain("{role}");
        expect(message).not.toContain(".safetensors");
      }
    },
  );
});
