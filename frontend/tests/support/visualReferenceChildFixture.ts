/** Hermetic owned-child graphs for the visual Ref2VA sequence: synthetic r2v template, no host. */
import type {
  AppModeCompiledPrompt,
  AppModeInputs,
} from "../../src/host/appModeContract";
import {
  applyPreparedSequenceCrops,
  type PreparedVisualSequenceMedia,
} from "../../src/host/preparedSequenceMedia";
import { decodeVisualSequenceMediaBindingSet } from "../../src/host/sequenceMediaBindings";
import type { SpliceMedia } from "../../src/host/templateGraphTopology";
import {
  spliceContextPipeline,
  type Json,
} from "../../src/host/templateMaterialization";
import { syntheticTemplate } from "./templateFixture";
import { fp, type VisualKind } from "./visualReferenceFixtures";

export const CROP_REGION = { x: 16, y: 32, width: 96, height: 64 } as const;
export const REGISTRY_ID = "75";

/** Retained V2 rows as the parent canvas produced them; node ids are the parent's, not the child's. */
export function visualChildMedia(
  kinds: readonly VisualKind[],
  cropped = false,
) {
  const rows = kinds.map((kind, index) => {
    const image = kind === "image";
    const loader = String(80 + index);
    const endpoint = image && cropped ? String(90 + index) : loader;
    const registry_endpoint = {
      node_id: REGISTRY_ID,
      input_name: image ? "images.image0" : "videos.video0",
      source_node_id: endpoint,
      source_slot: 0,
    };
    return image
      ? {
          asset_id: "image_1",
          role: "reference",
          kind,
          loader_class: "LoadImage",
          loader_node_id: loader,
          locator: "synthetic/private-image.png",
          source_identity: {
            schema: "h3.context.input_geometry.receipt.v2",
            receipt_handle: "ig_" + "r".repeat(40),
            source_fingerprint: fp("1"),
          },
          registry_endpoint,
          transform: cropped
            ? {
                node_id: endpoint,
                class_type: "ImageCropV2",
                region: { ...CROP_REGION },
              }
            : null,
        }
      : {
          asset_id: "video_1",
          role: "reference",
          kind,
          loader_class: "LoadVideo",
          loader_node_id: loader,
          locator: "synthetic/private-video.native",
          source_identity: {
            schema: "h3.context.input_geometry.receipt.v3",
            kind: "video",
            receipt_handle: "ig_" + "s".repeat(40),
            source_fingerprint: fp("2"),
          },
          video_components: {
            node_id: String(70 + index),
            class_type: "GetVideoComponents",
            source_node_id: loader,
            source_slot: 0,
          },
          registry_endpoint,
          transform: null,
        };
  });
  const images = rows.filter((row) => row.kind === "image");
  const videos = rows.filter((row) => row.kind === "video");
  const inputs: AppModeInputs = {
    task_mode: "ref2va",
    user_intent: "synthetic shot",
    duration_milliseconds: 6000,
    frame_count: 158,
    ...(images.length
      ? { reference_image_sources: images.map((row) => row.loader_node_id) }
      : {}),
    ...(videos.length
      ? {
          reference_video_sources: videos.map((row) => row.loader_node_id),
          reference_video_soundtrack: "excluded" as const,
        }
      : {}),
  };
  const prepared: PreparedVisualSequenceMedia = {
    sequenceTaskMode: "ref2va",
    bindings: decodeVisualSequenceMediaBindingSet({
      schema: "h3.context.sequence_media_binding_set.v2",
      entries: rows,
    }),
    geometryDonorAssetId: null,
  };
  return { inputs, prepared, rows };
}

/** The splice request the production resolver must reproduce, written out by hand. */
export function expectedVisualSpliceMedia(
  kinds: readonly VisualKind[],
  cropped = false,
): SpliceMedia {
  const { rows } = visualChildMedia(kinds, cropped);
  const images = rows.filter((row) => row.kind === "image");
  const videos = rows.filter((row) => row.kind === "video");
  // Always explicit: the splice reads an omitted list as "keep the template's sample count".
  return {
    referenceImages: images.map((row) => ({
      type: "LoadImage",
      widgetValues: [row.locator, "image"],
    })),
    referenceVideos: videos.map((row) => ({
      type: "LoadVideo",
      widgetValues: [row.locator, "image"],
    })),
    referenceVideoSoundtrack: "excluded" as const,
  };
}

/** Hermetic serialization double: edges from the production splice, pinned native widget names. */
export function hermeticCompile(workflow: Json): AppModeCompiledPrompt {
  const output = Object.fromEntries(
    (workflow.nodes as Json[]).map((node) => {
      const nodeInputs: Record<string, unknown> = {};
      for (const port of (node.inputs ?? []) as Json[]) {
        const edge = (workflow.links as unknown[][]).find(
          (row) => row[0] === port.link,
        );
        if (edge) nodeInputs[String(port.name)] = [String(edge[1]), edge[2]];
      }
      const widgets = node.widgets_values as unknown[] | undefined;
      const names =
        node.type === "LoadImage"
          ? ["image"]
          : node.type === "LoadVideo"
            ? ["file"]
            : node.type === "ImageCropV2"
              ? ["crop_region"]
              : [];
      names.forEach((name, index) => {
        nodeInputs[name] = widgets?.[index];
      });
      return [String(node.id), { class_type: node.type, inputs: nodeInputs }];
    }),
  );
  return { output, workflow: {} } as AppModeCompiledPrompt;
}

/** The uncropped child exactly as the template splice builds it from the hand-written request. */
export function visualChildSplice(
  kinds: readonly VisualKind[],
  cropped = false,
) {
  const media = visualChildMedia(kinds, cropped);
  const spliced = spliceContextPipeline(
    syntheticTemplate("video_minimax_h3_r2v"),
    {
      taskMode: "ref2va",
      userIntent: media.inputs.user_intent,
      durationSeconds: 6,
      media: expectedVisualSpliceMedia(kinds, cropped),
    },
  );
  return { ...media, spliced };
}

/** The complete owned child: splice, retained crop insertion and its compiled double. */
export function completeVisualChild(
  kinds: readonly VisualKind[],
  cropped = false,
) {
  const base = visualChildSplice(kinds, cropped);
  const result = applyPreparedSequenceCrops(
    base.spliced,
    base.inputs,
    base.prepared,
  );
  return { ...base, result, compiled: hermeticCompile(result.workflow) };
}

export type CompletedVisualChild = ReturnType<typeof completeVisualChild>;
