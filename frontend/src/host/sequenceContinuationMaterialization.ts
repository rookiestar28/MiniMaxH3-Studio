// The continuous-join splice of one sequence child (route R-G/L): a pure step after the template
// splice, in the pattern of the closing-guide splice. It never reads or writes a host.

import {
  definitionEdges,
  tupleEdges,
  type SerializedEdge,
} from "./graphSerialization";
import {
  isRecord,
  TemplateSpliceError,
  type Json,
  type SpliceResult,
} from "./templateGraphTopology";
import { closingGuideNamespace } from "./closingGuideNamespace";
import { secureRandomUuid } from "./secureRandomId";
import type { PreparedContinuationFields } from "./managedPreparedContextContract";
import type { OwnedGraphScope } from "./ownedGraphIdentity";
import { writeWidgetValue } from "./widgetValueWrite";
import {
  CONTINUOUS_JOIN_SHAPES,
  CONTINUOUS_TASK_MODES,
} from "../contracts/productionPlanningCodec";

/** The two product node classes, by the ids the package registers them under. */
export const CONTINUATION_TAIL_NODE_TYPE =
  "comfyui_h3_context.H3Context.SequenceContinuationTail";
export const CONTINUATION_FINISH_NODE_TYPE =
  "comfyui_h3_context.H3Context.SequenceContinuationFinish";
/** The official guide node that carries the pin into the anchor's conditioning. */
export const CONTINUATION_PIN_GUIDE_NODE_TYPE = "MiniMaxH3AddGuide";

/** The local shape of a plan's first segment, per global mode (a capture-only slot). */
const FIRST_SHAPES: Readonly<Record<string, string>> = {
  t2va: "t2va",
  ref2va: "ref2va",
};

/**
 * Whether a child of local mode `localMode` in a plan of `globalMode` may carry a join: the mode
 * is in the table, and a pinned slot is a middle or last shape of that mode. An unpinned slot
 * (the capture-only first slot, or a slot degraded to a cut) may be any of the mode's shapes.
 */
export function continuationShapeAdmitted(
  globalMode: string,
  localMode: string,
  pinned: boolean,
): boolean {
  const shapes = CONTINUOUS_JOIN_SHAPES[globalMode];
  if (!CONTINUOUS_TASK_MODES.includes(globalMode) || shapes === undefined)
    return false;
  return (
    shapes.middle === localMode ||
    shapes.last === localMode ||
    (!pinned && FIRST_SHAPES[globalMode] === localMode)
  );
}

/** The two anchor classes a join attaches to: the i2v anchor and the Ref2VA anchor. */
export const CONTINUATION_ANCHOR_NODE_TYPES: readonly string[] = [
  "MiniMaxH3ImageToVideo",
  "MiniMaxH3ReferenceToVideo",
];

/**
 * A nested anchor's join lives in one private definition (`scope`); a root anchor's join (the
 * Ref2VA template has no subgraph) lives in the root rows (`root`), which the owned projection
 * fences by identity like every other root row.
 */
export type ContinuationSplice = Readonly<{
  result: SpliceResult;
  scope?: OwnedGraphScope;
  root?: Readonly<{ nodeIds: readonly string[]; linkIds: readonly string[] }>;
}>;

const refuse = (): never => {
  throw new TemplateSpliceError("continuation_seam", "continuation_seam");
};
const rows = (value: unknown): Json[] =>
  Array.isArray(value) && value.every(isRecord) ? value : refuse();
const one = <T>(values: T[]): T =>
  values.length === 1 ? values[0]! : refuse();

function port(node: Json, direction: "inputs" | "outputs", name: string) {
  return one(
    rows(node[direction])
      .map((row, slot) => ({ row, slot }))
      .filter((entry) => entry.row.name === name),
  );
}

function position(node: Json, dx: number, dy: number): [number, number] {
  const pos = node.pos;
  return Array.isArray(pos) &&
    typeof pos[0] === "number" &&
    typeof pos[1] === "number"
    ? [pos[0] + dx, pos[1] + dy]
    : [dx, dy];
}

/**
 * Splice a continuous join into the instance's own copy of the template subgraph, or into the
 * root graph when the anchor is a root node.
 *
 * Every slot that touches a join gets the Finish node between the decoders and `CreateVideo`: it
 * trims the pin (when this slot is pinned) and keeps the shown end for a pinned successor. A pinned
 * slot also gets the Tail node and the official guide at frame 0 on the anchor's `positive` edge,
 * and its native `length` becomes the prepared `generated_frames`. A cut slot with a cut successor
 * never reaches this function: it receives no continuation and keeps its graph byte for byte.
 *
 * CRITICAL: the handles never enter this graph. Both handle widgets stay empty here and in every
 * saved or loaded form of the canvas; the queue envelope alone receives them
 * (`sequenceContinuationPrompt.ts`). A graph that carried them could be saved, copied or logged.
 */
export function applySequenceContinuation(
  result: SpliceResult,
  continuation: PreparedContinuationFields,
): ContinuationSplice {
  const pinned = continuation.join_policy === "continuation_v1";
  const nested = result.nestedAnchor;
  if (
    pinned !== (continuation.consume_handle !== null) ||
    pinned !== (continuation.pin_guide !== null) ||
    !Number.isSafeInteger(continuation.generated_frames)
  )
    return refuse();
  const cloned = structuredClone(result);
  const workflow = cloned.workflow;
  const subgraphs = isRecord(workflow.definitions)
    ? workflow.definitions.subgraphs
    : undefined;
  // A root anchor's template may carry no definitions at all; a nested one always does.
  const definitions = nested || subgraphs !== undefined ? rows(subgraphs) : [];
  // A second splice, or a template that already carries a product node, is not a known seam.
  for (const graph of [workflow, ...definitions])
    if (
      rows(graph.nodes).some(
        (node) =>
          node.type === CONTINUATION_TAIL_NODE_TYPE ||
          node.type === CONTINUATION_FINISH_NODE_TYPE,
      )
    )
      return refuse();
  let graph: Json = workflow;
  let definitionId: string | undefined;
  let namespace: ReturnType<typeof closingGuideNamespace>;
  if (!nested) namespace = closingGuideNamespace(workflow, refuse);
  else {
    const instance = one(
      rows(workflow.nodes).filter((node) => node.id === result.anchorNodeId),
    );
    const shared = one(
      definitions.filter((definition) => definition.id === instance.type),
    );
    const privateId = secureRandomUuid();
    if (
      definitions.some((definition) => definition.id === privateId) ||
      (instance.subgraph_id !== undefined && instance.subgraph_id !== shared.id)
    )
      return refuse();
    // CRITICAL: another instance may share this definition. The join is this child's alone, so it
    // is spliced into a private copy with fresh ids: frontends 1.57.1 through 1.61.7 renumber
    // node and link ids across definitions, and reused ids would change the graph's fingerprint
    // on load.
    namespace = closingGuideNamespace(workflow, refuse);
    graph = structuredClone(shared);
    graph.id = privateId;
    namespace.remapDefinition(graph, instance);
    definitions.push(graph);
    instance.type = privateId;
    if (instance.subgraph_id !== undefined) instance.subgraph_id = privateId;
    definitionId = privateId;
  }

  const nodes = rows(graph.nodes);
  // A definition keeps object links and the root keeps tuple links; both are written in kind.
  const raw: unknown[] = Array.isArray(graph.links) ? graph.links : refuse();
  const edges =
    (nested ? definitionEdges(graph.links) : tupleEdges(graph.links)) ??
    refuse();
  if (new Set(edges.map((edge) => edge.id)).size !== edges.length)
    return refuse();
  const nodeById = (id: string): Json =>
    one(nodes.filter((node) => String(node.id) === id));
  const incoming = (target: Json, name: string, type: string) => {
    const input = port(target, "inputs", name);
    const edge = one(
      edges.filter(
        (row) =>
          row.id === input.row.link &&
          row.targetId === String(target.id) &&
          row.targetSlot === input.slot &&
          row.type === type,
      ),
    );
    return { input, edge };
  };
  const fromOutput = (edge: SerializedEdge, type: string, name: string) => {
    const origin = nodeById(edge.originId);
    const output = port(origin, "outputs", name);
    if (
      origin.type !== type ||
      output.slot !== edge.originSlot ||
      !Array.isArray(output.row.links) ||
      !output.row.links.includes(edge.id)
    )
      return refuse();
    return { origin, output };
  };
  const linkId = (row: unknown): unknown =>
    Array.isArray(row) ? row[0] : isRecord(row) ? row.id : undefined;
  const rawEdge = (id: number | undefined): unknown =>
    one(raw.filter((row) => linkId(row) === id));
  const rewire = (
    id: number | undefined,
    end: "origin" | "target",
    nodeId: unknown,
    slot: number,
  ): void => {
    const row = rawEdge(id);
    if (Array.isArray(row)) {
      row[end === "origin" ? 1 : 3] = nodeId;
      row[end === "origin" ? 2 : 4] = slot;
    } else if (isRecord(row))
      Object.assign(
        row,
        end === "origin"
          ? { origin_id: nodeId, origin_slot: slot }
          : { target_id: nodeId, target_slot: slot },
      );
    else refuse();
  };
  let lastNode = 0;
  let lastLink = 0;
  const nextNode = () => (lastNode = namespace.next("node"));
  const nextLink = () => (lastLink = namespace.next("link"));
  const ownedNodes: number[] = [];
  const ownedLinks: number[] = [];
  const append = (
    origin: Json,
    originSlot: number,
    target: Json,
    targetSlot: number,
    type: string,
  ): number => {
    const id = nextLink();
    const output = rows(origin.outputs)[originSlot] ?? refuse();
    const input = rows(target.inputs)[targetSlot] ?? refuse();
    output.links = [...(Array.isArray(output.links) ? output.links : []), id];
    input.link = id;
    raw.push(
      nested
        ? {
            id,
            origin_id: origin.id,
            origin_slot: originSlot,
            target_id: target.id,
            target_slot: targetSlot,
            type,
          }
        : [id, origin.id, originSlot, target.id, targetSlot, type],
    );
    ownedLinks.push(id);
    return id;
  };

  const anchor = one(
    nodes.filter((node) =>
      CONTINUATION_ANCHOR_NODE_TYPES.includes(String(node.type)),
    ),
  );
  const createVideo = one(nodes.filter((node) => node.type === "CreateVideo"));
  const images = incoming(createVideo, "images", "IMAGE");
  const audio = incoming(createVideo, "audio", "AUDIO");
  fromOutput(images.edge, "VAEDecode", "IMAGE");
  const decodeAudio = fromOutput(audio.edge, "VAEDecodeAudio", "AUDIO").origin;

  // Finish: the decoders now feed it, and it feeds CreateVideo in their place.
  const finish: Json = {
    id: nextNode(),
    type: CONTINUATION_FINISH_NODE_TYPE,
    pos: position(createVideo, 0, 220),
    size: [340, 110],
    flags: {},
    order: nodes.length,
    mode: 0,
    inputs: [
      { name: "images", type: "IMAGE", link: null },
      { name: "audio", type: "AUDIO", link: null },
      {
        name: "handle",
        type: "STRING",
        widget: { name: "handle" },
        link: null,
      },
    ],
    outputs: [
      { name: "trimmed_images", type: "IMAGE", links: [] },
      { name: "trimmed_audio", type: "AUDIO", links: [] },
    ],
    properties: {},
    widgets_values: [""],
  };
  nodes.push(finish);
  ownedNodes.push(finish.id as number);
  for (const [edge, slot] of [
    [images.edge, 0],
    [audio.edge, 1],
  ] as const) {
    rewire(edge.id, "target", finish.id, slot);
    rows(finish.inputs)[slot]!.link = edge.id;
    ownedLinks.push(edge.id!);
  }
  append(finish, 0, createVideo, images.input.slot, "IMAGE");
  append(finish, 1, createVideo, audio.input.slot, "AUDIO");

  if (pinned) {
    const positive = port(anchor, "outputs", "positive");
    const latent = port(anchor, "outputs", "LATENT");
    if (
      positive.row.type !== "CONDITIONING" ||
      latent.row.type !== "LATENT" ||
      !Array.isArray(positive.row.links) ||
      positive.row.links.length === 0 ||
      !Array.isArray(latent.row.links)
    )
      return refuse();
    // Requirement F4 of the frame-mode item that follows: the consumers of `positive` are read from
    // the graph, whatever they are (one guider here, a closing guide there), and all move behind
    // the pin guide. Assuming a guider would drop the pin from a graph that holds another guide.
    const consumers = positive.row.links.map((id) =>
      one(
        edges.filter(
          (edge) =>
            edge.id === id &&
            edge.originId === String(anchor.id) &&
            edge.originSlot === positive.slot &&
            edge.type === "CONDITIONING",
        ),
      ),
    );
    for (const edge of consumers)
      if (
        rows(nodeById(edge.targetId).inputs)[edge.targetSlot]?.link !== edge.id
      )
        return refuse();
    const videoVae = incoming(anchor, "vae", "VAE").edge;
    const audioVae = incoming(decodeAudio, "vae", "VAE").edge;
    const length = incoming(anchor, "length", "INT");
    const lengthSource = nodeById(length.edge.originId);
    if (lengthSource.type !== "ComfyMathExpression") return refuse();

    const tail: Json = {
      id: nextNode(),
      type: CONTINUATION_TAIL_NODE_TYPE,
      pos: position(anchor, 0, -260),
      size: [340, 90],
      flags: {},
      order: nodes.length + 1,
      mode: 0,
      inputs: [
        {
          name: "handle",
          type: "STRING",
          widget: { name: "handle" },
          link: null,
        },
      ],
      outputs: [
        { name: "images", type: "IMAGE", links: [] },
        { name: "audio", type: "AUDIO", links: [] },
      ],
      properties: {},
      widgets_values: [""],
    };
    // The host's own socket order of the guide (0.47): every optional input is present, so each
    // link below lands on the slot the host keeps after it re-serializes the node.
    const guide: Json = {
      id: nextNode(),
      type: CONTINUATION_PIN_GUIDE_NODE_TYPE,
      pos: position(anchor, 480, -260),
      size: [320, 210],
      flags: {},
      order: nodes.length + 2,
      mode: 0,
      inputs: [
        { name: "positive", type: "CONDITIONING", link: null },
        { name: "vae", type: "VAE", link: null },
        { name: "audio_vae", type: "VAE", link: null },
        { name: "latent", type: "LATENT", link: null },
        { name: "image", type: "IMAGE", link: null },
        { name: "audio", type: "AUDIO", link: null },
        {
          name: "frame_idx",
          type: "INT",
          widget: { name: "frame_idx" },
          link: null,
        },
      ],
      outputs: [
        {
          name: "positive",
          type: "CONDITIONING",
          links: consumers.map((edge) => edge.id),
        },
      ],
      properties: {},
      widgets_values: [0],
    };
    nodes.push(tail, guide);
    ownedNodes.push(tail.id as number, guide.id as number);
    for (const edge of consumers) {
      rewire(edge.id, "origin", guide.id, 0);
      ownedLinks.push(edge.id!);
    }
    positive.row.links = [];
    append(anchor, positive.slot, guide, 0, "CONDITIONING");
    append(nodeById(videoVae.originId), videoVae.originSlot, guide, 1, "VAE");
    append(nodeById(audioVae.originId), audioVae.originSlot, guide, 2, "VAE");
    append(anchor, latent.slot, guide, 3, "LATENT");
    append(tail, 0, guide, 4, "IMAGE");
    append(tail, 1, guide, 5, "AUDIO");

    // Queue item 1 of the plan: a pinned slot generates G frames, never its shown count. The
    // template drives `length` from the shared duration through its math node, which would give
    // the shown count; G is the backend's value, so the lattice rule is not repeated here.
    const sourceOutput = rows(lengthSource.outputs)[length.edge.originSlot];
    if (sourceOutput === undefined || !Array.isArray(sourceOutput.links))
      return refuse();
    sourceOutput.links = sourceOutput.links.filter(
      (id: unknown) => id !== length.edge.id,
    );
    raw.splice(raw.indexOf(rawEdge(length.edge.id)), 1);
    length.input.row.link = null;
    const widgetInputs = rows(anchor.inputs).filter((row) =>
      isRecord(row.widget),
    );
    const index = widgetInputs.findIndex(
      (row) =>
        row.name === "length" &&
        isRecord(row.widget) &&
        row.widget.name === "length",
    );
    // IMPORTANT: `length` is written by its place among the socket widgets, so the values must
    // line up with them. The reference anchor alone adds one widget without a socket after
    // them, `ref_image_size` (`match` or `max`). Allow exactly that value on that anchor; any
    // other surplus or shortfall could shift `length` onto another widget, so it still refuses.
    const trailing = anchor.type === "MiniMaxH3ReferenceToVideo" ? 1 : 0;
    if (
      index < 0 ||
      !Array.isArray(anchor.widgets_values) ||
      anchor.widgets_values.length !== widgetInputs.length + trailing ||
      (trailing === 1 &&
        !["match", "max"].includes(String(anchor.widgets_values.at(-1))))
    )
      return refuse();
    const written = writeWidgetValue(
      anchor,
      index,
      "length",
      continuation.generated_frames,
    );
    if (written === undefined || written.state === "partial") return refuse();
  }
  const nodeIds = Object.freeze(ownedNodes.map(String));
  const linkIds = Object.freeze(ownedLinks.map(String));
  if (definitionId === undefined) {
    workflow.last_node_id = Math.max(
      Number(workflow.last_node_id ?? 0),
      lastNode,
    );
    workflow.last_link_id = Math.max(
      Number(workflow.last_link_id ?? 0),
      lastLink,
    );
    return Object.freeze({
      result: cloned,
      root: Object.freeze({ nodeIds, linkIds }),
    });
  }
  const state = isRecord(graph.state) ? graph.state : {};
  graph.state = {
    ...state,
    lastNodeId: Math.max(Number(state.lastNodeId ?? 0), lastNode),
    lastLinkId: Math.max(Number(state.lastLinkId ?? 0), lastLink),
  };
  return Object.freeze({
    result: cloned,
    scope: Object.freeze({ definitionId, nodeIds, linkIds }),
  });
}
