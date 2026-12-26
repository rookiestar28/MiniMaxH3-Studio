// The transition graph: built from the server's run, and nothing else is admitted.
import { describe, expect, it } from "vitest";

import wire from "../../tests/fixtures/clip_transition_wire_v1.json";
import { decodeClipTransitionAnswer } from "../src/contracts/clipTransitionCodec";
import {
  buildClipTransitionPrompt,
  CLIP_TRANSITION_SAVE_NODE,
  clipTransitionPromptAdmitted,
  type ClipTransitionAssets,
} from "../src/host/clipTransitionGraph";

const answer = decodeClipTransitionAnswer(wire.answers.run);
if (answer.outcome !== "run") throw new Error(answer.outcome);
// The wire's example: fast generation, sound on the left, a silent right window.
const run = answer.run;
const assets: ClipTransitionAssets = {
  unet: "unet.safetensors",
  textEncoder: "text.safetensors",
  videoVae: "video-vae.safetensors",
  audioVae: "audio-vae.safetensors",
  lora: "turbo.safetensors",
};

const prompt = buildClipTransitionPrompt(run, assets);

describe("the generated transition's graph", () => {
  it("shows both pictures to the encoder and pins both windows", () => {
    expect(prompt.first!.inputs).toMatchObject({ batch_index: 0 });
    expect(prompt.last!.inputs).toMatchObject({
      image: ["tail_right", 0],
      batch_index: 38,
    });
    expect(prompt.i2v!.inputs).toMatchObject({
      length: 158,
      width: run.width,
      height: run.height,
      prompt: run.text,
      first_frame: ["first", 0],
      last_frame: ["last", 0],
    });
    expect(prompt.guide_left!.inputs).toMatchObject({
      positive: ["i2v", 0],
      image: ["tail_left", 0],
      frame_idx: 0,
      audio: ["tail_left", 1],
    });
    expect(prompt.guide_right!.inputs).toMatchObject({
      positive: ["guide_left", 0],
      image: ["tail_right", 0],
      frame_idx: -39,
    });
    expect(prompt.guider!.inputs.conditioning).toEqual(["guide_right", 0]);
  });

  it("leaves the sound off the guide of a silent window", () => {
    expect(prompt.guide_right!.inputs).not.toHaveProperty("audio");
    expect(prompt.guide_right!.inputs).not.toHaveProperty("audio_vae");
  });

  it("takes every run value and both handles from the run", () => {
    expect(prompt.tail_left!.inputs.handle).toBe(run.left.handle);
    expect(prompt.tail_right!.inputs.handle).toBe(run.right.handle);
    expect(prompt.finish!.inputs.handle).toBe(run.captureHandle);
    expect(prompt.noise!.inputs.noise_seed).toBe(run.noiseSeed);
    expect(prompt.sigmas!.inputs).toMatchObject({ steps: 8, denoise: 1 });
    expect(prompt[CLIP_TRANSITION_SAVE_NODE]!.inputs.filename_prefix).toBe(
      run.outputPrefix,
    );
    expect(
      Object.values(prompt).map((entry) => entry.class_type),
    ).not.toContain("MiniMaxH3SigmaShift");
  });

  it("links only to nodes of the same prompt and saves once", () => {
    for (const entry of Object.values(prompt))
      for (const value of Object.values(entry.inputs))
        if (Array.isArray(value)) expect(prompt).toHaveProperty(value[0]);
    expect(
      Object.values(prompt).filter((entry) => entry.class_type === "SaveVideo"),
    ).toHaveLength(1);
  });

  it("uses the LoRA exactly when the run is a fast one", () => {
    expect(prompt.guider!.inputs.model).toEqual(["lora", 0]);
    const plain = buildClipTransitionPrompt(
      { ...run, fastGeneration: false, steps: 30 },
      { ...assets, lora: null },
    );
    expect(plain).not.toHaveProperty("lora");
    expect(plain.guider!.inputs.model).toEqual(["unet", 0]);
    expect(() =>
      buildClipTransitionPrompt(run, { ...assets, lora: null }),
    ).toThrow("invalid clip transition assets");
  });

  it("refuses a change of any one node or input", () => {
    for (const [id, entry] of Object.entries(prompt)) {
      const { [id]: _dropped, ...without } = prompt;
      expect([id, clipTransitionPromptAdmitted(without, run, assets)]).toEqual([
        id,
        false,
      ]);
      for (const input of Object.keys(entry.inputs)) {
        const changed = {
          ...prompt,
          [id]: { ...entry, inputs: { ...entry.inputs, [input]: "changed" } },
        };
        expect([
          id,
          input,
          clipTransitionPromptAdmitted(changed, run, assets),
        ]).toEqual([id, input, false]);
      }
    }
  });

  it("admits its own graph and no other", () => {
    expect(clipTransitionPromptAdmitted(prompt, run, assets)).toBe(true);
    const more = {
      ...prompt,
      extra: { class_type: "PreviewImage", inputs: {} },
    };
    expect(clipTransitionPromptAdmitted(more, run, assets)).toBe(false);
    expect(
      clipTransitionPromptAdmitted(
        prompt,
        { ...run, noiseSeed: run.noiseSeed - 1 },
        assets,
      ),
    ).toBe(false);
    expect(
      clipTransitionPromptAdmitted(prompt, run, { ...assets, unet: "" }),
    ).toBe(false);
  });
});
