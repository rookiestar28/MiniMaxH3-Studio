import { sha256Text } from "../contracts/canonicalFingerprint";

type JsonRecord = Record<string, unknown>;

/**
 * The repository's nodes and links inside one private subgraph definition: the two nodes and the
 * pin guide of a continuous join live inside the instance's own definition, which the root rows
 * never show.
 */
export type OwnedGraphScope = Readonly<{
  definitionId: string;
  nodeIds: readonly string[];
  linkIds: readonly string[];
}>;

export type OwnedGraphReference = Readonly<{
  nodeIds: readonly string[];
  linkIds: readonly string[];
  anchorNodeId: string;
  authoredWidgetNodeIds: readonly string[];
  scope?: OwnedGraphScope;
}>;

export type OwnedGraphObservation = Readonly<{
  nodeIds: readonly string[];
  linkIds: readonly string[];
  anchorNodeId: string;
  fingerprint: string;
}>;

function record(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function identifier(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isSafeInteger(value))
    return String(value);
  return undefined;
}

function untypedSlots(slots: unknown): unknown {
  if (!Array.isArray(slots)) return slots;
  return slots.map((slot: unknown) => {
    const row = record(slot);
    if (row === undefined) return slot;
    const untyped: JsonRecord = { ...row };
    delete untyped.type;
    return untyped;
  });
}

function untypedNodes(owner: JsonRecord): JsonRecord {
  if (!Array.isArray(owner.nodes)) return owner;
  const nodes = owner.nodes.map((node: unknown) => {
    const row = record(node);
    if (row === undefined) return node;
    const untyped: JsonRecord = { ...row };
    for (const side of ["inputs", "outputs"])
      if (side in row) untyped[side] = untypedSlots(row[side]);
    return untyped;
  });
  return { ...owner, nodes };
}

/**
 * The serialized graph without the slot types of its nodes, at the top level and inside subgraph
 * definitions. CRITICAL: a slot type is derived by the browser, not authored. Frontend 1.61.13
 * resolves the `*` slots of the template's `ComfySwitchNode`s to `MODEL` / `INT` after the product
 * has sampled the canvas identity; keeping them read that as a user edit, turned `canvas_ready`
 * into `native_preference`, and the first App Mode press queued nothing. Node types, links and
 * widget values stay. Builds a copy; never writes into the serialized value, whose nodes may be
 * the host's live objects.
 */
export function withoutDerivedSlotTypes(serialized: unknown): unknown {
  const graph = record(serialized);
  if (graph === undefined) return serialized;
  const untyped = untypedNodes(graph);
  const definitions = record(graph.definitions);
  if (definitions === undefined || !Array.isArray(definitions.subgraphs))
    return untyped;
  const subgraphs = definitions.subgraphs.map((definition: unknown) => {
    const row = record(definition);
    return row === undefined ? definition : untypedNodes(row);
  });
  return { ...untyped, definitions: { ...definitions, subgraphs } };
}

function normalizedIds(values: readonly string[]): readonly string[] {
  return Object.freeze(
    [...new Set(values)].sort((left, right) => left.localeCompare(right)),
  );
}

function nodeRows(value: unknown): JsonRecord[] {
  const nodes = record(value)?.nodes;
  return Array.isArray(nodes)
    ? nodes.map(record).filter((node): node is JsonRecord => node !== undefined)
    : [];
}

function linkRows(value: unknown): unknown[][] {
  const links = record(value)?.links;
  return Array.isArray(links)
    ? links.filter((link): link is unknown[] => Array.isArray(link))
    : [];
}

function slotName(
  node: JsonRecord | undefined,
  direction: "inputs" | "outputs",
  index: unknown,
): string | null {
  const slots = Array.isArray(node?.[direction]) ? node[direction] : [];
  if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0)
    return null;
  const name = record(slots[index])?.name;
  return typeof name === "string" && name.length > 0 ? name : null;
}

/**
 * Project one repository-owned node.
 *
 *  (D13, observed on ComfyUI frontend 1.51.9): after the one candidate
 * write the host re-serializes owned nodes from their node definitions --
 * optional inputs the splice never carried are appended unlinked, link inputs
 * are ordered before widget inputs, empty `widgets_values` arrays disappear and
 * `widgets_values_named` appears. Slot arrays are therefore host presentation.
 * The projection keeps only what the repository wrote: type, mode, authored
 * widget values, and the owned links (projected by slot name below).
 */
// CRITICAL ( F-8, D12): the owned projection must never include
// positional slot indices, unlinked or host-appended optional inputs, input
// order, or the presence of an empty `widgets_values` array. The host rewrites
// all of these from its node definitions on every load, so hashing them turns
// every successful write into a `stale_graph` refusal. Project slot names,
// authored widget values, node type/mode and the anchor prompt binding only.
function projectedOwnedNode(
  node: JsonRecord | undefined,
  id: string,
  authoredWidgetNodes: ReadonlySet<string>,
): JsonRecord {
  const widgets = Array.isArray(node?.widgets_values)
    ? node.widgets_values
    : [];
  // CRITICAL: native ImageCropV2 persists four numeric helper widgets in the
  // workflow even though options.serialize=false excludes them from the API.
  // Hash the authored region, or an unchanged native load fails as stale_graph.
  // Unknown suffix shapes remain identity-bearing; never drop actual region data.
  const authoredWidgets =
    node?.type === "ImageCropV2" &&
    widgets.length === 5 &&
    [1, 2, 3, 4].every(
      (index) =>
        Object.hasOwn(widgets, index) && Number.isFinite(widgets[index]),
    )
      ? widgets.slice(0, 1)
      : widgets;
  return {
    id,
    type: typeof node?.type === "string" ? node.type : null,
    mode: typeof node?.mode === "number" ? node.mode : null,
    authored_widgets:
      authoredWidgetNodes.has(id) && authoredWidgets.length > 0
        ? authoredWidgets
        : null,
  };
}

// Owned links are the wiring this repository wrote: origin node and its output name, target node
// and its input name, link type. Numeric slot indices are host presentation and are resolved to
// names from the same snapshot; an unresolvable slot projects as null.
function projectedOwnedLinks(
  linkIds: readonly string[],
  linksById: ReadonlyMap<string, unknown[]>,
  nodesById: ReadonlyMap<string, JsonRecord>,
): unknown[][] {
  return linkIds.map((id) => {
    const link = linksById.get(id);
    if (link === undefined) return [id, null, null, null, null, null];
    const origin = identifier(link[1]) ?? null;
    const target = identifier(link[3]) ?? null;
    return [
      id,
      origin,
      origin === null
        ? null
        : slotName(nodesById.get(origin), "outputs", link[2]),
      target,
      target === null
        ? null
        : slotName(nodesById.get(target), "inputs", link[4]),
      typeof link[5] === "string" ? link[5] : null,
    ];
  });
}

/**
 * Project the owned rows of one subgraph definition by the same rules as the root rows. Its links
 * are object-form; they are read into the tuple shape the root projection uses. A definition the
 * snapshot no longer carries projects every row as absent, so its loss is a change, never a pass.
 */
function projectedOwnedScope(
  value: unknown,
  scope: OwnedGraphScope,
): JsonRecord {
  const definitions = record(record(value)?.definitions)?.subgraphs;
  const definition = (Array.isArray(definitions) ? definitions : [])
    .map(record)
    .find((row) => row?.id === scope.definitionId);
  const nodesById = new Map<string, JsonRecord>();
  for (const node of nodeRows(definition)) {
    const id = identifier(node.id);
    if (id !== undefined && !nodesById.has(id)) nodesById.set(id, node);
  }
  const linksById = new Map<string, unknown[]>();
  const links = Array.isArray(definition?.links) ? definition.links : [];
  for (const row of links.map(record)) {
    const id = identifier(row?.id);
    if (row === undefined || id === undefined || linksById.has(id)) continue;
    linksById.set(id, [
      row.id,
      row.origin_id,
      row.origin_slot,
      row.target_id,
      row.target_slot,
      row.type,
    ]);
  }
  const nodeIds = normalizedIds(scope.nodeIds);
  return {
    definition_id: scope.definitionId,
    present: definition !== undefined,
    nodes: nodeIds.map((id) =>
      projectedOwnedNode(nodesById.get(id), id, new Set()),
    ),
    links: projectedOwnedLinks(
      normalizedIds(scope.linkIds),
      linksById,
      nodesById,
    ),
  };
}

/**
 * Observe only graph state this repository wrote.
 *
 * IMPORTANT: layout, metadata, wrapper fields, foreign widgets, host-normalized
 * slot arrays and every non-owned link stay outside this projection. The
 * returned object contains identifiers and a digest only; prompt/widget values
 * never leave the hash input.
 */
export function observeOwnedGraph(
  value: unknown,
  reference: OwnedGraphReference,
): OwnedGraphObservation {
  const nodeIds = normalizedIds(reference.nodeIds);
  const linkIds = normalizedIds(reference.linkIds);
  const authoredWidgetNodes = new Set(
    normalizedIds(reference.authoredWidgetNodeIds),
  );
  const nodesById = new Map<string, JsonRecord>();
  for (const node of nodeRows(value)) {
    const id = identifier(node.id);
    if (id !== undefined && !nodesById.has(id)) nodesById.set(id, node);
  }
  const linksById = new Map<string, unknown[]>();
  for (const link of linkRows(value)) {
    const id = identifier(link[0]);
    if (id !== undefined && !linksById.has(id)) linksById.set(id, link);
  }
  const anchor = nodesById.get(reference.anchorNodeId);
  const promptInput = (Array.isArray(anchor?.inputs) ? anchor.inputs : [])
    .map(record)
    .find((input) => input?.name === "prompt");
  const promptLink = identifier(promptInput?.link);
  const ownedLinks = new Set(linkIds);
  const projection: JsonRecord = {
    schema: "h3.context.owned_graph_projection.v2",
    nodes: nodeIds.map((id) =>
      projectedOwnedNode(nodesById.get(id), id, authoredWidgetNodes),
    ),
    links: projectedOwnedLinks(linkIds, linksById, nodesById),
    anchor_prompt_binding: {
      node_id: reference.anchorNodeId,
      link_id:
        promptLink !== undefined && ownedLinks.has(promptLink)
          ? promptLink
          : null,
    },
  };
  // IMPORTANT: the member exists only for a reference that names a scope (a continuous join), so
  // every other projection, a cut child's included, keeps its bytes and its fingerprint.
  if (reference.scope !== undefined)
    projection.scope = projectedOwnedScope(value, reference.scope);
  const serialized = JSON.stringify(projection);
  return Object.freeze({
    nodeIds,
    linkIds,
    anchorNodeId: reference.anchorNodeId,
    fingerprint: sha256Text(serialized),
  });
}
