// The API prompt that generates a transition between two clips. It is built from the server's `run`
// and the user's model files, never from a template, so the user's canvas is never touched.
import type { ClipTransitionRun } from "../contracts/clipTransitionCodec";
import {
  CONTINUATION_FINISH_NODE_TYPE,
  CONTINUATION_PIN_GUIDE_NODE_TYPE,
  CONTINUATION_TAIL_NODE_TYPE,
} from "./sequenceContinuationMaterialization";

export type ClipTransitionAssets = Readonly<{
  unet: string;
  textEncoder: string;
  videoVae: string;
  audioVae: string;
  // The image-to-video Lightning LoRA: named exactly when the run uses fast generation.
  lora: string | null;
}>;

export type ClipTransitionPrompt = Readonly<
  Record<
    string,
    Readonly<{
      class_type: string;
      inputs: Readonly<Record<string, unknown>>;
    }>
  >
>;

/** The node whose history output is the try's video. */
export const CLIP_TRANSITION_SAVE_NODE = "save";

// Pictures of one window: the last ones of the left clip, the first ones of the right clip.
const WINDOW_PICTURES = 39;

type Link = readonly [string, number];

export function buildClipTransitionPrompt(
  run: ClipTransitionRun,
  assets: ClipTransitionAssets,
): ClipTransitionPrompt {
  const names = [
    assets.unet,
    assets.textEncoder,
    assets.videoVae,
    assets.audioVae,
    assets.lora,
  ];
  if (
    names.some((name) => name === "") ||
    run.fastGeneration !== (assets.lora !== null)
  )
    throw new Error("invalid clip transition assets");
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
  let model = node("unet", "UNETLoader", {
    unet_name: assets.unet,
    weight_dtype: "default",
  });
  if (assets.lora !== null)
    model = node("lora", "LoraLoaderModelOnly", {
      model,
      lora_name: assets.lora,
      strength_model: 1,
    });
  const clip = node("clip", "CLIPLoader", {
    clip_name: assets.textEncoder,
    type: "minimax",
    device: "default",
  });
  const vae = node("vae", "VAELoader", { vae_name: assets.videoVae });
  const audioVae = node("avae", "VAELoader", { vae_name: assets.audioVae });

  node("tail_left", CONTINUATION_TAIL_NODE_TYPE, { handle: run.left.handle });
  node("tail_right", CONTINUATION_TAIL_NODE_TYPE, { handle: run.right.handle });
  const first = node("first", "ImageFromBatch", {
    image: ["tail_left", 0],
    batch_index: 0,
    length: 1,
  });
  const last = node("last", "ImageFromBatch", {
    image: ["tail_right", 0],
    batch_index: WINDOW_PICTURES - 1,
    length: 1,
  });
  // CRITICAL: the guides below do not show the pictures to the text encoder. Without the first and
  // last picture here the model keeps the left shot and cuts to the right one.
  let conditioning = node("i2v", "MiniMaxH3ImageToVideo", {
    clip,
    vae,
    prompt: run.text,
    width: run.width,
    height: run.height,
    length: run.frames,
    first_frame: first,
    last_frame: last,
  });
  const latent: Link = ["i2v", 1];
  for (const [side, window, frameIndex] of [
    ["left", run.left, 0],
    ["right", run.right, -WINDOW_PICTURES],
  ] as const)
    conditioning = node(`guide_${side}`, CONTINUATION_PIN_GUIDE_NODE_TYPE, {
      positive: conditioning,
      latent,
      vae,
      image: [`tail_${side}`, 0],
      frame_idx: frameIndex,
      // A window without sound has no audio output; its guide carries the pictures only.
      ...(window.hasSound
        ? { audio_vae: audioVae, audio: [`tail_${side}`, 1] }
        : {}),
    });

  // No sigma shift node: the model's own schedule is the one the study measured.
  const guider = node("guider", "BasicGuider", { model, conditioning });
  const sampler = node("sampler", "KSamplerSelect", {
    sampler_name: run.samplerName,
  });
  const sigmas = node("sigmas", "BasicScheduler", {
    model,
    scheduler: run.scheduler,
    steps: run.steps,
    denoise: run.denoise,
  });
  const noise = node("noise", "RandomNoise", { noise_seed: run.noiseSeed });
  const samples = node("sample", "SamplerCustomAdvanced", {
    noise,
    guider,
    sampler,
    sigmas,
    latent_image: latent,
  });
  const images = node("decode", "VAEDecode", { samples, vae });
  const audio = node("audio", "VAEDecodeAudio", { samples, vae: audioVae });
  node("finish", CONTINUATION_FINISH_NODE_TYPE, {
    images,
    audio,
    handle: run.captureHandle,
  });
  const video = node("video", "CreateVideo", {
    images: ["finish", 0],
    audio: ["finish", 1],
    fps: run.frameRate,
  });
  node(CLIP_TRANSITION_SAVE_NODE, "SaveVideo", {
    video,
    filename_prefix: run.outputPrefix,
    format: "mp4",
    "format.codec": "h264",
  });
  return prompt;
}

/**
 * Whether `prompt` is exactly the transition graph of this run and these files. Any other node,
 * socket, value or output refuses it.
 */
export function clipTransitionPromptAdmitted(
  prompt: unknown,
  run: ClipTransitionRun,
  assets: ClipTransitionAssets,
): boolean {
  try {
    return (
      JSON.stringify(prompt) ===
      JSON.stringify(buildClipTransitionPrompt(run, assets))
    );
  } catch {
    return false;
  }
}
