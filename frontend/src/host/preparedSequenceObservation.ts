/** Fresh source receipts for one owned child, with no locator-bearing observation wire. */
import {
  compiledOutputNodes,
  graphNodes,
  isLink,
  record,
  type AppModeCompiledPrompt,
  type AppModeInputs,
} from "./appModeContract";
import { H3_NODE_TYPES } from "./graphAdapter";
import {
  resolvePreparedSequenceSpliceMedia,
  type AnyPreparedSequenceMedia,
  type PreparedVisualSequenceMedia,
} from "./preparedSequenceMedia";
import {
  frameLoaderId,
  frameSizeRole,
  frameSourceScale,
} from "./sequenceGeometry";
import {
  observeSequenceMediaBlueprints,
  sequenceMediaBlueprint,
  type SequenceMediaObserver,
} from "./sequenceMediaCapture";
import {
  sequenceMediaBindingFingerprint,
  SequenceMediaBindingError,
  visualSequenceMediaBindingFingerprint,
} from "./sequenceMediaBindings";
import {
  observeVisualSequenceMediaBlueprints,
  visualSequenceMediaBlueprint,
  type VisualSequenceMediaObservers,
} from "./visualSequenceMediaCapture";
import {
  FRAME_BINDINGS,
  I2VA_SCALE_NODE_TYPE,
  I2VA_SIZE_NODE_TYPE,
  type SpliceMediaIds,
} from "./templateGraphTopology";
import {
  REFERENCE_ANCHOR,
  assertVisibleSequenceFrames,
  assertVisibleVisualSequence,
  preparedSequenceGraphFingerprint,
} from "./preparedSequenceGraph";
import { CONTINUATION_TAIL_NODE_TYPE } from "./sequenceContinuationMaterialization";

export type SequenceMediaSourceObservation = Readonly<{
  source_identities: readonly Readonly<{
    asset_id: string;
    role: "first_frame" | "last_frame";
    receipt_handle: string;
    source_fingerprint: string;
  }>[];
  media_binding_fingerprint: string | null;
}>;
/** Fresh receipts of one visual child: flat, kind-bearing rows, and no locator anywhere. */
export type VisualSequenceMediaSourceObservation = Readonly<{
  source_identities: readonly Readonly<{
    asset_id: string;
    role: string;
    kind: "image" | "video";
    receipt_handle: string;
    source_fingerprint: string;
  }>[];
  media_binding_fingerprint: string;
}>;
const changed = (): never => {
  throw new SequenceMediaBindingError("sequence_media_changed", {
    origin: "compiled-guide",
    boundary: "source-observe",
    managedAction: "unattributed",
    httpStatusClass: "unattributed",
  });
};
const unavailable = (): never => {
  throw new SequenceMediaBindingError("sequence_media_unavailable");
};
const one = <T>(rows: readonly T[]): T =>
  rows.length === 1 ? rows[0]! : changed();
const link = (
  value: unknown,
  id: string | number | undefined,
  slot = 0,
): boolean =>
  id !== undefined &&
  isLink(value) &&
  String(value[0]) === String(id) &&
  value[1] === slot;
const sameLink = (left: unknown, right: unknown): boolean =>
  isLink(right) && link(left, String(right[0]), right[1]);
const endpoint = (ids: SpliceMediaIds, loader: number | undefined) =>
  loader === undefined
    ? undefined
    : (ids.retainedCrops?.[String(loader)]?.nodeId ?? loader);

export function preparedSequenceExecutionSources(
  compiled: AppModeCompiledPrompt,
  ids: SpliceMediaIds,
  inputs: AppModeInputs,
  pinned = false,
) {
  const nodes = compiledOutputNodes(compiled);
  const anchor = one(
    nodes.filter(({ node }) => node.class_type === "MiniMaxH3ImageToVideo"),
  );
  const native = record(anchor.node.inputs) ?? changed();
  const roles = FRAME_BINDINGS[inputs.task_mode] ?? changed();
  const first = roles.includes("first_frame")
    ? endpoint(ids, ids.firstFrame)
    : undefined;
  if (
    (first === undefined
      ? native.first_frame !== undefined
      : !link(native.first_frame, first)) ||
    native.last_frame !== undefined
  )
    return changed();
  const guides = nodes.filter(
    ({ node }) => node.class_type === "MiniMaxH3AddGuide",
  );
  // CRITICAL: a pinned slot's pin is known by what it is, the guide at frame 0 whose image is the
  // Tail's, never by count or order. Any other guide counts as a closing guide, so a pin fed from
  // somewhere else is refused instead of being taken for the join.
  const tails = new Set(
    nodes
      .filter(({ node }) => node.class_type === CONTINUATION_TAIL_NODE_TYPE)
      .map(({ id }) => id),
  );
  const pins = pinned
    ? guides.filter(({ node }) => {
        const values = record(node.inputs);
        return (
          values?.frame_idx === 0 &&
          isLink(values.image) &&
          tails.has(String(values.image[0])) &&
          values.image[1] === 0
        );
      })
    : [];
  if (pins.length !== (pinned ? 1 : 0)) return changed();
  const pin = pins[0];
  // The pin alone reads the anchor's `positive` in a pinned slot.
  if (
    pin !== undefined &&
    nodes.some(
      ({ id, node }) =>
        id !== pin.id &&
        Object.values(record(node.inputs) ?? {}).some((value) =>
          link(value, anchor.id, 0),
        ),
    )
  )
    return changed();
  const closers = guides.filter((row) => row !== pin);
  if (!roles.includes("last_frame")) {
    if (closers.length) return changed();
  } else {
    // No plan mode with a closing frame joins continuously, so a pin beside one is not a known
    // graph.
    if (pin !== undefined) return changed();
    const guide = one(closers),
      last = endpoint(ids, ids.lastFrame);
    const guideInputs = record(guide.node.inputs) ?? changed();
    if (
      !link(guideInputs.image, last) ||
      !link(guideInputs.positive, anchor.id, 0) ||
      !link(guideInputs.latent, anchor.id, 1) ||
      !sameLink(guideInputs.vae, native.vae) ||
      guideInputs.frame_idx !==
        (24 * inputs.duration_milliseconds) / 1000 - 1 ||
      !nodes.some(({ node }) =>
        Object.values(record(node.inputs) ?? {}).some((value) =>
          link(value, guide.id),
        ),
      )
    )
      return changed();
    // CRITICAL: retaining any native positive consumer bypasses the closing guide.
    if (
      nodes.some(
        ({ id, node }) =>
          id !== guide.id &&
          Object.values(record(node.inputs) ?? {}).some((value) =>
            link(value, anchor.id, 0),
          ),
      )
    )
      return changed();
  }
  return { nodes, native };
}

export async function observePreparedSequenceMedia(
  visibleGraph: unknown,
  compiled: AppModeCompiledPrompt,
  ids: SpliceMediaIds,
  inputs: AppModeInputs,
  prepared: AnyPreparedSequenceMedia,
  observe: SequenceMediaObserver,
  currentGraph?: Readonly<{ anchorNodeId: number; readGraph: () => unknown }>,
  pinned = false,
): Promise<SequenceMediaSourceObservation> {
  resolvePreparedSequenceSpliceMedia(inputs, prepared);
  // IMPORTANT: this reader knows frame roles only. A visual retained set has its own producer,
  // `observePreparedVisualSequenceMedia`; refusing here keeps a frame reader from ever
  // reporting a visual child as frames.
  if (prepared.sequenceTaskMode === "ref2va") return changed();
  if (currentGraph !== undefined)
    assertVisibleSequenceFrames(
      visibleGraph,
      currentGraph.anchorNodeId,
      ids,
      inputs,
      pinned,
    );
  const visibleFingerprint =
    currentGraph === undefined
      ? undefined
      : preparedSequenceGraphFingerprint(
          visibleGraph,
          currentGraph.anchorNodeId,
          ids,
        );
  const { nodes, native } = preparedSequenceExecutionSources(
    compiled,
    ids,
    inputs,
    pinned,
  );
  const entries = prepared.bindings?.entries ?? [];
  const roleRows = entries.filter((entry) =>
    (FRAME_BINDINGS[inputs.task_mode] ?? []).includes(
      entry.role as "first_frame" | "last_frame",
    ),
  );
  let sources: ReturnType<typeof sequenceMediaBlueprint> = [];
  if (roleRows.length) {
    const registry = one(
      nodes.filter(
        ({ node }) => node.class_type === H3_NODE_TYPES.referenceRegistry,
      ),
    );
    sources = sequenceMediaBlueprint(
      visibleGraph,
      compiled,
      registry.id,
      roleRows,
    );
  }
  const bound = frameSourceScale(prepared.canvasParameters);
  if (bound !== null) {
    const sizeRole = frameSizeRole(prepared.sequenceTaskMode);
    const scale = one(
      nodes.filter(({ node }) => node.class_type === I2VA_SCALE_NODE_TYPE),
    );
    const size = one(
      nodes.filter(({ node }) => node.class_type === I2VA_SIZE_NODE_TYPE),
    );
    const scaleInputs = record(scale.node.inputs) ?? changed(),
      sizeInputs = record(size.node.inputs) ?? changed();
    const donor = endpoint(ids, frameLoaderId(ids, sizeRole));
    const scaleSeen = one(
      graphNodes(visibleGraph)
        .map(record)
        .filter((row) => row !== undefined && String(row.id) === scale.id),
    )!;
    if (
      !link(scaleInputs.image, donor) ||
      !link(sizeInputs.image, scale.id) ||
      !link(native.width, size.id, 0) ||
      !link(native.height, size.id, 1) ||
      scaleInputs.upscale_method !== bound[0] ||
      scaleInputs.megapixels !== bound[1] ||
      scaleInputs.resolution_steps !== bound[2] ||
      JSON.stringify(scaleSeen.widgets_values) !== JSON.stringify(bound)
    )
      return changed();
    // A child that does not load the chain's size image proves it from the scale node instead;
    // one that loads its other frame proves that one from the Registry, as above.
    if (!(FRAME_BINDINGS[inputs.task_mode] ?? []).includes(sizeRole)) {
      if (
        inputs.task_mode === "t2va" &&
        nodes.some(
          ({ node }) => node.class_type === H3_NODE_TYPES.referenceRegistry,
        )
      )
        return changed();
      sources = [
        ...sequenceMediaBlueprint(
          visibleGraph,
          compiled,
          scale.id,
          entries.filter((entry) => entry.role === sizeRole),
          I2VA_SCALE_NODE_TYPE,
          "image",
        ),
        ...sources,
      ];
    }
  }
  if (sources.length !== entries.length) return changed();
  // CRITICAL: node IDs are remapped by materialization. Prove the exact new owned IDs
  // and all retained source/crop semantics before observing any one-shot receipt.
  for (const expected of entries) {
    const actual =
      sources.find((row) => row.asset_id === expected.asset_id) ??
      unavailable();
    const loaderId = frameLoaderId(ids, expected.role);
    const crop =
      loaderId === undefined
        ? undefined
        : ids.retainedCrops?.[String(loaderId)];
    if (
      actual.loader_node_id !== String(loaderId) ||
      actual.registry_endpoint.source_node_id !==
        String(endpoint(ids, loaderId)) ||
      actual.locator !== expected.locator ||
      actual.role !== expected.role ||
      actual.loader_class !== expected.loader_class ||
      (expected.transform === null
        ? actual.transform !== null || crop !== undefined
        : actual.transform === null ||
          actual.transform.node_id !== String(crop?.nodeId) ||
          ["x", "y", "width", "height"].some(
            (key) =>
              actual.transform!.region[
                key as keyof typeof actual.transform.region
              ] !==
              expected.transform!.region[
                key as keyof typeof expected.transform.region
              ],
          ))
    )
      throw new SequenceMediaBindingError("sequence_media_changed", {
        origin: "retained-binding",
        boundary: "source-observe",
        managedAction: "unattributed",
        httpStatusClass: "unattributed",
      });
  }
  if (!sources.length)
    return Object.freeze({
      source_identities: [],
      media_binding_fingerprint: null,
    });
  const renewed = await observeSequenceMediaBlueprints(sources, observe);
  if (
    currentGraph !== undefined &&
    preparedSequenceGraphFingerprint(
      currentGraph.readGraph(),
      currentGraph.anchorNodeId,
      ids,
    ) !== visibleFingerprint
  )
    throw new SequenceMediaBindingError("sequence_media_changed", {
      origin: "observation-graph",
      boundary: "source-observe",
      managedAction: "unattributed",
      httpStatusClass: "unattributed",
    });
  if (
    renewed.entries.some(
      (row) =>
        row.source_identity.source_fingerprint !==
        entries.find((entry) => entry.asset_id === row.asset_id)
          ?.source_identity.source_fingerprint,
    )
  )
    throw new SequenceMediaBindingError("sequence_media_changed", {
      origin: "renewed-source",
      boundary: "source-observe",
      managedAction: "unattributed",
      httpStatusClass: "unattributed",
    });
  return Object.freeze({
    source_identities: Object.freeze(
      renewed.entries.map((row) =>
        Object.freeze({
          asset_id: row.asset_id,
          role: row.role as "first_frame" | "last_frame",
          receipt_handle: row.source_identity.receipt_handle,
          source_fingerprint: row.source_identity.source_fingerprint,
        }),
      ),
    ),
    media_binding_fingerprint: sequenceMediaBindingFingerprint(
      prepared.bindings!,
    ),
  });
}

/**
 * Fresh receipts for one owned visual Ref2VA child, with no locator-bearing observation wire.
 *
 * The retained V2 set holds the authorization, but node ids are remapped by materialization.
 * So this proves the child's own ids, locators and crops against that set first, requests the
 * one-shot receipts only afterwards, and reports the retained set's own fingerprint, because
 * the server compares it with the set it holds.
 */
export async function observePreparedVisualSequenceMedia(
  visibleGraph: unknown,
  compiled: AppModeCompiledPrompt,
  ids: SpliceMediaIds,
  inputs: AppModeInputs,
  prepared: PreparedVisualSequenceMedia,
  observe: VisualSequenceMediaObservers,
  currentGraph: Readonly<{ anchorNodeId: number; readGraph: () => unknown }>,
): Promise<VisualSequenceMediaSourceObservation> {
  resolvePreparedSequenceSpliceMedia(inputs, prepared);
  assertVisibleVisualSequence(
    visibleGraph,
    currentGraph.anchorNodeId,
    ids,
    prepared,
  );
  const visibleFingerprint = preparedSequenceGraphFingerprint(
    visibleGraph,
    currentGraph.anchorNodeId,
    ids,
    REFERENCE_ANCHOR,
  );
  const nodes = compiledOutputNodes(compiled);
  const anchor = one(
    nodes.filter(({ node }) => node.class_type === REFERENCE_ANCHOR),
  );
  const visibleAnchor = String(currentGraph.anchorNodeId);
  // A nested anchor compiles as `<instance>:<inner>`; any other id is not this child's anchor.
  if (anchor.id !== visibleAnchor && !anchor.id.startsWith(`${visibleAnchor}:`))
    return changed();
  const registry = one(
    nodes.filter(
      ({ node }) => node.class_type === H3_NODE_TYPES.referenceRegistry,
    ),
  );
  const entries = prepared.bindings.entries;
  const sources = visualSequenceMediaBlueprint(
    visibleGraph,
    compiled,
    registry.id,
    anchor.id,
    entries,
    visibleAnchor,
  );
  if (sources.length !== entries.length) return changed();
  // CRITICAL: node IDs are remapped by materialization. Prove the exact new owned IDs and all
  // retained source, components and crop semantics before observing any one-shot receipt.
  let imageIndex = 0,
    videoIndex = 0;
  for (const expected of entries) {
    const actual =
      sources.find((row) => row.asset_id === expected.asset_id) ??
      unavailable();
    const loaderId =
      expected.kind === "video"
        ? ids.referenceVideos?.[videoIndex++]
        : ids.referenceImages?.[imageIndex++];
    const crop =
      loaderId === undefined
        ? undefined
        : ids.retainedCrops?.[String(loaderId)];
    if (
      loaderId === undefined ||
      actual.kind !== expected.kind ||
      actual.loader_node_id !== String(loaderId) ||
      actual.registry_endpoint.source_node_id !==
        String(endpoint(ids, loaderId)) ||
      actual.locator !== expected.locator ||
      actual.role !== expected.role ||
      actual.loader_class !== expected.loader_class ||
      (actual.kind === "video" &&
        (expected.kind !== "video" ||
          actual.video_components.source_node_id !== String(loaderId))) ||
      (expected.transform === null
        ? actual.transform !== null || crop !== undefined
        : actual.transform === null ||
          actual.transform.node_id !== String(crop?.nodeId) ||
          (["x", "y", "width", "height"] as const).some(
            (key) =>
              actual.transform!.region[key] !== expected.transform!.region[key],
          ))
    )
      throw new SequenceMediaBindingError("sequence_media_changed", {
        origin: "retained-binding",
        boundary: "source-observe",
        managedAction: "unattributed",
        httpStatusClass: "unattributed",
      });
  }
  const renewed = await observeVisualSequenceMediaBlueprints(sources, observe);
  if (
    preparedSequenceGraphFingerprint(
      currentGraph.readGraph(),
      currentGraph.anchorNodeId,
      ids,
      REFERENCE_ANCHOR,
    ) !== visibleFingerprint
  )
    throw new SequenceMediaBindingError("sequence_media_changed", {
      origin: "observation-graph",
      boundary: "source-observe",
      managedAction: "unattributed",
      httpStatusClass: "unattributed",
    });
  if (
    renewed.some(
      (row) =>
        row.source_identity.source_fingerprint !==
        entries.find((entry) => entry.asset_id === row.asset_id)
          ?.source_identity.source_fingerprint,
    )
  )
    throw new SequenceMediaBindingError("sequence_media_changed", {
      origin: "renewed-source",
      boundary: "source-observe",
      managedAction: "unattributed",
      httpStatusClass: "unattributed",
    });
  return Object.freeze({
    source_identities: Object.freeze(
      renewed.map((row) =>
        Object.freeze({
          asset_id: row.asset_id,
          role: row.role,
          kind: row.kind,
          receipt_handle: row.source_identity.receipt_handle,
          source_fingerprint: row.source_identity.source_fingerprint,
        }),
      ),
    ),
    media_binding_fingerprint: visualSequenceMediaBindingFingerprint(
      prepared.bindings,
    ),
  });
}
