/**
 * A synthetic reference-shaped template with the Lightning switch, and the edits a user makes to it:
 * add a model patch before or after the switch, on one branch of it, or wrap one in a subgraph.
 *
 * Structure only, no official template bytes. Every node carries typed ports, as a served graph does,
 * and the ids differ from any served template so a reader that trusted an id would fail here.
 */
import type { Json } from "../../src/host/templateGraphTopology";

export const IDS = {
  loader: 1,
  seat: 2,
  boolean: 3,
  modelSwitch: 4,
  fullInt: 5,
  fastInt: 6,
  stepsSwitch: 7,
  scheduler: 8,
  guider: 9,
  clip: 10,
  selector: 11,
  anchor: 12,
  sampler: 13,
  noise: 14,
  advanced: 15,
  save: 16,
  note: 17,
} as const;

type Port = Readonly<{ name: string; type: string; widget?: boolean }>;

const MODEL: Port = { name: "model", type: "MODEL" };

export class Canvas {
  readonly nodes: Json[] = [];
  readonly links: unknown[] = [];
  private nextLink = 1;

  add(
    id: number,
    type: string,
    options: Readonly<{
      inputs?: readonly Port[];
      outputs?: readonly Port[];
      widgets?: readonly unknown[];
      mode?: number;
    }> = {},
  ): Json {
    const node: Json = {
      id,
      type,
      mode: options.mode ?? 0,
      inputs: (options.inputs ?? []).map((port) => ({
        name: port.name,
        type: port.type,
        ...(port.widget === true ? { widget: { name: port.name } } : {}),
        link: null,
      })),
      outputs: (options.outputs ?? []).map((port) => ({
        name: port.name,
        type: port.type,
        links: [],
      })),
      widgets_values: [...(options.widgets ?? [])],
    };
    this.nodes.push(node);
    return node;
  }

  node(id: number): Json {
    const found = this.nodes.find((candidate) => candidate.id === id);
    if (found === undefined) throw new Error(`fixture node ${id} is not built`);
    return found;
  }

  /** Link `from`'s output to `to`'s input, first taking out whatever link that input held. */
  connect(from: number, slot: number, to: number, input: string): void {
    const target = this.node(to);
    const port = (target.inputs as Json[]).find((row) => row.name === input);
    if (port === undefined) throw new Error(`fixture ${to} has no ${input}`);
    if (port.link !== null) {
      const old = port.link;
      this.links.splice(
        this.links.findIndex((row) => (row as unknown[])[0] === old),
        1,
      );
      for (const node of this.nodes)
        for (const output of node.outputs as Json[])
          output.links = (output.links as number[]).filter((id) => id !== old);
    }
    const id = this.nextLink++;
    const output = (this.node(from).outputs as Json[])[slot]!;
    (output.links as number[]).push(id);
    port.link = id;
    this.links.push([
      id,
      from,
      slot,
      to,
      (target.inputs as Json[]).indexOf(port),
      String(output.type),
    ]);
  }

  toWorkflow(extra: Json = {}): Json {
    return {
      version: 0.4,
      last_node_id: 400,
      last_link_id: this.nextLink,
      nodes: this.nodes,
      links: this.links,
      ...extra,
    };
  }
}

export type TemplateOptions = Readonly<{
  /** The frame families feed the scheduler from the switch; the reference family from the loader. */
  schedulerOnSwitch?: boolean;
}>;

/** The template: loader, the Lightning switch, guider, scheduler and the reference anchor. */
export function templateCanvas(options: TemplateOptions = {}): Canvas {
  const canvas = new Canvas();
  const switchPorts = (type: string) => ({
    inputs: [
      { name: "on_false", type },
      { name: "on_true", type },
      { name: "switch", type: "BOOLEAN" },
    ],
    outputs: [{ name: "output", type }],
    widgets: [false],
  });
  canvas.add(IDS.loader, "UNETLoader", {
    outputs: [MODEL],
    widgets: ["unet.safetensors", "default"],
  });
  canvas.add(IDS.seat, "LoraLoaderModelOnly", {
    inputs: [MODEL],
    outputs: [MODEL],
    widgets: ["turbo.safetensors", 1],
  });
  canvas.add(IDS.boolean, "PrimitiveBoolean", {
    outputs: [{ name: "BOOLEAN", type: "BOOLEAN" }],
    widgets: [false],
  });
  canvas.add(IDS.modelSwitch, "ComfySwitchNode", switchPorts("MODEL"));
  canvas.add(IDS.fullInt, "PrimitiveInt", {
    outputs: [{ name: "INT", type: "INT" }],
    widgets: [20, "fixed"],
  });
  canvas.add(IDS.fastInt, "PrimitiveInt", {
    outputs: [{ name: "INT", type: "INT" }],
    widgets: [6, "fixed"],
  });
  canvas.add(IDS.stepsSwitch, "ComfySwitchNode", switchPorts("INT"));
  canvas.add(IDS.scheduler, "BasicScheduler", {
    inputs: [MODEL, { name: "steps", type: "INT", widget: true }],
    outputs: [{ name: "SIGMAS", type: "SIGMAS" }],
    widgets: ["simple", 20, 1],
  });
  canvas.add(IDS.guider, "BasicGuider", {
    inputs: [MODEL, { name: "conditioning", type: "CONDITIONING" }],
    outputs: [{ name: "GUIDER", type: "GUIDER" }],
  });
  canvas.add(IDS.clip, "CLIPLoader", {
    outputs: [{ name: "CLIP", type: "CLIP" }],
    widgets: ["clip.safetensors", "minimax", "default"],
  });
  canvas.add(IDS.selector, "ResolutionSelector", {
    outputs: [
      { name: "width", type: "INT" },
      { name: "height", type: "INT" },
    ],
    widgets: ["16:9 (Widescreen)", 0.4, 32],
  });
  canvas.add(IDS.anchor, "MiniMaxH3ReferenceToVideo", {
    inputs: [
      { name: "clip", type: "CLIP" },
      { name: "prompt", type: "STRING" },
      { name: "width", type: "INT" },
      { name: "height", type: "INT" },
    ],
    outputs: [
      { name: "positive", type: "CONDITIONING" },
      { name: "latent", type: "LATENT" },
    ],
    widgets: ["", 1344, 768, 124, "match"],
  });
  canvas.add(IDS.sampler, "KSamplerSelect", {
    outputs: [{ name: "SAMPLER", type: "SAMPLER" }],
    widgets: ["res_multistep"],
  });
  canvas.add(IDS.noise, "RandomNoise", {
    outputs: [{ name: "NOISE", type: "NOISE" }],
    widgets: [1, "randomize"],
  });
  canvas.add(IDS.advanced, "SamplerCustomAdvanced", {
    inputs: [
      { name: "noise", type: "NOISE" },
      { name: "guider", type: "GUIDER" },
      { name: "sampler", type: "SAMPLER" },
      { name: "sigmas", type: "SIGMAS" },
      { name: "latent_image", type: "LATENT" },
    ],
    outputs: [{ name: "output", type: "LATENT" }],
  });
  canvas.add(IDS.save, "SaveVideo", { widgets: ["video/out", "auto", "auto"] });
  canvas.connect(IDS.loader, 0, IDS.seat, "model");
  canvas.connect(IDS.loader, 0, IDS.modelSwitch, "on_false");
  canvas.connect(IDS.seat, 0, IDS.modelSwitch, "on_true");
  canvas.connect(IDS.boolean, 0, IDS.modelSwitch, "switch");
  canvas.connect(IDS.fullInt, 0, IDS.stepsSwitch, "on_false");
  canvas.connect(IDS.fastInt, 0, IDS.stepsSwitch, "on_true");
  canvas.connect(IDS.boolean, 0, IDS.stepsSwitch, "switch");
  canvas.connect(IDS.stepsSwitch, 0, IDS.scheduler, "steps");
  canvas.connect(IDS.modelSwitch, 0, IDS.guider, "model");
  canvas.connect(
    options.schedulerOnSwitch === true ? IDS.modelSwitch : IDS.loader,
    0,
    IDS.scheduler,
    "model",
  );
  canvas.connect(IDS.clip, 0, IDS.anchor, "clip");
  canvas.connect(IDS.selector, 0, IDS.anchor, "width");
  canvas.connect(IDS.selector, 1, IDS.anchor, "height");
  canvas.connect(IDS.anchor, 0, IDS.guider, "conditioning");
  canvas.connect(IDS.anchor, 1, IDS.advanced, "latent_image");
  canvas.connect(IDS.noise, 0, IDS.advanced, "noise");
  canvas.connect(IDS.guider, 0, IDS.advanced, "guider");
  canvas.connect(IDS.sampler, 0, IDS.advanced, "sampler");
  canvas.connect(IDS.scheduler, 0, IDS.advanced, "sigmas");
  return canvas;
}

export const addLora = (
  canvas: Canvas,
  id: number,
  name: string,
  strength: number,
  mode = 0,
): Json =>
  canvas.add(id, "LoraLoaderModelOnly", {
    inputs: [MODEL],
    outputs: [MODEL],
    widgets: [name, strength],
    mode,
  });

export const addShift = (
  canvas: Canvas,
  id: number,
  video: number,
  audio: number,
  mode = 0,
): Json =>
  canvas.add(id, "MiniMaxH3SigmaShift", {
    inputs: [MODEL],
    outputs: [MODEL],
    widgets: [video, audio],
    mode,
  });

/** Chain `ids` (already added, each with a `model` input) from `source` into `consumer`'s `model`. */
export function chain(
  canvas: Canvas,
  source: number,
  ids: readonly number[],
  consumer: number,
  consumerInput = "model",
): void {
  let previous = source;
  for (const id of ids) {
    canvas.connect(previous, 0, id, "model");
    previous = id;
  }
  canvas.connect(previous, 0, consumer, consumerInput);
}

/** The canvas the template is, as the workflow a user would save. */
export const workflowOf = (canvas: Canvas): Json => canvas.toWorkflow();
