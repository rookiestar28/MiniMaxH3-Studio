import { describe, expect, it } from "vitest";

import {
  applyCustomAssets,
  CustomAssetError,
  readHostAssetChoices,
} from "../src/host/customAssetResolution";
import {
  AUTOMATIC_MODEL_FILES,
  withModelFileChoice,
  type ModelFileChoices,
} from "../src/host/modelFileSettings";
import {
  readOfficialAssetInventoryFromNodeDefinitions,
  resolveOfficialAssets,
  type MaterializationAssetRole,
  type OfficialAssetInventory,
} from "../src/host/officialAssetResolution";
import {
  loaderTemplate,
  LOADER_IDS,
  readSlot,
  type LoaderShape,
} from "./support/customAssetTemplateFixture";
import {
  familySpecs,
  nodeDefinitions,
  type OfficialAssetFamily,
} from "./support/officialAssetInventoryFixture";
import type { Json } from "./support/templateFixture";

const FAMILIES: readonly OfficialAssetFamily[] = [
  "image_to_video",
  "reference_to_video",
];
const SHAPES: readonly LoaderShape[] = ["direct", "subgraph"];

// A name no official list holds, in a subfolder, with mixed case: the exact string is what is queued.
function ownName(slot: MaterializationAssetRole): string {
  return `My Folder\\Own_${slot}_V2.safetensors`;
}

/** A host that lists every official default plus one file of the user's own for every slot. */
function hostInventory(
  family: OfficialAssetFamily,
  extra: Partial<Record<string, readonly string[]>> = {},
): OfficialAssetInventory {
  const inventory: Record<string, string[]> = {};
  for (const spec of familySpecs(family)) {
    (inventory[spec.folderCategory] ??= []).push(
      spec.templateDefault,
      ownName(spec.slot),
      ...(extra[spec.folderCategory] ?? []),
    );
  }
  return inventory;
}

function choose(
  slot: MaterializationAssetRole,
  value = ownName(slot),
): ModelFileChoices {
  return withModelFileChoice(
    AUTOMATIC_MODEL_FILES,
    slot,
    slot.endsWith("turbo_lora")
      ? { mode: "custom", value, steps: 8 }
      : { mode: "custom", value },
  );
}

function slotsOf(family: OfficialAssetFamily): MaterializationAssetRole[] {
  return familySpecs(family).map((spec) => spec.slot);
}

function refusal(run: () => unknown): { code: string; slot: string } {
  try {
    run();
  } catch (error) {
    if (error instanceof CustomAssetError)
      return { code: error.code, slot: error.slot };
    throw error;
  }
  throw new Error("the choice was not refused");
}

const MATRIX = FAMILIES.flatMap((family) =>
  SHAPES.flatMap((shape) =>
    slotsOf(family).map((slot) => ({ family, shape, slot })),
  ),
);

describe("a file the user chose is written into its own loader", () => {
  it.each(MATRIX)("$family $shape $slot", ({ family, shape, slot }) => {
    const template = loaderTemplate(shape, family);
    const pristine = structuredClone(template);

    const result = applyCustomAssets({
      template,
      family,
      choices: choose(slot),
      nodeDefinitions: nodeDefinitions(hostInventory(family)),
      advisory: undefined,
    });

    const written = readSlot(result.workflow, shape, family, slot);
    expect(written.effective).toBe(ownName(slot));
    expect(written.mirror).toBe(ownName(slot));
    // In a subgraph the link overrides the inner widget, so only the instance is written.
    if (shape === "subgraph")
      expect(written.inner).toBe(readSlot(pristine, shape, family, slot).inner);
    for (const other of slotsOf(family).filter((entry) => entry !== slot))
      expect(readSlot(result.workflow, shape, family, other)).toEqual(
        readSlot(pristine, shape, family, other),
      );
    expect(result.selections).toContainEqual({
      slot,
      reason: "user_custom",
    });
    expect(result.bindings.filter((row) => row.slot === slot)).toEqual([
      expect.objectContaining({ value: ownName(slot) }),
    ]);
    expect(result.unresolvedSlots).not.toContain(slot);
    expect(result.changedSlots).toContain(slot);
    expect(template).toEqual(pristine);
  });

  it("replaces what the official resolution chose for that slot and keeps its other slots", () => {
    const family = "image_to_video";
    const definitions = nodeDefinitions(hostInventory(family));
    const advisory = resolveOfficialAssets(
      loaderTemplate("subgraph", family),
      family,
      readOfficialAssetInventoryFromNodeDefinitions(definitions),
    );

    const result = applyCustomAssets({
      template: advisory.workflow,
      family,
      choices: choose("video_unet"),
      nodeDefinitions: definitions,
      advisory,
    });

    expect(
      result.selections.filter((row) => row.slot === "video_unet"),
    ).toEqual([{ slot: "video_unet", reason: "user_custom" }]);
    expect(result.bindings.filter((row) => row.slot === "video_unet")).toEqual([
      expect.objectContaining({ value: ownName("video_unet") }),
    ]);
    expect(result.bindings.filter((row) => row.slot !== "video_unet")).toEqual(
      advisory.bindings.filter((row) => row.slot !== "video_unet"),
    );
  });

  it("changes nothing when every slot is automatic", () => {
    const template = loaderTemplate("direct", "image_to_video");
    const result = applyCustomAssets({
      template,
      family: "image_to_video",
      choices: AUTOMATIC_MODEL_FILES,
      nodeDefinitions: undefined,
      advisory: undefined,
    });
    expect(result.workflow).toEqual(template);
    expect(result.bindings).toEqual([]);
  });

  it("ignores a choice that belongs to the other family", () => {
    const template = loaderTemplate("direct", "image_to_video");
    const result = applyCustomAssets({
      template,
      family: "image_to_video",
      choices: choose("reference_unet"),
      nodeDefinitions: undefined,
      advisory: undefined,
    });
    expect(result.workflow).toEqual(template);
  });
});

describe("a chosen file never degrades silently", () => {
  const family = "image_to_video";
  const run = (
    template: Json,
    choices: ModelFileChoices,
    definitions: unknown,
  ) =>
    applyCustomAssets({
      template,
      family,
      choices,
      nodeDefinitions: definitions,
      advisory: undefined,
    });

  it.each([
    ["video_unet"],
    ["text_encoder"],
    ["video_vae"],
    ["audio_vae"],
  ] as const)("refuses %s when the host no longer lists the file", (slot) => {
    expect(
      refusal(() =>
        run(
          loaderTemplate("subgraph", family),
          choose(slot, "gone.safetensors"),
          nodeDefinitions(hostInventory(family)),
        ),
      ),
    ).toEqual({ code: "custom_asset_not_listed", slot });
  });

  it("matches the host string exactly, not by file name or letter case", () => {
    for (const value of [
      ownName("video_unet").toLowerCase(),
      "Own_video_unet_V2.safetensors",
    ])
      expect(
        refusal(() =>
          run(
            loaderTemplate("direct", family),
            choose("video_unet", value),
            nodeDefinitions(hostInventory(family)),
          ),
        ).code,
      ).toBe("custom_asset_not_listed");
  });

  it.each([
    ["no registry", undefined],
    ["an empty registry", {}],
    ["a registry without the loader", { "x/Other": { nodeData: {} } }],
  ])("refuses when the host list cannot be read: %s", (_name, definitions) => {
    expect(
      refusal(() =>
        run(
          loaderTemplate("direct", family),
          choose("video_unet"),
          definitions,
        ),
      ),
    ).toEqual({ code: "custom_asset_list_unreadable", slot: "video_unet" });
  });

  it.each(SHAPES)(
    "refuses when the template has no loader or two for the slot (%s)",
    (shape) => {
      const definitions = nodeDefinitions(hostInventory(family));
      for (const mutate of [
        (list: Json[]) => {
          list.splice(
            list.findIndex((node) => node.id === LOADER_IDS.unet),
            1,
          );
        },
        (list: Json[]) => {
          const loader = list.find((node) => node.id === LOADER_IDS.unet)!;
          list.push({ ...structuredClone(loader), id: 999 });
        },
      ]) {
        const template = loaderTemplate(shape, family);
        mutate(
          shape === "direct"
            ? (template.nodes as Json[])
            : (((template.definitions as Json).subgraphs as Json[])[0]!
                .nodes as Json[]),
        );
        expect(
          refusal(() => run(template, choose("video_unet"), definitions)),
        ).toEqual({
          code: "custom_asset_loader_unlocated",
          slot: "video_unet",
        });
      }
    },
  );

  it.each(["video_vae", "audio_vae"] as const)(
    "refuses %s when no decode node shows which VAE loader it is",
    (slot) => {
      const template = loaderTemplate("direct", family);
      template.links = [];
      expect(
        refusal(() =>
          run(template, choose(slot), nodeDefinitions(hostInventory(family))),
        ),
      ).toEqual({ code: "custom_asset_loader_unlocated", slot });
    },
  );

  it("refuses a loader whose value is fed by another node", () => {
    const template = loaderTemplate("direct", family);
    const loader = (template.nodes as Json[]).find(
      (node) => node.id === LOADER_IDS.unet,
    )!;
    loader.inputs = [{ name: "unet_name", link: 900 }];
    (template.links as unknown[]).push([900, 55, 0, LOADER_IDS.unet, 0, "X"]);
    expect(
      refusal(() =>
        run(
          template,
          choose("video_unet"),
          nodeDefinitions(hostInventory(family)),
        ),
      ).code,
    ).toBe("custom_asset_loader_unlocated");
  });

  it("never puts a file name into the refusal", () => {
    try {
      run(
        loaderTemplate("direct", family),
        choose("video_unet", "private_name.safetensors"),
        nodeDefinitions(hostInventory(family)),
      );
      throw new Error("the choice was not refused");
    } catch (error) {
      expect(
        `${String(error)} ${JSON.stringify(error)} ${(error as Error).stack}`,
      ).not.toContain("private_name");
    }
  });
});

describe("a chosen Lightning LoRA that cannot be used leaves the slot unresolved", () => {
  const family = "image_to_video";
  const slot = "image_turbo_lora";

  it("when the host does not list it", () => {
    const template = loaderTemplate("subgraph", family);
    const result = applyCustomAssets({
      template,
      family,
      choices: choose(slot, "gone.safetensors"),
      nodeDefinitions: nodeDefinitions(hostInventory(family)),
      advisory: undefined,
    });
    expect(result.unresolvedSlots).toContain(slot);
    expect(result.bindings).toEqual([]);
    expect(result.workflow).toEqual(template);
  });

  it("even where the official resolution had resolved the template's own LoRA", () => {
    const definitions = nodeDefinitions(hostInventory(family));
    const advisory = resolveOfficialAssets(
      loaderTemplate("direct", family),
      family,
      readOfficialAssetInventoryFromNodeDefinitions(definitions),
    );
    expect(advisory.unresolvedSlots).not.toContain(slot);
    const result = applyCustomAssets({
      template: advisory.workflow,
      family,
      choices: choose(slot, "gone.safetensors"),
      nodeDefinitions: definitions,
      advisory,
    });
    expect(result.unresolvedSlots).toContain(slot);
    expect(result.bindings.map((row) => row.slot)).not.toContain(slot);
    expect(result.selections.map((row) => row.slot)).not.toContain(slot);
  });

  it("when the template has no LoRA loader", () => {
    const template = loaderTemplate("direct", family);
    template.nodes = (template.nodes as Json[]).filter(
      (node) => node.id !== LOADER_IDS.lora,
    );
    const result = applyCustomAssets({
      template,
      family,
      choices: choose(slot),
      nodeDefinitions: nodeDefinitions(hostInventory(family)),
      advisory: undefined,
    });
    expect(result.unresolvedSlots).toContain(slot);
  });

  it("but two LoRA loaders refuse, because the run could load the other one", () => {
    const template = loaderTemplate("direct", family);
    const loader = (template.nodes as Json[]).find(
      (node) => node.id === LOADER_IDS.lora,
    )!;
    (template.nodes as Json[]).push({ ...structuredClone(loader), id: 999 });
    expect(
      refusal(() =>
        applyCustomAssets({
          template,
          family,
          choices: choose(slot),
          nodeDefinitions: nodeDefinitions(hostInventory(family)),
          advisory: undefined,
        }),
      ),
    ).toEqual({ code: "custom_asset_loader_unlocated", slot });
  });
});

describe("the host list the user chooses from", () => {
  it("keeps the exact strings and skips an unsafe entry instead of rejecting the list", () => {
    const definitions = nodeDefinitions(
      hostInventory("image_to_video", {
        diffusion_models: ["C:\\absolute.safetensors", "..\\up.safetensors"],
      }),
    );
    const spec = familySpecs("image_to_video").find(
      (row) => row.slot === "video_unet",
    )!;
    expect(readHostAssetChoices(definitions, "video_unet")).toEqual([
      spec.templateDefault,
      ownName("video_unet"),
    ]);
  });

  it("is unknown when the host cannot be read", () => {
    expect(readHostAssetChoices(undefined, "video_unet")).toBeUndefined();
  });

  it("refuses a stored value that is not a safe relative name even if the host lists it", () => {
    const unsafe = "..\\up.safetensors";
    expect(
      refusal(() =>
        applyCustomAssets({
          template: loaderTemplate("direct", "image_to_video"),
          family: "image_to_video",
          choices: choose("video_unet", unsafe),
          nodeDefinitions: nodeDefinitions(
            hostInventory("image_to_video", { diffusion_models: [unsafe] }),
          ),
          advisory: undefined,
        }),
      ).code,
    ).toBe("custom_asset_not_listed");
  });
});
