/** Independent visual-source capture; callers supply their already-qualified Registry/anchor. */
import {
  compiledOutputNodes,
  graphNodes,
  isLink,
  record,
  type AppModeCompiledPrompt,
} from "./appModeContract";
import { H3_NODE_TYPES } from "./graphAdapter";
import { IMAGE_CROP_NODE_TYPE } from "./imageCropCapability";
import { qualifiedRegistryNodeId } from "./sequenceMediaCapture";
import {
  INPUT_GEOMETRY_REQUEST_SCHEMA,
  INPUT_VIDEO_IDENTITY_REQUEST_SCHEMA,
  InputGeometryClientError,
  isSafeInputLocator,
  type InputVideoIdentityRequest,
  type InputVideoIdentityReceipt,
} from "./inputGeometry";
import {
  decodeVisualSequenceMediaBindingSet,
  visualSequenceMediaBindingFingerprint,
  SequenceMediaBindingError,
  SEQUENCE_VISUAL_BINDING_SET_SCHEMA,
  MAX_SEQUENCE_MEDIA_BINDINGS,
  type SequenceMediaBinding,
  type SequenceVideoBinding,
  type VisualSequenceMediaBinding,
  type VisualSequenceMediaBindingSet,
} from "./sequenceMediaBindings";
import type {
  SequenceMediaAsset,
  SequenceMediaObserver,
} from "./sequenceMediaCapture";
import { visualRecipeAssets } from "./visualReferenceRecipe";

export type VisualSequenceMediaObservers = Readonly<{
  image: SequenceMediaObserver;
  video: (
    request: InputVideoIdentityRequest,
  ) => Promise<InputVideoIdentityReceipt>;
}>;
export type VisualSource =
  | Omit<SequenceMediaBinding, "source_identity">
  | Omit<SequenceVideoBinding, "source_identity">;
const changed = (): never => {
  throw new SequenceMediaBindingError("sequence_media_changed");
};
const unavailable = (): never => {
  throw new SequenceMediaBindingError("sequence_media_unavailable");
};
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const visualRoles = new Set([
  "primary",
  "first_frame",
  "last_frame",
  "reference",
  "subject_reference",
  "style_reference",
  "motion_reference",
  "camera_reference",
  "editing_source",
  "continuation_source",
]);
const frameRoles = new Set(["first_frame", "last_frame"]);

export function visualSequenceMediaBlueprint(
  visibleGraph: unknown,
  compiledGraph: AppModeCompiledPrompt,
  registryNodeId: string,
  nativeNodeId: string,
  assets: readonly SequenceMediaAsset[],
  // A native anchor inside a subgraph is one instance node in the visible root, under its own
  // id, while the compiled prompt names the inner node `<instance>:<inner>`. Callers that
  // read a template-materialized child pass the instance id; every other caller omits it.
  nativeVisibleNodeId: string = nativeNodeId,
): readonly VisualSource[] {
  if (
    assets.length < 1 ||
    assets.length > MAX_SEQUENCE_MEDIA_BINDINGS ||
    new Set(assets.map((row) => row.asset_id)).size !== assets.length ||
    assets.some(
      (row) =>
        !identifier.test(row.asset_id) ||
        !visualRoles.has(row.role) ||
        !["image", "video"].includes(row.kind) ||
        (row.kind === "video" && frameRoles.has(row.role)),
    )
  )
    return changed();
  const frames = assets.filter((row) => frameRoles.has(row.role));
  if (new Set(frames.map((row) => row.role)).size !== frames.length)
    return changed();
  const rows = graphNodes(visibleGraph).map((row) => record(row) ?? changed());
  const visible = new Map(rows.map((row) => [String(row.id), row]));
  const compiled = new Map(
    compiledOutputNodes(compiledGraph).map(({ id, node }) => [id, node]),
  );
  const links = record(visibleGraph)?.links;
  if (!Array.isArray(links) || visible.size !== rows.length) return changed();
  const node = (
    id: string,
    type: string,
    visibleId: string = id,
    visibleType: string | null = type,
  ) => {
    const seen = visible.get(visibleId),
      output = compiled.get(id);
    if (seen === undefined || output === undefined) return unavailable();
    if (
      (visibleType !== null && seen.type !== visibleType) ||
      output.class_type !== type
    )
      return changed();
    return { seen, inputs: record(output.inputs) ?? changed() };
  };
  const linked = (
    id: string,
    name: string,
    type: string,
    visibleId: string = id,
  ): string => {
    const value = record(compiled.get(id)?.inputs)?.[name];
    const ports = visible.get(visibleId)?.inputs;
    if (!isLink(value) || value[1] !== 0 || !Array.isArray(ports))
      return changed();
    const indices = ports
      .map((port, index) => (record(port)?.name === name ? index : -1))
      .filter((index) => index >= 0);
    if (indices.length !== 1) return changed();
    const index = indices[0]!,
      port = record(ports[index])!;
    const edges = links.filter(
      (edge) => Array.isArray(edge) && edge[0] === port.link,
    );
    if (edges.length !== 1) return changed();
    const edge = edges[0] as unknown[];
    if (
      edge.length !== 6 ||
      String(edge[1]) !== String(value[0]) ||
      edge[2] !== 0 ||
      String(edge[3]) !== visibleId ||
      edge[4] !== index ||
      edge[5] !== type ||
      port.type !== type
    )
      return changed();
    return String(value[0]);
  };
  node(registryNodeId, H3_NODE_TYPES.referenceRegistry);
  // IMPORTANT: an instance has a generated subgraph type, so only its presence is checked
  // here. The compiled inner node must still be the reference anchor, and the caller's visible
  // fence proves the instance and its definition separately.
  node(
    nativeNodeId,
    "MiniMaxH3ReferenceToVideo",
    nativeVisibleNodeId,
    nativeVisibleNodeId === nativeNodeId ? "MiniMaxH3ReferenceToVideo" : null,
  );
  const registryNames: string[] = [],
    nativeNames: string[] = [];
  let imageIndex = 0,
    ordinaryImageIndex = 0,
    videoIndex = 0;
  const sources = assets.map((asset): VisualSource => {
    const video = asset.kind === "video";
    const registryInput = video
      ? `videos.video${videoIndex}`
      : frameRoles.has(asset.role)
        ? asset.role
        : `images.image${ordinaryImageIndex++}`;
    const nativeInput = video
      ? `ref_videos.ref_video_${videoIndex++}`
      : `ref_images.ref_image_${imageIndex++}`;
    registryNames.push(registryInput);
    nativeNames.push(nativeInput);
    const endpoint = linked(
      registryNodeId,
      registryInput,
      video ? "VIDEO" : "IMAGE",
    );
    const nativeSource = linked(
      nativeNodeId,
      nativeInput,
      "IMAGE",
      nativeVisibleNodeId,
    );
    let loaderId = endpoint;
    let transform: SequenceMediaBinding["transform"] = null;
    if (!video && compiled.get(endpoint)?.class_type === IMAGE_CROP_NODE_TYPE) {
      const crop = node(endpoint, IMAGE_CROP_NODE_TYPE);
      loaderId = linked(endpoint, "image", "IMAGE");
      const values = crop.seen.widgets_values;
      const region = record(crop.inputs.crop_region),
        seenRegion = Array.isArray(values) ? record(values[0]) : undefined;
      const keys = ["x", "y", "width", "height"] as const;
      if (
        region === undefined ||
        seenRegion === undefined ||
        Object.keys(region).length !== 4 ||
        Object.keys(seenRegion).length !== 4 ||
        !keys.every(
          (key) =>
            Number.isSafeInteger(region[key]) &&
            region[key] === seenRegion[key],
        )
      )
        return changed();
      transform = {
        node_id: endpoint,
        class_type: IMAGE_CROP_NODE_TYPE,
        region: {
          x: Number(region.x),
          y: Number(region.y),
          width: Number(region.width),
          height: Number(region.height),
        },
      };
    }
    const loader = node(loaderId, video ? "LoadVideo" : "LoadImage");
    const widgets = loader.seen.widgets_values;
    const locator = Array.isArray(widgets) ? widgets[0] : undefined;
    if (!isSafeInputLocator(locator)) return unavailable();
    // CRITICAL: a visible declared loader and its compiled widget must agree. Never
    // replace a missing source with a template sample or a compiled-only locator.
    if (loader.inputs[video ? "file" : "image"] !== locator) return changed();
    const registry_endpoint = {
      node_id: registryNodeId,
      input_name: registryInput,
      source_node_id: endpoint,
      source_slot: 0 as const,
    };
    if (!video) {
      if (nativeSource !== endpoint) return changed();
      return {
        asset_id: asset.asset_id,
        role: asset.role,
        kind: "image",
        loader_class: "LoadImage",
        loader_node_id: loaderId,
        locator,
        registry_endpoint,
        transform,
      };
    }
    node(nativeSource, "GetVideoComponents");
    // CRITICAL: Registry consumes LoadVideo VIDEO; native consumes components IMAGE 0.
    // Both branches must share that loader, and soundtrack output 1 stays disconnected.
    if (
      linked(nativeSource, "video", "VIDEO") !== loaderId ||
      new Set([registryNodeId, loaderId, nativeSource]).size !== 3
    )
      return changed();
    const soundtrack = (
      value: unknown,
      ancestors = new Set<object>(),
    ): boolean => {
      if (isLink(value))
        return String(value[0]) === nativeSource && value[1] === 1;
      if (value === null || typeof value !== "object") return false;
      if (ancestors.has(value)) return changed();
      const next = new Set(ancestors).add(value);
      return Object.values(value).some((child) => soundtrack(child, next));
    };
    if (
      links.some(
        (edge) =>
          Array.isArray(edge) &&
          String(edge[1]) === nativeSource &&
          edge[2] === 1,
      ) ||
      [...compiled.values()].some((row) => soundtrack(row.inputs))
    )
      return changed();
    return {
      asset_id: asset.asset_id,
      role: asset.role,
      kind: "video",
      loader_class: "LoadVideo",
      loader_node_id: loaderId,
      locator,
      registry_endpoint,
      video_components: {
        node_id: nativeSource,
        class_type: "GetVideoComponents",
        source_node_id: loaderId,
        source_slot: 0,
      },
      transform: null,
    };
  });
  const exactMediaInputs = (
    id: string,
    expected: string[],
    mediaName: (name: string) => boolean,
    visibleId: string = id,
  ) => {
    const ports = visible.get(visibleId)?.inputs;
    if (!Array.isArray(ports)) return changed();
    const names = ports
      .map((port) => record(port) ?? changed())
      .filter(
        (port) =>
          port.link !== null &&
          port.link !== undefined &&
          mediaName(String(port.name)),
      )
      .map((port) => String(port.name));
    const compiledNames = Object.keys(
      record(compiled.get(id)?.inputs) ?? changed(),
    ).filter(mediaName);
    const equal = (actual: string[]) =>
      actual.length === expected.length &&
      actual.every((name) => expected.includes(name));
    if (!equal(names) || !equal(compiledNames)) return changed();
  };
  // IMPORTANT: use the finite dotted names emitted by the real producer. Grouped
  // fallbacks or extra audio sockets could conceal a different ordered reference set.
  exactMediaInputs(registryNodeId, registryNames, (name) =>
    /^(?:first_frame|last_frame|images|videos|audios|paired_audios)(?:\.|$)/.test(
      name,
    ),
  );
  exactMediaInputs(
    nativeNodeId,
    nativeNames,
    (name) => /^ref_(?:images|videos|audios|video_audios)(?:\.|$)/.test(name),
    nativeVisibleNodeId,
  );
  return sources;
}

/** Fresh one-shot receipts for already-qualified sources, in order, one request per source. */
export async function observeVisualSequenceMediaBlueprints(
  sources: readonly VisualSource[],
  observe: VisualSequenceMediaObservers,
): Promise<readonly VisualSequenceMediaBinding[]> {
  const entries: VisualSequenceMediaBinding[] = [];
  for (const source of sources) {
    try {
      if (source.kind === "video")
        entries.push({
          ...source,
          source_identity: await observe.video({
            schema: INPUT_VIDEO_IDENTITY_REQUEST_SCHEMA,
            kind: "video",
            locator: source.locator,
          }),
        });
      else
        entries.push({
          ...source,
          source_identity: await observe.image({
            schema: INPUT_GEOMETRY_REQUEST_SCHEMA,
            locator: source.locator,
          }),
        });
    } catch (error) {
      if (
        error instanceof InputGeometryClientError &&
        error.category === "input_changed"
      )
        return changed();
      return unavailable();
    }
  }
  return entries;
}

export async function captureVisualSequenceMediaBindings(
  visibleGraph: unknown,
  compiledGraph: AppModeCompiledPrompt,
  registryNodeId: string,
  nativeNodeId: string,
  assets: readonly SequenceMediaAsset[],
  observe: VisualSequenceMediaObservers,
  nativeVisibleNodeId: string = nativeNodeId,
): Promise<VisualSequenceMediaBindingSet> {
  // Validate the entire declared graph before requesting any identity receipt.
  const sources = visualSequenceMediaBlueprint(
    visibleGraph,
    compiledGraph,
    registryNodeId,
    nativeNodeId,
    assets,
    nativeVisibleNodeId,
  );
  const entries = await observeVisualSequenceMediaBlueprints(sources, observe);
  return decodeVisualSequenceMediaBindingSet({
    schema: SEQUENCE_VISUAL_BINDING_SET_SCHEMA,
    entries,
  });
}

const NATIVE_REFERENCE_ANCHOR = "MiniMaxH3ReferenceToVideo";

/**
 * The one native reference anchor of the imported Context's compiled prompt, with the id the
 * visible root knows it by. A subgraph holds the anchor as one instance under its own id, and
 * the compiled prompt names the inner node `<instance>:<inner>`.
 */
function qualifiedNativeAnchor(compiledGraph: AppModeCompiledPrompt): {
  compiledId: string;
  visibleId: string;
} {
  const anchors = compiledOutputNodes(compiledGraph).filter(
    ({ node }) => node.class_type === NATIVE_REFERENCE_ANCHOR,
  );
  if (anchors.length === 0) return unavailable();
  if (anchors.length !== 1) return changed();
  const compiledId = anchors[0]!.id;
  return {
    compiledId,
    visibleId: compiledId.includes(":")
      ? compiledId.split(":")[0]!
      : compiledId,
  };
}

/**
 * Generate's capture for a visual Ref2VA parent: the Registry comes from the exact Product
 * Shell chain, never from a search, and the single native anchor from the compiled prompt.
 */
export async function captureQualifiedVisualSequenceMediaBindings(
  visibleGraph: unknown,
  compiledGraph: AppModeCompiledPrompt,
  productShellNodeId: string,
  assets: readonly SequenceMediaAsset[],
  observe: VisualSequenceMediaObservers,
): Promise<VisualSequenceMediaBindingSet> {
  const registry = qualifiedRegistryNodeId(
    visibleGraph,
    compiledGraph,
    productShellNodeId,
  );
  const native = qualifiedNativeAnchor(compiledGraph);
  return captureVisualSequenceMediaBindings(
    visibleGraph,
    compiledGraph,
    registry,
    native.compiledId,
    assets,
    observe,
    native.visibleId,
  );
}

/** The identity clients Generate observes through; no video client refuses a set that holds a video. */
export type VisualStartClients = Readonly<{
  inputGeometryClient: { observe: SequenceMediaObserver };
  inputVideoIdentityClient?: { observe: VisualSequenceMediaObservers["video"] };
}>;

/**
 * Generate's visual Ref2VA branch: the intent always names the mode, and a closed visual recipe
 * also carries retained bindings from the session's one on-canvas capture step. The browser never
 * forms another Ref2VA intent (readiness holds it); the backend refuses it at authorize.
 */
export async function withVisualStartMedia<I extends object>(
  intent: I,
  context: Readonly<{
    reference_candidates: readonly { asset_id: string; kind: string }[];
    correlation: Readonly<{ execution_node_id: string }>;
  }>,
  clients: VisualStartClients,
  captureOnCanvas: <T>(
    capture: (
      visibleGraph: unknown,
      compiled: AppModeCompiledPrompt,
    ) => Promise<T>,
  ) => Promise<T>,
  markCapturing: () => void,
) {
  const named = { ...intent, sequenceTaskMode: "ref2va" as const };
  const recipe = visualRecipeAssets(context.reference_candidates);
  if (recipe === undefined) return named;
  const videoClient = clients.inputVideoIdentityClient;
  // A missing video observer must refuse before any receipt is spent: receipts are
  // one-shot, and the image row is observed first.
  if (videoClient === undefined && recipe.some((row) => row.kind === "video")) {
    markCapturing();
    return unavailable();
  }
  const mediaBindings = await captureOnCanvas((visibleGraph, compiled) =>
    captureQualifiedVisualSequenceMediaBindings(
      visibleGraph,
      compiled,
      context.correlation.execution_node_id,
      recipe,
      {
        image: (request) => clients.inputGeometryClient.observe(request),
        video: (request) => videoClient!.observe(request),
      },
    ),
  );
  return { ...named, mediaBindings };
}

export async function reobserveVisualSequenceMediaBindings(
  retained: VisualSequenceMediaBindingSet,
  visibleGraph: unknown,
  compiledGraph: AppModeCompiledPrompt,
  nativeNodeId: string,
  observe: VisualSequenceMediaObservers,
): Promise<VisualSequenceMediaBindingSet> {
  const expected = decodeVisualSequenceMediaBindingSet(retained);
  const registry = expected.entries[0]!.registry_endpoint.node_id;
  if (
    expected.entries.some((row) => row.registry_endpoint.node_id !== registry)
  )
    return changed();
  const renewed = await captureVisualSequenceMediaBindings(
    visibleGraph,
    compiledGraph,
    registry,
    nativeNodeId,
    expected.entries,
    observe,
  );
  // Receipt handles renew; immutable ordered source/endpoint/crop identities cannot.
  if (
    visualSequenceMediaBindingFingerprint(renewed) !==
    visualSequenceMediaBindingFingerprint(expected)
  )
    return changed();
  return renewed;
}
