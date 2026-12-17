/** Private loopback execution media. This state never enters a durable projection. */
import type { AppModeInputs } from "./appModeContract";
import {
  IMAGE_CROP_NODE_TYPE,
  IMAGE_CROP_REGION_TYPE,
} from "./imageCropCapability";
import {
  decodeSequenceMediaBindingSet,
  decodeVisualSequenceMediaBindingSet,
  SequenceMediaBindingError,
  type SequenceMediaBindingSet,
  type VisualSequenceMediaBindingSet,
} from "./sequenceMediaBindings";
import { isVisualRecipe } from "./visualReferenceRecipe";
import type { CanvasParameters } from "./canvasParameters";
import {
  frameLoaderId,
  frameSizeRole,
  frameSourceScale,
  sequenceUsesSourceGeometry,
} from "./sequenceGeometry";
import {
  FRAME_BINDINGS,
  type Json,
  type LoaderSource,
  type SpliceMedia,
  type SpliceResult,
} from "./templateGraphTopology";

export type PreparedSequenceMedia = Readonly<{
  sequenceTaskMode: "i2va" | "l2va" | "fl2va";
  bindings: SequenceMediaBindingSet | null;
  geometryDonorAssetId: string | null;
  /** What the user set on the canvas; absent where the run keeps the template's values. */
  canvasParameters?: CanvasParameters;
}>;
/** One visual Ref2VA child: the complete retained ordered set and never a geometry donor. */
export type PreparedVisualSequenceMedia = Readonly<{
  sequenceTaskMode: "ref2va";
  bindings: VisualSequenceMediaBindingSet;
  geometryDonorAssetId: null;
  canvasParameters?: CanvasParameters;
}>;
/** The closed member count: the three always present, and the canvas values when the user set any. */
const keysOf = (prepared: { canvasParameters?: CanvasParameters }): number =>
  prepared.canvasParameters === undefined ? 3 : 4;
/** The one visual child's media, from its prepared context's complete retained set. */
export function privateVisualMediaFromPrepared(
  prepared: Readonly<{
    media_bindings: VisualSequenceMediaBindingSet;
    canvas_parameters?: CanvasParameters;
  }>,
): PreparedVisualSequenceMedia {
  return Object.freeze({
    sequenceTaskMode: "ref2va",
    bindings: prepared.media_bindings,
    geometryDonorAssetId: null,
    ...(prepared.canvas_parameters === undefined
      ? {}
      : { canvasParameters: prepared.canvas_parameters }),
  });
}
/** Either alternative, for the seams that dispatch on the mode family. */
export type AnyPreparedSequenceMedia =
  PreparedSequenceMedia | PreparedVisualSequenceMedia;

const changed = (): never => {
  throw new SequenceMediaBindingError("sequence_media_changed", {
    origin: "media-shape",
    boundary: "materialize",
    managedAction: "unattributed",
    httpStatusClass: "unattributed",
  });
};
const changedAtSelector = (): never => {
  throw new SequenceMediaBindingError("sequence_media_changed", {
    origin: "media-selector",
    boundary: "materialize",
    managedAction: "unattributed",
    httpStatusClass: "unattributed",
  });
};
const unavailable = (): never => {
  throw new SequenceMediaBindingError("sequence_media_unavailable");
};

/**
 * Visual Ref2VA child: the retained V2 set supplies every source, and the canvas ids in the
 * request are selectors that must name the same loaders in the same order.
 */
function resolveVisualSpliceMedia(
  inputs: AppModeInputs,
  prepared: PreparedVisualSequenceMedia,
): SpliceMedia {
  if (
    Object.keys(prepared).length !== keysOf(prepared) ||
    prepared.geometryDonorAssetId !== null ||
    inputs.task_mode !== "ref2va" ||
    inputs.first_frame_source !== undefined ||
    inputs.last_frame_source !== undefined ||
    inputs.reference_audio_sources !== undefined ||
    inputs.image_crops !== undefined
  )
    return changed();
  const entries = decodeVisualSequenceMediaBindingSet(
    prepared.bindings,
  ).entries;
  const rows = entries.map((row) => ({
    assetId: row.asset_id,
    role: row.role,
    kind: row.kind,
  }));
  // CRITICAL: the three closed recipes are the only sets a visual child may materialize. An
  // audio row cannot decode here, and any other image/video mix exceeds the sequence capacity.
  if (
    !isVisualRecipe(
      rows.map(() => "reference"),
      rows,
    )
  )
    return unavailable();
  const images = entries.filter((row) => row.kind === "image");
  const videos = entries.filter((row) => row.kind === "video");
  const same = (
    given: readonly string[] | undefined,
    expected: readonly string[],
  ) =>
    expected.length === 0
      ? given === undefined
      : given !== undefined &&
        given.length === expected.length &&
        given.every((id, index) => id === expected[index]);
  if (
    !same(
      inputs.reference_image_sources,
      images.map((row) => row.loader_node_id),
    ) ||
    !same(
      inputs.reference_video_sources,
      videos.map((row) => row.loader_node_id),
    )
  )
    return changedAtSelector();
  // IMPORTANT: a visual child never carries a reference soundtrack. The decision is explicit
  // when a video is present and absent otherwise, so no graph can inherit the template default
  // of `included`, which would wire the soundtrack into the Registry and the native node.
  if (
    videos.length
      ? inputs.reference_video_soundtrack !== "excluded"
      : inputs.reference_video_soundtrack !== undefined
  )
    return changed();
  // CRITICAL: both lists are always explicit, even when empty. The splice reads an omitted
  // reference list as "keep the template's own sample count", so a video-only child that left
  // `referenceImages` out would silently keep the template's sample image sockets and loaders.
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

/** Original canvas IDs are selectors only; the retained binding supplies the source. */
export function resolvePreparedSequenceSpliceMedia(
  inputs: AppModeInputs,
  prepared: AnyPreparedSequenceMedia,
): SpliceMedia {
  if (prepared.sequenceTaskMode === "ref2va")
    return resolveVisualSpliceMedia(inputs, prepared);
  if (
    Object.keys(prepared).length !== keysOf(prepared) ||
    inputs.image_crops !== undefined ||
    inputs.reference_image_sources !== undefined ||
    inputs.reference_video_sources !== undefined ||
    inputs.reference_audio_sources !== undefined ||
    !["t2va", "i2va", "l2va", "fl2va"].includes(inputs.task_mode)
  )
    return changed();
  const bindings =
    prepared.bindings === null
      ? null
      : decodeSequenceMediaBindingSet(prepared.bindings);
  const entries = bindings?.entries ?? [];
  const roles = FRAME_BINDINGS[inputs.task_mode] ?? changed();
  const needed = new Set(roles);
  // Unless the canvas carries the size, one image sizes every segment of the chain.
  const sizeRole = frameSizeRole(prepared.sequenceTaskMode);
  const bound = frameSourceScale(prepared.canvasParameters) !== null;
  if (bound) needed.add(sizeRole);
  if (
    entries.length !== needed.size ||
    new Set(entries.map((row) => row.role)).size !== entries.length ||
    entries.some((row) => !needed.has(row.role as "first_frame" | "last_frame"))
  )
    return unavailable();
  const source = (role: "first_frame" | "last_frame"): LoaderSource => {
    const entry = entries.find((row) => row.role === role) ?? unavailable();
    const selector =
      role === "first_frame"
        ? inputs.first_frame_source
        : inputs.last_frame_source;
    if (
      roles.includes(role)
        ? selector !== entry.loader_node_id
        : selector !== undefined
    )
      return changedAtSelector();
    return { type: "LoadImage", widgetValues: [entry.locator, "image"] };
  };
  if (
    (!roles.includes("first_frame") &&
      inputs.first_frame_source !== undefined) ||
    (!roles.includes("last_frame") && inputs.last_frame_source !== undefined)
  )
    return changed();
  const donor = entries.find(
    (row) => row.asset_id === prepared.geometryDonorAssetId,
  );
  if (
    bound
      ? donor === undefined || donor.role !== sizeRole
      : prepared.geometryDonorAssetId !== null
  )
    return changed();
  const media: SpliceMedia = {
    ...(roles.includes("first_frame")
      ? { firstFrame: source("first_frame") }
      : {}),
    ...(roles.includes("last_frame")
      ? { lastFrame: source("last_frame") }
      : {}),
    ...(bound && !roles.includes(sizeRole)
      ? { geometryDonor: source(sizeRole) }
      : {}),
  };
  sequenceUsesSourceGeometry({
    taskMode: inputs.task_mode,
    sequenceTaskMode: prepared.sequenceTaskMode,
    ...(prepared.canvasParameters === undefined
      ? {}
      : { canvasParameters: prepared.canvasParameters }),
    userIntent: inputs.user_intent,
    durationSeconds: inputs.duration_milliseconds / 1000,
    media,
  });
  return media;
}

/** Insert the retained native region directly; never invent original image dimensions. */
export function applyPreparedSequenceCrops(
  result: SpliceResult,
  inputs: AppModeInputs,
  prepared: AnyPreparedSequenceMedia,
): SpliceResult {
  resolvePreparedSequenceSpliceMedia(inputs, prepared);
  const entries: readonly VisualSequenceMediaBindingSet["entries"][number][] =
    prepared.bindings?.entries ?? [];
  if (
    result.mediaNodeIds.crops !== undefined ||
    result.mediaNodeIds.retainedCrops !== undefined
  )
    return changed();
  if (!entries.some((row) => row.transform !== null)) return result;
  const cloned = structuredClone(result);
  const workflow = cloned.workflow,
    nodes = workflow.nodes as Json[],
    links = workflow.links as unknown[][];
  let nextNode = Number(workflow.last_node_id) + 1,
    nextLink = Number(workflow.last_link_id) + 1;
  if (!Number.isSafeInteger(nextNode) || !Number.isSafeInteger(nextLink))
    return changed();
  const crops: Record<
    string,
    {
      nodeId: number;
      region: NonNullable<
        SequenceMediaBindingSet["entries"][number]["transform"]
      >["region"];
    }
  > = {};
  for (const entry of entries) {
    if (entry.transform === null) continue;
    // A visual child names its loader by position among its image rows; a frame child by role.
    const loaderId =
      prepared.sequenceTaskMode === "ref2va"
        ? result.mediaNodeIds.referenceImages[
            entries.filter((row) => row.kind === "image").indexOf(entry)
          ]
        : frameLoaderId(result.mediaNodeIds, entry.role);
    const loaders = nodes.filter((node) => node.id === loaderId);
    if (loaders.length !== 1) return unavailable();
    const loader = loaders[0]!;
    if (
      loader.type !== "LoadImage" ||
      !Array.isArray(loader.widgets_values) ||
      loader.widgets_values[0] !== entry.locator ||
      !Array.isArray(loader.outputs) ||
      !Array.isArray((loader.outputs[0] as Json)?.links)
    )
      return changed();
    const consumers = links.filter(
      (edge) => edge[1] === loaderId && edge[2] === 0,
    );
    if (!consumers.length || consumers.some((edge) => edge[5] !== "IMAGE"))
      return changed();
    const nodeId = nextNode++,
      linkId = nextLink++;
    const region = { ...entry.transform.region };
    // CRITICAL: Registry, native frame, guide and source-size branches must consume
    // the same cropped IMAGE. A direct loader edge executes a different declaration.
    for (const edge of consumers) edge[1] = nodeId;
    (loader.outputs[0] as Json).links = [linkId];
    const position = Array.isArray(loader.pos) ? loader.pos : [-2900, -1200];
    nodes.push({
      id: nodeId,
      type: IMAGE_CROP_NODE_TYPE,
      pos: [Number(position[0]) + 330, Number(position[1]) + 40],
      size: [280, 220],
      flags: {},
      order: nodes.length,
      mode: 0,
      properties: {},
      inputs: [
        { name: "image", type: "IMAGE", link: linkId },
        {
          name: "crop_region",
          type: IMAGE_CROP_REGION_TYPE,
          widget: { name: "crop_region" },
          link: null,
        },
      ],
      outputs: [
        {
          name: "IMAGE",
          type: "IMAGE",
          links: consumers.map((edge) => edge[0]),
          slot_index: 0,
        },
      ],
      widgets_values: [region],
    });
    links.push([linkId, loaderId, 0, nodeId, 0, "IMAGE"]);
    crops[String(loaderId)] = { nodeId, region };
  }
  workflow.last_node_id = nextNode - 1;
  workflow.last_link_id = nextLink - 1;
  return {
    ...cloned,
    mediaNodeIds: { ...cloned.mediaNodeIds, retainedCrops: crops },
  };
}
