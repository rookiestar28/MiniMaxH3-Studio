/** Volatile media/guide identity; no locator or additional fingerprint enters a wire. */
import { sha256Text } from "../contracts/canonicalFingerprint";
import type { SequenceFailureAttribution } from "./managedSequenceDiagnostics";
import {
  AppModeError,
  graphNodes,
  record,
  type AppModeInputs,
} from "./appModeContract";
import {
  definitionEdges,
  tupleEdges,
  type SerializedEdge,
} from "./graphSerialization";
import { H3_NODE_TYPES } from "./graphAdapter";
import type {
  AnyPreparedSequenceMedia,
  PreparedVisualSequenceMedia,
} from "./preparedSequenceMedia";
import { SequenceMediaBindingError } from "./sequenceMediaBindings";
import {
  FRAME_BINDINGS,
  I2VA_SCALE_NODE_TYPE,
  I2VA_SIZE_NODE_TYPE,
  type SpliceMediaIds,
} from "./templateGraphTopology";
import { CONTINUATION_TAIL_NODE_TYPE } from "./sequenceContinuationMaterialization";

type Node = Record<string, unknown>;
const changed = (): never => {
  throw new SequenceMediaBindingError("sequence_media_changed", {
    origin: "visible-guide",
    boundary: "source-observe",
    managedAction: "unattributed",
    httpStatusClass: "unattributed",
  });
};
const one = <T>(rows: readonly T[]): T =>
  rows.length === 1 ? rows[0]! : changed();
const rows = (value: unknown): Node[] =>
  Array.isArray(value)
    ? value.map((value) => record(value) ?? changed())
    : changed();
const ports = (node: Node, direction: "inputs" | "outputs") =>
  node[direction] === undefined ? [] : rows(node[direction]);
const FRAME_ANCHOR = "MiniMaxH3ImageToVideo";
export const REFERENCE_ANCHOR = "MiniMaxH3ReferenceToVideo";
const mediaTypes = new Set([
  "LoadImage",
  "LoadVideo",
  "ImageCropV2",
  I2VA_SCALE_NODE_TYPE,
  I2VA_SIZE_NODE_TYPE,
  "MiniMaxH3AddGuide",
]);
const endpoint = (ids: SpliceMediaIds, loader: number | undefined) =>
  loader === undefined
    ? undefined
    : (ids.retainedCrops?.[String(loader)]?.nodeId ?? loader);

function scope(
  value: unknown,
  anchorNodeId: number,
  anchorType: string = FRAME_ANCHOR,
) {
  const roots = graphNodes(value).map((value) => record(value) ?? changed());
  const instance = one(
    roots.filter((node) => String(node.id) === String(anchorNodeId)),
  );
  const rootEdges = tupleEdges(record(value)?.links) ?? changed();
  const nested = instance.type !== anchorType;
  const definition = nested
    ? one(
        rows(record(record(value)?.definitions)?.subgraphs).filter(
          (row) => row.id === instance.type,
        ),
      )
    : undefined;
  const nodes = definition === undefined ? roots : rows(definition.nodes);
  const edges =
    definition === undefined
      ? rootEdges
      : (definitionEdges(definition.links) ?? changed());
  const anchor = one(nodes.filter((node) => node.type === anchorType));
  return {
    roots,
    instance,
    rootEdges,
    nested,
    definition,
    nodes,
    edges,
    anchor,
  };
}

function incoming(
  nodes: Node[],
  edges: SerializedEdge[],
  node: Node,
  name: string,
): SerializedEdge | undefined {
  const matching = ports(node, "inputs")
    .map((port, slot) => ({ port, slot }))
    .filter((row) => row.port.name === name);
  if (!matching.length) return undefined;
  const { port, slot } = one(matching);
  if (port.link === null || port.link === undefined) {
    if (
      edges.some(
        (edge) => edge.targetId === String(node.id) && edge.targetSlot === slot,
      )
    )
      return changed();
    return undefined;
  }
  const edge = one(
    edges.filter(
      (edge) =>
        edge.id === port.link &&
        edge.targetId === String(node.id) &&
        edge.targetSlot === slot,
    ),
  );
  if (
    edge.originId !== "-10" &&
    !nodes.some((node) => String(node.id) === edge.originId)
  )
    return changed();
  return edge;
}

/** Prove the visible native/guide branch independently from an older compile result. */
export function assertVisibleSequenceFrames(
  value: unknown,
  anchorNodeId: number,
  ids: SpliceMediaIds,
  inputs: AppModeInputs,
  pinned = false,
): void {
  const {
    roots,
    instance,
    rootEdges,
    nested,
    definition,
    nodes,
    edges,
    anchor,
  } = scope(value, anchorNodeId);
  const roles = FRAME_BINDINGS[inputs.task_mode] ?? changed();
  const matches = (
    edge: SerializedEdge | undefined,
    id: string | number | undefined,
    slot: number,
  ) =>
    edge !== undefined &&
    id !== undefined &&
    edge.originId === String(id) &&
    edge.originSlot === slot;
  const frame = (
    role: "first_frame" | "last_frame",
    target: Node,
    input: string,
  ) => {
    const expected = endpoint(
      ids,
      role === "first_frame" ? ids.firstFrame : ids.lastFrame,
    );
    const source = incoming(nodes, edges, target, input);
    if (!nested) return matches(source, expected, 0);
    const promoted = rows(definition!.inputs)
      .map((port, slot) => ({ port, slot }))
      .filter((row) => row.port.name === role);
    return (
      matches(incoming(roots, rootEdges, instance, role), expected, 0) &&
      matches(source, "-10", one(promoted).slot)
    );
  };
  // IMPORTANT: a dormant promoted edge supplies no image when its outer IMAGE
  // input is unbound. Only a consistent same-role boundary is absent; connected,
  // internal, malformed or wrong-slot edges must still refuse.
  const optionalFrameAbsent = (
    source: SerializedEdge | undefined,
    role: "first_frame" | "last_frame",
  ) => {
    if (source === undefined) return true;
    if (!nested || source.originId !== "-10") return false;
    const promoted = one(
      rows(definition!.inputs)
        .map((port, slot) => ({ port, slot }))
        .filter((row) => row.port.name === role),
    );
    const outer = one(
      ports(instance, "inputs")
        .map((port, slot) => ({ port, slot }))
        .filter((row) => row.port.name === role),
    );
    if (
      source.type !== "IMAGE" ||
      promoted.port.type !== "IMAGE" ||
      outer.port.type !== "IMAGE" ||
      source.originSlot !== promoted.slot ||
      outer.slot !== promoted.slot ||
      !Array.isArray(promoted.port.linkIds) ||
      promoted.port.linkIds.filter((id) => id === source.id).length !== 1 ||
      edges.filter((edge) => edge.id === source.id).length !== 1 ||
      outer.port.widgetId != null ||
      outer.port.widget != null
    )
      return false;
    return incoming(roots, rootEdges, instance, role) === undefined;
  };
  const first = incoming(nodes, edges, anchor, "first_frame");
  if (
    roles.includes("first_frame")
      ? !frame("first_frame", anchor, "first_frame")
      : !optionalFrameAbsent(first, "first_frame")
  )
    return changed();
  if (
    !optionalFrameAbsent(
      incoming(nodes, edges, anchor, "last_frame"),
      "last_frame",
    )
  )
    return changed();
  const guides = nodes.filter((node) => node.type === "MiniMaxH3AddGuide");
  // CRITICAL: a pinned slot's pin is known by what it is, the guide at frame 0 whose image is the
  // Tail's, never by count or order. Any other guide counts as a closing guide, so a pin fed from
  // somewhere else is refused instead of being taken for the join.
  const pins = pinned
    ? guides.filter((node) => {
        const image = incoming(nodes, edges, node, "image");
        const source =
          image === undefined
            ? undefined
            : nodes.find((row) => String(row.id) === image.originId);
        return (
          Array.isArray(node.widgets_values) &&
          node.widgets_values[0] === 0 &&
          source?.type === CONTINUATION_TAIL_NODE_TYPE &&
          image?.originSlot === 0
        );
      })
    : [];
  if (pins.length !== (pinned ? 1 : 0)) return changed();
  const pin = pins[0];
  const closers = guides.filter((node) => node !== pin);
  if (!roles.includes("last_frame")) {
    if (closers.length) return changed();
    return;
  }
  // No plan mode with a closing frame joins continuously, so a pin beside one is not a known graph.
  if (pin !== undefined) return changed();
  const guide = one(closers);
  const output = (name: string) =>
    one(
      ports(anchor, "outputs")
        .map((port, slot) => ({ port, slot }))
        .filter((row) => row.port.name === name),
    ).slot;
  const positiveSlot = output("positive"),
    latentSlot = output("LATENT");
  const nativeVae = incoming(nodes, edges, anchor, "vae"),
    guideVae = incoming(nodes, edges, guide, "vae");
  const positive = incoming(nodes, edges, guide, "positive");
  if (
    !frame("last_frame", guide, "image") ||
    !matches(positive, String(anchor.id), positiveSlot) ||
    !matches(
      incoming(nodes, edges, guide, "latent"),
      String(anchor.id),
      latentSlot,
    ) ||
    nativeVae === undefined ||
    guideVae === undefined ||
    !matches(guideVae, nativeVae.originId, nativeVae.originSlot) ||
    !Array.isArray(guide.widgets_values) ||
    guide.widgets_values[0] !==
      (24 * inputs.duration_milliseconds) / 1000 - 1 ||
    !edges.some(
      (edge) => edge.originId === String(guide.id) && edge.originSlot === 0,
    ) ||
    edges.some(
      (edge) =>
        edge.originId === String(anchor.id) &&
        edge.originSlot === positiveSlot &&
        edge.id !== positive?.id,
    )
  )
    return changed();
}

/**
 * Prove the visible Registry and native branches of one visual Ref2VA child: the ordered image
 * and video endpoints, the components that carry each video, and no soundtrack or audio socket.
 */
export function assertVisibleVisualSequence(
  value: unknown,
  anchorNodeId: number,
  ids: SpliceMediaIds,
  prepared: PreparedVisualSequenceMedia,
): void {
  const {
    roots,
    instance,
    rootEdges,
    nested,
    definition,
    nodes,
    edges,
    anchor,
  } = scope(value, anchorNodeId, REFERENCE_ANCHOR);
  const entries = prepared.bindings.entries;
  const images = entries.filter((row) => row.kind === "image");
  const videos = entries.filter((row) => row.kind === "video");
  if (
    ids.referenceImages.length !== images.length ||
    ids.referenceVideos.length !== videos.length ||
    ids.referenceAudios.length !== 0
  )
    return changed();
  const matches = (
    edge: SerializedEdge | undefined,
    id: string | number | undefined,
    slot: number,
  ): edge is SerializedEdge =>
    edge !== undefined &&
    id !== undefined &&
    edge.originId === String(id) &&
    edge.originSlot === slot;
  // A nested anchor receives each reference through a promoted boundary input of the same name.
  const fed = (name: string): SerializedEdge | undefined => {
    if (!nested) return incoming(nodes, edges, anchor, name);
    const promoted = one(
      rows(definition!.inputs)
        .map((port, slot) => ({ port, slot }))
        .filter((row) => row.port.name === name),
    );
    if (!matches(incoming(nodes, edges, anchor, name), "-10", promoted.slot))
      return changed();
    return incoming(roots, rootEdges, instance, name);
  };
  const registry = one(
    roots.filter((node) => node.type === H3_NODE_TYPES.referenceRegistry),
  );
  const anchorNames: string[] = [],
    registryNames: string[] = [];
  images.forEach((_row, index) => {
    const origin = endpoint(ids, ids.referenceImages[index]);
    const name = `ref_images.ref_image_${index}`,
      registryName = `images.image${index}`;
    anchorNames.push(name);
    registryNames.push(registryName);
    if (
      !matches(fed(name), origin, 0) ||
      !matches(incoming(roots, rootEdges, registry, registryName), origin, 0)
    )
      changed();
  });
  videos.forEach((_row, index) => {
    const loader = ids.referenceVideos[index];
    const name = `ref_videos.ref_video_${index}`,
      registryName = `videos.video${index}`;
    anchorNames.push(name);
    registryNames.push(registryName);
    const carried = fed(name);
    if (carried === undefined || carried.originSlot !== 0) return changed();
    const components = one(
      roots.filter(
        (node) =>
          String(node.id) === carried.originId &&
          node.type === "GetVideoComponents",
      ),
    );
    // CRITICAL: the reference soundtrack is the components audio output. No edge may leave it,
    // or the request would carry audio that the sequence capacity and the audio hold exclude.
    if (
      !matches(incoming(roots, rootEdges, components, "video"), loader, 0) ||
      !matches(incoming(roots, rootEdges, registry, registryName), loader, 0) ||
      rootEdges.some(
        (edge) =>
          edge.originId === String(components.id) && edge.originSlot === 1,
      )
    )
      changed();
  });
  const linkedNames = (node: Node, pattern: RegExp) =>
    ports(node, "inputs")
      .filter(
        (port) =>
          port.link !== null &&
          port.link !== undefined &&
          pattern.test(String(port.name)),
      )
      .map((port) => String(port.name))
      .sort();
  const same = (actual: string[], expected: string[]) =>
    JSON.stringify(actual) === JSON.stringify([...expected].sort());
  if (
    !same(
      linkedNames(
        nested ? instance : anchor,
        /^ref_(?:images|videos|audios|video_audios)(?:\.|$)/,
      ),
      anchorNames,
    ) ||
    !same(
      linkedNames(
        registry,
        /^(?:first_frame|last_frame|images|videos|audios|paired_audios)(?:\.|$)/,
      ),
      registryNames,
    )
  )
    changed();
}

/** Ignore layout and host slot ordering, but include added/removed media edges and private definition wiring. */
export function preparedSequenceGraphFingerprint(
  value: unknown,
  anchorNodeId: number,
  ids: SpliceMediaIds,
  anchorType: string = FRAME_ANCHOR,
): string {
  const { roots, instance, rootEdges, definition, nodes, edges } = scope(
    value,
    anchorNodeId,
    anchorType,
  );
  const selected = new Set(
    [
      anchorNodeId,
      ids.firstFrame,
      ids.lastFrame,
      ids.geometryDonor,
      ...(ids.referenceImages ?? []),
      ...(ids.referenceVideos ?? []),
      ...Object.values(ids.retainedCrops ?? {}).map((row) => row.nodeId),
    ]
      .filter((id) => id !== undefined)
      .map(String),
  );
  for (const node of roots)
    if (
      node.type === I2VA_SCALE_NODE_TYPE ||
      node.type === I2VA_SIZE_NODE_TYPE ||
      node.type === "MiniMaxH3AddGuide" ||
      // A visual child also pins its Registry and the components that carry each video.
      (anchorType === REFERENCE_ANCHOR &&
        (node.type === H3_NODE_TYPES.referenceRegistry ||
          node.type === "GetVideoComponents"))
    )
      selected.add(String(node.id));
  const widgets = (node: Node): unknown => {
    if (!mediaTypes.has(String(node.type))) return null;
    const values = Array.isArray(node.widgets_values)
      ? node.widgets_values
      : [];
    if (node.type === "ImageCropV2") {
      const region = record(values[0]);
      return ["x", "y", "width", "height"].map((key) => region?.[key] ?? null);
    }
    return node.type === I2VA_SCALE_NODE_TYPE
      ? values.slice(0, 3)
      : values.slice(0, 1);
  };
  const projection = (
    nodes: Node[],
    edges: SerializedEdge[],
    selected?: ReadonlySet<string>,
    boundary?: Node,
  ) => {
    const byId = new Map(nodes.map((node) => [String(node.id), node]));
    const name = (
      id: string,
      direction: "inputs" | "outputs",
      slot: number,
    ) => {
      if (id === "-10") return rows(boundary?.inputs)[slot]?.name ?? null;
      if (id === "-20") return rows(boundary?.outputs)[slot]?.name ?? null;
      const node = byId.get(id);
      return node === undefined
        ? null
        : (ports(node, direction)[slot]?.name ?? null);
    };
    return {
      nodes: nodes
        .filter(
          (node) => selected === undefined || selected.has(String(node.id)),
        )
        .map((node) => ({
          id: String(node.id),
          type: node.type,
          mode: node.mode ?? 0,
          widgets: widgets(node),
          inputs: ports(node, "inputs")
            .filter((port) => port.link !== null && port.link !== undefined)
            .map((port) => [port.name, port.link])
            .sort((left, right) =>
              String(left[0]).localeCompare(String(right[0])),
            ),
          outputs: ports(node, "outputs")
            .filter((port) => Array.isArray(port.links) && port.links.length)
            .map((port) => [port.name, [...(port.links as unknown[])].sort()])
            .sort((left, right) =>
              String(left[0]).localeCompare(String(right[0])),
            ),
        }))
        .sort((left, right) => left.id.localeCompare(right.id)),
      edges: edges
        .filter(
          (edge) =>
            selected === undefined ||
            selected.has(edge.originId) ||
            selected.has(edge.targetId),
        )
        .map((edge) => [
          edge.id,
          edge.originId,
          name(edge.originId, "outputs", edge.originSlot),
          edge.targetId,
          name(edge.targetId, "inputs", edge.targetSlot),
          edge.type,
        ])
        .sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
    };
  };
  // CRITICAL: owned graph identity omits media widgets and nested guide definitions.
  // Keep this extra identity volatile and recheck after every source await and before queue.
  return sha256Text(
    JSON.stringify({
      instance: instance.type,
      root: projection(roots, rootEdges, selected),
      privateDefinition:
        definition === undefined
          ? null
          : projection(nodes, edges, undefined, definition),
    }),
  );
}

/** Preserve a typed local refusal across the controller's rollback classifiers. */
export function createPreparedSequenceGraphGuard(
  value: unknown,
  anchorNodeId: number,
  ids: SpliceMediaIds,
  inputs: AppModeInputs,
  prepared?: AnyPreparedSequenceMedia,
  pinned = false,
): (
  current: unknown,
  boundary?: SequenceFailureAttribution["boundary"],
) => void {
  const visual = inputs.task_mode === "ref2va";
  const visualPrepared =
    prepared?.sequenceTaskMode === "ref2va" ? prepared : undefined;
  const message = visual
    ? "reselect the declared reference media and retry the sequence"
    : "reselect the declared source and retry the sequence";
  const observe = (
    current: unknown,
    boundary: SequenceFailureAttribution["boundary"],
  ) => {
    try {
      if (visual) {
        // IMPORTANT: a visual guard without its retained set could only compare the graph with
        // itself. Refuse instead of accepting whatever reference wiring the candidate carries.
        if (visualPrepared === undefined) return changed();
        assertVisibleVisualSequence(current, anchorNodeId, ids, visualPrepared);
        return preparedSequenceGraphFingerprint(
          current,
          anchorNodeId,
          ids,
          REFERENCE_ANCHOR,
        );
      }
      assertVisibleSequenceFrames(current, anchorNodeId, ids, inputs, pinned);
      return preparedSequenceGraphFingerprint(current, anchorNodeId, ids);
    } catch {
      throw new AppModeError(
        "sequence_media_changed",
        message,
        undefined,
        undefined,
        undefined,
        {
          origin: "visible-guide",
          boundary,
          managedAction: "unattributed",
          httpStatusClass: "unattributed",
        },
      );
    }
  };
  const fingerprint = observe(value, "materialize");
  return (current, boundary = "materialize") => {
    if (observe(current, boundary) !== fingerprint)
      throw new AppModeError(
        "sequence_media_changed",
        message,
        undefined,
        undefined,
        undefined,
        {
          origin: "candidate-graph",
          boundary,
          managedAction: "unattributed",
          httpStatusClass: "unattributed",
        },
      );
  };
}
