import type { Json } from "./templateFixture";

/**
 * Align the synthetic canvas template with the official one where the continuation splice reads
 * it, so a joined slot runs through the real splice instead of a hand-built pin.
 *
 * The splice reads these things the synthetic template lacks:
 * - the audio decode: `CreateVideo.audio` fed by `VAEDecodeAudio`, whose `vae` is an audio VAE
 *   loader. Without it the splice refuses at its first `one()`. The branch below has the official
 *   T2V template's shape: an audio `VAELoader`, and `VAEDecodeAudio` on the samples that
 *   `VAEDecode` reads;
 * - the anchor's `prompt` widget value. The official anchor carries four widget values (`prompt`,
 *   `width`, `height`, `length`), and the product gives `prompt` its widget socket. With three, the
 *   splice cannot place `length` and refuses. The Reference to Video anchor has one more value
 *   after them, `ref_image_size`, with no socket of its own;
 * - for a pinned slot, the anchor's video VAE and a consumer of its `positive`: the pin guide
 *   takes that VAE, and every consumer of `positive` moves behind the guide.
 *
 * Use it for a joined slot only; an unjoined slot keeps the template its existing tests pin.
 */
const AUDIO_VAE = 60;
const AUDIO_DECODE = 61;
const LATENT_LINK = 61;
const VAE_LINK = 62;
const AUDIO_LINK = 63;
const VIDEO_VAE = 62;
const GUIDER = 63;
const VIDEO_VAE_LINK = 64;
const POSITIVE_LINK = 65;

export function withOfficialJoinShape(template: Json): Json {
  const nodes = template.nodes as Json[];
  const links = template.links as unknown[][];
  const only = (type: string) => {
    const found = nodes.filter((node) => node.type === type);
    if (found.length !== 1)
      throw new Error(`official join shape needs one ${type}`);
    return found[0]!;
  };
  const decode = only("VAEDecode");
  const video = only("CreateVideo");
  const samples = (decode.inputs as Json[]).find(
    (port) => port.name === "samples",
  )!;
  const [, anchorId, anchorSlot] = links.find(
    (row) => row[0] === samples.link,
  ) as [number, number, number];
  const anchor = nodes.find((node) => node.id === anchorId)!;
  const prompt = (anchor.inputs as Json[]).find(
    (port) => port.name === "prompt",
  )!;
  if (
    (video.inputs as Json[]).some((port) => port.name === "audio") ||
    nodes.some((node) => node.id === AUDIO_VAE || node.id === AUDIO_DECODE) ||
    links.some((row) =>
      [LATENT_LINK, VAE_LINK, AUDIO_LINK].includes(Number(row[0])),
    ) ||
    prompt.widget !== undefined ||
    (anchor.widgets_values as unknown[]).length !==
      (anchor.type === "MiniMaxH3ReferenceToVideo" ? 4 : 3)
  )
    throw new Error("the synthetic template changed shape");
  ((anchor.outputs as Json[])[anchorSlot]!.links as number[]).push(LATENT_LINK);
  prompt.widget = { name: "prompt" };
  (anchor.widgets_values as unknown[]).unshift("");
  if (anchor.type === "MiniMaxH3ReferenceToVideo") {
    // The official anchor keeps `ref_image_size` as a value with no socket. It is the synthetic
    // anchor's last input, so dropping it moves no other slot.
    const last = (anchor.inputs as Json[]).pop();
    if (last?.name !== "ref_image_size")
      throw new Error("the synthetic template changed shape");
  }
  nodes.push(
    {
      id: AUDIO_VAE,
      type: "VAELoader",
      pos: [200, 300],
      mode: 0,
      inputs: [],
      outputs: [{ name: "VAE", type: "VAE", links: [VAE_LINK] }],
      widgets_values: ["minimax_h3_audio_vae_fp32.safetensors"],
    },
    {
      id: AUDIO_DECODE,
      type: "VAEDecodeAudio",
      pos: [400, 300],
      mode: 0,
      inputs: [
        { name: "samples", type: "LATENT", link: LATENT_LINK },
        { name: "vae", type: "VAE", link: VAE_LINK },
      ],
      outputs: [{ name: "AUDIO", type: "AUDIO", links: [AUDIO_LINK] }],
      widgets_values: [],
    },
  );
  (video.inputs as Json[]).push({
    name: "audio",
    type: "AUDIO",
    link: AUDIO_LINK,
  });
  links.push(
    [LATENT_LINK, anchorId, anchorSlot, AUDIO_DECODE, 0, "LATENT"],
    [VAE_LINK, AUDIO_VAE, 0, AUDIO_DECODE, 1, "VAE"],
    [AUDIO_LINK, AUDIO_DECODE, 0, video.id, 1, "AUDIO"],
  );
  const anchorPorts = anchor.inputs as Json[];
  const vaeSlot = anchorPorts.findIndex((port) => port.name === "vae");
  const positive = (anchor.outputs as Json[]).findIndex(
    (port) => port.name === "positive",
  );
  const consumers = (anchor.outputs as Json[])[positive]!.links as number[];
  if (anchorPorts[vaeSlot]!.link !== null || consumers.length !== 0)
    throw new Error("the synthetic template changed shape");
  anchorPorts[vaeSlot]!.link = VIDEO_VAE_LINK;
  consumers.push(POSITIVE_LINK);
  nodes.push(
    {
      id: VIDEO_VAE,
      type: "VAELoader",
      pos: [200, 460],
      mode: 0,
      inputs: [],
      outputs: [{ name: "VAE", type: "VAE", links: [VIDEO_VAE_LINK] }],
      widgets_values: ["minimax_h3_video_vae_fp32.safetensors"],
    },
    {
      id: GUIDER,
      type: "BasicGuider",
      pos: [400, 460],
      mode: 0,
      inputs: [
        { name: "conditioning", type: "CONDITIONING", link: POSITIVE_LINK },
      ],
      outputs: [{ name: "GUIDER", type: "GUIDER", links: [] }],
      widgets_values: [],
    },
  );
  links.push(
    [VIDEO_VAE_LINK, VIDEO_VAE, 0, anchorId, vaeSlot, "VAE"],
    [POSITIVE_LINK, anchorId, positive, GUIDER, 0, "CONDITIONING"],
  );
  template.last_node_id = Math.max(Number(template.last_node_id), GUIDER);
  template.last_link_id = Math.max(
    Number(template.last_link_id),
    POSITIVE_LINK,
  );
  return template;
}
