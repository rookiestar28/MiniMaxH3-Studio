import type { Json } from "../../src/host/templateGraphTopology";

/**
 * Structure-only synthetic graphs for the Lightning switch. No official template bytes are
 * tracked, following the repository's practice: facts are tracked, bytes are not. These graphs keep
 * exactly the wiring the locator must recognise and nothing else, with node ids that differ from the
 * real templates so a locator that trusted an id would fail here.
 *
 * The wiring, in either scope:
 *
 *   PrimitiveBoolean ──switch──> ComfySwitchNode (model)   on_true <- LoraLoaderModelOnly, on_false <- the loader,
 *                                                          output -> a guider's `model`
 *   PrimitiveBoolean ──switch──> ComfySwitchNode (steps)   on_true <- PrimitiveInt (fast), on_false <- PrimitiveInt (full),
 *                                                          output -> BasicScheduler `steps`
 *
 * In a subgraph the boolean's and the fast int's `value` are linked from subgraph inputs, which the
 * instance exposes as promoted widgets; the inner nodes' own widgets are overridden by those links.
 */

type Port = Readonly<{ name: string; type: string; widget?: boolean }>;
type NodeSpec = Readonly<{
  inputs?: readonly Port[];
  outputs?: readonly Port[];
  widgets?: readonly unknown[];
  title?: string;
}>;

export const BOUNDARY_INPUT_ID = -10;

class Scope {
  readonly nodes: Json[] = [];
  readonly links: unknown[] = [];
  private nextLink = 1;
  constructor(
    private readonly shape: "tuple" | "object",
    private readonly boundaryInputs?: Json[],
  ) {}

  add(id: number, type: string, spec: NodeSpec = {}): Json {
    const node: Json = {
      id,
      type,
      inputs: (spec.inputs ?? []).map((port) => ({
        name: port.name,
        type: port.type,
        ...(port.widget === true ? { widget: { name: port.name } } : {}),
        link: null,
      })),
      outputs: (spec.outputs ?? []).map((port) => ({
        name: port.name,
        type: port.type,
        links: [],
      })),
    };
    if (spec.widgets !== undefined) node.widgets_values = [...spec.widgets];
    if (spec.title !== undefined) node.title = spec.title;
    this.nodes.push(node);
    return node;
  }

  node(id: number): Json {
    const found = this.nodes.find((node) => node.id === id);
    if (found === undefined) throw new Error(`fixture node ${id} is not built`);
    return found;
  }

  private bind(toId: number, toInput: string, linkId: number): number {
    const inputs = this.node(toId).inputs as Json[];
    const slot = inputs.findIndex((input) => input.name === toInput);
    if (slot < 0)
      throw new Error(`fixture node ${toId} has no input ${toInput}`);
    inputs[slot]!.link = linkId;
    return slot;
  }

  connect(
    fromId: number,
    fromSlot: number,
    toId: number,
    toInput: string,
  ): number {
    const id = this.nextLink++;
    const output = (this.node(fromId).outputs as Json[])[fromSlot]!;
    (output.links as number[]).push(id);
    const slot = this.bind(toId, toInput, id);
    const type = String(output.type);
    this.links.push(
      this.shape === "tuple"
        ? [id, fromId, fromSlot, toId, slot, type]
        : {
            id,
            origin_id: fromId,
            origin_slot: fromSlot,
            target_id: toId,
            target_slot: slot,
            type,
          },
    );
    return id;
  }

  /** A link from a subgraph input (the boundary node) into an inner node's input. */
  boundary(inputIndex: number, toId: number, toInput: string): number {
    const input = this.boundaryInputs?.[inputIndex];
    if (input === undefined)
      throw new Error(`fixture subgraph input ${inputIndex} is not built`);
    const id = this.nextLink++;
    const slot = this.bind(toId, toInput, id);
    (input.linkIds as number[]).push(id);
    this.links.push({
      id,
      origin_id: BOUNDARY_INPUT_ID,
      origin_slot: inputIndex,
      target_id: toId,
      target_slot: slot,
      type: String(input.type),
    });
    return id;
  }
}

export type LightningIds = Readonly<{
  loader: number;
  lora: number;
  boolean: number;
  modelSwitch: number;
  fullInt: number;
  fastInt: number;
  stepsSwitch: number;
  scheduler: number;
  guider: number;
}>;

export function lightningIds(base: number): LightningIds {
  return {
    loader: base,
    lora: base + 1,
    boolean: base + 2,
    modelSwitch: base + 3,
    fullInt: base + 4,
    fastInt: base + 5,
    stepsSwitch: base + 6,
    scheduler: base + 7,
    guider: base + 8,
  };
}

const MODEL = { name: "model", type: "MODEL" } as const;

/**
 * The shared wiring. `linkedValues` makes the boolean's and the fast int's `value` an input socket
 * (as in a subgraph, where the link comes from a subgraph input) instead of a bare widget.
 */
function addLightningNodes(
  scope: Scope,
  ids: LightningIds,
  linkedValues: boolean,
  mirror: boolean,
): void {
  scope.add(ids.loader, "UNETLoader", { outputs: [MODEL] });
  scope.add(ids.lora, "LoraLoaderModelOnly", {
    inputs: [MODEL],
    outputs: [MODEL],
    widgets: ["synthetic_turbo_placeholder.safetensors", 1],
  });
  scope.add(ids.boolean, "PrimitiveBoolean", {
    inputs: linkedValues
      ? [{ name: "value", type: "BOOLEAN", widget: true }]
      : [],
    outputs: [{ name: "BOOLEAN", type: "BOOLEAN" }],
    widgets: [false],
    title: "Synthetic Lightning switch",
  });
  const switchPorts = (type: string) => ({
    inputs: [
      { name: "on_false", type },
      { name: "on_true", type },
      { name: "switch", type: "BOOLEAN" },
    ],
    outputs: [{ name: "output", type }],
    widgets: [false],
  });
  scope.add(ids.modelSwitch, "ComfySwitchNode", switchPorts("MODEL"));
  scope.add(ids.fullInt, "PrimitiveInt", {
    outputs: [{ name: "INT", type: "INT" }],
    widgets: [20, "fixed"],
  });
  scope.add(ids.fastInt, "PrimitiveInt", {
    inputs: linkedValues ? [{ name: "value", type: "INT", widget: true }] : [],
    outputs: [{ name: "INT", type: "INT" }],
    widgets: [6, "fixed"],
  });
  scope.add(ids.stepsSwitch, "ComfySwitchNode", switchPorts("INT"));
  scope.add(ids.scheduler, "BasicScheduler", {
    inputs: [MODEL, { name: "steps", type: "INT", widget: true }],
    outputs: [{ name: "SIGMAS", type: "SIGMAS" }],
    widgets: ["simple", 20, 1],
  });
  scope.add(ids.guider, "BasicGuider", {
    inputs: [MODEL, { name: "conditioning", type: "CONDITIONING" }],
    outputs: [{ name: "GUIDER", type: "GUIDER" }],
  });

  if (mirror) {
    // ComfyUI 0.33 and later add a name-indexed mirror beside the positional array; every real
    // template node carries one.
    scope.node(ids.boolean).widgets_values_named = { value: false };
    scope.node(ids.fullInt).widgets_values_named = {
      value: 20,
      fixed: "fixed",
    };
    scope.node(ids.fastInt).widgets_values_named = {
      value: 6,
      fixed: "fixed",
    };
  }

  scope.connect(ids.loader, 0, ids.lora, "model");
  scope.connect(ids.loader, 0, ids.modelSwitch, "on_false");
  scope.connect(ids.lora, 0, ids.modelSwitch, "on_true");
  scope.connect(ids.boolean, 0, ids.modelSwitch, "switch");
  scope.connect(ids.fullInt, 0, ids.stepsSwitch, "on_false");
  scope.connect(ids.fastInt, 0, ids.stepsSwitch, "on_true");
  scope.connect(ids.boolean, 0, ids.stepsSwitch, "switch");
  scope.connect(ids.modelSwitch, 0, ids.guider, "model");
  scope.connect(ids.stepsSwitch, 0, ids.scheduler, "steps");
}

export type FlatLightningGraph = Readonly<{
  workflow: Json;
  ids: LightningIds;
}>;

/**
 * A top-level graph (the r2v shape): the switch structure sits directly in `nodes`. `copies` builds
 * that many separate structures side by side (the second at `base + 20`, and so on) so a test can
 * prove that several matches are refused; `ids` names the first.
 */
export function flatLightningGraph(
  base = 500,
  copies = 1,
  mirror = false,
): FlatLightningGraph {
  const ids = lightningIds(base);
  const scope = new Scope("tuple");
  for (let copy = 0; copy < copies; copy++)
    addLightningNodes(scope, lightningIds(base + copy * 20), false, mirror);
  return {
    workflow: {
      version: 0.4,
      last_node_id: base + copies * 20,
      last_link_id: copies * 9,
      nodes: scope.nodes,
      links: scope.links,
    },
    ids,
  };
}

/** The promoted inputs of the synthetic subgraph, in the order the definition lists them. */
export const SYNTHETIC_SUBGRAPH_INPUTS = [
  { name: "first_frame", type: "IMAGE" },
  { name: "prompt", type: "STRING" },
  { name: "size", type: "INT" },
  { name: "fast_toggle", type: "BOOLEAN" },
  { name: "seed", type: "INT" },
  { name: "fast_steps", type: "INT" },
] as const;

/** `widgetOrder`: the non-IMAGE inputs, in the order the instance's `widgets_values` uses. */
export const SYNTHETIC_WIDGET_ORDER = SYNTHETIC_SUBGRAPH_INPUTS.filter(
  (input) => input.type !== "IMAGE",
).map((input) => input.name);

export type SubgraphLightningGraph = Readonly<{
  workflow: Json;
  ids: LightningIds;
  instanceId: number;
  subgraphId: string;
  /** Index of each promoted value in the instance's `widgets_values`. */
  toggleIndex: number;
  stepsIndex: number;
}>;

/** A subgraph graph (the t2v and i2v shape): the structure sits in a definition; one instance exposes it. */
export function subgraphLightningGraph(
  base = 700,
  instanceId = 900,
  mirror = false,
): SubgraphLightningGraph {
  const ids = lightningIds(base);
  const subgraphId = "synthetic-subgraph-1";
  const inputs: Json[] = SYNTHETIC_SUBGRAPH_INPUTS.map((input, index) => ({
    id: `synthetic-input-${index}`,
    name: input.name,
    type: input.type,
    linkIds: [],
  }));
  const scope = new Scope("object", inputs);
  addLightningNodes(scope, ids, true, mirror);
  const toggle = SYNTHETIC_SUBGRAPH_INPUTS.findIndex(
    (input) => input.name === "fast_toggle",
  );
  const fastSteps = SYNTHETIC_SUBGRAPH_INPUTS.findIndex(
    (input) => input.name === "fast_steps",
  );
  scope.boundary(toggle, ids.boolean, "value");
  scope.boundary(fastSteps, ids.fastInt, "value");
  const instance: Json = {
    id: instanceId,
    type: subgraphId,
    inputs: SYNTHETIC_SUBGRAPH_INPUTS.map((input) => ({
      name: input.name,
      type: input.type,
      ...(input.type === "IMAGE" ? {} : { widget: { name: input.name } }),
      link: null,
    })),
    widgets_values: ["a synthetic prompt", 1344, false, 7, 8],
  };
  if (mirror)
    instance.widgets_values_named = Object.fromEntries(
      SYNTHETIC_WIDGET_ORDER.map((name, index) => [
        name,
        (instance.widgets_values as unknown[])[index],
      ]),
    );
  return {
    workflow: {
      version: 0.4,
      last_node_id: instanceId,
      last_link_id: 0,
      nodes: [instance],
      links: [],
      definitions: {
        subgraphs: [
          {
            id: subgraphId,
            name: "Synthetic generation",
            inputs,
            outputs: [],
            nodes: scope.nodes,
            links: scope.links,
          },
        ],
      },
    },
    ids,
    instanceId,
    subgraphId,
    toggleIndex: SYNTHETIC_WIDGET_ORDER.indexOf("fast_toggle"),
    stepsIndex: SYNTHETIC_WIDGET_ORDER.indexOf("fast_steps"),
  };
}

/** A deep copy, so a test can mutate a graph and still compare it with its original. */
export function cloneGraph<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** The synthetic subgraph definition inside a graph built by `subgraphLightningGraph`. */
export function syntheticDefinition(workflow: Json): Json {
  const definitions = workflow.definitions as { subgraphs: Json[] };
  return definitions.subgraphs[0]!;
}

/** The inner nodes of the synthetic subgraph definition. */
export function syntheticInnerNode(workflow: Json, id: number): Json {
  return (syntheticDefinition(workflow).nodes as Json[]).find(
    (node) => node.id === id,
  )!;
}

/** The top-level node with this id. */
export function topNode(workflow: Json, id: number): Json {
  return (workflow.nodes as Json[]).find((node) => node.id === id)!;
}
