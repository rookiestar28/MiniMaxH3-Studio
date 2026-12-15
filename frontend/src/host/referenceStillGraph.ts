// The API prompt that makes a text-only film's reference still: one picture from text, with no
// video and no audio output. It is built here rather than from a template, so the user's canvas is
// never touched.
import type { ReferenceStillRun } from "../contracts/productionPlanningCodec";

export type ReferenceStillAssets = Readonly<{
  unet: string;
  textEncoder: string;
  videoVae: string;
  // The image family's Lightning LoRA: named exactly when the run uses fast generation.
  lora: string | null;
}>;

export type ReferenceStillPrompt = Readonly<
  Record<
    string,
    Readonly<{
      class_type: string;
      inputs: Readonly<Record<string, unknown>>;
    }>
  >
>;

type Link = readonly [string, number];

export function buildReferenceStillPrompt(
  run: ReferenceStillRun,
  assets: ReferenceStillAssets,
): ReferenceStillPrompt {
  const names = [assets.unet, assets.textEncoder, assets.videoVae, assets.lora];
  if (
    names.some((name) => name === "") ||
    run.fast_generation !== (assets.lora !== null)
  )
    throw new Error("invalid reference still assets");
  const prompt: Record<
    string,
    { class_type: string; inputs: Record<string, unknown> }
  > = {};
  const node = (
    id: string,
    classType: string,
    inputs: Record<string, unknown>,
  ): Link => {
    prompt[id] = { class_type: classType, inputs };
    return [id, 0];
  };
  let model = node("u", "UNETLoader", {
    unet_name: assets.unet,
    weight_dtype: "default",
  });
  if (assets.lora !== null)
    model = node("lora", "LoraLoaderModelOnly", {
      model,
      lora_name: assets.lora,
      strength_model: 1,
    });
  const shifted = node("shift", "MiniMaxH3SigmaShift", {
    model,
    shift_video: Number(run.shift_video),
    shift_audio: Number(run.shift_audio),
  });
  const clip = node("c", "CLIPLoader", {
    clip_name: assets.textEncoder,
    type: "minimax",
    device: "default",
  });
  const vae = node("vae", "VAELoader", { vae_name: assets.videoVae });
  // IMPORTANT: no `images` and no `vae` on this node. Without images it reads the bare prompt;
  // its VAE socket is for another checkpoint's VAE, not the video VAE decoded with below.
  const conditioning = node("h3", "PH3ImageConditioning", {
    clip,
    prompt: run.text,
    width: run.width,
    height: run.height,
  });
  const guider = node("guider", "BasicGuider", {
    model: shifted,
    conditioning,
  });
  const sampler = node("sampler", "KSamplerSelect", {
    sampler_name: run.sampler_name,
  });
  const sigmas = node("sigmas", "BasicScheduler", {
    model: shifted,
    scheduler: run.scheduler,
    steps: run.steps,
    denoise: run.denoise,
  });
  const noise = node("noise", "RandomNoise", { noise_seed: run.noise_seed });
  const samples = node("sample", "SamplerCustomAdvanced", {
    noise,
    guider,
    sampler,
    sigmas,
    // The conditioning node's second output is the latent: one picture's worth.
    latent_image: ["h3", 1],
  });
  const images = node("decode", "VAEDecode", { samples, vae });
  node("save", "SaveImage", { images, filename_prefix: run.output_prefix });
  return prompt;
}

/**
 * Whether `prompt` is exactly the still graph of this run and these files. Any other node, socket,
 * value or output refuses it.
 */
export function referenceStillPromptAdmitted(
  prompt: unknown,
  run: ReferenceStillRun,
  assets: ReferenceStillAssets,
): boolean {
  try {
    return (
      JSON.stringify(prompt) ===
      JSON.stringify(buildReferenceStillPrompt(run, assets))
    );
  } catch {
    return false;
  }
}
