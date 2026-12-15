// The graph that makes a text-only film's reference still, node for node as the study ran it.
import { describe, expect, it } from "vitest";
import members from "../../tests/fixtures/reference_still_members_v1.json";
import type { ReferenceStillRun } from "../src/contracts/productionPlanningCodec";
import {
  buildReferenceStillPrompt,
  referenceStillPromptAdmitted,
  type ReferenceStillAssets,
} from "../src/host/referenceStillGraph";

const run: ReferenceStillRun = members.still_run;
const fast: ReferenceStillAssets = {
  unet: "minimax_h3_fl2va.safetensors",
  textEncoder: "qwen3vl_minimax_h3.safetensors",
  videoVae: "minimax_h3_video_vae.safetensors",
  lora: "minimax_h3_fl2v_turbo.safetensors",
};
const standardRun: ReferenceStillRun = {
  ...run,
  fast_generation: false,
  steps: 30,
};
const standard: ReferenceStillAssets = { ...fast, lora: null };

type Prompt = ReturnType<typeof buildReferenceStillPrompt>;
const links = (prompt: Prompt) =>
  Object.values(prompt).flatMap((node) =>
    Object.values(node.inputs).filter(Array.isArray),
  );
const classes = (prompt: Prompt) =>
  Object.values(prompt)
    .map((node) => node.class_type)
    .sort();

describe("the reference still graph", () => {
  it("is the thirteen nodes and fourteen links of the study", () => {
    const prompt = buildReferenceStillPrompt(run, fast);
    expect(classes(prompt)).toEqual(
      [
        "BasicGuider",
        "BasicScheduler",
        "CLIPLoader",
        "KSamplerSelect",
        "LoraLoaderModelOnly",
        "MiniMaxH3SigmaShift",
        "PH3ImageConditioning",
        "RandomNoise",
        "SamplerCustomAdvanced",
        "SaveImage",
        "UNETLoader",
        "VAEDecode",
        "VAELoader",
      ].sort(),
    );
    expect(links(prompt)).toHaveLength(14);
  });

  it("carries the run's text, size, seed, steps and save prefix", () => {
    const prompt = buildReferenceStillPrompt(run, fast);
    // No image and no VAE on the conditioning node: it then reads the bare prompt.
    expect(prompt.h3?.inputs).toEqual({
      clip: ["c", 0],
      prompt: run.text,
      width: 864,
      height: 480,
    });
    expect(prompt.noise?.inputs).toEqual({ noise_seed: run.noise_seed });
    expect(prompt.sigmas?.inputs).toEqual({
      model: ["shift", 0],
      scheduler: "simple",
      steps: run.steps,
      denoise: 1,
    });
    expect(prompt.sampler?.inputs).toEqual({ sampler_name: "euler" });
    expect(prompt.shift?.inputs).toEqual({
      model: ["lora", 0],
      shift_video: 12,
      shift_audio: 3,
    });
    expect(prompt.save?.inputs).toEqual({
      images: ["decode", 0],
      filename_prefix: run.output_prefix,
    });
  });

  it("wires each output of the conditioning node to its own role", () => {
    const prompt = buildReferenceStillPrompt(run, fast);
    expect(prompt.guider?.inputs).toEqual({
      model: ["shift", 0],
      conditioning: ["h3", 0],
    });
    expect(prompt.sample?.inputs).toEqual({
      noise: ["noise", 0],
      guider: ["guider", 0],
      sampler: ["sampler", 0],
      sigmas: ["sigmas", 0],
      latent_image: ["h3", 1],
    });
  });

  it("loads the chosen files", () => {
    const prompt = buildReferenceStillPrompt(run, fast);
    expect(prompt.u?.inputs).toEqual({
      unet_name: fast.unet,
      weight_dtype: "default",
    });
    expect(prompt.lora?.inputs).toEqual({
      model: ["u", 0],
      lora_name: fast.lora,
      strength_model: 1,
    });
    expect(prompt.c?.inputs).toEqual({
      clip_name: fast.textEncoder,
      type: "minimax",
      device: "default",
    });
    expect(prompt.vae?.inputs).toEqual({ vae_name: fast.videoVae });
  });

  it("has no LoRA node with fast generation off", () => {
    const prompt = buildReferenceStillPrompt(standardRun, standard);
    expect(Object.keys(prompt)).toHaveLength(12);
    expect(links(prompt)).toHaveLength(13);
    expect(prompt.lora).toBeUndefined();
    expect(prompt.shift?.inputs.model).toEqual(["u", 0]);
    expect(prompt.sigmas?.inputs.steps).toBe(30);
  });

  it.each([
    ["a LoRA with fast generation off", standardRun, fast],
    ["no LoRA with fast generation on", run, standard],
    ["an unnamed file", run, { ...fast, unet: "" }],
  ] as const)("is not built with %s", (_name, still, assets) => {
    expect(() => buildReferenceStillPrompt(still, assets)).toThrow();
  });
});

describe("the admission of the still graph", () => {
  it.each([
    ["fast", run, fast],
    ["standard", standardRun, standard],
  ] as const)("admits the %s graph", (_name, still, assets) => {
    const prompt = buildReferenceStillPrompt(still, assets);
    expect(referenceStillPromptAdmitted(prompt, still, assets)).toBe(true);
  });

  type Mutable = Record<
    string,
    { class_type: string; inputs: Record<string, unknown> }
  >;
  const changed = (change: (prompt: Mutable) => unknown) => {
    const prompt = structuredClone(
      buildReferenceStillPrompt(run, fast),
    ) as Mutable;
    change(prompt);
    return prompt;
  };

  it.each([
    ["an extra node", (p: Mutable): unknown => (p.extra = p.save!)],
    ["a missing node", (p: Mutable): unknown => delete p.decode],
    [
      "an audio output",
      (p: Mutable): unknown =>
        (p.audio = {
          class_type: "SaveAudio",
          inputs: { audio: ["sample", 0] },
        }),
    ],
    [
      "a video sink",
      (p: Mutable): unknown => (p.save!.class_type = "SaveVideo"),
    ],
    [
      "an image on the conditioning node",
      (p: Mutable): unknown => (p.h3!.inputs.images = ["decode", 0]),
    ],
    [
      "a rewired latent",
      (p: Mutable): unknown => (p.sample!.inputs.latent_image = ["h3", 0]),
    ],
    [
      "other words",
      (p: Mutable): unknown => (p.h3!.inputs.prompt = "Something else."),
    ],
    [
      "another save prefix",
      (p: Mutable): unknown => (p.save!.inputs.filename_prefix = "x/still"),
    ],
    [
      "another model",
      (p: Mutable): unknown => (p.u!.inputs.unet_name = "other.safetensors"),
    ],
  ] as const)("refuses %s", (_name, change) => {
    expect(referenceStillPromptAdmitted(changed(change), run, fast)).toBe(
      false,
    );
  });

  it.each([null, [], "prompt", {}])("refuses %j", (value) => {
    expect(referenceStillPromptAdmitted(value, run, fast)).toBe(false);
  });
});
