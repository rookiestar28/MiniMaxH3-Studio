/** Exact private frame topology; ordinary App Mode admission stays unchanged. */
import {
  compiledOutputNodes,
  isLink,
  record,
  type AppModeCompiledPrompt,
  type AppModeInputs,
} from "./appModeContract";
import type { CanvasParameters } from "./canvasParameters";
import { H3_NODE_TYPES } from "./graphAdapter";
import { IMAGE_CROP_NODE_TYPE } from "./imageCropCapability";
import {
  resolvePreparedSequenceSpliceMedia,
  type AnyPreparedSequenceMedia,
  type PreparedVisualSequenceMedia,
} from "./preparedSequenceMedia";
import { preparedSequenceExecutionSources } from "./preparedSequenceObservation";
import { CONTINUATION_TAIL_NODE_TYPE } from "./sequenceContinuationMaterialization";
import {
  frameLoaderId,
  frameSizeRole,
  frameSourceScale,
} from "./sequenceGeometry";
import {
  FRAME_BINDINGS,
  I2VA_SCALE_NODE_TYPE,
  I2VA_SIZE_NODE_TYPE,
  I2VA_SCALE_WIDGET_VALUES,
  type SpliceMediaIds,
} from "./templateGraphTopology";

const linked = (value: unknown, id: string | number | undefined, slot = 0) =>
  id !== undefined &&
  isLink(value) &&
  String(value[0]) === String(id) &&
  value[1] === slot;
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

const REFERENCE_ANCHOR = "MiniMaxH3ReferenceToVideo";
type CompiledRow = Readonly<{ id: string; node: Record<string, unknown> }>;

/** Every compiled input that links to `id`, at any output slot, as consumer node and input name. */
function consumersOf(rows: readonly CompiledRow[], id: string | number) {
  return rows.flatMap((row) =>
    Object.entries(record(row.node.inputs) ?? {})
      .filter(([, value]) => isLink(value) && String(value[0]) === String(id))
      .map(([name]) => `${row.id}\u0000${name}`),
  );
}
const exactConsumers = (
  found: readonly string[],
  expected: readonly (readonly [string, string])[],
) =>
  found.length === expected.length &&
  expected.every(([id, name]) => found.includes(`${id}\u0000${name}`));

/** A size the user chose on the canvas is what the compiled frame child must carry. */
function matchesCanvasSize(
  rows: readonly CompiledRow[],
  native: Record<string, unknown>,
  values: CanvasParameters | undefined,
): boolean {
  if (values?.width !== undefined)
    return native.width === values.width && native.height === values.height;
  const selector = rows.find((row) => linked(native.width, row.id));
  const settings = record(selector?.node.inputs);
  return (
    selector?.node.class_type === "ResolutionSelector" &&
    linked(native.height, selector.id, 1) &&
    settings?.aspect_ratio === values?.aspect_ratio &&
    settings?.megapixels ===
      (values?.megapixels ?? I2VA_SCALE_WIDGET_VALUES[1]) &&
    (values?.multiple === undefined || settings?.multiple === values.multiple)
  );
}

/**
 * Compiled proof for one visual Ref2VA child: exactly the authorized ordered images and videos
 * are wired into the Registry and the native node, through their retained crops and components,
 * and nothing else is: no extra loader, no audio socket and no consumer of a soundtrack.
 */
function matchesVisualSequenceMedia(
  compiled: AppModeCompiledPrompt,
  ids: SpliceMediaIds | undefined,
  inputs: AppModeInputs,
  prepared: PreparedVisualSequenceMedia,
): boolean {
  try {
    if (ids === undefined || ids.crops !== undefined) return false;
    resolvePreparedSequenceSpliceMedia(inputs, prepared);
    const rows = compiledOutputNodes(compiled);
    const byId = new Map(rows.map((row) => [row.id, row.node]));
    const entries = prepared.bindings.entries;
    const images = entries.filter((row) => row.kind === "image");
    const videos = entries.filter((row) => row.kind === "video");
    const cropped = images.filter((row) => row.transform !== null);
    const count = (name: string) =>
      rows.filter((row) => row.node.class_type === name).length;
    if (
      ids.referenceImages.length !== images.length ||
      ids.referenceVideos.length !== videos.length ||
      ids.referenceAudios.length !== 0 ||
      ids.firstFrame !== undefined ||
      ids.lastFrame !== undefined ||
      ids.geometryDonor !== undefined ||
      count("LoadImage") !== images.length ||
      count("LoadVideo") !== videos.length ||
      count("GetVideoComponents") !== videos.length ||
      count("LoadAudio") !== 0 ||
      count(IMAGE_CROP_NODE_TYPE) !== cropped.length ||
      Object.keys(ids.retainedCrops ?? {}).length !== cropped.length
    )
      return false;
    const anchors = rows.filter(
      (row) => row.node.class_type === REFERENCE_ANCHOR,
    );
    const registries = rows.filter(
      (row) => row.node.class_type === H3_NODE_TYPES.referenceRegistry,
    );
    if (anchors.length !== 1 || registries.length !== 1) return false;
    const anchor = anchors[0]!,
      registry = registries[0]!;
    const anchorInputs = record(anchor.node.inputs),
      registryInputs = record(registry.node.inputs);
    if (anchorInputs === undefined || registryInputs === undefined)
      return false;
    const anchorNames: string[] = [],
      registryNames: string[] = [];
    for (const [index, entry] of images.entries()) {
      const loaderId = ids.referenceImages[index]!;
      const loader = byId.get(String(loaderId));
      const loaderInputs = record(loader?.inputs);
      if (
        loader?.class_type !== "LoadImage" ||
        loaderInputs === undefined ||
        !exactKeys(loaderInputs, ["image"]) ||
        loaderInputs.image !== entry.locator
      )
        return false;
      const crop = ids.retainedCrops?.[String(loaderId)];
      let endpoint = loaderId;
      if (entry.transform === null) {
        if (crop !== undefined) return false;
      } else {
        const node =
          crop === undefined ? undefined : byId.get(String(crop.nodeId));
        const cropInputs = record(node?.inputs),
          region = record(cropInputs?.crop_region);
        if (
          crop === undefined ||
          node?.class_type !== IMAGE_CROP_NODE_TYPE ||
          cropInputs === undefined ||
          !exactKeys(cropInputs, ["image", "crop_region"]) ||
          !linked(cropInputs.image, loaderId) ||
          region === undefined ||
          !exactKeys(region, ["x", "y", "width", "height"]) ||
          Object.entries(entry.transform.region).some(
            ([key, value]) =>
              region[key] !== value ||
              crop.region[key as keyof typeof crop.region] !== value,
          )
        )
          return false;
        endpoint = crop.nodeId;
        // CRITICAL: a raw-loader consumer beside the crop bypasses the retained region even
        // when the Registry and the native node agree on the cropped endpoint.
        if (
          !exactConsumers(consumersOf(rows, loaderId), [
            [String(crop.nodeId), "image"],
          ])
        )
          return false;
      }
      const anchorName = `ref_images.ref_image_${index}`,
        registryName = `images.image${index}`;
      if (
        !linked(anchorInputs[anchorName], endpoint) ||
        !linked(registryInputs[registryName], endpoint) ||
        !exactConsumers(consumersOf(rows, endpoint), [
          [anchor.id, anchorName],
          [registry.id, registryName],
        ])
      )
        return false;
      anchorNames.push(anchorName);
      registryNames.push(registryName);
    }
    for (const [index, entry] of videos.entries()) {
      const loaderId = ids.referenceVideos[index]!;
      const loader = byId.get(String(loaderId));
      const loaderInputs = record(loader?.inputs);
      if (
        loader?.class_type !== "LoadVideo" ||
        loaderInputs === undefined ||
        !exactKeys(loaderInputs, ["file"]) ||
        loaderInputs.file !== entry.locator
      )
        return false;
      const components = rows.filter(
        (row) =>
          row.node.class_type === "GetVideoComponents" &&
          linked(record(row.node.inputs)?.video, loaderId),
      );
      if (components.length !== 1) return false;
      const component = components[0]!;
      const anchorName = `ref_videos.ref_video_${index}`,
        registryName = `videos.video${index}`;
      // CRITICAL: Registry consumes the LoadVideo output, the native node consumes the
      // components IMAGE output, and the components soundtrack output has no consumer at all.
      if (
        !exactKeys(record(component.node.inputs) ?? {}, ["video"]) ||
        !linked(anchorInputs[anchorName], component.id, 0) ||
        !linked(registryInputs[registryName], loaderId) ||
        !exactConsumers(consumersOf(rows, loaderId), [
          [component.id, "video"],
          [registry.id, registryName],
        ]) ||
        !exactConsumers(consumersOf(rows, component.id), [
          [anchor.id, anchorName],
        ])
      )
        return false;
      anchorNames.push(anchorName);
      registryNames.push(registryName);
    }
    // IMPORTANT: the finite dotted names carry the ordered set. Any further media socket,
    // including every audio and paired-soundtrack input, is a different request.
    const named = (values: Record<string, unknown>, pattern: RegExp) =>
      Object.keys(values)
        .filter((name) => pattern.test(name))
        .sort();
    const sameNames = (actual: string[], expected: string[]) =>
      JSON.stringify(actual) === JSON.stringify([...expected].sort());
    return (
      sameNames(
        named(
          anchorInputs,
          /^ref_(?:images|videos|audios|video_audios)(?:\.|$)/,
        ),
        anchorNames,
      ) &&
      sameNames(
        named(
          registryInputs,
          /^(?:first_frame|last_frame|images|videos|audios|paired_audios)(?:\.|$)/,
        ),
        registryNames,
      )
    );
  } catch {
    return false;
  }
}

export function matchesPreparedSequenceMedia(
  compiled: AppModeCompiledPrompt,
  ids: SpliceMediaIds | undefined,
  inputs: AppModeInputs,
  prepared: AnyPreparedSequenceMedia,
  pinned = false,
): boolean {
  if (prepared.sequenceTaskMode === "ref2va")
    return matchesVisualSequenceMedia(compiled, ids, inputs, prepared);
  try {
    if (ids === undefined || ids.crops !== undefined) return false;
    resolvePreparedSequenceSpliceMedia(inputs, prepared);
    const { nodes, native } = preparedSequenceExecutionSources(
      compiled,
      ids,
      inputs,
      pinned,
    );
    const byId = new Map(nodes.map((row) => [row.id, row.node]));
    const entries = prepared.bindings?.entries ?? [];
    const roles = FRAME_BINDINGS[inputs.task_mode] ?? [];
    const endpoint = (id: number | undefined) =>
      id === undefined
        ? undefined
        : (ids.retainedCrops?.[String(id)]?.nodeId ?? id);
    if (
      nodes.filter((row) => row.node.class_type === "LoadImage").length !==
        entries.length ||
      nodes.filter((row) => row.node.class_type === IMAGE_CROP_NODE_TYPE)
        .length !== entries.filter((row) => row.transform !== null).length ||
      Object.keys(ids.retainedCrops ?? {}).length !==
        entries.filter((row) => row.transform !== null).length
    )
      return false;
    for (const entry of entries) {
      const loaderId = frameLoaderId(ids, entry.role);
      const loader =
        loaderId === undefined ? undefined : byId.get(String(loaderId));
      const loaderInputs = record(loader?.inputs);
      if (
        loader?.class_type !== "LoadImage" ||
        loaderInputs === undefined ||
        !exactKeys(loaderInputs, ["image"]) ||
        loaderInputs.image !== entry.locator
      )
        return false;
      const crop =
        loaderId === undefined
          ? undefined
          : ids.retainedCrops?.[String(loaderId)];
      if (entry.transform === null) {
        if (crop !== undefined) return false;
      } else {
        const node =
          crop === undefined ? undefined : byId.get(String(crop.nodeId));
        const cropInputs = record(node?.inputs),
          region = record(cropInputs?.crop_region);
        if (
          node?.class_type !== IMAGE_CROP_NODE_TYPE ||
          cropInputs === undefined ||
          !exactKeys(cropInputs, ["image", "crop_region"]) ||
          !linked(cropInputs.image, loaderId) ||
          region === undefined ||
          !exactKeys(region, ["x", "y", "width", "height"]) ||
          Object.entries(entry.transform.region).some(
            ([key, value]) =>
              region[key] !== value ||
              crop?.region[key as keyof typeof crop.region] !== value,
          )
        )
          return false;
        // CRITICAL: an extra raw-loader consumer bypasses the retained crop even when Registry agrees.
        if (
          nodes.some(
            ({ id, node }) =>
              id !== String(crop!.nodeId) &&
              Object.values(record(node.inputs) ?? {}).some((value) =>
                linked(value, loaderId),
              ),
          )
        )
          return false;
      }
    }
    const registries = nodes.filter(
      (row) => row.node.class_type === H3_NODE_TYPES.referenceRegistry,
    );
    const registry = record(registries[0]?.node.inputs);
    if (
      registries.length !== (roles.length ? 1 : 0) ||
      (roles.length && (registry === undefined || !exactKeys(registry, roles)))
    )
      return false;
    if (
      roles.includes("first_frame") &&
      !linked(registry?.first_frame, endpoint(ids.firstFrame))
    )
      return false;
    if (
      roles.includes("last_frame") &&
      !linked(registry?.last_frame, endpoint(ids.lastFrame))
    )
      return false;
    // The pin carries the host's full socket set and is proven by the continuation admission;
    // the observation above has already told it apart from the closing guide.
    const tails = new Set(
      nodes
        .filter((row) => row.node.class_type === CONTINUATION_TAIL_NODE_TYPE)
        .map((row) => row.id),
    );
    const guides = nodes.filter((row) => {
      if (row.node.class_type !== "MiniMaxH3AddGuide") return false;
      const image = record(row.node.inputs)?.image;
      return !(pinned && isLink(image) && tails.has(String(image[0])));
    });
    if (
      guides.some(
        (row) =>
          !exactKeys(record(row.node.inputs) ?? {}, [
            "positive",
            "vae",
            "latent",
            "image",
            "frame_idx",
          ]),
      )
    )
      return false;
    const scales = nodes.filter(
        (row) => row.node.class_type === I2VA_SCALE_NODE_TYPE,
      ),
      sizes = nodes.filter(
        (row) => row.node.class_type === I2VA_SIZE_NODE_TYPE,
      );
    const bound = frameSourceScale(prepared.canvasParameters);
    if (bound !== null) {
      if (scales.length !== 1 || sizes.length !== 1) return false;
      const scale = record(scales[0]!.node.inputs),
        size = record(sizes[0]!.node.inputs);
      if (
        scale === undefined ||
        !exactKeys(scale, [
          "image",
          "upscale_method",
          "megapixels",
          "resolution_steps",
        ]) ||
        size === undefined ||
        !exactKeys(size, ["image"]) ||
        !linked(
          scale.image,
          endpoint(
            frameLoaderId(ids, frameSizeRole(prepared.sequenceTaskMode)),
          ),
        ) ||
        !linked(size.image, scales[0]!.id) ||
        !linked(native.width, sizes[0]!.id, 0) ||
        !linked(native.height, sizes[0]!.id, 1) ||
        scale.upscale_method !== bound[0] ||
        scale.megapixels !== bound[1] ||
        scale.resolution_steps !== bound[2]
      )
        return false;
    } else if (!matchesCanvasSize(nodes, native, prepared.canvasParameters)) {
      return false;
    } else if (scales.length || sizes.length) {
      // CRITICAL: video_minimax_h3_i2v ships a dormant Scale -> Size pair for every
      // image-to-video mode. A child the canvas sizes requires inertness, not absence.
      // Do not restore the absence guard or delete the pair in materialization:
      // deleting template nodes changes parent-canvas/single-clip parity.
      if (scales.length !== 1 || sizes.length !== 1) return false;
      const scale = record(scales[0]!.node.inputs),
        size = record(sizes[0]!.node.inputs);
      if (
        scale === undefined ||
        scale.image !== undefined ||
        size === undefined ||
        !exactKeys(size, ["image"]) ||
        !linked(size.image, scales[0]!.id)
      )
        return false;
      if (
        nodes.some(({ id, node }) =>
          Object.entries(record(node.inputs) ?? {}).some(
            ([name, value]) =>
              isLink(value) &&
              (String(value[0]) === sizes[0]!.id ||
                (String(value[0]) === scales[0]!.id &&
                  (id !== sizes[0]!.id || name !== "image" || value[1] !== 0))),
          ),
        )
      )
        return false;
    }
    return true;
  } catch {
    return false;
  }
}
