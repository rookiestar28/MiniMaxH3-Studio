// What the browser can say about the reference route before it asks for it: the host's nodes, the
// model files of both families, the two templates and the still's step count.
import { describe, expect, it } from "vitest";
import {
  AUTOMATIC_MODEL_FILES,
  H3_MODEL_FILES_SETTING_ID,
  withModelFileChoice,
} from "../src/host/modelFileSettings";
import {
  readGenerationSteps,
  type GenerationStepSettings,
} from "../src/host/generationSteps";
import { OFFICIAL_ASSET_MANIFEST } from "../src/host/officialAssetResolution";
import { createReferenceRouteProbe } from "../src/host/appModeReferenceRoute";

const STILL_INPUTS = { clip: [], prompt: [], width: [], height: [] };

// The host's loaded node classes: every loader lists its files, and the still's node is present.
function host(
  options: {
    lists?: Partial<Record<string, readonly string[]>>;
    still?: boolean;
  } = {},
) {
  const byLoader = new Map<string, { widget: string; files: string[] }>();
  for (const entry of OFFICIAL_ASSET_MANIFEST.slots) {
    const known = byLoader.get(entry.loaderType) ?? {
      widget: entry.widgetName,
      files: [],
    };
    const listed = options.lists?.[entry.slot];
    known.files.push(...(listed ?? [entry.templateDefault]));
    byLoader.set(entry.loaderType, known);
  }
  const loaders = Object.fromEntries(
    [...byLoader].map(([name, { widget, files }]) => [
      name,
      { nodeData: { name, input: { required: { [widget]: [files] } } } },
    ]),
  );
  return options.still === false
    ? loaders
    : {
        ...loaders,
        PH3ImageConditioning: {
          nodeData: {
            name: "PH3ImageConditioning",
            input: { required: STILL_INPUTS },
          },
        },
      };
}

const official = (slot: string) =>
  OFFICIAL_ASSET_MANIFEST.slots.find((entry) => entry.slot === slot)!
    .templateDefault;
// The slots without the official file the host lists.
const without = (...slots: string[]) =>
  Object.fromEntries(slots.map((slot) => [slot, ["other.safetensors"]]));

// Counts that no template and no default holds, so a count read from anywhere else shows.
const counts = (fastGeneration: boolean): GenerationStepSettings => ({
  fastGeneration,
  normalSteps: 33,
  lightningSteps: { image_to_video: 7, reference_to_video: 9 },
});

function probe(
  options: {
    definitions?: unknown;
    ready?: boolean;
    templates?: Record<string, unknown>;
    loaded?: string[];
  } = {},
) {
  const templates: Record<string, unknown> = {
    video_minimax_h3_r2v: { nodes: [], links: [] },
    ...options.templates,
  };
  return createReferenceRouteProbe({
    loadTemplate: async (name: string) => {
      options.loaded?.push(name);
      const found = templates[name];
      if (found === undefined) throw new Error("missing");
      return found;
    },
    readNodeDefinitions: () => options.definitions ?? host(),
    nodeDefinitionReadinessReached: () => options.ready ?? true,
  });
}

const ask = (
  options: Parameters<typeof probe>[0] = {},
  input: Partial<Parameters<ReturnType<typeof probe>>[0]> = {},
) =>
  probe(options)({
    modelFiles: AUTOMATIC_MODEL_FILES,
    setting: counts(false),
    continuationAvailable: true,
    ...input,
  });

describe("the reference route probe", () => {
  it("takes the route at the normal-mode count with fast generation off", async () => {
    const answer = await ask();
    if (answer.route !== "reference") throw new Error(String(answer.reason));
    expect(answer.request).toMatchObject({
      origin: "text_only",
      steps: 33,
      fast_generation: false,
    });
    expect(answer.request.asset_binding_fingerprint).toMatch(
      /^sha256:[0-9a-f]{64}$/,
    );
    expect(answer.assets.lora).toBeNull();
  });

  it("takes the image group's count with fast generation on, and a chosen LoRA's own", async () => {
    const answer = await ask({}, { setting: counts(true) });
    if (answer.route !== "reference") throw new Error(String(answer.reason));
    expect(answer.request).toMatchObject({ steps: 7, fast_generation: true });
    expect(answer.assets.lora).toBe(official("image_turbo_lora"));

    const chosen = withModelFileChoice(
      AUTOMATIC_MODEL_FILES,
      "image_turbo_lora",
      {
        mode: "custom",
        value: "mine.safetensors",
        steps: 6,
      },
    );
    // Read as a run reads it: no group count is stored, so the chosen LoRA's own is the group's.
    const setting = readGenerationSteps({
      getSettingValue: (id) =>
        id === H3_MODEL_FILES_SETTING_ID ? chosen : undefined,
    });
    const custom = await ask(
      {
        definitions: host({
          lists: { image_turbo_lora: ["mine.safetensors"] },
        }),
      },
      { setting, modelFiles: chosen },
    );
    if (custom.route !== "reference") throw new Error(String(custom.reason));
    expect(custom.request.steps).toBe(6);
    expect(custom.assets.lora).toBe("mine.safetensors");
  });

  it("is another picture, so another binding, when another file is chosen", async () => {
    const chosen = withModelFileChoice(AUTOMATIC_MODEL_FILES, "video_unet", {
      mode: "custom",
      value: "mine.safetensors",
    });
    const lists = { video_unet: [official("video_unet"), "mine.safetensors"] };
    const [one, other] = await Promise.all([
      ask({ definitions: host({ lists }) }),
      ask({ definitions: host({ lists }) }, { modelFiles: chosen }),
    ]);
    if (one.route !== "reference" || other.route !== "reference")
      throw new Error("not taken");
    expect(other.request.asset_binding_fingerprint).not.toBe(
      one.request.asset_binding_fingerprint,
    );
  });

  it.each([
    [
      "host continuation is missing",
      { continuationAvailable: false },
      {},
      "continuation_unavailable",
    ],
    [
      "the still's node is missing",
      {},
      { definitions: host({ still: false }) },
      "still_node_missing",
    ],
    [
      "the node registry is not ready",
      {},
      { ready: false },
      "still_node_missing",
    ],
    [
      "an image-family file is missing",
      {},
      { definitions: host({ lists: without("video_unet") }) },
      "still_assets_missing",
    ],
    [
      "the reference template is missing",
      {},
      { templates: { video_minimax_h3_r2v: undefined } },
      "r2v_template_missing",
    ],
    [
      "a reference-family file is missing",
      {},
      { definitions: host({ lists: without("reference_unet") }) },
      "ref2va_model_missing",
    ],
  ] as const)("is held when %s", async (_name, input, options, reason) => {
    const answer = await ask(options as never, input as never);
    expect(answer).toEqual({ route: "other", reason });
  });

  it("needs each family's LoRA only with fast generation on", async () => {
    const lists = host({ lists: without("reference_turbo_lora") });
    expect(await ask({ definitions: lists })).toMatchObject({
      route: "reference",
    });
    expect(
      await ask({ definitions: lists }, { setting: counts(true) }),
    ).toEqual({ route: "other", reason: "ref2va_lora_missing" });
    const noStill = host({ lists: without("image_turbo_lora") });
    expect(
      await ask({ definitions: noStill }, { setting: counts(true) }),
    ).toEqual({ route: "other", reason: "still_assets_missing" });
  });

  it.each([false, true])(
    "asks for no template but the reference one, with fast generation %s",
    async (fast) => {
      const loaded: string[] = [];
      const answer = await ask({ loaded }, { setting: counts(fast) });
      expect(answer).toMatchObject({ route: "reference" });
      expect(loaded).toEqual(["video_minimax_h3_r2v"]);
    },
  );
});
