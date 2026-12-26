import { describe, expect, it } from "vitest";

import { PLAIN_REASON_TABLES } from "../src/components/plainReasons";
import { readCanvasModelPatches } from "../src/host/canvasModelPatches";
import { readGenerationCanvas } from "../src/host/generationCanvas";
import {
  MAX_MODEL_PATCHES,
  type ModelPatch,
} from "../src/host/canvasModelPatchesWire";
import type { GenerationCanvasRefusal } from "../src/host/generationCanvas";
import { sequenceDiagnosticFailure } from "../src/host/managedSequenceDiagnostics";
import {
  bypassLightningLora,
  lightningLoraSeat,
} from "../src/host/templateAcceleration";
import { writeModelPatches } from "../src/host/templateModelPatches";
import { MODE_TEMPLATE, type Json } from "../src/host/templateGraphTopology";
import {
  Canvas,
  IDS,
  addLora,
  addShift,
  chain,
  templateCanvas,
  workflowOf,
} from "./support/patchCanvasFixture";

const TARGET = "reference_to_video";
const read = (canvas: Canvas, hostLoras?: readonly string[]) =>
  readCanvasModelPatches(
    workflowOf(canvas),
    workflowOf(templateCanvas()),
    TARGET,
    hostLoras,
  );
const lora = (name: string, strength = 1) => ({
  kind: "lora",
  lora_name: name,
  strength_model: strength,
});
const shift = (video: number, audio: number) => ({
  kind: "sigma_shift",
  shift_video: video,
  shift_audio: audio,
});
const refusal = (failure: string, failureNode: string | null) => ({
  status: "refused",
  failure,
  failureNode,
});

/** The switch's output goes through `ids` before the guider takes it. */
function after(canvas: Canvas, ids: readonly number[]): void {
  chain(canvas, IDS.modelSwitch, ids, IDS.guider);
}

describe("a canvas with no added node", () => {
  it("reads no patch and no refusal", () => {
    expect(read(templateCanvas())).toEqual({
      status: "ready",
      patches: [],
      schedulerPatches: 0,
    });
  });

  it("is also untouched when the frame families feed the scheduler from the switch", () => {
    const canvas = templateCanvas({ schedulerOnSwitch: true });

    expect(
      readCanvasModelPatches(
        workflowOf(canvas),
        workflowOf(templateCanvas({ schedulerOnSwitch: true })),
        TARGET,
      ),
    ).toMatchObject({ status: "ready", patches: [] });
  });

  it("ignores a note that feeds nothing and a bypassed node off the generation path", () => {
    const canvas = templateCanvas();
    canvas.add(IDS.note, "Note");
    addLora(canvas, 60, "loose.safetensors", 1, 4);

    expect(read(canvas)).toMatchObject({ status: "ready", patches: [] });
  });
});

describe("the patches a user added after the switch", () => {
  it("carries a second LoRA with the user's values", () => {
    const canvas = templateCanvas();
    addLora(canvas, 50, "style.safetensors", 0.65);
    after(canvas, [50]);

    expect(read(canvas, ["style.safetensors"])).toEqual({
      status: "ready",
      patches: [lora("style.safetensors", 0.65)],
      schedulerPatches: 0,
    });
  });

  it("carries a sigma shift", () => {
    const canvas = templateCanvas();
    addShift(canvas, 51, 9, 2.5);
    after(canvas, [51]);

    expect(read(canvas)).toMatchObject({ patches: [shift(9, 2.5)] });
  });

  it("keeps the canvas order, upstream to downstream, whichever way the user chained them", () => {
    for (const order of [
      [50, 51],
      [51, 50],
    ]) {
      const canvas = templateCanvas();
      addLora(canvas, 50, "style.safetensors", 0.65);
      addShift(canvas, 51, 9, 2.5);
      after(canvas, order);

      expect(read(canvas)).toMatchObject({
        patches: order.map((id) =>
          id === 50 ? lora("style.safetensors", 0.65) : shift(9, 2.5),
        ),
      });
    }
  });

  it("reads a patch placed upstream of the switch's fork, once, in both modes", () => {
    const canvas = templateCanvas();
    addLora(canvas, 52, "style.safetensors", 0.5);
    canvas.connect(IDS.loader, 0, 52, "model");
    canvas.connect(52, 0, IDS.seat, "model");
    canvas.connect(52, 0, IDS.modelSwitch, "on_false");

    expect(read(canvas)).toMatchObject({
      status: "ready",
      patches: [lora("style.safetensors", 0.5)],
      schedulerPatches: 0,
    });
  });

  it("treats a bypassed added node as absent, as a single generation does", () => {
    const canvas = templateCanvas();
    addLora(canvas, 50, "style.safetensors", 0.65, 4);
    addShift(canvas, 51, 9, 2.5);
    after(canvas, [50, 51]);

    expect(read(canvas)).toMatchObject({ patches: [shift(9, 2.5)] });
  });

  it("reads the value a subgraph instance promotes over the inner node's own", () => {
    const canvas = templateCanvas();
    const instance = canvas.add(90, "wrapped-patch-subgraph", {
      inputs: [
        { name: "model", type: "MODEL" },
        { name: "lora_name", type: "COMBO", widget: true },
        { name: "strength_model", type: "FLOAT", widget: true },
      ],
      outputs: [{ name: "MODEL", type: "MODEL" }],
      widgets: [null, "promoted.safetensors", 0.25],
    });
    expect(instance).toBeDefined();
    after(canvas, [90]);
    const edge = (
      id: number,
      from: number,
      slot: number,
      to: number,
      input: number,
    ) => ({
      id,
      origin_id: from,
      origin_slot: slot,
      target_id: to,
      target_slot: input,
      type: "MODEL",
    });
    const definition: Json = {
      id: "wrapped-patch-subgraph",
      inputNode: { id: -10 },
      outputNode: { id: -20 },
      inputs: [
        { name: "model", type: "MODEL" },
        { name: "lora_name", type: "COMBO" },
        { name: "strength_model", type: "FLOAT" },
      ],
      outputs: [{ name: "MODEL", type: "MODEL" }],
      nodes: [
        {
          id: 1,
          type: "LoraLoaderModelOnly",
          mode: 0,
          inputs: [
            { name: "model", type: "MODEL", link: 1 },
            {
              name: "lora_name",
              type: "COMBO",
              link: 2,
              widget: { name: "lora_name" },
            },
            {
              name: "strength_model",
              type: "FLOAT",
              link: 3,
              widget: { name: "strength_model" },
            },
          ],
          outputs: [{ name: "MODEL", type: "MODEL", links: [4] }],
          widgets_values: ["stale-inner.safetensors", 1],
        },
      ],
      links: [
        edge(1, -10, 0, 1, 0),
        edge(2, -10, 1, 1, 1),
        edge(3, -10, 2, 1, 2),
        edge(4, 1, 0, -20, 0),
      ],
    };
    const workflow = canvas.toWorkflow({
      definitions: { subgraphs: [definition] },
    });

    expect(
      readCanvasModelPatches(workflow, workflowOf(templateCanvas()), TARGET),
    ).toEqual({
      status: "ready",
      patches: [lora("promoted.safetensors", 0.25)],
      schedulerPatches: 0,
    });
  });
});

describe("what the canvas's scheduler passes through", () => {
  it("counts the leading patches the scheduler also takes", () => {
    const canvas = templateCanvas();
    addLora(canvas, 50, "style.safetensors", 0.65);
    addShift(canvas, 51, 9, 2.5);
    after(canvas, [50, 51]);
    canvas.connect(50, 0, IDS.scheduler, "model");

    expect(read(canvas)).toMatchObject({
      patches: [lora("style.safetensors", 0.65), shift(9, 2.5)],
      schedulerPatches: 1,
    });
  });

  it("counts every patch when the scheduler takes the last one's output", () => {
    const canvas = templateCanvas();
    addLora(canvas, 50, "style.safetensors", 0.65);
    addShift(canvas, 51, 9, 2.5);
    after(canvas, [50, 51]);
    canvas.connect(51, 0, IDS.scheduler, "model");

    expect(read(canvas)).toMatchObject({ schedulerPatches: 2 });
  });

  it("refuses a patch that only the scheduler uses", () => {
    const canvas = templateCanvas();
    addShift(canvas, 53, 3, 3);
    canvas.connect(IDS.loader, 0, 53, "model");
    canvas.connect(53, 0, IDS.scheduler, "model");

    expect(read(canvas)).toEqual(
      refusal("canvas_node_unsupported", "MiniMaxH3SigmaShift"),
    );
  });
});

/** Puts a Reroute on the link that enters `to`'s `input`. */
function reroute(canvas: Canvas, id: number, to: number, input: string): void {
  const target = canvas.node(to);
  const port = (target.inputs as Json[]).find((row) => row.name === input)!;
  const link = (canvas.links as unknown[][]).find(
    (row) => row[0] === port.link,
  )!;
  const [, from, slot, , , type] = link as [
    number,
    number,
    number,
    number,
    number,
    string,
  ];
  canvas.add(id, "Reroute", {
    inputs: [{ name: "", type: "*" }],
    outputs: [{ name: "", type }],
  });
  canvas.connect(from, slot, id, "");
  canvas.connect(id, 0, to, input);
}

describe("a Reroute is a wire", () => {
  it("is passed through on a model link between the loader and the switch", () => {
    const canvas = templateCanvas();
    reroute(canvas, 70, IDS.modelSwitch, "on_false");

    expect(read(canvas)).toEqual({
      status: "ready",
      patches: [],
      schedulerPatches: 0,
    });
  });

  it("keeps a user's LoRA carried when it sits before a Reroute, two in a row", () => {
    const canvas = templateCanvas();
    addLora(canvas, 50, "style.safetensors", 0.65);
    addShift(canvas, 51, 9, 2.5);
    after(canvas, [50, 51]);
    reroute(canvas, 70, 51, "model");
    reroute(canvas, 71, IDS.guider, "model");
    reroute(canvas, 72, IDS.guider, "model");

    expect(read(canvas)).toEqual({
      status: "ready",
      patches: [lora("style.safetensors", 0.65), shift(9, 2.5)],
      schedulerPatches: 0,
    });
  });

  it.each([
    ["a conditioning link", IDS.guider, "conditioning"],
    ["a latent link", IDS.advanced, "latent_image"],
  ])("is passed through on %s", (_label, to, input) => {
    const canvas = templateCanvas();
    reroute(canvas, 70, to, input);

    expect(read(canvas)).toMatchObject({ status: "ready", patches: [] });
  });

  it("is passed through inside a subgraph, on the way in and on the way out", () => {
    const canvas = templateCanvas();
    canvas.add(90, "wrapped-patch-subgraph", {
      inputs: [MODEL_PORT],
      outputs: [MODEL_PORT],
    });
    after(canvas, [90]);
    const edge = (id: number, from: number, to: number) => ({
      id,
      origin_id: from,
      origin_slot: 0,
      target_id: to,
      target_slot: 0,
      type: "MODEL",
    });
    const wire = (id: number, from: number, to: number) => ({
      id,
      type: "Reroute",
      mode: 0,
      inputs: [{ name: "", type: "*", link: from }],
      outputs: [{ name: "", type: "MODEL", links: [to] }],
    });
    const definition: Json = {
      id: "wrapped-patch-subgraph",
      inputNode: { id: -10 },
      outputNode: { id: -20 },
      inputs: [{ name: "model", type: "MODEL" }],
      outputs: [{ name: "MODEL", type: "MODEL" }],
      nodes: [
        wire(2, 1, 2),
        {
          id: 1,
          type: "LoraLoaderModelOnly",
          mode: 0,
          inputs: [{ name: "model", type: "MODEL", link: 2 }],
          outputs: [{ name: "MODEL", type: "MODEL", links: [3] }],
          widgets_values: ["style.safetensors", 0.65],
        },
        wire(3, 3, 4),
      ],
      links: [edge(1, -10, 2), edge(2, 2, 1), edge(3, 1, 3), edge(4, 3, -20)],
    };

    expect(
      readCanvasModelPatches(
        canvas.toWorkflow({ definitions: { subgraphs: [definition] } }),
        workflowOf(templateCanvas()),
        TARGET,
      ),
    ).toEqual({
      status: "ready",
      patches: [lora("style.safetensors", 0.65)],
      schedulerPatches: 0,
    });
  });

  it("is passed through on the CLIP wire", () => {
    const canvas = templateCanvas();
    reroute(canvas, 70, IDS.anchor, "clip");

    expect(read(canvas)).toMatchObject({ status: "ready", patches: [] });
  });

  it("is passed through on the VAE wire", () => {
    const withVae = (canvas: Canvas): Canvas => {
      canvas.add(82, "VAELoader", { outputs: [{ name: "VAE", type: "VAE" }] });
      (canvas.node(IDS.anchor).inputs as Json[]).push({
        name: "vae",
        type: "VAE",
        link: null,
      });
      canvas.connect(82, 0, IDS.anchor, "vae");
      return canvas;
    };
    const canvas = withVae(templateCanvas());
    reroute(canvas, 70, IDS.anchor, "vae");

    expect(
      readCanvasModelPatches(
        workflowOf(canvas),
        workflowOf(withVae(templateCanvas())),
        TARGET,
      ),
    ).toMatchObject({ status: "ready", patches: [] });
  });

  // The reader of the run's own values does not look through a wire node, as 1.4.9 did not: only the
  // classification of the other nodes does.
  it.each([
    ["the width", IDS.anchor, "width", "canvas_size_unreadable"],
    ["the sigmas", IDS.advanced, "sigmas", "canvas_sampling_unreadable"],
  ])(
    "leaves the older refusal of a Reroute on %s as it was",
    async (_label, to, input, failure) => {
      const canvas = templateCanvas();
      reroute(canvas, 70, to, input);

      expect(
        await readGenerationCanvas(
          { status: "ready", value: workflowOf(canvas) },
          { taskMode: "ref2va", continuousJoins: false },
          async () => workflowOf(templateCanvas()),
        ),
      ).toEqual(refusal(failure, "Reroute"));
    },
  );

  it("does not hide an unsupported node behind it", () => {
    const canvas = templateCanvas();
    canvas.add(55, "LoraLoader", {
      inputs: [MODEL_PORT],
      outputs: [MODEL_PORT],
    });
    canvas.connect(IDS.modelSwitch, 0, 55, "model");
    canvas.connect(55, 0, IDS.guider, "model");
    reroute(canvas, 70, IDS.guider, "model");

    expect(read(canvas)).toEqual(
      refusal("canvas_node_unsupported", "LoraLoader"),
    );
  });
});

describe("what a longer video refuses, naming the node class", () => {
  it("refuses a muted added node, which a single generation would drop from the prompt", () => {
    const canvas = templateCanvas();
    addLora(canvas, 50, "style.safetensors", 0.65, 2);
    after(canvas, [50]);

    expect(read(canvas)).toEqual(
      refusal("canvas_node_unsupported", "LoraLoaderModelOnly"),
    );
  });

  /** A muted node on a new input of `to`, as a user parks a picture or a text they do not use. */
  function parked(
    canvas: Canvas,
    type: string,
    outType: string,
    to: number,
    input: string,
  ): void {
    canvas.add(80, type, {
      outputs: [{ name: outType, type: outType }],
      mode: 2,
    });
    (canvas.node(to).inputs as Json[]).push({
      name: input,
      type: outType,
      link: null,
    });
    canvas.connect(80, 0, to, input);
  }

  it.each([
    ["a reference picture", "LoadImage", "IMAGE", "ref_images.ref_image_0"],
    ["a prompt text", "PrimitiveStringMultiline", "STRING", "prompt"],
  ])(
    "reads past a muted node that only feeds %s",
    (_label, type, outType, input) => {
      const canvas = templateCanvas();
      parked(canvas, type, outType, IDS.anchor, input);

      expect(read(canvas)).toMatchObject({ status: "ready", patches: [] });
    },
  );

  it("refuses a muted node that something else also reads", () => {
    const canvas = templateCanvas();
    parked(canvas, "LoadImage", "IMAGE", IDS.anchor, "ref_images.ref_image_0");
    (canvas.node(IDS.guider).inputs as Json[]).push({
      name: "image",
      type: "IMAGE",
      link: null,
    });
    canvas.connect(80, 0, IDS.guider, "image");

    expect(read(canvas)).toEqual(
      refusal("canvas_node_unsupported", "LoadImage"),
    );
  });

  it.each([
    ["a LoRA on the standard branch alone", "standard"],
    ["a LoRA between the Lightning loader and the switch", "lightning"],
    ["a LoRA ahead of the Lightning loader", "ahead"],
  ])("refuses %s", (_label, place) => {
    const canvas = templateCanvas();
    addLora(canvas, 54, "style.safetensors", 0.5);
    if (place === "standard") {
      canvas.connect(IDS.loader, 0, 54, "model");
      canvas.connect(54, 0, IDS.modelSwitch, "on_false");
    } else if (place === "lightning") {
      canvas.connect(IDS.seat, 0, 54, "model");
      canvas.connect(54, 0, IDS.modelSwitch, "on_true");
    } else {
      canvas.connect(IDS.loader, 0, 54, "model");
      canvas.connect(54, 0, IDS.seat, "model");
    }

    expect(read(canvas)).toEqual(
      refusal("canvas_node_unsupported", "LoraLoaderModelOnly"),
    );
  });

  it.each([
    ["the model path", "LoraLoader"],
    ["the conditioning path", "ConditioningSetAreaStrength"],
    ["the latent path", "LatentUpscaleBy"],
  ])("refuses an unsupported node on %s", (label, type) => {
    const canvas = templateCanvas();
    if (label === "the model path") {
      canvas.add(55, type, { inputs: [MODEL_PORT], outputs: [MODEL_PORT] });
      after(canvas, [55]);
    } else if (label === "the conditioning path") {
      canvas.add(55, type, {
        inputs: [{ name: "conditioning", type: "CONDITIONING" }],
        outputs: [{ name: "CONDITIONING", type: "CONDITIONING" }],
      });
      canvas.connect(IDS.anchor, 0, 55, "conditioning");
      canvas.connect(55, 0, IDS.guider, "conditioning");
    } else {
      canvas.add(55, type, {
        inputs: [{ name: "samples", type: "LATENT" }],
        outputs: [{ name: "LATENT", type: "LATENT" }],
      });
      canvas.connect(IDS.anchor, 1, 55, "samples");
      canvas.connect(55, 0, IDS.advanced, "latent_image");
    }

    expect(read(canvas)).toEqual(refusal("canvas_node_unsupported", type));
  });

  it("replaces, and does not refuse, a node that only feeds the prompt text", () => {
    const canvas = templateCanvas();
    canvas.add(56, "PrimitiveStringMultiline", {
      outputs: [{ name: "STRING", type: "STRING" }],
      widgets: ["a prompt the product replaces"],
    });
    canvas.connect(56, 0, IDS.anchor, "prompt");

    expect(read(canvas)).toMatchObject({ status: "ready", patches: [] });
  });

  it("refuses a node that feeds the anchor by an input other than the prompt text", () => {
    const canvas = templateCanvas();
    canvas.add(57, "CLIPSetLastLayer", {
      inputs: [{ name: "clip", type: "CLIP" }],
      outputs: [{ name: "CLIP", type: "CLIP" }],
      widgets: [-2],
    });
    canvas.connect(IDS.clip, 0, 57, "clip");
    canvas.connect(57, 0, IDS.anchor, "clip");

    expect(read(canvas)).toEqual(
      refusal("canvas_node_unsupported", "CLIPSetLastLayer"),
    );
  });

  it("refuses the same node when it also feeds another input", () => {
    const canvas = templateCanvas();
    canvas.add(56, "PrimitiveStringMultiline", {
      outputs: [{ name: "STRING", type: "STRING" }],
      widgets: ["text"],
    });
    canvas.connect(56, 0, IDS.anchor, "prompt");
    canvas.connect(56, 0, IDS.guider, "conditioning");

    expect(read(canvas)).toEqual(
      refusal("canvas_node_unsupported", "PrimitiveStringMultiline"),
    );
  });
});

describe("the budget, the count and the host's list", () => {
  it(`refuses more than ${MAX_MODEL_PATCHES} patches`, () => {
    const canvas = templateCanvas();
    const ids = [50, 51, 52, 53, 54];
    for (const id of ids) addShift(canvas, id, 1, 1);
    after(canvas, ids);

    expect(read(canvas)).toEqual(
      refusal("canvas_model_patches_too_many", null),
    );
  });

  it("accepts four patches", () => {
    const canvas = templateCanvas();
    const ids = [50, 51, 52, 53];
    for (const id of ids) addShift(canvas, id, 1, 1);
    after(canvas, ids);

    expect(read(canvas)).toMatchObject({ status: "ready" });
  });

  it("refuses a list over the byte budget even when every name is allowed alone", () => {
    const canvas = templateCanvas();
    const names = ["a", "b"].map(
      (letter) => `${letter.repeat(2600)}.safetensors`,
    );
    addLora(canvas, 50, names[0]!, 1);
    addLora(canvas, 51, names[1]!, 1);
    after(canvas, [50, 51]);

    expect(read(canvas, names)).toEqual(
      refusal("canvas_model_patches_too_many", null),
    );
  });

  it("accepts the longest single name alone", () => {
    const canvas = templateCanvas();
    const name = `${"a".repeat(4096 - ".safetensors".length)}.safetensors`;
    addLora(canvas, 50, name, 1);
    after(canvas, [50]);

    expect(read(canvas, [name])).toMatchObject({ status: "ready" });
  });

  it.each([
    [
      "a file the host does not list",
      "missing.safetensors",
      ["other.safetensors"],
    ],
    ["a name outside Unicode form C", "cafe\u0301.safetensors", undefined],
    ["a name with a lone surrogate", "a\ud800b.safetensors", undefined],
    ["a name with a leading separator", "/style.safetensors", undefined],
    ["a name of 4,097 characters", `${"a".repeat(4097)}`, undefined],
  ])(
    "refuses %s with the file reason, without naming it",
    (_label, name, listed) => {
      const canvas = templateCanvas();
      addLora(canvas, 50, name, 1);
      after(canvas, [50]);
      const reading = read(canvas, listed);

      expect(reading).toEqual(
        refusal("canvas_model_patch_file_unavailable", "LoraLoaderModelOnly"),
      );
      expect(JSON.stringify(reading)).not.toContain(name.slice(0, 8));
    },
  );

  it("does not check the host's list when it could not be read", () => {
    const canvas = templateCanvas();
    addLora(canvas, 50, "style.safetensors", 1);
    after(canvas, [50]);

    expect(read(canvas, undefined)).toMatchObject({ status: "ready" });
  });

  it.each([
    ["a strength above 100", () => lorAt(100.5)],
    ["a strength that is not a number", () => lorAt("1")],
    ["a shift below 0.01", () => shiftAt(0.005, 1)],
    ["a shift above 100", () => shiftAt(1, 101)],
  ])("refuses %s as a node it cannot carry", (_label, build) => {
    const canvas = build();

    expect(read(canvas, ["style.safetensors"])).toMatchObject({
      status: "refused",
      failure: "canvas_node_unsupported",
    });
  });
});

const MODEL_PORT = { name: "model", type: "MODEL" } as const;

function lorAt(strength: unknown): Canvas {
  const canvas = templateCanvas();
  addLora(canvas, 50, "style.safetensors", strength as number);
  after(canvas, [50]);
  return canvas;
}

function shiftAt(video: number, audio: number): Canvas {
  const canvas = templateCanvas();
  addShift(canvas, 51, video, audio);
  after(canvas, [51]);
  return canvas;
}

describe("the refusal vocabulary", () => {
  const CANVAS_CODES: readonly GenerationCanvasRefusal[] = [
    "canvas_node_unsupported",
    "canvas_model_patches_too_many",
    "canvas_model_patch_file_unavailable",
  ];
  // The duplicate is decided where one segment is materialized, never when Generate reads the canvas.
  const CODES: readonly string[] = [
    ...CANVAS_CODES,
    "canvas_model_patch_duplicate",
  ];

  it.each(CODES)(
    "%s is a diagnostic code and has a sentence in every locale",
    (code) => {
      expect(sequenceDiagnosticFailure(code)).toBe(code);
      for (const locale of ["en", "zh-TW", "zh-CN"] as const) {
        const sentence = PLAIN_REASON_TABLES[locale].sequence.codes[code];

        expect(sentence, `${locale} ${code}`).toBeTruthy();
        expect(sentence).not.toBe(
          PLAIN_REASON_TABLES[locale].sequence.fallback,
        );
      }
    },
  );

  it("names the node class only where the sentence has a place for it", () => {
    for (const locale of ["en", "zh-TW", "zh-CN"] as const) {
      const codes = PLAIN_REASON_TABLES[locale].sequence.codes;

      expect(codes.canvas_node_unsupported).toContain("{node}");
      expect(codes.canvas_model_patches_too_many).not.toContain("{node}");
      expect(codes.canvas_model_patch_file_unavailable).not.toContain("{node}");
      expect(codes.canvas_model_patch_duplicate).not.toContain("{node}");
    }
  });
});

describe("the canvas a longer video starts from", () => {
  const start = (canvas: Canvas, hostLoras?: readonly string[]) =>
    readGenerationCanvas(
      { status: "ready", value: workflowOf(canvas) },
      { taskMode: "ref2va", continuousJoins: false, hostLoras },
      async (name) => {
        expect(Object.values(MODE_TEMPLATE)).toContain(name);
        return workflowOf(templateCanvas());
      },
    );

  it("adds the patches to the values the run starts with", async () => {
    const canvas = templateCanvas();
    addLora(canvas, 50, "style.safetensors", 0.65);
    after(canvas, [50]);
    canvas.connect(50, 0, IDS.scheduler, "model");

    await expect(start(canvas, ["style.safetensors"])).resolves.toMatchObject({
      status: "ready",
      values: {
        model_patches: [lora("style.safetensors", 0.65)],
        scheduler_patches: 1,
      },
    });
  });

  it("leaves a canvas without added nodes exactly as it was read before", async () => {
    const reading = await start(templateCanvas());

    expect(reading.status).toBe("ready");
    if (reading.status === "ready") {
      expect(Object.keys(reading.values)).not.toContain("model_patches");
      expect(Object.keys(reading.values)).not.toContain("scheduler_patches");
    }
  });

  it("refuses before anything is queued, naming the class", async () => {
    const canvas = templateCanvas();
    canvas.add(55, "LoraLoader", {
      inputs: [MODEL_PORT],
      outputs: [MODEL_PORT],
    });
    after(canvas, [55]);

    await expect(start(canvas)).resolves.toEqual({
      status: "refused",
      failure: "canvas_node_unsupported",
      failureNode: "LoraLoader",
    });
  });
});

/** The Lightning loader taken off the canvas; `on_true` reads the raw model. */
function removeLoader(canvas: Canvas): void {
  canvas.connect(IDS.loader, 0, IDS.modelSwitch, "on_true");
  const at = canvas.links.findIndex(
    (row) => (row as unknown[])[3] === IDS.seat,
  );
  const [gone] = canvas.links.splice(at, 1) as unknown[][];
  const source = (canvas.node(IDS.loader).outputs as Json[])[0]!;
  source.links = (source.links as number[]).filter((id) => id !== gone![0]);
  canvas.nodes.splice(canvas.nodes.indexOf(canvas.node(IDS.seat)), 1);
}

const WITHOUT_LOADER: Readonly<Record<string, (canvas: Canvas) => void>> = {
  bypassed: (canvas) => {
    canvas.node(IDS.seat).mode = 4;
  },
  removed: removeLoader,
};

// The host validates every loader of a prompt, so on a system without the
// fast-generation file the product bypasses the template's Lightning loader on
// every run, and a user can remove it too. A LoRA the user adds must never be
// taken for that loader and left out of the film without a word.
describe.each([
  ["the reference family", {}],
  ["the frame families", { schedulerOnSwitch: true }],
])("an added LoRA on a canvas of %s", (_family, options) => {
  const HOST = ["style.safetensors", "early.safetensors"];
  const served = () => workflowOf(templateCanvas(options));
  const readServed = (workflow: Json) =>
    readCanvasModelPatches(workflow, served(), TARGET, HOST);
  /** The frame families' scheduler reads the switch: it takes an early patch. */
  const early = "schedulerOnSwitch" in options ? 1 : 0;

  it.each(Object.keys(WITHOUT_LOADER))(
    "is carried from after the switch with the loader %s",
    (how) => {
      const canvas = templateCanvas(options);
      WITHOUT_LOADER[how]!(canvas);
      addLora(canvas, 50, "style.safetensors", 0.65);
      after(canvas, [50]);

      expect(readServed(workflowOf(canvas))).toEqual({
        status: "ready",
        patches: [lora("style.safetensors", 0.65)],
        schedulerPatches: 0,
      });
    },
  );

  it.each(Object.keys(WITHOUT_LOADER))(
    "is carried from before the fork with the loader %s",
    (how) => {
      const canvas = templateCanvas(options);
      WITHOUT_LOADER[how]!(canvas);
      addLora(canvas, 52, "early.safetensors", 0.5);
      canvas.connect(IDS.loader, 0, 52, "model");
      canvas.connect(52, 0, IDS.modelSwitch, "on_false");
      if (how === "removed") canvas.connect(52, 0, IDS.modelSwitch, "on_true");
      else canvas.connect(52, 0, IDS.seat, "model");

      expect(readServed(workflowOf(canvas))).toEqual({
        status: "ready",
        patches: [lora("early.safetensors", 0.5)],
        schedulerPatches: early,
      });
    },
  );

  it("is carried from before the fork and after the switch at once", () => {
    const canvas = templateCanvas(options);
    addLora(canvas, 52, "early.safetensors", 0.5);
    canvas.connect(IDS.loader, 0, 52, "model");
    canvas.connect(52, 0, IDS.seat, "model");
    canvas.connect(52, 0, IDS.modelSwitch, "on_false");
    addLora(canvas, 50, "style.safetensors", 0.65);
    after(canvas, [50]);

    expect(readServed(workflowOf(canvas))).toEqual({
      status: "ready",
      patches: [
        lora("early.safetensors", 0.5),
        lora("style.safetensors", 0.65),
      ],
      schedulerPatches: early,
    });
  });

  it("is read again from the canvas a film left without the loader", () => {
    const style: ModelPatch = {
      kind: "lora",
      lora_name: "style.safetensors",
      strength_model: 0.65,
    };
    const left = writeModelPatches(bypassLightningLora(served()), {
      patches: [style],
      schedulerPatches: 0,
      hostLoras: HOST,
    });
    // Guard against a vacuous pass: the product's own bypass took effect.
    expect(
      (left.nodes as Json[]).find((node) => node.id === IDS.seat)!.mode,
    ).toBe(4);

    expect(readServed(left)).toEqual({
      status: "ready",
      patches: [style],
      schedulerPatches: 0,
    });
  });

  it.each(Object.keys(WITHOUT_LOADER))(
    "gives no patch and no refusal with the loader %s and nothing added",
    (how) => {
      const canvas = templateCanvas(options);
      WITHOUT_LOADER[how]!(canvas);

      expect(readServed(workflowOf(canvas))).toEqual({
        status: "ready",
        patches: [],
        schedulerPatches: 0,
      });
    },
  );

  // A user who switches an own LoRA off by bypassing it has added nothing.
  it.each(["between the loader and the switch", "ahead of the loader"])(
    "is not missed, and nothing is refused, when bypassed %s",
    (place) => {
      const canvas = templateCanvas(options);
      addLora(canvas, 54, "style.safetensors", 0.5, 4);
      if (place === "ahead of the loader") {
        canvas.connect(IDS.loader, 0, 54, "model");
        canvas.connect(54, 0, IDS.seat, "model");
      } else {
        canvas.connect(IDS.seat, 0, 54, "model");
        canvas.connect(54, 0, IDS.modelSwitch, "on_true");
      }

      expect(readServed(workflowOf(canvas))).toEqual({
        status: "ready",
        patches: [],
        schedulerPatches: 0,
      });
    },
  );
});

/** The step count typed into the scheduler: no switch structure is recognized any more. */
function typeSteps(canvas: Canvas): void {
  const steps = (canvas.node(IDS.scheduler).inputs as Json[]).find(
    (row) => row.name === "steps",
  )!;
  const at = canvas.links.findIndex(
    (row) => (row as unknown[])[0] === steps.link,
  );
  canvas.links.splice(at, 1);
  steps.link = null;
  (canvas.node(IDS.stepsSwitch).outputs as Json[])[0]!.links = [];
}

describe("the loader's place when the canvas is not the served shape", () => {
  const HOST = ["style.safetensors", "early.safetensors", "turbo.safetensors"];
  const STYLE = lora("style.safetensors", 0.65);

  it("keeps the template's loader when the matcher no longer finds the switch", () => {
    const canvas = templateCanvas();
    typeSteps(canvas);
    // Guard against a vacuous pass: the matcher really does not know this canvas.
    expect(lightningLoraSeat(workflowOf(canvas))).toBeUndefined();
    expect(read(canvas, HOST)).toMatchObject({ status: "ready", patches: [] });

    addLora(canvas, 50, "style.safetensors", 0.65);
    after(canvas, [50]);
    expect(read(canvas, HOST)).toMatchObject({
      status: "ready",
      patches: [STYLE],
    });
  });

  it.each(["alone", "with a LoRA after the switch"])(
    "refuses a LoRA stacked on the bypassed loader, %s",
    (also) => {
      const canvas = templateCanvas();
      canvas.node(IDS.seat).mode = 4;
      addLora(canvas, 54, "early.safetensors", 0.5);
      canvas.connect(IDS.seat, 0, 54, "model");
      canvas.connect(54, 0, IDS.modelSwitch, "on_true");
      if (also !== "alone") {
        addLora(canvas, 50, "style.safetensors", 0.65);
        after(canvas, [50]);
      }

      expect(read(canvas, HOST)).toEqual(
        refusal("canvas_node_unsupported", "LoraLoaderModelOnly"),
      );
    },
  );

  it.each(["ahead of it", "behind a Reroute after it"])(
    "refuses a LoRA on the branch of the bypassed loader, %s",
    (where) => {
      const canvas = templateCanvas();
      canvas.node(IDS.seat).mode = 4;
      addLora(canvas, 54, "early.safetensors", 0.5);
      if (where === "ahead of it") {
        canvas.connect(IDS.loader, 0, 54, "model");
        canvas.connect(54, 0, IDS.seat, "model");
      } else {
        canvas.add(60, "Reroute", {
          inputs: [{ name: "", type: "*" }],
          outputs: [{ name: "", type: "MODEL" }],
        });
        canvas.connect(IDS.seat, 0, 60, "");
        canvas.connect(60, 0, 54, "model");
        canvas.connect(54, 0, IDS.modelSwitch, "on_true");
      }

      expect(read(canvas, HOST)).toEqual(
        refusal("canvas_node_unsupported", "LoraLoaderModelOnly"),
      );
    },
  );

  it("keeps the active loader the template's own, a bypassed copy ahead of it", () => {
    const canvas = templateCanvas();
    addLora(canvas, 54, "turbo.safetensors", 1, 4);
    canvas.connect(IDS.loader, 0, 54, "model");
    canvas.connect(54, 0, IDS.seat, "model");

    expect(read(canvas, HOST)).toMatchObject({ status: "ready", patches: [] });
  });

  it.each([[[50]], [[52, 50]]])(
    "carries the loaders of a canvas without a switch: %j",
    (ids) => {
      const canvas = templateCanvas();
      addLora(canvas, 50, "style.safetensors", 0.65);
      addLora(canvas, 52, "early.safetensors", 0.5);
      chain(canvas, IDS.loader, ids, IDS.guider);
      canvas.connect(ids[ids.length - 1]!, 0, IDS.scheduler, "model");

      expect(read(canvas, HOST)).toEqual({
        status: "ready",
        patches: ids.map((id) =>
          id === 50 ? STYLE : lora("early.safetensors", 0.5),
        ),
        schedulerPatches: ids.length,
      });
    },
  );

  it("carries the fast loader itself as an added one once the switch is gone", () => {
    const canvas = templateCanvas();
    canvas.connect(IDS.seat, 0, IDS.guider, "model");

    expect(read(canvas, HOST)).toMatchObject({
      status: "ready",
      patches: [lora("turbo.safetensors", 1)],
    });
  });
});
