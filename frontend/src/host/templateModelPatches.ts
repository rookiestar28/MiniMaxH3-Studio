/**
 * Writes the model patches a user added on the canvas into the graph of one segment of a longer
 * video: the carried nodes sit in canvas order between the template's Lightning switch and its
 * guider, and the scheduler follows the canvas by the count the reader recorded.
 *
 * The reader (`canvasModelPatches.ts`) decides what is carried; this module only writes it, and
 * refuses before writing anything when a segment cannot honour it.
 */
import { AppModeError } from "./appModeError";
import type { ModelPatch } from "./canvasModelPatchesWire";
import { closingGuideNamespace } from "./closingGuideNamespace";
import {
  lightningLoraSeat,
  scopesOf,
  widgetTargetFor,
  type Scope,
} from "./templateAcceleration";
import {
  isRecord,
  TemplateSpliceError,
  type Json,
} from "./templateGraphTopology";

/** The codes a segment can refuse a carried patch with; the sentences live in `plainReasons.ts`. */
export type ModelPatchRefusalCode =
  "canvas_model_patch_duplicate" | "canvas_model_patch_file_unavailable";

/**
 * A refusal that names a code and never a file. It is an `AppModeError` so that every route that
 * rethrows one passes it through untouched, and the serial session maps it to its own code
 * (`managedSerialSession.ts`) instead of the generic failure.
 */
export class ModelPatchRefusal extends AppModeError {
  readonly refusal: ModelPatchRefusalCode;

  constructor(refusal: ModelPatchRefusalCode) {
    super("invalid_request", "a model patch of the canvas cannot be used");
    this.name = "ModelPatchRefusal";
    this.refusal = refusal;
  }
}

export type ModelPatchWrite = Readonly<{
  patches: readonly ModelPatch[];
  /** How many leading patches the canvas's scheduler also passes through; 0 leaves it alone. */
  schedulerPatches: number;
  /** The host's LoRA list, or `undefined` when it could not be read (then no file is checked). */
  hostLoras: readonly string[] | undefined;
}>;

const asArray = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];

const seamError = () =>
  new TemplateSpliceError(
    "model_patch_seam",
    "the template has no single place to carry the canvas's model patches",
  );

/**
 * The file name the template's Lightning loader will load in this run, or `undefined` when fast
 * generation is not active for it.
 *
 * CRITICAL: "active" means the switch is on and the loader is not bypassed. With fast generation
 * off, or the turbo file unresolved (`bypassLightningLora`), the loader adds nothing, so a user
 * LoRA of the same file is not a double application and must be allowed.
 */
function activeLightningFile(workflow: Json): string | undefined {
  const seat = lightningLoraSeat(workflow);
  if (seat === undefined || !seat.switchOn || seat.loraNode.mode === 4)
    return undefined;
  const target = widgetTargetFor(
    seat.scope,
    seat.topLevelNodes,
    seat.loraNode,
    "lora_name",
  );
  const value: unknown =
    target === undefined
      ? undefined
      : asArray(target.node.widgets_values)[target.index];
  return typeof value === "string" ? value : undefined;
}

/**
 * A copy of the workflow with the carried patches written, or the refusal that stops the segment.
 *
 * CRITICAL: the order of the three steps below is the contract. Both refusals are decided before
 * the first byte is written, so a refused segment leaves nothing half written; and the patches go
 * in before the context splice, because the owned-graph baseline of every later step must already
 * include them. The Lightning matcher needs the switch to keep feeding the guider, so the nodes go
 * after the switch and never before it.
 *
 * IMPORTANT: once written, the switch feeds the first patch and not the guider, so the matcher no
 * longer recognizes this graph's Lightning structure. That is intended: the written graph serves the
 * splice and the queue only, and every segment starts again from the served template. A later read
 * by the matcher, such as a chosen-file write on the canvas this film leaves behind, finds no switch
 * and leaves the loader alone, as on any canvas where a user put a node at that spot. Do not
 * "repair" it by writing the patches before the switch: that breaks the one-branch rule of the reader.
 */
export function writeModelPatches(source: Json, write: ModelPatchWrite): Json {
  const { patches, schedulerPatches, hostLoras } = write;
  if (patches.length === 0) return source;
  if (
    !Number.isInteger(schedulerPatches) ||
    schedulerPatches < 0 ||
    schedulerPatches > patches.length
  )
    throw seamError();
  // A file can disappear from the host during a film, so every segment checks it again.
  const loras = patches.flatMap((patch) =>
    patch.kind === "lora" ? [patch.lora_name] : [],
  );
  if (
    hostLoras !== undefined &&
    loras.some((name) => !hostLoras.includes(name))
  )
    throw new ModelPatchRefusal("canvas_model_patch_file_unavailable");
  // CRITICAL: a user LoRA of the very file the active Lightning loader loads would apply the
  // turbo delta twice. It is refused, not skipped, because the user asked for that node and a
  // silent drop would be the very thing this carry exists to end.
  const lightning = activeLightningFile(source);
  if (lightning !== undefined && loras.includes(lightning))
    throw new ModelPatchRefusal("canvas_model_patch_duplicate");

  const workflow = structuredClone(source);
  const scopes = scopesOf(workflow);
  const isGuider = (node: Json) => /Guider$/.test(String(node.type));
  const holders = scopes.filter((scope) =>
    scope.nodes.some(
      (node) =>
        isGuider(node) &&
        asArray(node.inputs).some(
          (input) =>
            isRecord(input) && input.name === "model" && input.link != null,
        ),
    ),
  );
  if (holders.length !== 1) throw seamError();
  const holder: Scope = holders[0]!;
  const guiders = holder.nodes.filter(isGuider);
  if (guiders.length !== 1) throw seamError();
  const guider = guiders[0]!;
  const modelInput = asArray(guider.inputs).find(
    (input): input is Json => isRecord(input) && input.name === "model",
  )!;
  const oldLinkId = modelInput.link as number;
  const edge = holder.linkById.get(String(oldLinkId));
  if (edge === undefined) throw seamError();

  const owned = (
    holder.definition === undefined ? workflow.nodes : holder.definition.nodes
  ) as Json[];
  const linkList = (
    holder.definition === undefined ? workflow.links : holder.definition.links
  ) as unknown[];
  const tuple = holder.definition === undefined;
  const idOf = (row: unknown): number =>
    Array.isArray(row) ? Number(row[0]) : Number((row as Json).id);
  // CRITICAL: graph ids are one space per kind, not one per array. The served template's
  // `last_node_id` and `last_link_id` cover the root and every subgraph definition together, and
  // the host renumbers an id that two scopes share, which removes or renames a row the owned-graph
  // check then fails to find (`stale_graph`, shown as the generic sequence failure). A guider
  // inside a definition (Text to Video and Image to Video) therefore takes its ids from the
  // namespace that already covers the root, every definition and every counter, and raises the
  // counters past what it took. Going back to "the holder's own maximum plus one" is the wrong
  // edit: it hands out a root link id (i2v) or the id the context splice hands out next (t2v), and
  // it passes every test that reads one array. A root holder (Reference to Video) keeps its own
  // arrays: its counters were always raised, and its graphs stay byte-identical.
  const idSpace = tuple
    ? undefined
    : closingGuideNamespace(workflow, () => {
        throw seamError();
      });
  let nextNode = tuple
    ? Math.max(...owned.map((node) => Number(node.id))) + 1
    : 0;
  let nextLink = tuple ? Math.max(...linkList.map(idOf)) + 1 : 0;
  if (!Number.isFinite(nextNode) || !Number.isFinite(nextLink))
    throw seamError();
  let lastNodeId = 0;
  let lastLinkId = 0;
  const takeNodeId = (): number => {
    lastNodeId = idSpace === undefined ? nextNode++ : idSpace.next("node");
    return lastNodeId;
  };
  const takeLinkId = (): number => {
    lastLinkId = idSpace === undefined ? nextLink++ : idSpace.next("link");
    return lastLinkId;
  };
  const makeLink = (
    id: number,
    from: number,
    fromSlot: number,
    to: number,
    toSlot: number,
  ) =>
    tuple
      ? [id, from, fromSlot, to, toSlot, "MODEL"]
      : {
          id,
          origin_id: from,
          origin_slot: fromSlot,
          target_id: to,
          target_slot: toSlot,
          type: "MODEL",
        };

  const inserted: Json[] = patches.map((patch) => ({
    id: takeNodeId(),
    type: patch.kind === "lora" ? "LoraLoaderModelOnly" : "MiniMaxH3SigmaShift",
    mode: 0,
    inputs: [{ name: "model", type: "MODEL", link: null }],
    outputs: [{ name: "MODEL", type: "MODEL", links: [] }],
    widgets_values:
      patch.kind === "lora"
        ? [patch.lora_name, patch.strength_model]
        : [patch.shift_video, patch.shift_audio],
  }));
  const first = inserted[0]!;
  const last = inserted[inserted.length - 1]!;
  const linkOutputs = (node: Json) =>
    (asArray(node.outputs)[0] as Json).links as unknown[];
  const inputOf = (node: Json) => asArray(node.inputs)[0] as Json;

  // The scheduler is located before anything is written, so a template without exactly one is a
  // refusal and not a half-written graph.
  let schedulerLink: number | undefined;
  if (schedulerPatches > 0) {
    const schedulers = holder.nodes.filter(
      (node) =>
        String(node.type) === "BasicScheduler" &&
        asArray(node.inputs).some(
          (input) =>
            isRecord(input) && input.name === "model" && input.link != null,
        ),
    );
    if (schedulers.length !== 1) throw seamError();
    const input = asArray(schedulers[0]!.inputs).find(
      (candidate): candidate is Json =>
        isRecord(candidate) && candidate.name === "model",
    )!;
    schedulerLink = input.link as number;
    if (holder.linkById.get(String(schedulerLink)) === undefined)
      throw seamError();
  }

  // The first hop reuses the old link, so the switch's output now ends at the first patch.
  const oldRow = linkList.find((row) => idOf(row) === oldLinkId)!;
  if (Array.isArray(oldRow)) {
    oldRow[3] = first.id;
    oldRow[4] = 0;
  } else {
    (oldRow as Json).target_id = first.id;
    (oldRow as Json).target_slot = 0;
  }
  inputOf(first).link = oldLinkId;
  for (let index = 0; index + 1 < inserted.length; index += 1) {
    const from = inserted[index]!;
    const to = inserted[index + 1]!;
    const id = takeLinkId();
    linkList.push(makeLink(id, from.id as number, 0, to.id as number, 0));
    linkOutputs(from).push(id);
    inputOf(to).link = id;
  }
  const finalLink = takeLinkId();
  linkList.push(
    makeLink(
      finalLink,
      last.id as number,
      0,
      guider.id as number,
      edge.targetSlot,
    ),
  );
  linkOutputs(last).push(finalLink);
  modelInput.link = finalLink;

  if (schedulerLink !== undefined) {
    // Re-point the scheduler's existing link at patch number `schedulerPatches`, so the sigmas are
    // those the canvas's own scheduler would compute, and drop the link from its old origin.
    const old = holder.linkById.get(String(schedulerLink))!;
    const origin = holder.byId.get(old.originId);
    const slot = asArray(origin?.outputs)[old.originSlot];
    if (isRecord(slot) && Array.isArray(slot.links))
      slot.links = slot.links.filter((id) => id !== schedulerLink);
    const patch = inserted[schedulerPatches - 1]!;
    const row = linkList.find(
      (candidate) => idOf(candidate) === schedulerLink,
    )!;
    if (Array.isArray(row)) {
      row[1] = patch.id;
      row[2] = 0;
    } else {
      (row as Json).origin_id = patch.id;
      (row as Json).origin_slot = 0;
    }
    linkOutputs(patch).push(schedulerLink);
  }

  // CRITICAL: `holder.nodes` is a filtered copy, so the nodes go into the workflow's own array.
  owned.push(...inserted);
  if (tuple) {
    if (typeof workflow.last_node_id === "number")
      workflow.last_node_id = nextNode - 1;
    if (typeof workflow.last_link_id === "number")
      workflow.last_link_id = nextLink - 1;
  } else {
    // The counters of a template are global, so the root's rise with the definition's.
    if (typeof workflow.last_node_id === "number")
      workflow.last_node_id = Math.max(workflow.last_node_id, lastNodeId);
    if (typeof workflow.last_link_id === "number")
      workflow.last_link_id = Math.max(workflow.last_link_id, lastLinkId);
    const state = holder.definition!.state;
    if (isRecord(state)) {
      state.lastNodeId = Math.max(Number(state.lastNodeId ?? 0), lastNodeId);
      state.lastLinkId = Math.max(Number(state.lastLinkId ?? 0), lastLinkId);
    }
  }
  return workflow;
}
