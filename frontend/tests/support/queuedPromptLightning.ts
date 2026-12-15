/**
 * A reader for the Lightning path of a queued prompt (, gate A3).
 *
 * The template routes write the template's own Boolean and step value. What a user cares about is what
 * the host queues, so these helpers read the prompt, not the workflow: the model path of every guider
 * and the steps of every scheduler, with each ComfySwitchNode resolved by its own `switch` input and
 * never guessed. A switch whose Boolean cannot be resolved leaves the answer open (`resolved: false`,
 * `steps: undefined`), so an unreadable prompt can never read as "no Lightning".
 *
 * `compileWorkflowForRead` is not the host's compile. It turns the edges of every node of a workflow
 * into API-format inputs, and the widgets of only the four node types the reader follows. A graph it
 * cannot model (a subgraph definition, a muted node, a bypassed node other than a LoRA loader, a link
 * it cannot place) is refused outright, because a silent skip would let the reader answer for a graph it did not read. The host's
 * own compile is read on the supported host in the A7 rows.
 */

type Json = Record<string, any>;

export type PromptNode = Readonly<{
  class_type: string;
  inputs: Readonly<Record<string, unknown>>;
}>;
export type PromptOutput = Readonly<Record<string, PromptNode>>;

/** The widget names, in serialization order, of the node types the reader follows. */
const WIDGET_NAMES: Readonly<Record<string, readonly string[]>> = {
  PrimitiveBoolean: ["value"],
  PrimitiveInt: ["value", "control_after_generate"],
  BasicScheduler: ["scheduler", "steps", "denoise"],
  ComfySwitchNode: ["switch"],
};

type LinkRow = Readonly<{
  origin: number;
  slot: number;
  target: number;
  targetSlot: number;
}>;

function linkRows(links: unknown): Map<number, LinkRow> {
  const rows = new Map<number, LinkRow>();
  for (const link of (Array.isArray(links) ? links : []) as unknown[]) {
    if (Array.isArray(link)) {
      rows.set(Number(link[0]), {
        origin: Number(link[1]),
        slot: Number(link[2]),
        target: Number(link[3]),
        targetSlot: Number(link[4]),
      });
    } else if (typeof link === "object" && link !== null) {
      const row = link as Json;
      rows.set(Number(row.id), {
        origin: Number(row.origin_id),
        slot: Number(row.origin_slot),
        target: Number(row.target_id),
        targetSlot: Number(row.target_slot),
      });
    } else throw new Error("a link row this compile cannot place");
  }
  return rows;
}

export function compileWorkflowForRead(workflow: unknown): PromptOutput {
  const graph = workflow as Json;
  const subgraphs = graph.definitions?.subgraphs;
  if (Array.isArray(subgraphs) && subgraphs.length > 0)
    throw new Error("a subgraph definition: this compile does not flatten");
  const links = linkRows(graph.links);
  const output: Record<string, PromptNode> = {};
  const nodes = (graph.nodes ?? []) as Json[];
  // The host leaves a bypassed node out and wires its consumers to the node's input of the same
  // type, or leaves them unconnected when that input is. Modelled for the one node the product
  // bypasses: a model-only LoRA loader.
  const passThrough = new Map<number, LinkRow | undefined>();
  for (const node of nodes) {
    if (node.mode !== 4 || node.type !== "LoraLoaderModelOnly") continue;
    const port = ((node.inputs ?? []) as Json[]).find(
      (input) => input.name === "model",
    );
    passThrough.set(Number(node.id), links.get(Number(port?.link)));
  }
  for (const node of nodes) {
    if (passThrough.has(Number(node.id))) continue;
    if (node.mode === 2 || node.mode === 4)
      throw new Error(`node ${String(node.id)} is muted or bypassed`);
    const inputs: Record<string, unknown> = {};
    const names = WIDGET_NAMES[String(node.type)];
    if (names !== undefined) {
      const named = node.widgets_values_named as Json | undefined;
      const positional = (node.widgets_values ?? []) as unknown[];
      names.forEach((name, index) => {
        const value = named !== undefined ? named[name] : positional[index];
        if (value !== undefined) inputs[name] = value;
      });
    }
    // An edge overrides the widget of the same name, as the host's serializer does.
    for (const port of (node.inputs ?? []) as Json[]) {
      if (port.link === null || port.link === undefined) continue;
      const row = links.get(Number(port.link));
      if (row === undefined) continue;
      const from = passThrough.has(row.origin)
        ? passThrough.get(row.origin)
        : row;
      if (from === undefined) {
        delete inputs[String(port.name)];
        continue;
      }
      inputs[String(port.name)] = [String(from.origin), from.slot];
    }
    output[String(node.id)] = { class_type: String(node.type), inputs };
  }
  return output;
}

const isLink = (value: unknown): value is readonly [string, number] =>
  Array.isArray(value) &&
  value.length === 2 &&
  typeof value[0] === "string" &&
  typeof value[1] === "number";

const MAX_DEPTH = 64;

function resolveValue(output: PromptOutput, ref: unknown, depth = 0): unknown {
  if (!isLink(ref)) return ref;
  if (depth > MAX_DEPTH) return undefined;
  const node = output[ref[0]];
  if (node === undefined) return undefined;
  if (node.class_type === "ComfySwitchNode") {
    const flag = resolveValue(output, node.inputs.switch, depth + 1);
    if (typeof flag !== "boolean") return undefined;
    return resolveValue(
      output,
      node.inputs[flag ? "on_true" : "on_false"],
      depth + 1,
    );
  }
  if (
    node.class_type === "PrimitiveBoolean" ||
    node.class_type === "PrimitiveInt"
  )
    return resolveValue(output, node.inputs.value, depth + 1);
  return undefined;
}

export type GuiderRead = Readonly<{
  id: string;
  /** The node ids the guider's `model` input passes through, nearest first. */
  path: readonly string[];
  /** The ids on that path whose class is a LoRA loader. */
  loras: readonly string[];
  /** False when a switch on the path could not be resolved, so the path is not known to its end. */
  resolved: boolean;
}>;
export type SchedulerRead = Readonly<{
  id: string;
  steps: number | undefined;
}>;
export type QueuedLightning = Readonly<{
  guiders: readonly GuiderRead[];
  schedulers: readonly SchedulerRead[];
}>;

function readModelPath(
  output: PromptOutput,
  start: unknown,
): Omit<GuiderRead, "id"> {
  const path: string[] = [];
  const loras: string[] = [];
  let ref = start;
  for (let depth = 0; isLink(ref); depth += 1) {
    if (depth > MAX_DEPTH) return { path, loras, resolved: false };
    const id = ref[0];
    const node = output[id];
    if (node === undefined) break;
    path.push(id);
    if (node.class_type === "ComfySwitchNode") {
      const flag = resolveValue(output, node.inputs.switch);
      if (typeof flag !== "boolean") return { path, loras, resolved: false };
      ref = node.inputs[flag ? "on_true" : "on_false"];
      continue;
    }
    if (/^LoraLoader/.test(node.class_type)) loras.push(id);
    ref = node.inputs.model;
  }
  return { path, loras, resolved: true };
}

export function readQueuedLightning(output: PromptOutput): QueuedLightning {
  const guiders: GuiderRead[] = [];
  const schedulers: SchedulerRead[] = [];
  for (const [id, node] of Object.entries(output)) {
    if (node.class_type === "BasicGuider")
      guiders.push({ id, ...readModelPath(output, node.inputs.model) });
    if (node.class_type === "BasicScheduler") {
      const steps = resolveValue(output, node.inputs.steps);
      schedulers.push({
        id,
        steps: typeof steps === "number" ? steps : undefined,
      });
    }
  }
  return { guiders, schedulers };
}
