import type { MaterializationAssetRole } from "../../src/host/officialAssetResolution";
import {
  familySpecs,
  type OfficialAssetFamily,
} from "./officialAssetInventoryFixture";
import type { Json } from "./templateFixture";

/**
 * The two shapes the served H3 templates give their loaders, with the wiring that tells the two
 * VAE loaders apart. `direct` puts every loader on the top-level canvas with no widget input, and
 * stores links as arrays. `subgraph` puts them inside a subgraph whose widget inputs are linked
 * from the boundary node, so the value a run reads is the instance's promoted widget; links there
 * are objects.
 */
export type LoaderShape = "direct" | "subgraph";

export const LOADER_IDS = {
  unet: 127,
  text: 128,
  videoVae: 119,
  audioVae: 120,
  decodeAudio: 121,
  decode: 122,
  lora: 134,
} as const;

const SUBGRAPH_ID = "synthetic-loader-subgraph";
const INSTANCE_ID = 1;
const BOUNDARY_ID = -10;

type LoaderRow = Readonly<{
  id: number;
  slot: MaterializationAssetRole;
  loaderType: string;
  widgetName: string;
  promotedName: string;
  value: string;
  trailing: readonly unknown[];
}>;

function loaderRows(family: OfficialAssetFamily): readonly LoaderRow[] {
  return familySpecs(family).map((spec) => {
    const [id, promotedName, trailing] =
      spec.slot === "video_unet" || spec.slot === "reference_unet"
        ? [LOADER_IDS.unet, "unet_name", ["default"]]
        : spec.slot === "text_encoder"
          ? [LOADER_IDS.text, "clip_name", ["minimax", "default"]]
          : spec.slot === "video_vae"
            ? [LOADER_IDS.videoVae, "vae_name", []]
            : spec.slot === "audio_vae"
              ? [LOADER_IDS.audioVae, "vae_name_1", []]
              : [LOADER_IDS.lora, "lora_name", [1]];
    return {
      id: id as number,
      slot: spec.slot,
      loaderType: spec.loaderType,
      widgetName: spec.widgetName,
      promotedName: promotedName as string,
      value: spec.templateDefault,
      trailing: trailing as readonly unknown[],
    };
  });
}

function trailingNames(row: LoaderRow): string[] {
  return row.trailing.map((_, index) => `${row.widgetName}_extra_${index}`);
}

function loaderNode(row: LoaderRow, inputs: Json[]): Json {
  const named: Json = { [row.widgetName]: row.value };
  trailingNames(row).forEach((name, index) => {
    named[name] = row.trailing[index];
  });
  return {
    id: row.id,
    type: row.loaderType,
    inputs,
    widgets_values: [row.value, ...row.trailing],
    widgets_values_named: named,
  };
}

function decodeNodes(): Json[] {
  return [
    {
      id: LOADER_IDS.decodeAudio,
      type: "VAEDecodeAudio",
      inputs: [
        { name: "samples", link: null },
        { name: "vae", link: 250 },
      ],
    },
    {
      id: LOADER_IDS.decode,
      type: "VAEDecode",
      inputs: [
        { name: "samples", link: null },
        { name: "vae", link: 251 },
      ],
    },
  ];
}

export function directLoaderTemplate(family: OfficialAssetFamily): Json {
  return {
    nodes: [
      ...loaderRows(family).map((row) => loaderNode(row, [])),
      ...decodeNodes(),
    ],
    links: [
      [250, LOADER_IDS.audioVae, 0, LOADER_IDS.decodeAudio, 1, "VAE"],
      [251, LOADER_IDS.videoVae, 0, LOADER_IDS.decode, 1, "VAE"],
    ],
  };
}

export function subgraphLoaderTemplate(family: OfficialAssetFamily): Json {
  const rows = loaderRows(family);
  // The image input comes first and has no widget, so a subgraph input's position is not the
  // instance widget's position.
  const inputs: Json[] = [
    { name: "first_frame", type: "IMAGE" },
    ...rows.map((row) => ({ name: row.promotedName, type: "COMBO" })),
  ];
  const links: Json[] = [
    {
      id: 250,
      origin_id: LOADER_IDS.audioVae,
      origin_slot: 0,
      target_id: LOADER_IDS.decodeAudio,
      target_slot: 1,
    },
    {
      id: 251,
      origin_id: LOADER_IDS.videoVae,
      origin_slot: 0,
      target_id: LOADER_IDS.decode,
      target_slot: 1,
    },
  ];
  const inner = rows.map((row, index) => {
    const link = 300 + index;
    links.push({
      id: link,
      origin_id: BOUNDARY_ID,
      origin_slot: index + 1,
      target_id: row.id,
      target_slot: 0,
    });
    return loaderNode(row, [{ name: row.widgetName, type: "COMBO", link }]);
  });
  return {
    nodes: [
      {
        id: INSTANCE_ID,
        type: SUBGRAPH_ID,
        widgets_values: rows.map((row) => row.value),
        widgets_values_named: Object.fromEntries(
          rows.map((row) => [row.promotedName, row.value]),
        ),
      },
    ],
    links: [],
    definitions: {
      subgraphs: [
        {
          id: SUBGRAPH_ID,
          inputs,
          nodes: [...inner, ...decodeNodes()],
          links,
        },
      ],
    },
  };
}

export function loaderTemplate(
  shape: LoaderShape,
  family: OfficialAssetFamily,
): Json {
  return shape === "direct"
    ? directLoaderTemplate(family)
    : subgraphLoaderTemplate(family);
}

/** The value a run would read for a slot, and the inner node's own widget for comparison. */
export function readSlot(
  workflow: Json,
  shape: LoaderShape,
  family: OfficialAssetFamily,
  slot: MaterializationAssetRole,
): Readonly<{ effective: unknown; mirror: unknown; inner: unknown }> {
  const row = loaderRows(family).find((entry) => entry.slot === slot);
  if (row === undefined) throw new Error("fixture slot is not in the family");
  const top = workflow.nodes as Json[];
  if (shape === "direct") {
    const node = top.find((entry) => entry.id === row.id)!;
    const value = (node.widgets_values as unknown[])[0];
    return {
      effective: value,
      mirror: (node.widgets_values_named as Json)[row.widgetName],
      inner: value,
    };
  }
  const instance = top.find((entry) => entry.id === INSTANCE_ID)!;
  const index = Object.keys(instance.widgets_values_named as Json).indexOf(
    row.promotedName,
  );
  const definition = (
    (workflow.definitions as Json).subgraphs as Json[]
  )[0] as Json;
  const node = (definition.nodes as Json[]).find(
    (entry) => entry.id === row.id,
  )!;
  return {
    effective: (instance.widgets_values as unknown[])[index],
    mirror: (instance.widgets_values_named as Json)[row.promotedName],
    inner: (node.widgets_values as unknown[])[0],
  };
}
